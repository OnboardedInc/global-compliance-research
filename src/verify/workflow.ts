// Stage 4: verification (spec section 10).
//
// Trust is raised only by a named, qualified human with a recorded review.
// Review policy follows the risk tier: one reviewer for tiers 1-2, two
// independent reviewers for tier 3, a reviewer plus a licensed attorney for
// tier 4. Reviewers decide field by field; edits need a reason code and become
// a new version and labelled eval data. A version reaches Verified only when
// every claim is cited or covered by a signed interpretation note, its
// citations still hold against their snapshots, and its scenarios are
// confirmed.

import { canonicalJson, newId } from "../domain/ids.ts";
import { REVIEWABLE_FIELDS, type RequirementContent, type TrustTier } from "../domain/Requirement.ts";
import type { EditReason, FieldDecision, ReviewKind, ReviewPolicy, ReviewRole, ReviewTask, Reviewer, Scenario } from "../domain/Review.ts";
import { decodeAndValidate } from "../domain/validate.ts";
import { citationHolds, uncitedFields } from "../extract/draft.ts";
import { addDays, addMonths } from "../registry/calendars.ts";
import { ancestors } from "../registry/authorities.ts";
import type { Actor } from "../store/AuditLedger.ts";
import type { EngineApi } from "../store/Engine.ts";
import { generateScenarios, scenarioPasses } from "./scenarios.ts";

export class ReviewError extends Error {}

const TENANT_LAYERS = new Set(["tenant_cba", "tenant_client", "tenant_employer"]);
const person = (id: string): Actor => ({ kind: "person", id });
const today = (engine: EngineApi) => engine.now().slice(0, 10);

// ---------------------------------------------------------------------------
// Qualification and assignment (GCL-VER-01)
// ---------------------------------------------------------------------------

const coversAuthority = (engine: EngineApi, list: ReadonlyArray<string>, authority_id: string) => {
  if (list.includes("*") || list.includes(authority_id)) return true;
  const byId = new Map(engine.authorities.list().map((a) => [a.authority_id, a]));
  return ancestors(authority_id, byId).some((a) => list.includes(a));
};

export const isQualified = (engine: EngineApi, r: Reviewer, content: RequirementContent, role: ReviewRole): boolean => {
  if (!r.active) return false;
  if (TENANT_LAYERS.has(content.layer)) {
    // Tenant reviewers verify their own private requirements; Onboarded reviewers only when the tenant requests it.
    if (r.organization === "tenant" && r.tenant_id !== content.owner_tenant_id) return false;
  } else if (r.organization === "tenant") return false;
  if (!coversAuthority(engine, r.jurisdictions, content.authority_id)) return false;
  if (!r.domains.includes("*") && !r.domains.includes(content.obligation_domain)) return false;
  const languages = new Set(content.citations.map((c) => c.language));
  if ([...languages].some((l) => !r.languages.includes(l))) return false;
  if (role === "attorney") return r.is_attorney && coversAuthority(engine, r.bar_jurisdictions, content.authority_id);
  return true;
};

const openLoad = (engine: EngineApi, reviewer_id: string) =>
  engine.reviews
    .list()
    .filter((t) => !["completed", "rejected", "superseded"].includes(t.status))
    .filter((t) => t.assignments.some((a) => a.reviewer_id === reviewer_id && a.status === "assigned")).length;

const rolesFor = (policy: ReviewPolicy, tenant: boolean): ReadonlyArray<ReviewRole> => {
  if (tenant) return ["primary"];
  const roles: ReviewRole[] = ["primary"];
  for (let i = 1; i < policy.reviewers_required; i++) roles.push("independent");
  if (policy.attorney_required) roles.push("attorney");
  return roles;
};

const pickReviewers = (engine: EngineApi, content: RequirementContent, roles: ReadonlyArray<ReviewRole>, exclude: ReadonlyArray<string> = []) => {
  const chosen: Array<{ reviewer_id: string; role: ReviewRole }> = [];
  const reviewers = engine.reviewers.list({ active: true });
  for (const role of roles) {
    const pool = reviewers
      .filter((r) => !exclude.includes(r.reviewer_id) && !chosen.some((c) => c.reviewer_id === r.reviewer_id))
      .filter((r) => isQualified(engine, r, content, role))
      .map((r) => ({ r, load: openLoad(engine, r.reviewer_id) }))
      .filter((x) => x.load < x.r.max_open_reviews)
      .sort((a, b) => a.load - b.load || a.r.reviewer_id.localeCompare(b.r.reviewer_id));
    if (pool[0]) chosen.push({ reviewer_id: pool[0].r.reviewer_id, role });
  }
  return chosen;
};

