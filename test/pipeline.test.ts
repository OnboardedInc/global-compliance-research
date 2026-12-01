// End-to-end: source -> snapshot -> dual extraction -> citation checks ->
// review -> Attested -> change on a cited span -> under review -> decay.
// The model is a scripted test double; nothing here calls a real model.

import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { computeCoverage } from "../src/coverage/coverage.ts";
import type { Source } from "../src/domain/Source.ts";
import { extractCoverage } from "../src/extract/Extractor.ts";
import { type ModelRequest, ScriptedModel } from "../src/extract/ModelClient.ts";
import type { RawDraft, RawExtraction } from "../src/extract/prompts.ts";
import { registerSources } from "../src/ingest/discovery.ts";
import { FetcherMock } from "../src/ingest/Fetcher.ts";
import { watchSource, flagCitedRequirements } from "../src/ingest/Watcher.ts";
import { Engine, type EngineApi, makeEngine } from "../src/store/Engine.ts";
import { runDecay } from "../src/verify/decay.ts";
import { submitReview, verificationBlockers, visibleDecisions } from "../src/verify/workflow.ts";

const URL = "https://www.govinfo.gov/link/cfr/8/274a?link-type=xml&sectionnum=2&year=mostrecent";
const xml = (days: string) => `<?xml version="1.0"?><CFRGRANULE><FDSYS><DATE>2025-01-01</DATE></FDSYS>
<SECTION><SECTNO>§ 274a.2</SECTNO><SUBJECT>Verification of identity and employment authorization.</SUBJECT>
<P>(a) <I>General.</I> This section establishes requirements for persons or entities when hiring individuals for employment in the United States.</P>
<P>(b) <I>Employment verification requirements</I>—(1) <I>Examination of documents.</I> (i) A person or entity that hires an individual must ensure that the individual properly:</P>
<P>(A) Completes section 1—“Employee Information and Verification”—on the Form I-9 at the time of hire.</P>
<P>(ii) An employer must within ${days} business days of the hire:</P>
<P>(A) Physically examine the documentation presented by the individual.</P>
<P>(B) Complete section 2—“Employer Review and Verification”—on the Form I-9 within ${days} business days of the hire.</P>
</SECTION></CFRGRANULE>`;

const source: Source = {
  source_id: "src_us_cfr_8_274a_2",
  authority_id: "auth_us",
  name: "8 CFR 274a.2",
  source_type: "regulation_code",
  access: { method: "http", url: URL },
  format: "xml",
  language: "en",
  cadence: "weekly",
  owner: "test",
  license_terms: { can_store: true, can_display_text: true, can_redistribute: true, attribution: "U.S. Government work" },
  domains: ["work_authorization"],
  status: "active",
  health: "unknown",
  consecutive_failures: 0,
};

