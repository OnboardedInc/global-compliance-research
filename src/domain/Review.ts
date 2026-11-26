// Verification (spec section 10): reviewers, review policies, review tasks and
// field-level decisions.

import { Schema } from "effect";

import { RiskTier } from "./Requirement.ts";

export const Reviewer = Schema.Struct({
  reviewer_id: Schema.String,
  name: Schema.String,
  email: Schema.optional(Schema.String),
  /** Authority ids the reviewer is qualified for. A parent qualifies for its children only if listed. */
  jurisdictions: Schema.Array(Schema.String),
  domains: Schema.Array(Schema.String),
  languages: Schema.Array(Schema.String),
  is_attorney: Schema.Boolean,
  bar_jurisdictions: Schema.Array(Schema.String),
  organization: Schema.Literal("onboarded", "partner_firm", "tenant"),
  tenant_id: Schema.optional(Schema.String),
  max_open_reviews: Schema.Number,
  active: Schema.Boolean,
});
export type Reviewer = typeof Reviewer.Type;

/** Review policy per risk tier (10.2). These are configuration, not code. */
export const ReviewPolicy = Schema.Struct({
  policy_id: Schema.String,
  risk_tier: RiskTier,
  minimum_tier: Schema.Literal("verified", "attested"),
  reviewers_required: Schema.Number,
  independent: Schema.Boolean,
  attorney_required: Schema.Boolean,
  reverify_interval_months: Schema.Number,
  review_sla_days: Schema.Number,
  emergency_sla_days: Schema.Number,
});
export type ReviewPolicy = typeof ReviewPolicy.Type;

export const DEFAULT_REVIEW_POLICIES: ReadonlyArray<ReviewPolicy> = [
  { policy_id: "rp_tier1_v1", risk_tier: 1, minimum_tier: "verified", reviewers_required: 1, independent: false, attorney_required: false, reverify_interval_months: 12, review_sla_days: 10, emergency_sla_days: 2 },
  { policy_id: "rp_tier2_v1", risk_tier: 2, minimum_tier: "verified", reviewers_required: 1, independent: false, attorney_required: false, reverify_interval_months: 12, review_sla_days: 10, emergency_sla_days: 2 },
  { policy_id: "rp_tier3_v1", risk_tier: 3, minimum_tier: "verified", reviewers_required: 2, independent: true, attorney_required: false, reverify_interval_months: 6, review_sla_days: 7, emergency_sla_days: 1 },
  { policy_id: "rp_tier4_v1", risk_tier: 4, minimum_tier: "attested", reviewers_required: 1, independent: true, attorney_required: true, reverify_interval_months: 6, review_sla_days: 7, emergency_sla_days: 1 },
];

export const ReviewKind = Schema.Literal("initial", "change", "reverification", "dispute");
export type ReviewKind = typeof ReviewKind.Type;

export const ReviewRole = Schema.Literal("primary", "independent", "attorney");
export type ReviewRole = typeof ReviewRole.Type;

export const ReviewAssignment = Schema.Struct({
  reviewer_id: Schema.String,
  role: ReviewRole,
  status: Schema.Literal("assigned", "submitted", "declined"),
  submitted_at: Schema.optional(Schema.String),
});

export const ReviewTask = Schema.Struct({
  review_id: Schema.String,
  requirement_id: Schema.String,
  version: Schema.Number,
  kind: ReviewKind,
  policy_id: Schema.String,
  status: Schema.Literal("open", "in_review", "awaiting_attorney", "escalated", "completed", "rejected", "superseded"),
  emergency: Schema.Boolean,
  assignments: Schema.Array(ReviewAssignment),
  created_at: Schema.String,
  due_at: Schema.String,
  completed_at: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.Literal("verified", "attested", "changes_made", "rejected")),
  /** The version produced when reviewers edited fields. */
  result_version: Schema.optional(Schema.Number),
});
export type ReviewTask = typeof ReviewTask.Type;

/** Why a reviewer edited a field (GCL-VER-03). Also the label on eval data. */
export const EditReason = Schema.Literal(
  "wrong_value",
  "missing_detail",
  "over_broad_applicability",
  "under_broad_applicability",
  "wrong_citation",
  "unsupported_by_source",
  "interpretation",
  "style",
  "schema_fix",
);
export type EditReason = typeof EditReason.Type;

export const FieldDecision = Schema.Struct({
  review_id: Schema.String,
  reviewer_id: Schema.String,
  field: Schema.String,
  decision: Schema.Literal("accept", "edit", "reject"),
  edited_value: Schema.optional(Schema.Unknown),
  reason_code: Schema.optional(EditReason),
  comment: Schema.optional(Schema.String),
  decided_at: Schema.String,
});
export type FieldDecision = typeof FieldDecision.Type;

export const Escalation = Schema.Struct({
  escalation_id: Schema.String,
  review_id: Schema.String,
  raised_by: Schema.String,
  target: Schema.Literal("attorney", "source_authority", "policy_queue"),
  question: Schema.String,
  status: Schema.Literal("open", "answered", "closed"),
  answer: Schema.optional(Schema.String),
  answered_by: Schema.optional(Schema.String),
  created_at: Schema.String,
  answered_at: Schema.optional(Schema.String),
});
export type Escalation = typeof Escalation.Type;

/** A scenario test confirmed during verification (GCL-TST-01, GCL-TST-03). */
export const Scenario = Schema.Struct({
  scenario_id: Schema.String,
  requirement_id: Schema.String,
  version: Schema.Number,
  name: Schema.String,
  kind: Schema.Literal("applies", "not_applies", "boundary", "conditional"),
  facts: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  event: Schema.String,
  as_of: Schema.String,
  expected_status: Schema.Literal("applies", "not_applicable", "conditional"),
  expected_missing_facts: Schema.optional(Schema.Array(Schema.String)),
  confirmed_by: Schema.optional(Schema.String),
});
export type Scenario = typeof Scenario.Type;
