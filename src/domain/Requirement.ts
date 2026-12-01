// The requirement record (spec section 5). A requirement is a stable identity
// with immutable versions. Content fields describe the obligation; provenance
// fields record where every field came from and how much it has been checked.

import { Schema } from "effect";

import { ProposedFact } from "./Fact.ts";
import { Predicate } from "./Predicate.ts";

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

export const Layer = Schema.Literal("public", "licensed", "partner", "tenant_cba", "tenant_client", "tenant_employer");
export type Layer = typeof Layer.Type;

export const Kind = Schema.Literal("obligation", "prohibition", "no_requirement");
export type Kind = typeof Kind.Type;

export const ActionType = Schema.Literal(
  "collect_document",
  "verify",
  "complete_form",
  "deliver_notice",
  "display_poster",
  "acknowledge",
  "train",
  "screen",
  "verify_credential",
  "health_check",
  "enroll",
  "file_with_agency",
  "retain_record",
  "restrict",
  "other",
);
export type ActionType = typeof ActionType.Type;

export const LifecycleStage = Schema.Literal("joiner", "mover", "leaver");
export const Phase = Schema.Literal(
  "pre_offer",
  "offer",
  "pre_start",
  "day_one",
  "initial_period",
  "ongoing",
  "change_event",
  "separation",
  "post_separation",
);
export const LocationBasis = Schema.Literal("worksite", "remote_location", "residence", "employer_address", "client_site");
export const AttachesTo = Schema.Literal("placement", "worker", "worksite", "employer_entity", "client");
export const ResponsibleParty = Schema.Literal("employer", "worker", "client", "staffing_agency", "vendor");

export const Status = Schema.Literal(
  "draft",
  "pending_review",
  "active",
  "scheduled",
  "under_review",
  "at_risk",
  "deprecated",
  "retired",
  "extraction_failed",
);
export type Status = typeof Status.Type;

export const TrustTier = Schema.Literal("draft", "researched", "verified", "attested", "customer_attested");
export type TrustTier = typeof TrustTier.Type;

export const TRUST_RANK: Record<TrustTier, number> = {
  draft: 0,
  researched: 1,
  customer_attested: 1,
  verified: 2,
  attested: 3,
};

export const RiskTier = Schema.Literal(1, 2, 3, 4);
export type RiskTier = typeof RiskTier.Type;

// ---------------------------------------------------------------------------
// Obligation domains (13.2). Domains are configuration, not code.
// ---------------------------------------------------------------------------

export interface ObligationDomain {
  readonly key: string;
  readonly name: string;
  readonly typical_gates: string;
  readonly stages: ReadonlyArray<"joiner" | "mover" | "leaver" | "ongoing">;
}

export const DEFAULT_DOMAINS: ReadonlyArray<ObligationDomain> = [
  { key: "work_authorization", name: "Work authorization and identity", typical_gates: "Employment eligibility verification, reverification, identity checks", stages: ["joiner", "mover"] },
  { key: "tax_payroll_enrollment", name: "Tax and payroll enrollment", typical_gates: "Tax ID collection, withholding forms, payroll enrollment data", stages: ["joiner", "mover"] },
  { key: "new_hire_reporting", name: "New hire reporting", typical_gates: "Government new hire reports", stages: ["joiner"] },
  { key: "background_screening", name: "Background screening and fair chance", typical_gates: "Consent, disclosure, timing limits, adverse action steps", stages: ["joiner"] },
  { key: "drug_alcohol_testing", name: "Drug and alcohol testing", typical_gates: "Permitted timing, consent, industry mandates", stages: ["joiner", "mover"] },
  { key: "health_immunization", name: "Health and immunization", typical_gates: "Required tests, immunizations, exemptions", stages: ["joiner", "ongoing"] },
  { key: "licensing_credentials", name: "Licensing and credentials", typical_gates: "Occupational licenses, certifications, primary-source checks", stages: ["joiner", "ongoing"] },
  { key: "minors", name: "Minors", typical_gates: "Work permits, hour and task limits, parental consent", stages: ["joiner", "mover"] },
  { key: "training", name: "Training", typical_gates: "Mandatory training (harassment, safety, sector-specific)", stages: ["joiner", "ongoing"] },
  { key: "notices_posters", name: "Notices and posters", typical_gates: "Required notices, workplace and electronic posters", stages: ["joiner", "ongoing"] },
  { key: "wage_pay_notices", name: "Wage and pay notices", typical_gates: "Pay notices at hire, pay transparency, change notices", stages: ["joiner", "mover"] },
  { key: "leave_benefits_notices", name: "Leave and benefits notices", typical_gates: "Leave rights notices, benefits eligibility and enrollment notices", stages: ["joiner", "mover"] },
  { key: "privacy_consent", name: "Privacy and consent", typical_gates: "Data processing notices, biometric consent, background data rights", stages: ["joiner"] },
  { key: "handbooks_policies", name: "Handbooks and policies", typical_gates: "Required policies and acknowledgments", stages: ["joiner", "ongoing"] },
  { key: "safety", name: "Safety", typical_gates: "Required safety onboarding, protective equipment, site rules", stages: ["joiner", "mover"] },
  { key: "industry_specific", name: "Industry-specific", typical_gates: "Sector regulator rules (health, transport, gaming, maritime, food, education)", stages: ["joiner", "mover", "leaver"] },
  { key: "role_location_change", name: "Role and location change", typical_gates: "Re-screening, new jurisdiction obligations, entity transfer documents", stages: ["mover"] },
  { key: "separation", name: "Separation", typical_gates: "Final pay notices, separation notices, unemployment notices, record of employment, benefit continuation notices", stages: ["leaver"] },
  { key: "record_retention", name: "Record retention", typical_gates: "Retention periods and destruction rules", stages: ["joiner", "mover", "leaver"] },
];