const section2 = (overrides: Partial<RawDraft> = {}): RawDraft => ({
  key: "us.fed.work-authorization.i9-section-2.joiner",
  change_action: "new",
  kind: "obligation",
  obligation_domain: "work_authorization",
  title: "Complete Form I-9 Section 2",
  summary: "Examine the worker's documents and complete Section 2 of Form I-9 within three business days of hire.",
  action_type: "complete_form",
  action_spec_json: JSON.stringify({ form_ref: "uscis.i-9", sections: [{ section: "Section 2", completed_by: "employer" }] }),
  lifecycle_stage: ["joiner"],
  phase: "initial_period",
  trigger_event: "work.started",
  trigger_changed_facts: [],
  applicability_json: JSON.stringify({ and: [{ eq: ["worksite.country", "US"] }, { eq: ["worker.classification", "employee"] }] }),
  location_basis: ["worksite"],
  attaches_to: "placement",
  responsible_party: ["employer"],
  timing: { anchor: "work.started", offset: 3, unit: "business_days", bound: "within" },
  recurrence_json: null,
  evidence: null,
  forms: [],
  penalty: null,
  effective_from: "1987-06-01",
  effective_to: null,
  citations: [
    { field: "kind", source_id: source.source_id, node_path: "274a.2/b/1/ii", quote: "An employer must within three business days of the hire", locator: "8 CFR 274a.2(b)(1)(ii)" },
    { field: "action_spec", source_id: source.source_id, node_path: "274a.2/b/1/ii/B", quote: "Complete section 2", locator: "8 CFR 274a.2(b)(1)(ii)(B)" },
    { field: "timing", source_id: source.source_id, node_path: "274a.2/b/1/ii/B", quote: "within three business days of the hire", locator: "8 CFR 274a.2(b)(1)(ii)(B)" },
    { field: "responsible_party", source_id: source.source_id, node_path: "274a.2/b/1/ii", quote: "An employer must", locator: "8 CFR 274a.2(b)(1)(ii)" },
    { field: "applicability", source_id: source.source_id, node_path: "274a.2/a", quote: "hiring individuals for employment in the United States", locator: "8 CFR 274a.2(a)" },
    { field: "trigger", source_id: source.source_id, node_path: "274a.2/b/1/ii", quote: "of the hire", locator: "8 CFR 274a.2(b)(1)(ii)" },
    { field: "lifecycle_stage", source_id: source.source_id, node_path: "274a.2/b/1/ii", quote: "of the hire", locator: "8 CFR 274a.2(b)(1)(ii)" },
    { field: "phase", source_id: source.source_id, node_path: "274a.2/b/1/ii", quote: "within three business days of the hire", locator: "8 CFR 274a.2(b)(1)(ii)" },
    { field: "location_basis", source_id: source.source_id, node_path: "274a.2/a", quote: "in the United States", locator: "8 CFR 274a.2(a)" },
    // A hallucinated quote: must be discarded by the citation check.
    { field: "effective_from", source_id: source.source_id, node_path: "274a.2/a", quote: "effective June 1, 1987", locator: "8 CFR 274a.2" },
  ],
  interpretation_notes: [{ field: "effective_from", note: "The snapshot does not state an effective date; 1987-06-01 is from IRCA implementation history.", basis: "Not in source text" }],
  risk_rubric: { penalty_severity: 4, enforcement: "high", blocks_start: false, litigation_exposure: "medium", rationale: "Civil penalties per form" },
  relations: [],
  field_confidence: [{ field: "effective_from", confidence: 0.4 }],
  open_questions: ["Confirm effective date"],
  ...overrides,
});

const answer = (drafts: RawDraft[]): RawExtraction => ({ requirements: drafts, proposed_facts: [], agencies_named: [], notes: "" });

const layer = (engine: EngineApi, days: string, script: (req: ModelRequest, call: number) => unknown) =>
  Layer.mergeAll(Layer.succeed(Engine, engine), FetcherMock({ [URL]: { body: xml(days), contentType: "application/xml" } }), ScriptedModel(script));

const reviewers = (engine: EngineApi) => {
  const base = { languages: ["en"], domains: ["*"], organization: "onboarded" as const, max_open_reviews: 50, active: true, bar_jurisdictions: [] as string[] };
  engine.reviewers.put({ ...base, reviewer_id: "rvr_ana", name: "Ana", jurisdictions: ["auth_us"], is_attorney: false });
  engine.reviewers.put({ ...base, reviewer_id: "rvr_ben", name: "Ben", jurisdictions: ["auth_us"], is_attorney: false });
  engine.reviewers.put({ ...base, reviewer_id: "rvr_cal", name: "Cal (attorney)", jurisdictions: ["auth_us"], is_attorney: true, bar_jurisdictions: ["auth_us_ca"] });
  engine.reviewers.put({ ...base, reviewer_id: "rvr_dee", name: "Dee (attorney)", jurisdictions: ["*"], is_attorney: true, bar_jurisdictions: ["auth_us"] });
};

