// Source discovery (GCL-SRC-04). Proposes sources a person must approve:
//   - links on known sources that look like official worker-lifecycle material,
//   - agencies named in extracted requirements (see extract/Extractor.ts),
//   - authorities in scope with no sources at all, or none for a domain.

import { newId } from "../domain/ids.ts";
import type { Source } from "../domain/Source.ts";
import type { EngineApi } from "../store/Engine.ts";

const OFFICIAL_HOST = /(\.gov|\.gov\.[a-z]{2}|\.gc\.ca|\.ca\.gov|\.gouv\.[a-z]{2}|\.gob\.[a-z]{2}|\.govt\.nz|\.gov\.uk|europa\.eu|legislature\.[a-z.]+|lacity\.org|lacity\.gov|sfgov\.org|sf\.gov)$/i;
const RELEVANT = /\b(poster|posting|notice|form|employ|hire|hiring|onboard|wage|pay|leave|sick|harass|training|background|fair chance|withholding|i-9|e-verify|minor|work permit|separation|termination|record|retention)\b/i;
const NOISE = /\b(press release|news|careers|job openings|contact us|privacy policy|accessibility|site map|login|sign in|subscribe|facebook|twitter|linkedin|youtube|instagram)\b/i;

export interface DiscoveredLink {
  readonly href: string;
  readonly text: string;
  readonly found_on: string;
  readonly authority_id: string;
}

const normalizeUrl = (u: string) => {
  try {
    const url = new URL(u);
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return u;
  }
};

const knownUrls = (engine: EngineApi) =>
  new Set(
    engine.sources
      .list()
      .map((s) => (s.access.method === "http" ? s.access.url : s.access.method === "manual" ? s.access.url : undefined))
      .filter((u): u is string => !!u)
      .map(normalizeUrl),
  );

/** Candidate links found on the latest snapshot of every active source. */
export const discoverLinks = (engine: EngineApi): ReadonlyArray<DiscoveredLink> => {
  const known = knownUrls(engine);
  const proposed = new Set(
    engine.proposals
      .list({ kind: "source" })
      .map((p) => (p.payload as { access?: { url?: string } }).access?.url)
      .filter((u): u is string => !!u)
      .map(normalizeUrl),
  );
  const out = new Map<string, DiscoveredLink>();
  for (const source of engine.sources.list({ status: "active" })) {
    const snap = engine.latestSnapshot(source.source_id);
    const doc = snap && engine.normalized(snap.normalized_hash);
    if (!doc) continue;
    for (const link of doc.links) {
      let host: string;
      try {
        host = new URL(link.href).hostname;
      } catch {
        continue;
      }
      const url = normalizeUrl(link.href);
      if (!OFFICIAL_HOST.test(host) || known.has(url) || proposed.has(url) || out.has(url)) continue;
      const label = `${link.text} ${url}`;
      if (!RELEVANT.test(label) || NOISE.test(link.text)) continue;
      out.set(url, { href: url, text: link.text, found_on: source.source_id, authority_id: source.authority_id });
    }
  }
  return [...out.values()];
};

const guessType = (link: DiscoveredLink): Source["source_type"] => {
  const s = `${link.text} ${link.href}`.toLowerCase();
  if (/poster|posting/.test(s)) return "poster_library";
  if (link.href.toLowerCase().endsWith(".pdf") || /\bform\b/.test(s)) return "form_library";
  return "agency_page";
};

/** Turn discovered links into proposals. Nothing is fetched until a person approves. */
export const proposeDiscoveredSources = (engine: EngineApi, limit = 50): number => {
  const links = discoverLinks(engine).slice(0, limit);
  for (const link of links) {
    const parent = engine.sources.get(link.found_on)!;
    const source: Source = {
      source_id: newId("src"),
      authority_id: link.authority_id,
      name: link.text || link.href,
      source_type: guessType(link),
      access: { method: "http", url: link.href },
      format: /\.pdf$/i.test(link.href) ? "pdf" : "html",
      language: parent.language,
      cadence: "monthly",
      owner: parent.owner,
      license_terms: parent.license_terms,
      domains: [],
      status: "proposed",
      health: "unknown",
      consecutive_failures: 0,
      proposal: { proposed_by: "discovery:links", reason: "Linked from a registered source and looks like worker-lifecycle material.", found_on: link.found_on },
    };
    engine.proposals.put({
      proposal_id: newId("prop"),
      kind: "source",
      payload: source,
      proposed_by: "discovery:links",
      reason: `Linked from ${parent.name}: "${link.text}"`,
      status: "open",
      created_at: engine.now(),
    });
  }
  return links.length;
};

/** Authorities in scope with no source for a domain they should cover (GCL-SRC-02 gaps). */
export const sourceGaps = (
  engine: EngineApi,
  authority_ids: ReadonlyArray<string>,
): ReadonlyArray<{ authority_id: string; missing_domains: ReadonlyArray<string>; unhealthy: ReadonlyArray<string> }> => {
  const sources = engine.sources.list({ status: "active" });
  return authority_ids.map((authority_id) => {
    const mine = sources.filter((s) => s.authority_id === authority_id);
    const covered = new Set(mine.flatMap((s) => s.domains));
    return {
      authority_id,
      missing_domains: engine.domains.map((d) => d.key).filter((d) => !covered.has(d)),
      unhealthy: mine.filter((s) => s.health === "unhealthy" || s.health === "degraded").map((s) => s.source_id),
    };
  });
};

/** Approve or reject a proposed source. Approval activates it under the approver's name. */
export const decideSourceProposal = (engine: EngineApi, proposal_id: string, approve: boolean, person: string, domains: ReadonlyArray<string> = []) =>
  engine.db.tx(() => {
    const p = engine.proposals.get(proposal_id);
    if (!p || p.kind !== "source" || p.status !== "open") throw new Error(`No open source proposal ${proposal_id}`);
    engine.proposals.put({ ...p, status: approve ? "accepted" : "rejected", decided_by: person });
    if (approve) {
      const source = { ...(p.payload as Source), status: "active" as const, domains: domains.length ? domains : (p.payload as Source).domains };
      engine.sources.put(source);
      engine.ledger.append({ actor: { kind: "person", id: person }, action: "source.approved", object_type: "source", object_id: source.source_id, after: source, reason: p.reason });
      return source;
    }
    engine.ledger.append({ actor: { kind: "person", id: person }, action: "source.proposal_rejected", object_type: "proposal", object_id: proposal_id });
    return undefined;
  });

export const registerSources = (engine: EngineApi, sources: ReadonlyArray<Source>, actor = "seed") =>
  engine.db.tx(() => {
    let added = 0;
    for (const s of sources) {
      if (engine.sources.get(s.source_id)) continue;
      engine.sources.put(s);
      engine.ledger.append({ actor: { kind: "service", id: actor }, action: "source.registered", object_type: "source", object_id: s.source_id, after: { name: s.name, access: s.access, license_terms: s.license_terms } });
      added++;
    }
    return added;
  });
