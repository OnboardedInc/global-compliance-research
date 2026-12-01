// Builds a DEMO dataset in ./.demo-data and starts the Review Workbench on it.
//
// The drafts come from a scripted stand-in for the model, written over the
// real captured text of 8 CFR 274a.2 and 29 CFR 1903.2 (replayed from
// fixtures). They exist to show the review flow, are labelled DEMO, and are
// not reviewed legal content.
//
//   pnpm tsx scripts/demo-workbench.ts [--port 4311]

import { rmSync } from "node:fs";

import { Effect, Layer } from "effect";

import { extractCoverage } from "../src/extract/Extractor.ts";
import { ScriptedModel } from "../src/extract/ModelClient.ts";
import type { RawDraft } from "../src/extract/prompts.ts";
import { registerSources } from "../src/ingest/discovery.ts";
import { FetcherLive } from "../src/ingest/Fetcher.ts";
import { watchSource } from "../src/ingest/Watcher.ts";
import { PILOT_SOURCES } from "../src/pilot/sources.ts";
import { handleApi } from "../src/server/workbench.ts";
import { triageOpenChanges } from "../src/extract/research.ts";
import { proposeDiscoveredSources } from "../src/ingest/discovery.ts";
import { writeFileSync } from "node:fs";
import { Engine, makeEngine } from "../src/store/Engine.ts";

const DIR = process.argv[2] + "/data";
rmSync(DIR, { recursive: true, force: true });
const engine = makeEngine(DIR);
registerSources(engine, PILOT_SOURCES);
const base = { languages: ["en"], domains: ["*"], organization: "onboarded" as const, max_open_reviews: 25, active: true };
engine.reviewers.put({ ...base, reviewer_id: "rvr_demo_analyst", name: "Demo analyst", jurisdictions: ["auth_us"], is_attorney: false, bar_jurisdictions: [] });
engine.reviewers.put({ ...base, reviewer_id: "rvr_demo_second", name: "Demo second reviewer", jurisdictions: ["auth_us"], is_attorney: false, bar_jurisdictions: [] });
engine.reviewers.put({ ...base, reviewer_id: "rvr_demo_attorney", name: "Demo attorney", jurisdictions: ["*"], is_attorney: true, bar_jurisdictions: ["auth_us"] });
engine.reviewers.put({ ...base, reviewer_id: "rvr_demo_ca", name: "Demo CA analyst", jurisdictions: ["auth_us_ca"], is_attorney: false, bar_jurisdictions: [] });

const S = "src_us_cfr_8_274a_2";
const cite = (field: string, node_path: string, quote: string, locator: string) => ({ field, source_id: S, node_path, quote, locator });
const draft = (o: Partial<RawDraft>): RawDraft => ({
  key: "us.fed.work-authorization.demo.joiner", change_action: "new", kind: "obligation", obligation_domain: "work_authorization",
  title: "", summary: "", action_type: "complete_form", action_spec_json: "{}", lifecycle_stage: ["joiner"], phase: "initial_period",
  trigger_event: "work.started", trigger_changed_facts: [], applicability_json: JSON.stringify({ and: [{ eq: ["worksite.country", "US"] }, { eq: ["worker.classification", "employee"] }] }),
  location_basis: ["worksite"], attaches_to: "placement", responsible_party: ["employer"], timing: null, recurrence_json: null, evidence: null, forms: [], penalty: null,
  effective_from: "2023-08-01", effective_to: null, citations: [], interpretation_notes: [], relations: [], field_confidence: [], open_questions: [],
  risk_rubric: { penalty_severity: 4, enforcement: "high", blocks_start: false, litigation_exposure: "medium", rationale: "DEMO" }, ...o,
});
const section2 = draft({
  key: "us.fed.work-authorization.i9-section-2.joiner",
  title: "[DEMO] Complete Form I-9 Section 2 within three business days",
  summary: "DEMO draft. The employer examines the worker's documents and completes Section 2 of Form I-9 within three business days of the hire.",
  action_spec_json: JSON.stringify({ form_ref: "uscis.i-9", sections: [{ section: "Section 2", completed_by: "employer" }] }),
  timing: { anchor: "work.started", offset: 3, unit: "business_days", bound: "within" },
  citations: [
    cite("kind", "274a.2/b/1/ii", "must within three business days of the hire", "8 CFR 274a.2(b)(1)(ii)"),
    cite("action_spec", "274a.2/b/1/ii/B", "Complete section 2", "8 CFR 274a.2(b)(1)(ii)(B)"),
    cite("timing", "274a.2/b/1/ii/B", "within three business days of the hire", "8 CFR 274a.2(b)(1)(ii)(B)"),
    cite("responsible_party", "274a.2/b/1/ii", "an employer, his or her agent, or anyone acting directly or indirectly in the interest thereof", "8 CFR 274a.2(b)(1)(ii)"),
    cite("trigger", "274a.2/b/1/ii", "of the hire", "8 CFR 274a.2(b)(1)(ii)"),
    cite("lifecycle_stage", "274a.2/b/1/ii", "of the hire", "8 CFR 274a.2(b)(1)(ii)"),
    cite("phase", "274a.2/b/1/ii", "within three business days of the hire", "8 CFR 274a.2(b)(1)(ii)"),
    cite("applicability", "274a.2/a", "continuing to employ individuals in the United States", "8 CFR 274a.2(a)"),
    cite("location_basis", "274a.2/a", "in the United States", "8 CFR 274a.2(a)"),
    cite("effective_from", "274a.2/a", "effective August 1, 2023", "invented for the demo"),
  ],
  interpretation_notes: [{ field: "effective_from", note: "DEMO: date taken from the current Form I-9 edition, not from this section's text.", basis: "Form I-9 edition 08/01/23" }],
  open_questions: ["Does 'hire' here mean the first day of work for staffing placements?"],
});
const retention = draft({
  key: "us.fed.record-retention.i9-retention.leaver",
  obligation_domain: "record_retention",
  action_type: "retain_record",
  lifecycle_stage: ["joiner", "leaver"],
  phase: "post_separation",
  trigger_event: "separation.effective",
  title: "[DEMO] Retain Form I-9 for 3 years after hire or 1 year after termination",
  summary: "DEMO draft. Keep each Form I-9 for three years after the hire or one year after employment ends, whichever is later.",
  action_spec_json: JSON.stringify({ what: "Form I-9 and attachments", period: "later of 3 years after hire or 1 year after termination", anchor: "separation.effective" }),
  citations: [
    cite("action_spec", "274a.2/b/2/i/A", "three years after the date of the hire or one year after the date the individual's employment is terminated, whichever is later", "8 CFR 274a.2(b)(2)(i)(A)"),
    cite("kind", "274a.2/b/2/i/A", "In the case of an employer", "8 CFR 274a.2(b)(2)(i)(A)"),
  ],
  risk_rubric: { penalty_severity: 2, enforcement: "medium", blocks_start: false, litigation_exposure: "low", rationale: "DEMO" },
});

