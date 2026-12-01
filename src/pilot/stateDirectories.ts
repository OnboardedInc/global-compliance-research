// Seeding every US state's source registry from official federal directories
// (spec 17.2 Phase 3's "Researched baseline" track, applied to US states).
//
// No model is involved: the IRS "State government websites" pages and the
// DOL Wage and Hour "State labor offices" table already list each state's
// labor department, new-hire registry, revenue department and legislature.
// Every candidate becomes a *proposal* that names the federal page it was
// found on; nothing is fetched until a person approves it (GCL-SRC-04).

import { type ChildNode, type Element, isTag } from "domhandler";
import * as du from "domutils";
import { Effect } from "effect";
import { parseDocument } from "htmlparser2";

import { newId } from "../domain/ids.ts";
import type { Source } from "../domain/Source.ts";
import { Fetcher } from "../ingest/Fetcher.ts";
import { Engine, type EngineApi } from "../store/Engine.ts";

export const IRS_STATE_INDEX = "https://www.irs.gov/businesses/small-businesses-self-employed/state-government-websites";
export const DOL_STATE_LABOR_OFFICES = "https://www.dol.gov/agencies/whd/state/contacts";
export const PROPOSER = "seed:state-directories";

/** The 50 states plus DC, by name, as the federal directories spell them. */
export const STATES: ReadonlyArray<readonly [code: string, name: string]> = [
  ["AL", "Alabama"], ["AK", "Alaska"], ["AZ", "Arizona"], ["AR", "Arkansas"], ["CA", "California"], ["CO", "Colorado"],
  ["CT", "Connecticut"], ["DE", "Delaware"], ["DC", "District of Columbia"], ["FL", "Florida"], ["GA", "Georgia"], ["HI", "Hawaii"],
  ["ID", "Idaho"], ["IL", "Illinois"], ["IN", "Indiana"], ["IA", "Iowa"], ["KS", "Kansas"], ["KY", "Kentucky"], ["LA", "Louisiana"],
  ["ME", "Maine"], ["MD", "Maryland"], ["MA", "Massachusetts"], ["MI", "Michigan"], ["MN", "Minnesota"], ["MS", "Mississippi"],
  ["MO", "Missouri"], ["MT", "Montana"], ["NE", "Nebraska"], ["NV", "Nevada"], ["NH", "New Hampshire"], ["NJ", "New Jersey"],
  ["NM", "New Mexico"], ["NY", "New York"], ["NC", "North Carolina"], ["ND", "North Dakota"], ["OH", "Ohio"], ["OK", "Oklahoma"],
  ["OR", "Oregon"], ["PA", "Pennsylvania"], ["RI", "Rhode Island"], ["SC", "South Carolina"], ["SD", "South Dakota"], ["TN", "Tennessee"],
  ["TX", "Texas"], ["UT", "Utah"], ["VT", "Vermont"], ["VA", "Virginia"], ["WA", "Washington"], ["WV", "West Virginia"],
  ["WI", "Wisconsin"], ["WY", "Wyoming"],
];

const byName = new Map(STATES.map(([code, name]) => [name.toLowerCase(), code]));
export const stateCode = (name: string) => byName.get(name.trim().toLowerCase().replace(/\s+/g, " "));

const text = (n: ChildNode) => du.textContent(n).replace(/\s+/g, " ").trim();
const abs = (href: string, base: string) => {
  try {
    const u = new URL(href, base);
    u.hash = "";
    return u.toString();
  } catch {
    return undefined;
  }
};

// ---------------------------------------------------------------------------
// Parsers (pure, tested against saved pages)
// ---------------------------------------------------------------------------

/** IRS index: one link per state to its IRS state page. */
export const parseIrsIndex = (html: string, base = IRS_STATE_INDEX): ReadonlyArray<{ code: string; url: string }> => {
  const doc = parseDocument(html);
  const out = new Map<string, string>();
  for (const a of du.findAll((e) => e.name === "a" && !!e.attribs.href, doc.children)) {
    const code = stateCode(text(a));
    const url = abs(a.attribs.href!, base);
    if (code && url && new URL(url).hostname.endsWith("irs.gov") && !out.has(code)) out.set(code, url);
  }
  return [...out].map(([code, url]) => ({ code, url }));
};

