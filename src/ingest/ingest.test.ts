import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import type { Source } from "../domain/Source.ts";
import { SYSTEM } from "../store/AuditLedger.ts";
import { Engine, type EngineApi, makeEngine } from "../store/Engine.ts";
import { i9Section2 } from "../../test/samples.ts";
import { classifyDiffs, diffDocs } from "./diff.ts";
import { discoverLinks, registerSources } from "./discovery.ts";
import { FetcherMock, parseRobots } from "./Fetcher.ts";
import { normalizeEcfrXml, normalizeHtml } from "./normalize/index.ts";
import { watchSource } from "./Watcher.ts";

describe("robots.txt", () => {
  const robots = parseRobots(
    ["User-agent: *", "Disallow: /*.htm/", "Disallow: /search", "Allow: /search/public", "Crawl-delay: 10", "", "User-agent: BadBot", "Disallow: /"].join("\n"),
  );
  it("applies the longest matching rule", () => {
    expect(robots.allowed("/wpnodb.html")).toBe(true);
    expect(robots.allowed("/page.htm/extra")).toBe(false);
    expect(robots.allowed("/search?q=x")).toBe(false);
    expect(robots.allowed("/search/public/x")).toBe(true);
    expect(robots.crawlDelaySeconds).toBe(10);
  });
});

const ecfrXml = (timing: string) => `<?xml version="1.0"?>
<DIV8 N="274a.2" TYPE="SECTION"><HEAD>§ 274a.2 Verification.</HEAD>
<P>(a) <I>General.</I> This section applies.</P>
<P>(b) <I>Requirements</I>—(1) <I>Examination.</I> (i) A person must ensure the individual properly:</P>
<P>(A) Completes section 1 at the time of hire.</P>
<P>(ii) An employer must ${timing} of the hire:</P>
<P>(A) Physically examine the documentation.</P>
<P>(B) Complete section 2 on the Form I-9.</P>
</DIV8>`;

describe("eCFR normalizer and structural diff", () => {
  it("builds legal paths, including markers run into parent text", () => {
    const doc = normalizeEcfrXml(ecfrXml("within three business days"));
    expect(doc.nodes.map((n) => n.path)).toEqual(["274a.2", "274a.2/a", "274a.2/b/1/i", "274a.2/b/1/i/A", "274a.2/b/1/ii", "274a.2/b/1/ii/A", "274a.2/b/1/ii/B"]);
  });
  it("finds the changed clause and calls it substantive", () => {
    const before = normalizeEcfrXml(ecfrXml("within three business days"));
    const after = normalizeEcfrXml(ecfrXml("within five business days"));
    const diffs = diffDocs(before, after);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ path: "274a.2/b/1/ii", change: "modified" });
    expect(classifyDiffs(diffs, { before, after, source_type: "regulation_code" }).classification).toBe("substantive_text");
  });
  it("ignores whitespace and renumbered HTML paragraphs", () => {
    const a = normalizeHtml("<main><h2>Posters</h2><p>One.</p><p>Two.</p></main>");
    const b = normalizeHtml("<main><h2>Posters</h2><p>Intro added.</p><p>One.</p><p>Two.</p></main>");
    const diffs = diffDocs(a, b);
    expect(diffs.filter((d) => d.change === "added")).toHaveLength(1);
    expect(diffs.filter((d) => d.change === "modified")).toHaveLength(0);
    const c = normalizeHtml("<main><h2>Posters</h2><p>One.  </p><p>Two .</p></main>");
    expect(classifyDiffs(diffDocs(a, c), { before: a, after: c, source_type: "agency_page" }).classification).toBe("cosmetic");
  });
  it("spots a new form edition", () => {
    const a = normalizeHtml("<main><p>Form DE 4 (Rev. 55 (1-25))</p></main>");
    const b = normalizeHtml("<main><p>Form DE 4 (Rev. 56 (1-26))</p></main>");
    const cls = classifyDiffs(diffDocs(a, b), { before: a, after: b, source_type: "form_library" });
    expect(cls.classification).toBe("form_new_version");
  });
});