const run = <A, E>(eff: Effect.Effect<A, E, any>, drafts: (label: string) => RawDraft[]) =>
  Effect.runPromise(
    eff.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(Engine, engine),
          FetcherLive("replay", "fixtures/http"),
          ScriptedModel((req) => ({ requirements: drafts(req.config.label), proposed_facts: [{ fact_key: "placement.is_rehire_within_3_years", family: "placement", type: "boolean", description: "DEMO proposed fact", allowed_values: [], rationale: "274a.2(c) rehire rules" }], agencies_named: [], notes: "" })),
        ),
      ),
    ) as Effect.Effect<A, E, never>,
  );

for (const s of engine.sources.list()) await run(watchSource(s.source_id), () => []);
await run(extractCoverage("auth_us", ["work_authorization", "record_retention"], { source_ids: [S] }), (label) =>
  label === "A" ? [section2, retention] : [{ ...section2, phase: "day_one", citations: section2.citations.slice(0, 9) }, retention],
);
// California: a poster requirement drafted from the real DIR postings table.
const ca = engine.latestSnapshot("src_ca_dir_postings");
const caDoc = ca && engine.normalized(ca.normalized_hash);
const psl = caDoc?.nodes.find((n) => n.text.startsWith("Paid sick leave"));
if (psl) {
  const q = psl.text.split("|")[1]?.trim().split(".")[0] ?? psl.text.slice(0, 60);
  const caDraft = draft({
    key: "us.ca.notices-posters.paid-sick-leave-poster.joiner",
    obligation_domain: "notices_posters",
    action_type: "display_poster",
    title: "[DEMO] Display the California paid sick leave poster",
    summary: "DEMO draft. Post the Labor Commissioner's paid sick leave notice where employees can read it.",
    action_spec_json: JSON.stringify({ poster_ref: "dlse.paid-sick-leave", physical_display: true, electronic_allowed: false }),
    applicability_json: JSON.stringify({ within_authority: ["worksite.authorities", "auth_us_ca"] }),
    attaches_to: "worksite",
    phase: "ongoing",
    trigger_event: "placement.created",
    effective_from: "2015-07-01",
    citations: [{ field: "action_spec", source_id: "src_ca_dir_postings", node_path: psl.path, quote: "Paid sick leave", locator: "CA DIR Workplace Postings" }, { field: "kind", source_id: "src_ca_dir_postings", node_path: psl.path, quote: q, locator: "CA DIR Workplace Postings" }],
    interpretation_notes: [{ field: "effective_from", note: "DEMO: date from the paid sick leave law's start, not from this page.", basis: "Not in source text" }],
    risk_rubric: { penalty_severity: 1, enforcement: "low", blocks_start: false, litigation_exposure: "low", rationale: "DEMO" },
  });
  await run(extractCoverage("auth_us_ca", ["notices_posters"], { source_ids: ["src_ca_dir_postings"] }), () => [caDraft]);
}
await Effect.runPromise(triageOpenChanges().pipe(Effect.provide(Layer.merge(Layer.succeed(Engine, engine), ScriptedModel(() => ({}))))));
proposeDiscoveredSources(engine, 25);
engine.ledger.sealDay(engine.now().slice(0, 10));

// Snapshot every API response the workbench reads.
const out: Record<string, unknown> = {};
const get = async (path: string) => {
  out[path] = await handleApi(engine, "GET", new URL(`http://x/api/${path}`), async () => ({}));
};
await get("reviewers");
await get("queue");
await get("queue?all=1");
for (const r of engine.reviewers.list()) await get(`queue?reviewer=${r.reviewer_id}`);
for (const t of engine.reviews.list()) for (const r of engine.reviewers.list()) await get(`review/${t.review_id}?viewer=${r.reviewer_id}`);
for (const s of ["open", "in_extraction", "resolved", "dismissed"]) await get(`changes?status=${s}`);
for (const p of ["coverage", "sources", "proposals", "ledger"]) await get(p);
writeFileSync(process.argv[2] + "/data.json", JSON.stringify(out));
console.log(Object.keys(out).length, "responses;", engine.reviews.list().length, "reviews;", engine.sources.list().length, "sources;", engine.changes.list().length, "changes");
