import { describe, expect, it } from "vitest";

import { sha256 } from "../domain/ids.ts";
import type { RequirementContent } from "../domain/Requirement.ts";
import { maskPersonalData } from "../extract/Extractor.ts";
import { triageChange } from "../extract/research.ts";
import { registerSources } from "../ingest/discovery.ts";
import { normalizeText } from "../ingest/normalize/index.ts";
import { storeSnapshot } from "../ingest/Watcher.ts";
import { SYSTEM } from "../store/AuditLedger.ts";
import { type EngineApi, makeEngine } from "../store/Engine.ts";
import { i9Section2 } from "../../test/samples.ts";
import { escalate, answerEscalation, queueReview, submitReview } from "./workflow.ts";

const TEXT = "Employers with five or more employees must give each new employee the written wage notice at the time of hire.";

const setup = (risk: 1 | 2 | 3 | 4) => {
  const engine = makeEngine(undefined);
  registerSources(engine, [
    { source_id: "src_t", authority_id: "auth_us_ca", name: "t", source_type: "agency_page", access: { method: "manual", instructions: "x" }, format: "text", language: "en", cadence: "weekly", owner: "t", license_terms: { can_store: true, can_display_text: true, can_redistribute: false }, domains: ["wage_pay_notices"], status: "active", health: "manual", consecutive_failures: 0 },
  ]);
  const out = storeSnapshot(engine, engine.sources.get("src_t")!, Buffer.from(TEXT), normalizeText(TEXT), { origin: "manual_upload" });
  if (out.outcome !== "new_snapshot") throw new Error("no snapshot");
  const cite = (field: string, quote: string) => {
    const start = TEXT.indexOf(quote);
    return { field, source_id: "src_t", snapshot_id: out.snapshot.snapshot_id, locator: "Lab. Code 2810.5", node_path: "b1", span: { start, end: start + quote.length }, quote, quote_hash: sha256(quote.toLowerCase()), language: "en" };
  };
  const content: RequirementContent = i9Section2({
    key: "us.ca.wage-pay-notices.wage-notice.joiner",
    authority_id: "auth_us_ca",
    obligation_domain: "wage_pay_notices",
    title: "Give the written wage notice at hire",
    summary: "Give each new employee the written wage notice at the time of hire.",
    action_type: "deliver_notice",
    action_spec: { content_ref: "dlse.2810.5", delivery_methods: ["paper"], acknowledgment_required: false },
    applicability: { and: [{ within_authority: ["worksite.authorities", "auth_us_ca"] }, { gte: ["employer.headcount_total", 5] }] },
    timing: { anchor: "work.started", offset: 0, unit: "calendar_days", bound: "on_or_before" },
    risk_tier: risk,
    relations: undefined,
    effective_from: "2012-01-01",
    citations: ["kind", "action_spec", "lifecycle_stage", "phase", "trigger", "applicability", "location_basis", "responsible_party", "timing"].map((f) =>
      cite(f, f === "applicability" ? "five or more employees" : f === "timing" ? "at the time of hire" : "must give each new employee the written wage notice"),
    ),
    interpretation_notes: [{ field: "effective_from", note: "Operative date from the statute history.", basis: "Stats. 2011, ch. 655" }],
  });
  const created = engine.requirements.create(content, { actor: SYSTEM, status: "pending_review", trust_tier: "researched" });
  const base = { languages: ["en"], domains: ["*"], organization: "onboarded" as const, max_open_reviews: 10, active: true, jurisdictions: ["auth_us_ca"], is_attorney: false, bar_jurisdictions: [] as string[] };
  engine.reviewers.put({ ...base, reviewer_id: "rvr_a", name: "A" });
  engine.reviewers.put({ ...base, reviewer_id: "rvr_b", name: "B" });
  engine.reviewers.put({ ...base, reviewer_id: "rvr_ny", name: "NY only", jurisdictions: ["auth_us_ny"] });
  const review = queueReview(engine, created.version.requirement_id, 1, "initial");
  return { engine, id: created.version.requirement_id, review, content };
};

const FIELDS = ["kind", "obligation_domain", "title", "summary", "action_type", "action_spec", "lifecycle_stage", "phase", "trigger", "applicability", "location_basis", "attaches_to", "responsible_party", "timing", "risk_tier", "effective_from"];
const acceptAll = (except: string[] = []) => FIELDS.filter((f) => !except.includes(f)).map((field) => ({ field, decision: "accept" as const }));
const confirmAll = (engine: EngineApi, id: string, v: number) => engine.scenarios.list({ requirement_id: id, version: v }).map((s) => s.scenario_id);

