// Fetching sources politely and reproducibly (GCL-ING-04).
//
// - Identifies itself honestly. Sites that block automated clients are not
//   worked around; their sources are registered as manual or feed sources.
// - Obeys robots.txt (Allow/Disallow with * and $, and Crawl-delay).
// - Rate-limits per host and retries transient failures with backoff.
// - Can record every response as a fixture and replay fixtures offline, so
//   tests and CI never depend on the network ("live, with fixture fallback").

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Context, Data, Duration, Effect, Layer, Schedule } from "effect";

import { sha256 } from "../domain/ids.ts";

export const USER_AGENT = "OnboardedComplianceResearch/0.1 (+https://onboarded.com)";

export interface FetchRequest {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface FetchResponse {
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array;
  readonly lastModified?: string;
  readonly fromFixture: boolean;
}

export class FetchError extends Data.TaggedError("FetchError")<{
  readonly url: string;
  readonly reason: "network" | "http" | "robots" | "no_fixture" | "timeout";
  readonly status?: number;
  readonly message: string;
}> {}

export interface FetcherApi {
  readonly fetch: (req: FetchRequest) => Effect.Effect<FetchResponse, FetchError>;
}

export class Fetcher extends Context.Tag("gcl/Fetcher")<Fetcher, FetcherApi>() {}

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------

interface RobotsGroup {
  agents: string[];
  rules: Array<{ allow: boolean; pattern: string }>;
  crawlDelay?: number;
}

export interface Robots {
  readonly allowed: (path: string) => boolean;
  readonly crawlDelaySeconds?: number;
}

export const parseRobots = (text: string, agent: string = USER_AGENT): Robots => {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | undefined;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "allow" || key === "disallow") {
      if (value) current.rules.push({ allow: key === "allow", pattern: value });
    } else if (key === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n)) current.crawlDelay = n;
    }
  }
  const token = agent.split("/")[0]!.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a !== "*" && token.includes(a)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes("*"));
  const rules = chosen.flatMap((g) => g.rules);
  const delays = chosen.map((g) => g.crawlDelay).filter((d): d is number => d !== undefined);
  const toRegex = (pattern: string) =>
    new RegExp("^" + pattern.replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$").replace(/\$$/, "$"));
  const compiled = rules.map((r) => ({ ...r, re: toRegex(r.pattern), len: r.pattern.length }));
  return {
    // Longest matching rule wins; Allow wins ties (RFC 9309).
    allowed: (path) => {
      let best: { allow: boolean; len: number } | undefined;
      for (const r of compiled) {
        if (!r.re.test(path)) continue;
        if (!best || r.len > best.len || (r.len === best.len && r.allow)) best = r;
      }
      return best ? best.allow : true;
    },
    crawlDelaySeconds: delays.length ? Math.max(...delays) : undefined,
  };
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const fixtureKey = (url: string) => sha256(url).slice(0, 24);

interface FixtureMeta {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  lastModified?: string;
  recordedAt: string;
}

export const writeFixture = (dir: string, res: FetchResponse) => {
  mkdirSync(dir, { recursive: true });
  const key = fixtureKey(res.url);
  const meta: FixtureMeta = {
    url: res.url,
    finalUrl: res.finalUrl,
    status: res.status,
    contentType: res.contentType,
    lastModified: res.lastModified,
    recordedAt: new Date().toISOString(),
  };
  writeFileSync(join(dir, `${key}.json`), JSON.stringify(meta, null, 2));
  writeFileSync(join(dir, `${key}.body`), res.body);
};

export const readFixture = (dir: string, url: string): FetchResponse | undefined => {
  const key = fixtureKey(url);
  const metaPath = join(dir, `${key}.json`);
  if (!existsSync(metaPath)) return undefined;
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as FixtureMeta;
  return {
    url: meta.url,
    finalUrl: meta.finalUrl,
    status: meta.status,
    contentType: meta.contentType,
    lastModified: meta.lastModified,
    body: readFileSync(join(dir, `${key}.body`)),
    fromFixture: true,
  };
};

// ---------------------------------------------------------------------------
// Implementations
// ---------------------------------------------------------------------------

export interface LiveOptions {
  /** Minimum gap between requests to one host, when robots.txt sets none. */
  readonly minIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly retries?: number;
  /** Record every successful response here. */
  readonly recordDir?: string;
  /** Inject for tests. */
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

export const makeLiveFetcher = (opts: LiveOptions = {}): FetcherApi => {
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const robotsCache = new Map<string, Robots>();
  const lastHit = new Map<string, number>();
  const minInterval = opts.minIntervalMs ?? 2000;

  const robotsFor = (origin: string) =>
    Effect.tryPromise({
      try: async () => {
        const cached = robotsCache.get(origin);
        if (cached) return cached;
        let robots: Robots = { allowed: () => true };
        try {
          const res = await doFetch(`${origin}/robots.txt`, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(15_000) });
          if (res.ok) robots = parseRobots(await res.text());
          // 401/403 on robots.txt means "disallow all" (RFC 9309 2.3.1.3).
          else if (res.status === 401 || res.status === 403) robots = { allowed: () => false };
        } catch {
          // Unreachable robots.txt: proceed, the request itself will fail if the host is down.
        }
        robotsCache.set(origin, robots);
        return robots;
      },
      catch: (e) => new FetchError({ url: origin, reason: "network", message: String(e) }),
    });

  const once = (req: FetchRequest) =>
    Effect.gen(function* () {
      const url = new URL(req.url);
      const robots = yield* robotsFor(url.origin);
      if (!robots.allowed(url.pathname + url.search)) {
        return yield* new FetchError({ url: req.url, reason: "robots", message: `robots.txt disallows ${url.pathname}` });
      }
      const gap = Math.max(minInterval, (robots.crawlDelaySeconds ?? 0) * 1000);
      const wait = (lastHit.get(url.host) ?? 0) + gap - Date.now();
      if (wait > 0) yield* Effect.promise(() => sleep(wait));
      lastHit.set(url.host, Date.now());
      const res = yield* Effect.tryPromise({
        try: () =>
          doFetch(req.url, {
            headers: { "user-agent": USER_AGENT, "accept-encoding": "gzip, deflate, br", ...req.headers },
            redirect: "follow",
            signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
          }),
        catch: (e) => new FetchError({ url: req.url, reason: String(e).includes("Timeout") ? "timeout" : "network", message: String(e) }),
      });
      if (!res.ok) {
        return yield* new FetchError({ url: req.url, reason: "http", status: res.status, message: `HTTP ${res.status}` });
      }
      const body = new Uint8Array(yield* Effect.tryPromise({
        try: () => res.arrayBuffer(),
        catch: (e) => new FetchError({ url: req.url, reason: "network", message: String(e) }),
      }));
      const out: FetchResponse = {
        url: req.url,
        finalUrl: res.url || req.url,
        status: res.status,
        contentType: res.headers.get("content-type") ?? "application/octet-stream",
        lastModified: res.headers.get("last-modified") ?? undefined,
        body,
        fromFixture: false,
      };
      if (opts.recordDir) writeFixture(opts.recordDir, out);
      return out;
    });

  const transient = (e: FetchError) =>
    e.reason === "network" || e.reason === "timeout" || (e.reason === "http" && (e.status === 429 || (e.status ?? 0) >= 500));

  return {
    fetch: (req) =>
      once(req).pipe(
        Effect.retry({
          schedule: Schedule.exponential(Duration.seconds(2), 2).pipe(Schedule.jittered),
          times: opts.retries ?? 3,
          while: transient,
        }),
      ),
  };
};

/** Serves recorded fixtures only. Fails when a URL has none. */
export const makeReplayFetcher = (dir: string): FetcherApi => ({
  fetch: (req) => {
    const hit = readFixture(dir, req.url);
    return hit
      ? Effect.succeed(hit)
      : Effect.fail(new FetchError({ url: req.url, reason: "no_fixture", message: `No fixture recorded for ${req.url}` }));
  },
});

/** Try the network; fall back to the fixture when the network fails. */
export const makeFallbackFetcher = (live: FetcherApi, fixtureDir: string): FetcherApi => ({
  fetch: (req) =>
    live.fetch(req).pipe(
      Effect.catchAll((err) => {
        const hit = readFixture(fixtureDir, req.url);
        return hit && err.reason !== "robots" ? Effect.succeed(hit) : Effect.fail(err);
      }),
    ),
});

export type FetchMode = "live" | "replay" | "fallback" | "record";

export const FetcherLive = (mode: FetchMode, fixtureDir: string, opts: LiveOptions = {}) =>
  Layer.succeed(
    Fetcher,
    mode === "replay"
      ? makeReplayFetcher(fixtureDir)
      : mode === "record"
        ? makeLiveFetcher({ ...opts, recordDir: fixtureDir })
        : mode === "fallback"
          ? makeFallbackFetcher(makeLiveFetcher({ ...opts, recordDir: fixtureDir }), fixtureDir)
          : makeLiveFetcher(opts),
  );

export const FetcherMock = (pages: Record<string, { body: string | Uint8Array; contentType?: string; status?: number }>) =>
  Layer.succeed(Fetcher, {
    fetch: (req) => {
      const page = pages[req.url];
      if (!page) return Effect.fail(new FetchError({ url: req.url, reason: "http", status: 404, message: "HTTP 404" }));
      if (page.status && page.status >= 400) return Effect.fail(new FetchError({ url: req.url, reason: "http", status: page.status, message: `HTTP ${page.status}` }));
      return Effect.succeed({
        url: req.url,
        finalUrl: req.url,
        status: page.status ?? 200,
        contentType: page.contentType ?? "text/html",
        body: typeof page.body === "string" ? Buffer.from(page.body) : page.body,
        fromFixture: true,
      });
    },
  });
