// Sources, snapshots and change records (spec section 8).

import { Schema } from "effect";

export const SourceType = Schema.Literal(
  "statute_code",
  "regulation_code",
  "gazette",
  "agency_page",
  "form_library",
  "poster_library",
  "licensing_board",
  "bill_tracker",
  "licensed_feed",
  "api",
  "tenant_upload",
);
export type SourceType = typeof SourceType.Type;

export const Access = Schema.Union(
  Schema.Struct({ method: Schema.Literal("http"), url: Schema.String }),
  /**
   * eCFR amendment history for a section or part (the versioner "versions"
   * endpoint). eCFR's robots.txt disallows its full-text endpoints, so eCFR is
   * used as the change signal and GovInfo's annual CFR as the text.
   */
  Schema.Struct({
    method: Schema.Literal("ecfr_versions"),
    title: Schema.Number,
    part: Schema.String,
    section: Schema.optional(Schema.String),
  }),
  /** Federal Register API search, for proposed and final rules. */
  Schema.Struct({
    method: Schema.Literal("federal_register"),
    agencies: Schema.Array(Schema.String),
    terms: Schema.optional(Schema.String),
    types: Schema.Array(Schema.Literal("RULE", "PRORULE", "NOTICE")),
  }),
  /** A source that blocks automated access or needs a licensed feed. Snapshots are uploaded by a person. */
  Schema.Struct({ method: Schema.Literal("manual"), url: Schema.optional(Schema.String), instructions: Schema.String }),
  Schema.Struct({ method: Schema.Literal("feed"), feed: Schema.String, credentials_ref: Schema.String }),
);
export type Access = typeof Access.Type;

export const LicenseTerms = Schema.Struct({
  can_store: Schema.Boolean,
  can_display_text: Schema.Boolean,
  can_redistribute: Schema.Boolean,
  attribution: Schema.optional(Schema.String),
  notes: Schema.optional(Schema.String),
});
export type LicenseTerms = typeof LicenseTerms.Type;

export const Cadence = Schema.Literal("daily", "weekly", "monthly", "quarterly");
export type Cadence = typeof Cadence.Type;
export const CADENCE_DAYS: Record<Cadence, number> = { daily: 1, weekly: 7, monthly: 30, quarterly: 91 };

export const SourceHealth = Schema.Literal("healthy", "degraded", "unhealthy", "unknown", "manual");
export type SourceHealth = typeof SourceHealth.Type;

export const Source = Schema.Struct({
  source_id: Schema.String,
  authority_id: Schema.String,
  name: Schema.String,
  source_type: SourceType,
  access: Access,
  format: Schema.Literal("html", "xml", "pdf", "json", "text"),
  language: Schema.String,
  cadence: Cadence,
  owner: Schema.String,
  license_terms: LicenseTerms,
  /** Obligation domains this source is expected to cover (GCL-SRC-02). */
  domains: Schema.Array(Schema.String),
  status: Schema.Literal("active", "proposed", "rejected", "retired"),
  health: SourceHealth,
  consecutive_failures: Schema.Number,
  last_success_at: Schema.optional(Schema.String),
  last_checked_at: Schema.optional(Schema.String),
  notes: Schema.optional(Schema.String),
  /** A change-signal source names the text source its changes affect (eCFR history -> annual CFR text). */
  pairs_with: Schema.optional(Schema.String),
  /** For proposed sources: who or what proposed it and why (GCL-SRC-04). */
  proposal: Schema.optional(Schema.Struct({ proposed_by: Schema.String, reason: Schema.String, found_on: Schema.optional(Schema.String) })),
});
export type Source = typeof Source.Type;

// ---------------------------------------------------------------------------
// Normalized documents (GCL-ING-02)
// ---------------------------------------------------------------------------

export const NodeKind = Schema.Literal("document", "title", "part", "section", "clause", "paragraph", "table", "form_field", "list_item", "link_list");

export const DocNode = Schema.Struct({
  /** Stable structural path, e.g. "274a.2/b/1/ii". The unit of diffing and citation. */
  path: Schema.String,
  kind: NodeKind,
  heading: Schema.optional(Schema.String),
  text: Schema.String,
  level: Schema.Number,
});
export type DocNode = typeof DocNode.Type;

export const NormalizedDoc = Schema.Struct({
  title: Schema.optional(Schema.String),
  language: Schema.String,
  nodes: Schema.Array(DocNode),
  links: Schema.Array(Schema.Struct({ href: Schema.String, text: Schema.String })),
  /** Edition markers found on forms and posters (GCL-CHG-05). */
  editions: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  /** 0..1. Below 1 for OCR and lossy conversions. */
  quality: Schema.Number,
  normalizer: Schema.String,
  /** Structured records some APIs return (Federal Register documents). */
  records: Schema.optional(Schema.Array(Schema.Record({ key: Schema.String, value: Schema.Unknown }))),
});
export type NormalizedDoc = typeof NormalizedDoc.Type;

export const Snapshot = Schema.Struct({
  snapshot_id: Schema.String,
  source_id: Schema.String,
  content_hash: Schema.String,
  normalized_hash: Schema.String,
  fetched_at: Schema.String,
  http_status: Schema.optional(Schema.Number),
  content_type: Schema.optional(Schema.String),
  byte_length: Schema.Number,
  fetch_url: Schema.optional(Schema.String),
  origin: Schema.Literal("fetch", "manual_upload", "fixture"),
});
export type Snapshot = typeof Snapshot.Type;

// ---------------------------------------------------------------------------
// Change records (8.3)
// ---------------------------------------------------------------------------

export const ChangeClass = Schema.Literal(
  "cosmetic",
  "substantive_text",
  "new_provision",
  "repeal",
  "form_new_version",
  "poster_new_version",
  "effective_date_change",
  "pending_bill",
  "proposed_rule",
  "initial_capture",
);
export type ChangeClass = typeof ChangeClass.Type;

export const NodeDiff = Schema.Struct({
  path: Schema.String,
  change: Schema.Literal("added", "removed", "modified", "moved"),
  before: Schema.optional(Schema.String),
  after: Schema.optional(Schema.String),
  similarity: Schema.optional(Schema.Number),
});
export type NodeDiff = typeof NodeDiff.Type;

export const ChangeRecord = Schema.Struct({
  change_id: Schema.String,
  source_id: Schema.String,
  authority_id: Schema.String,
  from_snapshot_id: Schema.optional(Schema.String),
  to_snapshot_id: Schema.String,
  classification: ChangeClass,
  confidence: Schema.Number,
  classified_by: Schema.String,
  diffs: Schema.Array(NodeDiff),
  /** Active requirement versions that cite a changed span (GCL-CHG-03). */
  cited_by: Schema.Array(Schema.Struct({ requirement_id: Schema.String, version: Schema.Number, node_path: Schema.String })),
  routed_to_extraction: Schema.Boolean,
  routing_reason: Schema.String,
  pending: Schema.optional(
    Schema.Struct({ expected_effective_date: Schema.optional(Schema.String), document_number: Schema.optional(Schema.String), url: Schema.optional(Schema.String), title: Schema.String }),
  ),
  edition: Schema.optional(Schema.Struct({ before: Schema.optional(Schema.String), after: Schema.String })),
  detected_at: Schema.String,
  /** When the source content changed, if the source says so; used for detection latency (GCL-CHG-06). */
  source_changed_at: Schema.optional(Schema.String),
  status: Schema.Literal("open", "in_extraction", "resolved", "dismissed"),
});
export type ChangeRecord = typeof ChangeRecord.Type;