// ---------------------------------------------------------------------------
// Queueing
// ---------------------------------------------------------------------------

export const queueReview = (engine: EngineApi, requirement_id: string, version: number, kind: ReviewKind, opts: { emergency?: boolean } = {}): ReviewTask => {
  const { version: v } = engine.requirements.get(requirement_id, version);
  const content = v.content;
  const policy = engine.policyFor(content.risk_tier);
  const tenant = TENANT_LAYERS.has(content.layer);
  // A newer draft supersedes open reviews of older versions.
  for (const t of engine.reviews.list({ requirement_id })) {
    if (t.version < version && !["completed", "rejected", "superseded"].includes(t.status)) engine.reviews.put({ ...t, status: "superseded" });
  }
  const existing = engine.reviews.list({ requirement_id }).find((t) => t.version === version && t.kind === kind && !["completed", "rejected", "superseded"].includes(t.status));
  if (existing) return existing;
  const roles = kind === "reverification" ? (["primary"] as const) : rolesFor(policy, tenant);
  const assignments = pickReviewers(engine, content, roles).map((a) => ({ ...a, status: "assigned" as const }));
  const task: ReviewTask = {
    review_id: newId("rev"),
    requirement_id,
    version,
    kind,
    policy_id: policy.policy_id,
    status: assignments.length === roles.length ? "in_review" : "open",
    emergency: opts.emergency ?? false,
    assignments,
    created_at: engine.now(),
    due_at: addDays(today(engine), opts.emergency ? policy.emergency_sla_days : policy.review_sla_days),
  };
  engine.reviews.put(task);
  // Scenario drafts for the reviewer to confirm (GCL-TST-03).
  if (kind !== "reverification" && engine.scenarios.list({ requirement_id, version }).length === 0) {
    for (const s of generateScenarios(requirement_id, version, content, engine.dictionary)) engine.scenarios.put(s);
  }
  engine.ledger.append({
    actor: { kind: "service", id: "review-queue" },
    action: "review.queued",
    object_type: "review",
    object_id: task.review_id,
    object_version: version,
    after: { requirement_id, kind, policy: policy.policy_id, assignments: task.assignments, missing_roles: roles.length - assignments.length },
  });
  return task;
};

/** Fill roles no qualified reviewer was free for. */
export const assignOpenReviews = (engine: EngineApi): number => {
  let n = 0;
  for (const t of engine.reviews.list({ status: "open" })) {
    const content = engine.requirements.get(t.requirement_id, t.version).version.content;
    const policy = engine.reviewPolicies.find((p) => p.policy_id === t.policy_id)!;
    const roles = t.kind === "reverification" ? (["primary"] as ReviewRole[]) : [...rolesFor(policy, TENANT_LAYERS.has(content.layer))];
    const have = t.assignments.filter((a) => a.status !== "declined").map((a) => a.role);
    const missing = roles.filter((r, i) => have.filter((h) => h === r).length < roles.slice(0, i + 1).filter((x) => x === r).length);
    const picked = pickReviewers(engine, content, missing, t.assignments.map((a) => a.reviewer_id));
    if (picked.length === 0) continue;
    const assignments = [...t.assignments, ...picked.map((p) => ({ ...p, status: "assigned" as const }))];
    engine.reviews.put({ ...t, assignments, status: assignments.filter((a) => a.status !== "declined").length >= roles.length ? "in_review" : "open" });
    n++;
  }
  return n;
};

// ---------------------------------------------------------------------------
// Reading a review: blind independent review (GCL-VER-02)
// ---------------------------------------------------------------------------