// ---------------------------------------------------------------------------
// Trigger and timing (5.4)
// ---------------------------------------------------------------------------

export const TriggerEvent = Schema.Literal(
  "placement.created",
  "offer.extended",
  "offer.accepted",
  "start_date.set",
  "work.started",
  "placement.changed",
  "worker.relocated",
  "role.changed",
  "entity.changed",
  "client.changed",
  "status.changed",
  "credential.expiring",
  "document.expiring",
  "separation.initiated",
  "separation.effective",
  "schedule",
  "law.changed",
);

export const Trigger = Schema.Struct({
  event: TriggerEvent,
  changed_facts: Schema.optional(Schema.Array(Schema.String)),
  conditions: Schema.optional(Predicate),
});
export type Trigger = typeof Trigger.Type;

export const Timing = Schema.Struct({
  anchor: Schema.String,
  offset: Schema.Number,
  unit: Schema.Literal("calendar_days", "business_days", "hours", "months"),
  calendar: Schema.optional(Schema.String),
  bound: Schema.Literal("before", "on_or_before", "after", "within"),
});
export type Timing = typeof Timing.Type;

export const Recurrence = Schema.Struct({
  /** every: a fixed interval · annual: each year by a calendar date · on_expiry / on_event: when something lapses or happens. */
  rule: Schema.Literal("every", "annual", "on_expiry", "on_event"),
  every: Schema.optional(Schema.Struct({ value: Schema.Number, unit: Schema.Literal("days", "months", "years") })),
  /** For annual: the month (1-12) and day the action is due each year. */
  month: Schema.optional(Schema.Number),
  day: Schema.optional(Schema.Number),
  event: Schema.optional(Schema.String),
});

// ---------------------------------------------------------------------------
// Action spec variants (5.5). Each action_type has its own shape.
// ---------------------------------------------------------------------------

const Str = Schema.String;
const Strs = Schema.Array(Schema.String);
const opt = Schema.optional;