describe("research engine pipeline", () => {
  it("drafts, checks, reviews, attests, and reacts to a source change", async () => {
    let t = Date.parse("2026-03-01T12:00:00Z");
    const engine = makeEngine(undefined, { now: () => new Date((t += 1000)).toISOString() });
    registerSources(engine, [source]);
    reviewers(engine);

    // Stage 1-2: capture.
    const run = <A, E>(eff: Effect.Effect<A, E, any>, days = "three", script: (r: ModelRequest, c: number) => unknown = () => answer([])) =>
      Effect.runPromise(eff.pipe(Effect.provide(layer(engine, days, script))) as Effect.Effect<A, E, never>);
    const cap = await run(watchSource(source.source_id));
    expect(cap.outcome).toBe("new_snapshot");

    // Stage 3: two runs that mostly agree; run B words the title differently and misses the bad citation.
    const { job } = await run(extractCoverage("auth_us", ["work_authorization"]), "three", (req) =>
      req.config.label === "A"
        ? answer([section2()])
        : answer([section2({ title: "Form I-9 Section 2 completion", citations: section2().citations.slice(0, 9), phase: "day_one" })]),
    );
    expect(job.status).toBe("completed");
    expect(job.drafts).toHaveLength(1);
    const { requirement_id, version } = job.drafts[0]!;
    const draft = engine.requirements.get(requirement_id, version);
    // The invented quote was discarded; its field is covered by an (unsigned) interpretation note.
    expect(draft.version.extraction?.citation_check?.failed.map((f) => f.field)).toEqual(["effective_from"]);
    expect(draft.version.extraction?.reconciliation?.disagreed_fields).toContain("phase");
    expect(draft.version.content.risk_tier).toBe(4);
    // Run B led (fewer failed citations), every claim it makes is cited or noted, so it is Researched.
    expect(draft.version.extraction?.citation_check?.failed[0]?.reason).toMatch(/other run/);
    expect(draft.state).toMatchObject({ status: "pending_review", trust_tier: "researched" });

    // Stage 4: tier 4 needs a reviewer plus an attorney barred in the authority.
    const review = engine.reviews.list({ requirement_id })[0]!;
    expect(review.assignments.map((a) => `${a.role}:${a.reviewer_id}`)).toEqual(["primary:rvr_ana", "attorney:rvr_dee"]);
    const scenarios = engine.scenarios.list({ requirement_id, version });
    expect(scenarios.map((s) => s.kind)).toEqual(expect.arrayContaining(["applies", "not_applies", "conditional"]));

    const allFields = ["kind", "obligation_domain", "title", "summary", "action_type", "action_spec", "lifecycle_stage", "phase", "trigger", "applicability", "location_basis", "attaches_to", "responsible_party", "timing", "risk_tier", "effective_from"];
    const accept = (except: string[] = []) => allFields.filter((f) => !except.includes(f)).map((field) => ({ field, decision: "accept" as const }));

    expect(() => submitReview(engine, review.review_id, { reviewer_id: "rvr_ana", verdict: "approve", decisions: [{ field: "title", decision: "accept" }] })).toThrow(/Decide every populated field/);
    expect(() =>
      submitReview(engine, review.review_id, { reviewer_id: "rvr_ana", verdict: "approve", decisions: [...accept(["phase"]), { field: "phase", decision: "edit", edited_value: "initial_period" }] }),
    ).toThrow(/reason code/);

    const r1 = submitReview(engine, review.review_id, {
      reviewer_id: "rvr_ana",
      verdict: "approve",
      decisions: accept(),
      sign_notes: ["effective_from"],
      confirm_scenarios: scenarios.map((s) => s.scenario_id),
    });
    expect(r1.outcome).toBe("waiting_for_others");
    // Independent review: the attorney cannot see Ana's decisions before submitting.
    expect(visibleDecisions(engine, review.review_id, "rvr_dee")).toHaveLength(0);
    const r2 = submitReview(engine, review.review_id, { reviewer_id: "rvr_dee", verdict: "approve", decisions: accept() });
    expect(r2.outcome).toBe("attested");
    const latest = engine.requirements.latest(requirement_id)!;
    expect(latest.state).toMatchObject({ status: "active", trust_tier: "attested" });
    expect(latest.version.content.interpretation_notes[0]?.signed_by).toBeDefined();
    expect(verificationBlockers(engine, requirement_id, latest.version.version, latest.version.content)).toEqual([]);
    expect(engine.requirements.asOf(requirement_id, "2026-03-01")?.version.version).toBe(latest.version.version);

    const coverage = computeCoverage(engine, ["auth_us"]).find((u) => u.domain === "work_authorization" && u.stage === "joiner");
    expect(coverage?.state).toBe("verified");

    // The regulation changes the deadline: the cited clause changes, so the attested version goes under review.
    const changed = await run(watchSource(source.source_id, { force: true }), "five");
    expect(changed.outcome).toBe("new_snapshot");
    if (changed.outcome !== "new_snapshot") return;
    const change = changed.changes[0]!;
    expect(change.cited_by.length).toBeGreaterThan(0);
    expect(flagCitedRequirements(engine, change)).toBe(1);
    expect(engine.requirements.latest(requirement_id)!.state.status).toBe("under_review");
    expect(computeCoverage(engine, ["auth_us"]).find((u) => u.domain === "work_authorization" && u.stage === "joiner")?.degradation.join()).toMatch(/under review/);

    // Decay: a year later the verification is overdue and a re-verification is queued.
    const report = runDecay(engine, "2027-12-01");
    expect(report.overdue).toHaveLength(1);
    expect(engine.reviews.list({ requirement_id, kind: "reverification" })).toHaveLength(1);
    expect(engine.ledger.verify().ok).toBe(true);
  });

  it("keeps a draft at Draft when citations fail, and never verifies it without signed notes", async () => {
    const engine = makeEngine(undefined);
    registerSources(engine, [source]);
    reviewers(engine);
    const run = <A, E>(eff: Effect.Effect<A, E, any>, script: (r: ModelRequest, c: number) => unknown) =>
      Effect.runPromise(eff.pipe(Effect.provide(layer(engine, "three", script))) as Effect.Effect<A, E, never>);
    await run(watchSource(source.source_id), () => answer([]));
    const bad = section2({
      key: "us.fed.work-authorization.made-up.joiner",
      risk_rubric: { penalty_severity: 1, enforcement: "low", blocks_start: false, litigation_exposure: "low", rationale: "" },
      citations: [{ field: "timing", source_id: source.source_id, node_path: "274a.2/z", quote: "within ninety days", locator: "?" }],
      interpretation_notes: [],
    });
    const { job } = await run(extractCoverage("auth_us", ["work_authorization"]), () => answer([bad]));
    const v = engine.requirements.get(job.drafts[0]!.requirement_id, job.drafts[0]!.version);
    expect(v.state.trust_tier).toBe("draft");
    expect(v.state.flags).toContain("citation_failed:timing");
    expect(verificationBlockers(engine, v.version.requirement_id, v.version.version, v.version.content).some((b) => b.includes("no verified citation"))).toBe(true);
  });
});

describe("output field names", () => {
  it("maps the output schema's field names back to record fields", async () => {
    const { canonicalField } = await import("../src/extract/draft.ts");
    expect(canonicalField("trigger_event")).toBe("trigger");
    expect(canonicalField("applicability_json")).toBe("applicability");
    expect(canonicalField("timing.offset")).toBe("timing");
    expect(canonicalField("content.phase")).toBe("phase");
  });
});

describe("recurrence", () => {
  it("accepts iCalendar repeat rules", async () => {
    const { normalizeRecurrence } = await import("../src/extract/draft.ts");
    expect(normalizeRecurrence("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=1")).toEqual({ rule: "annual", month: 2, day: 1 });
    expect(normalizeRecurrence({ rule: "FREQ=YEARLY" })).toEqual({ rule: "every", every: { value: 1, unit: "years" } });
    expect(normalizeRecurrence({ rule: "on_expiry" })).toEqual({ rule: "on_expiry" });
  });
});