export const visibleDecisions = (engine: EngineApi, review_id: string, viewer_id: string): ReadonlyArray<FieldDecision> => {
  const task = engine.reviews.get(review_id);
  if (!task) throw new ReviewError(`Unknown review ${review_id}`);
  const all = engine.decisions.list({ review_id });
  const viewer = task.assignments.find((a) => a.reviewer_id === viewer_id);
  const policy = engine.reviewPolicies.find((p) => p.policy_id === task.policy_id);
  // In independent review, nobody sees another reviewer's decisions before submitting their own.
  if (policy?.independent && viewer && viewer.status !== "submitted") return all.filter((d) => d.reviewer_id === viewer_id);
  return all;
};

// ---------------------------------------------------------------------------
// Submitting decisions (GCL-VER-03)
// ---------------------------------------------------------------------------

export interface Submission {
  readonly reviewer_id: string;
  readonly verdict: "approve" | "reject";
  readonly decisions: ReadonlyArray<{
    readonly field: string;
    readonly decision: "accept" | "edit" | "reject";
    readonly edited_value?: unknown;
    readonly reason_code?: EditReason;
    readonly comment?: string;
  }>;
  /** Fields whose interpretation notes the reviewer signs. */
  readonly sign_notes?: ReadonlyArray<string>;
  /** Scenario ids the reviewer confirms. */
  readonly confirm_scenarios?: ReadonlyArray<string>;
  /** Re-verification only: sources confirmed, no change found (GCL-DEC-04). */
  readonly reverify_no_change?: boolean;
  readonly comment?: string;
}

export interface SubmitResult {
  readonly review: ReviewTask;
  readonly outcome: "waiting_for_others" | "verified" | "attested" | "customer_attested" | "new_version_queued" | "rejected" | "blocked" | "conflict";
  readonly blockers?: ReadonlyArray<string>;
  readonly new_version?: number;
}

const populatedFields = (content: RequirementContent) =>
  REVIEWABLE_FIELDS.filter((f) => {
    const v = (content as Record<string, unknown>)[f];
    return v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0);
  });