export const ACTION_SPEC_SCHEMAS = {
  collect_document: Schema.Struct({
    acceptable_documents: Schema.Array(Schema.Struct({ label: Str, documents: Strs })),
    originals_required: Schema.Boolean,
    expiry_rules: opt(Str),
  }),
  verify: Schema.Struct({
    what: Str,
    system_or_vendor_category: Str,
    acceptable_outcomes: Strs,
    non_confirmation_handling: opt(Str),
  }),
  complete_form: Schema.Struct({
    form_ref: Str,
    sections: Schema.Array(Schema.Struct({ section: Str, completed_by: ResponsibleParty })),
    signature_rules: opt(Str),
  }),
  deliver_notice: Schema.Struct({
    content_ref: Str,
    delivery_methods: Schema.Array(Schema.Literal("paper", "electronic", "electronic_with_consent", "posting", "verbal")),
    acknowledgment_required: Schema.Boolean,
  }),
  display_poster: Schema.Struct({
    poster_ref: Str,
    physical_display: Schema.Boolean,
    electronic_allowed: Schema.Boolean,
    remote_worker_rule: opt(Str),
  }),
  acknowledge: Schema.Struct({ document_ref: Str, signature_type: Schema.Literal("wet", "electronic", "any") }),
  train: Schema.Struct({
    topic: Str,
    minimum_duration_minutes: opt(Schema.Number),
    frequency: opt(Str),
    provider_rules: opt(Str),
  }),
  screen: Schema.Struct({
    category: Schema.Literal("criminal", "drug", "credit", "driving", "healthcare_sanctions", "other"),
    permitted_timing: Str,
    consent_and_disclosure: opt(Str),
    adverse_action_steps: opt(Strs),
  }),
  verify_credential: Schema.Struct({
    credential_type: Str,
    issuing_authority: Str,
    primary_source_verification: Schema.Boolean,
  }),
  health_check: Schema.Struct({
    test_or_immunization: Str,
    frequency: opt(Str),
    accepted_evidence: opt(Strs),
    exemptions: opt(Strs),
  }),
  enroll: Schema.Struct({
    target_system: Schema.Literal("payroll", "tax_withholding", "benefits", "retirement", "other"),
    data_required: Strs,
  }),
  file_with_agency: Schema.Struct({ agency: Str, filing_type: Str, data_elements: Strs, channel: opt(Str) }),
  retain_record: Schema.Struct({ what: Str, period: Str, anchor: Str, storage_rules: opt(Str) }),
  restrict: Schema.Struct({ prohibited: Str, during_phase: Strs, exceptions: opt(Strs) }),
  other: Schema.Struct({ description: Str }),
} as const satisfies Record<ActionType, Schema.Schema.Any>;

// ---------------------------------------------------------------------------
// Provenance (5.3)
// ---------------------------------------------------------------------------

export const Citation = Schema.Struct({
  /** The requirement field this citation supports, e.g. "timing" or "action_spec". */
  field: Str,
  source_id: Str,
  snapshot_id: Str,
  /** Human locator, e.g. "8 CFR 274a.2(b)(1)(ii)". */
  locator: Str,
  /** Structural path of the node in the normalized snapshot. */
  node_path: Str,
  /** Character offsets of the quote within the node text. */
  span: Schema.Struct({ start: Schema.Number, end: Schema.Number }),
  /** The supporting text. Withheld from the API when display rights forbid it. */
  quote: Str,
  quote_hash: Str,
  language: Str,
});
export type Citation = typeof Citation.Type;

export const InterpretationNote = Schema.Struct({
  field: Str,
  note: Str,
  basis: Str,
  /** Reviewer id. Unsigned notes are drafts and do not count toward field coverage. */
  signed_by: opt(Str),
  signed_at: opt(Str),
});
export type InterpretationNote = typeof InterpretationNote.Type;

export const Relation = Schema.Struct({
  type: Schema.Literal("preempts", "preempted_by", "floor_for", "conflicts_with", "depends_on", "related"),
  key: Str,
  rationale: opt(Str),
});

export const FormRef = Schema.Struct({
  form_id: Str,
  title: Str,
  edition: opt(Str),
  edition_date: opt(Str),
  previous_acceptable_until: opt(Str),
});

export const Penalty = Schema.Struct({ text: Str, citation_locator: opt(Str), severity: RiskTier });

export const Evidence = Schema.Struct({
  artifacts: Strs,
  required_fields: opt(Strs),
  signatures: opt(Strs),
  retention_period: opt(Str),
});

export const Languages = Schema.Struct({ required: Strs, rule: opt(Str) });

export const Tags = Schema.Struct({
  naics: opt(Strs),
  soc: opt(Strs),
  worker_types: opt(Strs),
  free: opt(Strs),
});

export const DisplayRights = Schema.Struct({
  can_display_text: Schema.Boolean,
  can_redistribute: Schema.Boolean,
  attribution: opt(Str),
});

// ---------------------------------------------------------------------------
// Content: what the AI drafts and reviewers verify.
// ---------------------------------------------------------------------------