export type CandidateKind = "labor" | "new_hire" | "revenue" | "legislature" | "regulations" | "unemployment" | "civil_rights";

export interface Candidate {
  readonly code: string;
  readonly kind: CandidateKind;
  readonly name: string;
  readonly url: string;
  readonly found_on: string;
}

/** Ordered: the first rule that matches a link's words decides its kind. */
const KIND_RULES: ReadonlyArray<readonly [CandidateKind, RegExp]> = [
  ["new_hire", /new[\s-]?hire/i],
  ["regulations", /administrative code|code of regulations|administrative rules|register of regulations/i],
  ["unemployment", /unemployment|employment security|employment commission|reemployment|employment development/i],
  ["civil_rights", /civil rights|human rights|fair employment|equal (employment )?opportunity/i],
  ["labor", /\b(department|dept\.?|division|bureau|office|commission(er)?) of labou?r\b|\blabou?r( and| &) (industry|industries|workforce|employment)|\blabou?r department\b|\bworkforce (development|services|commission)\b|\btexas workforce\b|\bindustrial relations\b|\blabou?r commissioner\b|\bdepartment of labou?r\b/i],
  ["revenue", /\brevenue\b|\btaxation\b|\bcomptroller\b|\bfranchise tax\b|\bdepartment of (finance|taxes|treasury)\b|\btax (commission(er)?|division|department)\b/i],
  ["legislature", /legislat|general assembly|general court|\bstatutes\b|\bcentury code\b|\blaws of [a-z ]+$|\b(utah|virginia|alabama|iowa|georgia) code\b|code of laws|code and constitution/i],
];

export const classifyLink = (words: string): CandidateKind | undefined => {
  const hit = KIND_RULES.find(([, re]) => re.test(words));
  return hit?.[0];
};

const NOISE = /city codes|commercial code|business licens|small business|secretary of state|procurement|purchasing|economic|commerce|tourism|sba\.gov|facebook|twitter|x\.com|instagram|linkedin|youtube|treasury\.gov|usa\.gov|vote\.gov/i;

/** IRS state page: the state's own agencies, classified by their link words. */
export const parseIrsStatePage = (html: string, code: string, base: string): ReadonlyArray<Candidate> => {
  const doc = parseDocument(html);
  const out = new Map<string, Candidate>();
  for (const a of du.findAll((e) => e.name === "a" && !!e.attribs.href, doc.children)) {
    const url = abs(a.attribs.href!, base);
    if (!url || !/^https?:/.test(url)) continue;
    const host = new URL(url).hostname;
    if (host.endsWith("irs.gov")) continue;
    const name = text(a);
    if (!name || NOISE.test(`${name} ${url}`)) continue;
    const kind = classifyLink(name) ?? classifyLink(url) ?? (/new[-_]?hire/i.test(url) ? "new_hire" : undefined);
    if (!kind || out.has(url)) continue;
    out.set(url, { code, kind, name, url, found_on: base });
  }
  return [...out.values()];
};

/** DOL table: State | Name and address | Phone | Websites. */
export const parseDolLaborOffices = (html: string, base = DOL_STATE_LABOR_OFFICES): ReadonlyArray<Candidate> => {
  const doc = parseDocument(html);
  const out: Candidate[] = [];
  for (const tr of du.findAll((e) => e.name === "tr", doc.children)) {
    const cells = tr.children.filter((c): c is Element => isTag(c) && (c.name === "td" || c.name === "th"));
    const code = cells[0] && stateCode(text(cells[0]));
    if (!code) continue;
    const state = STATES.find(([k]) => k === code)![1];
    const links = cells.flatMap((c) => du.findAll((e) => e.name === "a" && !!e.attribs.href, c.children));
    for (const a of links) {
      const url = abs(a.attribs.href!, base);
      if (!url || !/^https?:/.test(url) || url.includes("mailto")) continue;
      // Named by state, not by the official the directory lists.
      out.push({ code, kind: "labor", name: `${state} labor office`, url, found_on: base });
    }
  }
  return out;
};

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