export const submitReview = (engine: EngineApi, review_id: string, sub: Submission): SubmitResult =>
  engine.db.tx(() => {
    const task = engine.reviews.get(review_id);
    if (!task) throw new ReviewError(`Unknown review ${review_id}`);
    if (["completed", "rejected", "superseded"].includes(task.status)) throw new ReviewError(`Review ${review_id} is ${task.status}`);
    const assignment = task.assignments.find((a) => a.reviewer_id === sub.reviewer_id && a.status === "assigned");
    if (!assignment) throw new ReviewError(`${sub.reviewer_id} has no open assignment on ${review_id}`);
    const { version: v } = engine.requirements.get(task.requirement_id, task.version);

    // Field coverage and decision rules.
    if (task.kind !== "reverification" && sub.verdict === "approve") {
      const decided = new Set(sub.decisions.map((d) => d.field));
      const missing = populatedFields(v.content).filter((f) => !decided.has(f));
      if (missing.length) throw new ReviewError(`Decide every populated field. Missing: ${missing.join(", ")}`);
    }
    for (const d of sub.decisions) {
      if (!(REVIEWABLE_FIELDS as ReadonlyArray<string>).includes(d.field)) throw new ReviewError(`"${d.field}" is not a reviewable field`);
      if (d.decision === "edit" && !d.reason_code) throw new ReviewError(`Edit to ${d.field} needs a reason code`);
      if (d.decision === "edit" && d.edited_value === undefined) throw new ReviewError(`Edit to ${d.field} needs a value`);
      if (d.decision === "reject" && !d.comment) throw new ReviewError(`Rejecting ${d.field} needs a comment`);
    }
    if (sub.verdict === "reject" && !sub.comment) throw new ReviewError("Rejecting a record needs a comment");

    const decided_at = engine.now();
    for (const d of sub.decisions) {
      engine.decisions.put({
        decision_id: newId("rev").replace("rev_", "dec_"),
        review_id,
        reviewer_id: sub.reviewer_id,
        field: d.field,
        decision: d.decision,
        edited_value: d.edited_value,
        reason_code: d.reason_code,
        comment: d.comment,
        decided_at,
      });
    }
    // Note signatures are kept as decisions on "note:<field>" so every reviewer's signatures survive the merge.
    for (const field of sub.sign_notes ?? []) {
      engine.decisions.put({ decision_id: newId("rev").replace("rev_", "dec_"), review_id, reviewer_id: sub.reviewer_id, field: `note:${field}`, decision: "accept", comment: "signed interpretation note", decided_at });
    }
    for (const id of sub.confirm_scenarios ?? []) {
      const s = engine.scenarios.get(id);
      if (s && s.requirement_id === task.requirement_id) engine.scenarios.put({ ...s, confirmed_by: sub.reviewer_id });
    }
    const assignments = task.assignments.map((a) => (a === assignment ? { ...a, status: "submitted" as const, submitted_at: decided_at } : a));
    let updated: ReviewTask = { ...task, assignments, status: task.status === "open" ? "open" : "in_review" };
    engine.reviews.put(updated);
    engine.ledger.append({
      actor: person(sub.reviewer_id),
      action: "review.submitted",
      object_type: "review",
      object_id: review_id,
      object_version: task.version,
      after: { role: assignment.role, verdict: sub.verdict, edits: sub.decisions.filter((d) => d.decision === "edit").map((d) => d.field), rejects: sub.decisions.filter((d) => d.decision === "reject").map((d) => d.field) },
      reason: sub.comment,
    });

    // Rejection by any reviewer ends the review.
    if (sub.verdict === "reject") {
      updated = { ...updated, status: "rejected", completed_at: decided_at, outcome: "rejected" };
      engine.reviews.put(updated);
      engine.requirements.setState(task.requirement_id, task.version, { status: "retired", add_flags: ["rejected_in_review"] }, person(sub.reviewer_id), sub.comment ?? "rejected");
      return { review: updated, outcome: "rejected" };
    }

    if (assignments.some((a) => a.status === "assigned")) return { review: updated, outcome: "waiting_for_others" };
    if (updated.status === "open") return { review: updated, outcome: "waiting_for_others", blockers: ["a required reviewer role is still unassigned"] };

    // Everyone has submitted: merge.
    const all = engine.decisions.list({ review_id });
    const decisions = all.filter((d) => !d.field.startsWith("note:"));
    // Signed interpretation notes travel to whichever version comes out of this review.
    const allSigned = [...new Set(all.filter((d) => d.field.startsWith("note:")).map((d) => d.field.slice(5)))];
    const edits = decisions.filter((d) => d.decision === "edit");
    const rejects = decisions.filter((d) => d.decision === "reject");
    const conflicting = [...new Set(edits.map((e) => e.field))].filter((f) => new Set(edits.filter((e) => e.field === f).map((e) => canonicalJson(e.edited_value))).size > 1);
    if (conflicting.length) {
      escalate(engine, review_id, "review-merge", "policy_queue", `Reviewers made different edits to: ${conflicting.join(", ")}. Decide which stands.`);
      return { review: engine.reviews.get(review_id)!, outcome: "conflict", blockers: conflicting.map((f) => `conflicting edits to ${f}`) };
    }
    if (rejects.length) {
      // A rejected field without a replacement value blocks verification until a new draft exists.
      engine.requirements.setState(task.requirement_id, task.version, { add_flags: rejects.map((r) => `field_rejected:${r.field}`) }, person(sub.reviewer_id), "field rejected in review");
    }

    if (edits.length || rejects.length) return createEditedVersion(engine, updated, v.content, edits, rejects, allSigned);
    return finishVerification(engine, updated, v.content, allSigned);
  });