export const RequirementContent = Schema.Struct({
  key: Str,
  authority_id: Str,
  layer: Layer,
  owner_tenant_id: opt(Str),
  kind: Kind,
  obligation_domain: Str,
  title: Str,
  summary: Str,
  action_type: ActionType,
  action_spec: Schema.Unknown,
  lifecycle_stage: Schema.Array(LifecycleStage),
  phase: Phase,
  trigger: Trigger,
  applicability: Predicate,
  /** The dictionary version the predicate was type-checked against. */
  fact_dictionary_version: Schema.Number,
  location_basis: Schema.Array(LocationBasis),
  attaches_to: AttachesTo,
  responsible_party: Schema.Array(ResponsibleParty),
  timing: opt(Timing),
  recurrence: opt(Recurrence),
  evidence: opt(Evidence),
  languages: opt(Languages),
  forms: opt(Schema.Array(FormRef)),
  penalty: opt(Penalty),
  risk_tier: RiskTier,
  satisfies: opt(Strs),
  relations: opt(Schema.Array(Relation)),
  tags: opt(Tags),
  effective_from: Str,
  effective_to: opt(Str),
  in_flight_rule: opt(Schema.Literal("grandfather", "re_evaluate", "effective_date_cutoff")),
  citations: Schema.Array(Citation),
  interpretation_notes: Schema.Array(InterpretationNote),
  display_rights: opt(DisplayRights),
});
export type RequirementContent = typeof RequirementContent.Type;

/**
 * Content fields that make a legal claim and so need a citation or a signed
 * interpretation note before the version can reach Verified (principle 2).
 * Descriptive fields (title, summary) and editorial ones (risk_tier, tags,
 * relations) are checked by reviewers but do not carry citations.
 */
export const CITABLE_FIELDS = [
  "kind",
  "action_spec",
  "lifecycle_stage",
  "phase",
  "trigger",
  "applicability",
  "location_basis",
  "responsible_party",
  "timing",
  "recurrence",
  "evidence",
  "languages",
  "forms",
  "penalty",
  "effective_from",
] as const;
export type CitableField = (typeof CITABLE_FIELDS)[number];

/** Fields reviewers decide on, field by field (GCL-VER-03). */
export const REVIEWABLE_FIELDS = [
  "kind",
  "obligation_domain",
  "title",
  "summary",
  "action_type",
  "action_spec",
  "lifecycle_stage",
  "phase",
  "trigger",
  "applicability",
  "location_basis",
  "attaches_to",
  "responsible_party",
  "timing",
  "recurrence",
  "evidence",
  "languages",
  "forms",
  "penalty",
  "risk_tier",
  "relations",
  "effective_from",
  "effective_to",
] as const;
export type ReviewableField = (typeof REVIEWABLE_FIELDS)[number];

export const ExtractionMeta = Schema.Struct({
  mode: Schema.Literal("change", "coverage", "research", "tenant", "migration", "manual"),
  run_ids: Strs,
  model_ids: Strs,
  prompt_version: Str,
  per_field_confidence: Schema.Record({ key: Str, value: Schema.Number }),
  reconciliation: opt(
    Schema.Struct({
      agreed_fields: Strs,
      disagreed_fields: Strs,
      only_in_a: Strs,
      only_in_b: Strs,
      origin: opt(Schema.Literal("both", "only_a", "only_b")),
      /** The other run's value for each disagreed field, shown side by side in review. */
      alternatives: opt(Schema.Record({ key: Str, value: Schema.Unknown })),
    }),
  ),
  citation_check: opt(
    Schema.Struct({
      verified: Schema.Number,
      relocated: Schema.Number,
      failed: Schema.Array(Schema.Struct({ field: Str, source_id: Str, node_path: Str, quote: Str, reason: Str })),
      uncited_fields: Strs,
    }),
  ),
  open_questions: opt(Strs),
  proposed_facts: opt(Schema.Array(ProposedFact)),
  risk_rubric: opt(Schema.Record({ key: Str, value: Schema.Unknown })),
});
export type ExtractionMeta = typeof ExtractionMeta.Type;

/** An immutable requirement version as stored. */
export const RequirementVersion = Schema.Struct({
  requirement_id: Str,
  version: Schema.Number,
  supersedes_version: opt(Schema.Number),
  content: RequirementContent,
  content_hash: Str,
  extraction: opt(ExtractionMeta),
  recorded_at: Str,
  recorded_by: Str,
});
export type RequirementVersion = typeof RequirementVersion.Type;

export const Verification = Schema.Struct({
  verified_by: Strs,
  verified_at: Str,
  review_policy_id: Str,
  expires_at: Str,
  review_record_id: Str,
});
export type Verification = typeof Verification.Type;

/** The mutable lifecycle state of a version. Every change is also an audit entry. */
export const VersionState = Schema.Struct({
  requirement_id: Str,
  version: Schema.Number,
  status: Status,
  trust_tier: TrustTier,
  verification: opt(Verification),
  flags: Strs,
  updated_at: Str,
});
export type VersionState = typeof VersionState.Type;