const httpSource = (url: string, extra: Partial<Source> = {}): Source => ({
  source_id: "src_test_page",
  authority_id: "auth_us_ca",
  name: "Test page",
  source_type: "agency_page",
  access: { method: "http", url },
  format: "html",
  language: "en",
  cadence: "weekly",
  owner: "test",
  license_terms: { can_store: true, can_display_text: true, can_redistribute: false },
  domains: ["notices_posters"],
  status: "active",
  health: "unknown",
  consecutive_failures: 0,
  ...extra,
});

const run = <A, E>(engine: EngineApi, pages: Parameters<typeof FetcherMock>[0], eff: Effect.Effect<A, E, Engine | import("./Fetcher.ts").Fetcher>) =>
  Effect.runPromise(eff.pipe(Effect.provide(Layer.merge(Layer.succeed(Engine, engine), FetcherMock(pages)))));

describe("watchSource", () => {
  const URL = "https://example.ca.gov/notices";
  it("snapshots, skips identical fetches, and routes cited changes", async () => {
    let t = Date.parse("2026-02-01T00:00:00Z");
    const engine = makeEngine(undefined, { now: () => new Date((t += 60_000)).toISOString() });
    registerSources(engine, [httpSource(URL)]);

    const first = await run(engine, { [URL]: { body: "<main><h2>Notices</h2><p>Give the notice at hire.</p><a href='https://example.ca.gov/forms/new-hire-poster.pdf'>New hire poster</a></main>" } }, watchSource("src_test_page"));
    expect(first.outcome).toBe("new_snapshot");
    if (first.outcome !== "new_snapshot") return;
    expect(first.changes[0]?.classification).toBe("initial_capture");

    const same = await run(engine, { [URL]: { body: "<main><h2>Notices</h2><p>Give the notice at hire.</p><a href='https://example.ca.gov/forms/new-hire-poster.pdf'>New hire poster</a></main>" } }, watchSource("src_test_page", { force: true }));
    expect(same.outcome).toBe("unchanged");

    // A requirement cites the paragraph; the paragraph then changes.
    const snapId = first.snapshot.snapshot_id;
    const sample = i9Section2();
    engine.requirements.create(
      i9Section2({ citations: [{ ...sample.citations[0]!, source_id: "src_test_page", snapshot_id: snapId, node_path: "notices/p1" }] }),
      { actor: SYSTEM, status: "active", trust_tier: "verified" },
    );
    const changed = await run(engine, { [URL]: { body: "<main><h2>Notices</h2><p>Give the notice within 7 days of hire.</p></main>" } }, watchSource("src_test_page", { force: true }));
    expect(changed.outcome).toBe("new_snapshot");
    if (changed.outcome !== "new_snapshot") return;
    const change = changed.changes[0]!;
    expect(change.cited_by).toHaveLength(1);
    expect(change.routed_to_extraction).toBe(true);
    expect(change.routing_reason).toMatch(/GCL-CHG-03/);
    expect(engine.ledger.verify().ok).toBe(true);
  });

  it("marks a failing source degraded, then unhealthy", async () => {
    const engine = makeEngine(undefined);
    registerSources(engine, [httpSource(URL)]);
    for (let i = 0; i < 3; i++) await run(engine, { [URL]: { body: "", status: 500 } }, watchSource("src_test_page", { force: true }));
    expect(engine.sources.get("src_test_page")).toMatchObject({ health: "unhealthy", consecutive_failures: 3 });
  });

  it("proposes official linked pages as new sources", async () => {
    const engine = makeEngine(undefined);
    registerSources(engine, [httpSource(URL)]);
    await run(engine, { [URL]: { body: "<main><p>See <a href='https://example.ca.gov/forms/new-hire-poster.pdf'>New hire poster</a> and <a href='https://twitter.com/x'>Follow us</a></p></main>" } }, watchSource("src_test_page"));
    expect(discoverLinks(engine).map((l) => l.href)).toEqual(["https://example.ca.gov/forms/new-hire-poster.pdf"]);
  });
});