describe("verification workflow", () => {
  it("assigns only qualified reviewers and verifies a tier 2 record", () => {
    const { engine, id, review } = setup(2);
    expect(review.assignments.map((a) => a.reviewer_id)).toEqual(["rvr_a"]);
    const res = submitReview(engine, review.review_id, { reviewer_id: "rvr_a", verdict: "approve", decisions: acceptAll(), sign_notes: ["effective_from"], confirm_scenarios: confirmAll(engine, id, 1) });
    expect(res.outcome).toBe("verified");
    const latest = engine.requirements.latest(id)!;
    expect(latest.state.trust_tier).toBe("verified");
    // Tier 2 re-verifies every 12 months.
    const v = latest.state.verification!;
    expect(Number(v.expires_at.slice(0, 4)) * 12 + Number(v.expires_at.slice(5, 7)) - (Number(v.verified_at.slice(0, 4)) * 12 + Number(v.verified_at.slice(5, 7)))).toBe(12);
  });

  it("turns edits into a new version and labelled data", () => {
    const { engine, id, review } = setup(2);
    const res = submitReview(engine, review.review_id, {
      reviewer_id: "rvr_a",
      verdict: "approve",
      decisions: [...acceptAll(["title"]), { field: "title", decision: "edit", edited_value: "Give the Labor Code 2810.5 wage notice at hire", reason_code: "style" }],
      sign_notes: ["effective_from"],
      confirm_scenarios: confirmAll(engine, id, 1),
    });
    expect(res.new_version).toBe(2);
    expect(res.outcome).toBe("verified");
    expect(engine.requirements.get(id, 1).state.status).toBe("deprecated");
    expect(engine.labels.list()).toHaveLength(1);
    expect(engine.labels.list()[0]).toMatchObject({ field: "title", reason_code: "style", draft_version: 1, final_version: 2 });
  });

  it("escalates conflicting edits from independent reviewers", () => {
    const { engine, id, review } = setup(3);
    expect(review.assignments.map((a) => a.role)).toEqual(["primary", "independent"]);
    const edit = (v: string) => [...acceptAll(["phase"]), { field: "phase", decision: "edit" as const, edited_value: v, reason_code: "wrong_value" as const }];
    submitReview(engine, review.review_id, { reviewer_id: "rvr_a", verdict: "approve", decisions: edit("pre_start"), confirm_scenarios: confirmAll(engine, id, 1) });
    const res = submitReview(engine, review.review_id, { reviewer_id: "rvr_b", verdict: "approve", decisions: edit("day_one") });
    expect(res.outcome).toBe("conflict");
    expect(engine.reviews.get(review.review_id)?.status).toBe("escalated");
    const esc = engine.escalations.list({ review_id: review.review_id })[0]!;
    answerEscalation(engine, esc.escalation_id, "policy-lead", "Use pre_start: the notice is given before work starts.");
    expect(engine.reviews.get(review.review_id)?.status).toBe("in_review");
  });

  it("blocks verification while a note is unsigned", () => {
    const { engine, id, review } = setup(1);
    const res = submitReview(engine, review.review_id, { reviewer_id: "rvr_a", verdict: "approve", decisions: acceptAll(), confirm_scenarios: confirmAll(engine, id, 1) });
    expect(res.outcome).toBe("blocked");
    expect(res.blockers?.join()).toMatch(/not signed/);
    expect(engine.requirements.latest(id)!.state.trust_tier).toBe("researched");
  });

  it("records an escalation to the source authority", () => {
    const { engine, review } = setup(2);
    escalate(engine, review.review_id, "rvr_a", "source_authority", "Does 'at the time of hire' allow delivery on day one?");
    expect(engine.reviews.get(review.review_id)?.status).toBe("escalated");
  });
});

describe("tenant data and triage", () => {
  it("masks personal data before model calls", () => {
    const m = maskPersonalData("Contact Ms. Jane Roe at jane.roe@example.com or (415) 555-0100, SSN 123-45-6789, 12 Market Street.");
    expect(m.text).not.toMatch(/jane|555|6789|Market/i);
    expect(m.masked).toBe(5);
  });
  it("dismisses exposure standards and keeps lifecycle rules", () => {
    const base = { change_id: "chg_1", source_id: "s", authority_id: "auth_us", to_snapshot_id: "x", confidence: 0.9, classified_by: "t", cited_by: [], routed_to_extraction: true, routing_reason: "", detected_at: "", status: "open" as const };
    expect(triageChange({ ...base, classification: "proposed_rule", diffs: [{ path: "fr/1", change: "added", after: "Benzene: permissible exposure limit" }] })?.relevant).toBe(false);
    expect(triageChange({ ...base, classification: "proposed_rule", diffs: [{ path: "fr/2", change: "added", after: "Employee or Independent Contractor Status Under the Fair Labor Standards Act" }] })?.relevant).toBe(true);
  });
});