/** Reviewer edits become a new version, labelled eval data, and a confirmation review (GCL-EVL-04). */
const createEditedVersion = (
  engine: EngineApi,
  task: ReviewTask,
  content: RequirementContent,
  edits: ReadonlyArray<FieldDecision>,
  rejects: ReadonlyArray<FieldDecision>,
  signed: ReadonlyArray<string>,
): SubmitResult => {
  const next: Record<string, unknown> = { ...content };
  for (const e of edits) next[e.field] = e.edited_value;
  const signer = task.assignments[0]!.reviewer_id;
  next.interpretation_notes = content.interpretation_notes.map((n) => (signed.includes(n.field) ? { ...n, signed_by: signer, signed_at: engine.now() } : n));
  const decoded = decodeAndValidate(JSON.parse(canonicalJson(next)), { dictionary: engine.dictionary, domains: engine.domains });
  if (!decoded.ok) {
    engine.reviews.put({ ...task, status: "escalated" });
    escalate(engine, task.review_id, "review-merge", "policy_queue", `Edited record does not validate: ${decoded.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
    return { review: engine.reviews.get(task.review_id)!, outcome: "blocked", blockers: decoded.issues.map((i) => `${i.path}: ${i.message}`) };
  }
  const editors = [...new Set(edits.map((e) => e.reviewer_id))];
  const created = engine.requirements.addVersion(task.requirement_id, decoded.content, {
    actor: person(editors.join(",") || signer),
    status: "pending_review",
    trust_tier: "draft",
    extraction: engine.requirements.getVersion(task.requirement_id, task.version)?.extraction,
    reason: `reviewer edits in ${task.review_id}: ${edits.map((e) => `${e.field} (${e.reason_code})`).join(", ")}`,
  });
  for (const e of edits) {
    engine.labels.put({
      label_id: newId("lbl"),
      requirement_id: task.requirement_id,
      draft_version: task.version,
      final_version: created.version.version,
      field: e.field,
      draft_value: (content as Record<string, unknown>)[e.field],
      final_value: e.edited_value,
      reason_code: e.reason_code!,
      reviewer_id: e.reviewer_id,
      created_at: engine.now(),
    });
  }
  engine.requirements.setState(task.requirement_id, task.version, { status: "deprecated" }, person(signer), `superseded by v${created.version.version} after review`);
  // Scenarios carry over when they still pass the edited predicate.
  for (const s of engine.scenarios.list({ requirement_id: task.requirement_id, version: task.version })) {
    if (scenarioPasses(s, decoded.content.applicability)) engine.scenarios.put({ ...s, scenario_id: `${s.scenario_id}_v${created.version.version}`, version: created.version.version });
  }
  const done: ReviewTask = { ...task, status: "completed", completed_at: engine.now(), outcome: "changes_made", result_version: created.version.version };
  engine.reviews.put(done);
  // One reviewer who edited their own single-reviewer record has already reviewed it; otherwise the edits get a second look.
  const policy = engine.reviewPolicies.find((p) => p.policy_id === task.policy_id)!;
  const selfContained = policy.reviewers_required === 1 && !policy.attorney_required && rejects.length === 0;
  if (selfContained) {
    const confirm = queueReview(engine, task.requirement_id, created.version.version, task.kind === "reverification" ? "change" : task.kind);
    const assignments = task.assignments.map((a) => ({ ...a, status: "submitted" as const, submitted_at: engine.now() }));
    const confirmTask = { ...confirm, assignments, status: "in_review" as const };
    engine.reviews.put(confirmTask);
    const result = finishVerification(engine, confirmTask, decoded.content, []);
    return { ...result, new_version: created.version.version };
  }
  queueReview(engine, task.requirement_id, created.version.version, task.kind === "reverification" ? "change" : task.kind);
  return { review: done, outcome: "new_version_queued", new_version: created.version.version };
};

/** What still stands between a version and Verified. Empty means it can be verified. */
export const verificationBlockers = (engine: EngineApi, requirement_id: string, version: number, content: RequirementContent): ReadonlyArray<string> => {
  const blockers: string[] = [];
  for (const f of uncitedFields(content, { requireSignedNotes: true })) blockers.push(`field "${f}" has no verified citation or signed interpretation note`);
  for (const n of content.interpretation_notes) if (!n.signed_by) blockers.push(`interpretation note on "${n.field}" is not signed`);
  for (const c of content.citations) if (!citationHolds(c, engine.snapshotDoc(c.snapshot_id))) blockers.push(`citation for "${c.field}" (${c.locator}) no longer matches its snapshot`);
  const state = engine.requirements.state(requirement_id, version);
  for (const f of state?.flags ?? []) if (f.startsWith("field_rejected:")) blockers.push(`field ${f.slice(15)} was rejected and not replaced`);
  const scenarios = engine.scenarios.list({ requirement_id, version });
  const confirmed = scenarios.filter((s) => s.confirmed_by);
  const need: Array<Scenario["kind"]> = content.kind === "no_requirement" ? [] : ["applies"];
  if (content.kind !== "no_requirement" && scenarios.some((s) => s.kind === "not_applies")) need.push("not_applies");
  if (scenarios.some((s) => s.kind === "conditional")) need.push("conditional");
  for (const k of need) if (!confirmed.some((s) => s.kind === k)) blockers.push(`no confirmed "${k}" scenario`);
  for (const s of confirmed) if (!scenarioPasses(s, content.applicability)) blockers.push(`confirmed scenario "${s.name}" fails the predicate`);
  const openEsc = engine.escalations.list({ status: "open" }).filter((e) => engine.reviews.get(e.review_id)?.requirement_id === requirement_id);
  if (openEsc.length) blockers.push(`${openEsc.length} open escalation(s)`);
  return blockers;
};

const finishVerification = (engine: EngineApi, task: ReviewTask, content: RequirementContent, signed: ReadonlyArray<string>): SubmitResult => {
  let current = content;
  if (signed.length) {
    // Signing notes changes content, so it is a new version.
    const signer = task.assignments.find((a) => a.role === "attorney")?.reviewer_id ?? task.assignments[0]!.reviewer_id;
    const next = { ...content, interpretation_notes: content.interpretation_notes.map((n) => (signed.includes(n.field) && !n.signed_by ? { ...n, signed_by: signer, signed_at: engine.now() } : n)) };
    if (canonicalJson(next) !== canonicalJson(content)) {
      const created = engine.requirements.addVersion(task.requirement_id, next, { actor: person(signer), status: "pending_review", trust_tier: "draft", extraction: engine.requirements.getVersion(task.requirement_id, task.version)?.extraction, reason: "interpretation notes signed" });
      engine.requirements.setState(task.requirement_id, task.version, { status: "deprecated" }, person(signer), `superseded by v${created.version.version} (notes signed)`);
      for (const s of engine.scenarios.list({ requirement_id: task.requirement_id, version: task.version })) engine.scenarios.put({ ...s, scenario_id: `${s.scenario_id}_v${created.version.version}`, version: created.version.version });
      task = { ...task, version: created.version.version };
      current = next;
    }
  }
  const blockers = verificationBlockers(engine, task.requirement_id, task.version, current);
  if (blockers.length) {
    const blocked = { ...task, status: "in_review" as const, assignments: task.assignments.map((a) => ({ ...a, status: "assigned" as const })) };
    engine.reviews.put(blocked);
    engine.ledger.append({ actor: { kind: "service", id: "review-gate" }, action: "review.blocked", object_type: "review", object_id: task.review_id, after: { blockers } });
    return { review: blocked, outcome: "blocked", blockers };
  }
  const policy = engine.reviewPolicies.find((p) => p.policy_id === task.policy_id)!;
  const tenant = TENANT_LAYERS.has(current.layer);
  const reviewers = engine.reviewers.list();
  const attorneyApproved = task.assignments.some((a) => a.role === "attorney" && a.status === "submitted" && reviewers.find((r) => r.reviewer_id === a.reviewer_id)?.is_attorney);
  const tenantReviewer = task.assignments.every((a) => reviewers.find((r) => r.reviewer_id === a.reviewer_id)?.organization === "tenant");
  let tier: TrustTier = tenant && tenantReviewer ? "customer_attested" : attorneyApproved ? "attested" : "verified";
  if (policy.minimum_tier === "attested" && tier === "verified" && !tenant) {
    // Tier 4 without attorney sign-off stays pending; it is never shown as Verified.
    engine.reviews.put({ ...task, status: "awaiting_attorney" });
    return { review: engine.reviews.get(task.review_id)!, outcome: "blocked", blockers: ["risk tier 4 needs attorney sign-off (Attested)"] };
  }
  const verifiedAt = engine.now();
  const status = current.effective_from > today(engine) ? "scheduled" : "active";
  const verification = {
    verified_by: task.assignments.map((a) => a.reviewer_id),
    verified_at: verifiedAt,
    review_policy_id: policy.policy_id,
    expires_at: addMonths(today(engine), policy.reverify_interval_months),
    review_record_id: task.review_id,
  };
  engine.requirements.setState(task.requirement_id, task.version, { status, trust_tier: tier, verification, remove_flags: ["verification_overdue"] }, person(verification.verified_by.join(",")), `${task.kind} review ${task.review_id} passed`);
  engine.requirements.place(task.requirement_id, task.version, person(verification.verified_by.join(",")), `${tier} via ${task.review_id}`);
  const done: ReviewTask = { ...task, status: "completed", completed_at: verifiedAt, outcome: tier === "attested" ? "attested" : "verified" };
  engine.reviews.put(done);
  return { review: done, outcome: tier };
};

/** Light re-verification of an unchanged version (GCL-DEC-04). */
export const reverify = (engine: EngineApi, review_id: string, reviewer_id: string): SubmitResult =>
  engine.db.tx(() => {
    const task = engine.reviews.get(review_id);
    if (!task || task.kind !== "reverification") throw new ReviewError(`${review_id} is not a re-verification review`);
    if (!task.assignments.some((a) => a.reviewer_id === reviewer_id && a.status === "assigned")) throw new ReviewError(`${reviewer_id} is not assigned to ${review_id}`);
    const { version: v, state } = engine.requirements.get(task.requirement_id, task.version);
    const broken = v.content.citations.filter((c) => !citationHolds(c, engine.snapshotDoc(c.snapshot_id)));
    // Sources must still say what they said: compare against the latest snapshot of each cited source.
    const drifted = v.content.citations.filter((c) => {
      const latest = engine.latestSnapshot(c.source_id);
      return latest && latest.snapshot_id !== c.snapshot_id && !citationHolds({ ...c, snapshot_id: latest.snapshot_id }, engine.normalized(latest.normalized_hash));
    });
    if (broken.length || drifted.length) {
      engine.reviews.put({ ...task, kind: "change" });
      return { review: engine.reviews.get(review_id)!, outcome: "blocked", blockers: [...broken, ...drifted].map((c) => `source text changed at ${c.locator}: needs a full review`) };
    }
    const policy = engine.reviewPolicies.find((p) => p.policy_id === task.policy_id)!;
    const verification = {
      verified_by: [reviewer_id],
      verified_at: engine.now(),
      review_policy_id: policy.policy_id,
      expires_at: addMonths(today(engine), policy.reverify_interval_months),
      review_record_id: review_id,
    };
    engine.requirements.setState(task.requirement_id, task.version, { verification, remove_flags: ["verification_overdue"], status: state.status === "under_review" ? "active" : state.status }, person(reviewer_id), "re-verified: sources confirmed, no change");
    const done: ReviewTask = { ...task, status: "completed", completed_at: engine.now(), outcome: state.trust_tier === "attested" ? "attested" : "verified", assignments: task.assignments.map((a) => ({ ...a, status: "submitted" as const })) };
    engine.reviews.put(done);
    return { review: done, outcome: state.trust_tier === "attested" ? "attested" : "verified" };
  });

// ---------------------------------------------------------------------------
// Escalation (GCL-VER-04)
// ---------------------------------------------------------------------------

export const escalate = (engine: EngineApi, review_id: string, raised_by: string, target: "attorney" | "source_authority" | "policy_queue", question: string) => {
  const task = engine.reviews.get(review_id);
  if (!task) throw new ReviewError(`Unknown review ${review_id}`);
  const esc = { escalation_id: newId("esc"), review_id, raised_by, target, question, status: "open" as const, created_at: engine.now() };
  engine.escalations.put(esc);
  engine.reviews.put({ ...task, status: "escalated" });
  engine.ledger.append({ actor: person(raised_by), action: "review.escalated", object_type: "review", object_id: review_id, after: { target, escalation_id: esc.escalation_id }, reason: question });
  return esc;
};

export const answerEscalation = (engine: EngineApi, escalation_id: string, answered_by: string, answer: string) => {
  const esc = engine.escalations.get(escalation_id);
  if (!esc || esc.status !== "open") throw new ReviewError(`No open escalation ${escalation_id}`);
  engine.escalations.put({ ...esc, status: "answered", answer, answered_by, answered_at: engine.now() });
  const task = engine.reviews.get(esc.review_id)!;
  const stillOpen = engine.escalations.list({ review_id: esc.review_id, status: "open" }).length > 0;
  if (!stillOpen && task.status === "escalated") {
    // Back to reviewers, who now see the answer.
    engine.reviews.put({ ...task, status: "in_review", assignments: task.assignments.map((a) => ({ ...a, status: "assigned" as const })) });
  }
  engine.ledger.append({ actor: person(answered_by), action: "escalation.answered", object_type: "review", object_id: esc.review_id, after: { escalation_id }, reason: answer });
};