const KIND_SHAPE: Record<CandidateKind, { source_type: Source["source_type"]; domains: ReadonlyArray<string>; cadence: Source["cadence"] }> = {
  labor: { source_type: "agency_page", domains: ["wage_pay_notices", "notices_posters", "minors", "leave_benefits_notices", "separation", "safety"], cadence: "weekly" },
  new_hire: { source_type: "agency_page", domains: ["new_hire_reporting"], cadence: "monthly" },
  revenue: { source_type: "agency_page", domains: ["tax_payroll_enrollment"], cadence: "weekly" },
  regulations: { source_type: "regulation_code", domains: ["wage_pay_notices", "notices_posters", "background_screening", "minors", "safety", "record_retention"], cadence: "weekly" },
  legislature: { source_type: "statute_code", domains: ["wage_pay_notices", "background_screening", "minors", "leave_benefits_notices", "separation", "privacy_consent", "training"], cadence: "weekly" },
  unemployment: { source_type: "agency_page", domains: ["separation", "notices_posters"], cadence: "monthly" },
  civil_rights: { source_type: "agency_page", domains: ["background_screening", "notices_posters", "training", "handbooks_policies"], cadence: "monthly" },
};

const STATE_GOV_TERMS = {
  can_store: true,
  can_display_text: true,
  can_redistribute: false,
  notes: "State government content. Redistribution pending legal review; confirm terms on approval.",
} as const;

/** One key per page: scheme, a leading "www." and a trailing slash don't make a different source. */
export const norm = (u: string) => u.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "").toLowerCase();

export const proposeCandidates = (engine: EngineApi, candidates: ReadonlyArray<Candidate>) =>
  engine.db.tx(() => {
    const known = new Set(
      engine.sources
        .list()
        .flatMap((s) => (s.access.method === "http" || s.access.method === "manual" ? [s.access.url ?? ""] : []))
        .concat(engine.proposals.list({ kind: "source" }).map((p) => ((p.payload as Source).access as { url?: string }).url ?? ""))
        .map(norm),
    );
    let created = 0;
    for (const c of candidates) {
      const authority_id = `auth_us_${c.code.toLowerCase()}`;
      if (!engine.authorities.get(authority_id) || known.has(norm(c.url))) continue;
      known.add(norm(c.url));
      const shape = KIND_SHAPE[c.kind];
      const source: Source = {
        source_id: newId("src"),
        authority_id,
        name: c.name,
        source_type: shape.source_type,
        access: { method: "http", url: c.url.replace(/^http:/, "https:") },
        format: /\.pdf($|\?)/i.test(c.url) ? "pdf" : "html",
        language: "en",
        cadence: shape.cadence,
        owner: "compliance-research",
        license_terms: STATE_GOV_TERMS,
        domains: [...shape.domains],
        status: "proposed",
        health: "unknown",
        consecutive_failures: 0,
        proposal: { proposed_by: PROPOSER, reason: `Listed as ${c.kind.replace("_", " ")} on an official federal directory.`, found_on: c.found_on },
      };
      engine.proposals.put({
        proposal_id: newId("prop"),
        kind: "source",
        payload: source,
        proposed_by: PROPOSER,
        reason: `${c.kind.replace("_", " ")} for ${STATES.find(([k]) => k === c.code)?.[1]}, listed on ${c.found_on}`,
        status: "open",
        created_at: engine.now(),
      });
      created++;
    }
    return created;
  });

/** The two federal directories, watched like any source so a change to them shows up. */
export const DIRECTORY_SOURCES: ReadonlyArray<Source> = [
  {
    source_id: "src_us_irs_state_websites",
    authority_id: "auth_us",
    name: "IRS: State government websites (directory)",
    source_type: "agency_page",
    access: { method: "http", url: IRS_STATE_INDEX },
    format: "html",
    language: "en",
    cadence: "monthly",
    owner: "compliance-research",
    license_terms: { can_store: true, can_display_text: true, can_redistribute: true, attribution: "U.S. Government work (public domain)" },
    domains: [],
    status: "active",
    health: "unknown",
    consecutive_failures: 0,
    notes: "Directory of state agencies; seeds state registries.",
  },
  {
    source_id: "src_us_dol_state_labor_offices",
    authority_id: "auth_us",
    name: "DOL Wage and Hour: State labor offices (directory)",
    source_type: "agency_page",
    access: { method: "http", url: DOL_STATE_LABOR_OFFICES },
    format: "html",
    language: "en",
    cadence: "monthly",
    owner: "compliance-research",
    license_terms: { can_store: true, can_display_text: true, can_redistribute: true, attribution: "U.S. Government work (public domain)" },
    domains: [],
    status: "active",
    health: "unknown",
    consecutive_failures: 0,
    notes: "Directory of state labor offices; seeds state registries.",
  },
];

export interface SeedReport {
  readonly states: number;
  readonly candidates: number;
  readonly proposed: number;
  readonly failed: ReadonlyArray<{ url: string; error: string }>;
  readonly byState: Readonly<Record<string, Partial<Record<CandidateKind, number>>>>;
}

/** Fetch the directories (politely, through the Fetcher) and propose every state's sources. */
export const seedStateSources = (opts: { states?: ReadonlyArray<string> } = {}) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const fetcher = yield* Fetcher;
    const wanted = new Set((opts.states ?? STATES.map(([c]) => c)).map((s) => s.toUpperCase()));
    const failed: Array<{ url: string; error: string }> = [];
    const get = (url: string) =>
      fetcher.fetch({ url }).pipe(
        Effect.map((r) => Buffer.from(r.body).toString("utf8")),
        Effect.catchAll((e) => {
          failed.push({ url, error: `${e.reason}: ${e.message}` });
          return Effect.succeed(undefined);
        }),
      );
    const candidates: Candidate[] = [];
    const dol = yield* get(DOL_STATE_LABOR_OFFICES);
    if (dol) candidates.push(...parseDolLaborOffices(dol).filter((c) => wanted.has(c.code)));
    const index = yield* get(IRS_STATE_INDEX);
    const pages = index ? parseIrsIndex(index).filter((p) => wanted.has(p.code)) : [];
    for (const p of pages) {
      const html = yield* get(p.url);
      if (html) candidates.push(...parseIrsStatePage(html, p.code, p.url));
    }
    const proposed = proposeCandidates(engine, candidates);
    const byState: Record<string, Partial<Record<CandidateKind, number>>> = {};
    for (const c of candidates) {
      byState[c.code] ??= {};
      byState[c.code]![c.kind] = (byState[c.code]![c.kind] ?? 0) + 1;
    }
    engine.ledger.append({
      actor: { kind: "service", id: PROPOSER },
      action: "sources.seeded_from_directories",
      object_type: "authority",
      object_id: "auth_us",
      after: { states: Object.keys(byState).length, candidates: candidates.length, proposed, failed: failed.length },
    });
    return { states: Object.keys(byState).length, candidates: candidates.length, proposed, failed, byState } satisfies SeedReport;
  });

/** Approve every open proposal from one proposer, optionally for some states, under a person's name. */
export const approveProposals = (engine: EngineApi, opts: { by: string; proposed_by?: string; states?: ReadonlyArray<string>; kinds?: ReadonlyArray<CandidateKind> }) =>
  engine.db.tx(() => {
    const states = opts.states?.map((s) => `auth_us_${s.toLowerCase()}`);
    let n = 0;
    for (const p of engine.proposals.list({ kind: "source", status: "open" })) {
      const s = p.payload as Source;
      if (opts.proposed_by && p.proposed_by !== opts.proposed_by) continue;
      if (states && !states.includes(s.authority_id)) continue;
      if (opts.kinds && !opts.kinds.some((k) => p.reason.startsWith(k.replace("_", " ")))) continue;
      engine.proposals.put({ ...p, status: "accepted", decided_by: opts.by });
      engine.sources.put({ ...s, status: "active" });
      engine.ledger.append({ actor: { kind: "person", id: opts.by }, action: "source.approved", object_type: "source", object_id: s.source_id, after: { name: s.name, url: (s.access as { url?: string }).url }, reason: p.reason });
      n++;
    }
    return n;
  });
