// The engine's wiring: one database, one ledger, one blob store, and the
// typed collections every stage reads and writes. Every stage takes the
// Engine from the Effect context, so tests swap in an in-memory one.

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { Context, Effect, Layer, Schema } from "effect";

import { Authority } from "../domain/Authority.ts";
import { FACT_DICTIONARY_V1, type FactDictionary, ProposedFact } from "../domain/Fact.ts";
import { DEFAULT_DOMAINS, type ObligationDomain } from "../domain/Requirement.ts";
import { DEFAULT_REVIEW_POLICIES, Escalation, FieldDecision, ReviewPolicy, ReviewTask, Reviewer, Scenario } from "../domain/Review.ts";
import { ChangeRecord, NormalizedDoc, Snapshot, Source } from "../domain/Source.ts";
import { buildAuthorityRegistry } from "../registry/authorities.ts";
import { CALENDARS, type CalendarRecord, WEEKEND_ONLY } from "../registry/calendars.ts";
import { AuditLedger } from "./AuditLedger.ts";
import { type BlobStore, FsBlobStore, MemoryBlobStore } from "./BlobStore.ts";
import { Collection } from "./Docs.ts";
import { type DbApi, openDatabase } from "./Db.ts";
import { RequirementStore } from "./RequirementStore.ts";

/** One model run (GCL-EXT-09). */
export const ExtractionRun = Schema.Struct({
  run_id: Schema.String,
  mode: Schema.Literal("change", "coverage", "research", "tenant", "classification", "scenario"),
  model: Schema.String,
  model_config: Schema.String,
  prompt_version: Schema.String,
  input_ref: Schema.Struct({
    authority_id: Schema.optional(Schema.String),
    obligation_domain: Schema.optional(Schema.String),
    change_id: Schema.optional(Schema.String),
    snapshot_ids: Schema.Array(Schema.String),
    tenant_id: Schema.optional(Schema.String),
  }),
  request_hash: Schema.String,
  status: Schema.Literal("succeeded", "invalid_output", "failed"),
  attempts: Schema.Number,
  output: Schema.optional(Schema.Unknown),
  errors: Schema.Array(Schema.String),
  input_tokens: Schema.Number,
  output_tokens: Schema.Number,
  cost_usd: Schema.Number,
  latency_ms: Schema.Number,
  replayed: Schema.Boolean,
  started_at: Schema.String,
});
export type ExtractionRun = typeof ExtractionRun.Type;

/** A batch of drafts produced together, waiting for review. */
export const ExtractionJob = Schema.Struct({
  job_id: Schema.String,
  mode: Schema.Literal("change", "coverage", "research", "tenant"),
  authority_id: Schema.String,
  obligation_domain: Schema.optional(Schema.String),
  change_id: Schema.optional(Schema.String),
  run_ids: Schema.Array(Schema.String),
  drafts: Schema.Array(Schema.Struct({ requirement_id: Schema.String, version: Schema.Number, outcome: Schema.String })),
  dropped: Schema.Array(Schema.Struct({ key: Schema.String, reason: Schema.String })),
  status: Schema.Literal("completed", "partial", "failed"),
  created_at: Schema.String,
  cost_usd: Schema.Number,
});
export type ExtractionJob = typeof ExtractionJob.Type;

export const Proposal = Schema.Struct({
  proposal_id: Schema.String,
  kind: Schema.Literal("fact", "source", "relation"),
  payload: Schema.Unknown,
  proposed_by: Schema.String,
  reason: Schema.String,
  status: Schema.Literal("open", "accepted", "rejected"),
  decided_by: Schema.optional(Schema.String),
  created_at: Schema.String,
});
export type Proposal = typeof Proposal.Type;

/** A reviewer edit captured as labelled data (GCL-EVL-04). */
export const EvalLabel = Schema.Struct({
  label_id: Schema.String,
  requirement_id: Schema.String,
  draft_version: Schema.Number,
  final_version: Schema.Number,
  field: Schema.String,
  draft_value: Schema.Unknown,
  final_value: Schema.Unknown,
  reason_code: Schema.String,
  reviewer_id: Schema.String,
  created_at: Schema.String,
});
export type EvalLabel = typeof EvalLabel.Type;

export const NormalizedRecord = Schema.Struct({ hash: Schema.String, doc: NormalizedDoc });

export interface EngineConfig {
  readonly dataDir?: string;
  readonly dictionary?: FactDictionary;
  readonly domains?: ReadonlyArray<ObligationDomain>;
  readonly reviewPolicies?: ReadonlyArray<ReviewPolicy>;
  readonly now?: () => string;
}

export class EngineApi {
  readonly ledger: AuditLedger;
  readonly requirements: RequirementStore;
  readonly authorities: Collection<Authority, typeof Authority.Encoded>;
  readonly sources: Collection<Source, typeof Source.Encoded>;
  readonly changes: Collection<ChangeRecord, typeof ChangeRecord.Encoded>;
  readonly runs: Collection<ExtractionRun, typeof ExtractionRun.Encoded>;
  readonly jobs: Collection<ExtractionJob, typeof ExtractionJob.Encoded>;
  readonly reviewers: Collection<Reviewer, typeof Reviewer.Encoded>;
  readonly reviews: Collection<ReviewTask, typeof ReviewTask.Encoded>;
  readonly decisions: Collection<FieldDecision & { decision_id: string }, unknown>;
  readonly escalations: Collection<Escalation, typeof Escalation.Encoded>;
  readonly scenarios: Collection<Scenario, typeof Scenario.Encoded>;
  readonly proposals: Collection<Proposal, typeof Proposal.Encoded>;
  readonly labels: Collection<EvalLabel, typeof EvalLabel.Encoded>;
  readonly dictionary: FactDictionary;
  readonly domains: ReadonlyArray<ObligationDomain>;
  readonly reviewPolicies: ReadonlyArray<ReviewPolicy>;
  readonly calendars: ReadonlyMap<string, CalendarRecord>;
  readonly now: () => string;

  constructor(
    readonly db: DbApi,
    readonly blobs: BlobStore,
    config: EngineConfig = {},
  ) {
    this.now = config.now ?? (() => new Date().toISOString());
    this.ledger = new AuditLedger(db, this.now, config.dataDir ? join(config.dataDir, "ledger-roots.jsonl") : undefined);
    this.requirements = new RequirementStore(db, this.ledger, this.now);
    const col = <A, I>(name: string, schema: Schema.Schema<A, I>, id: (a: A) => string) => new Collection(db, name, schema, id, this.now);
    this.authorities = col("authorities", Authority, (a) => a.authority_id);
    this.sources = col("sources", Source, (s) => s.source_id);
    this.changes = col("changes", ChangeRecord, (c) => c.change_id);
    this.runs = col("runs", ExtractionRun, (r) => r.run_id);
    this.jobs = col("jobs", ExtractionJob, (j) => j.job_id);
    this.reviewers = col("reviewers", Reviewer, (r) => r.reviewer_id);
    this.reviews = col("reviews", ReviewTask, (r) => r.review_id);
    this.decisions = col(
      "decisions",
      Schema.extend(FieldDecision, Schema.Struct({ decision_id: Schema.String })) as unknown as Schema.Schema<FieldDecision & { decision_id: string }, unknown>,
      (d) => d.decision_id,
    );
    this.escalations = col("escalations", Escalation, (e) => e.escalation_id);
    this.scenarios = col("scenarios", Scenario, (s) => s.scenario_id);
    this.proposals = col("proposals", Proposal, (p) => p.proposal_id);
    this.labels = col("labels", EvalLabel, (l) => l.label_id);
    this.dictionary = config.dictionary ?? FACT_DICTIONARY_V1;
    this.domains = config.domains ?? DEFAULT_DOMAINS;
    this.reviewPolicies = config.reviewPolicies ?? DEFAULT_REVIEW_POLICIES;
    this.calendars = new Map(CALENDARS.map((c) => [c.calendar_id, c]));
  }

  /** Load the authority registry if it is empty. */
  seedAuthorities(): number {
    if (this.authorities.list().length > 0) return 0;
    const all = buildAuthorityRegistry();
    this.db.tx(() => all.forEach((a) => this.authorities.put(a)));
    return all.length;
  }

  calendarFor(authority_id: string): CalendarRecord {
    const a = this.authorities.get(authority_id);
    return (a?.business_day_calendar_id && this.calendars.get(a.business_day_calendar_id)) || WEEKEND_ONLY;
  }

  policyFor(risk_tier: number): ReviewPolicy {
    const p = this.reviewPolicies.find((x) => x.risk_tier === risk_tier);
    if (!p) throw new Error(`No review policy for risk tier ${risk_tier}`);
    return p;
  }

  saveNormalized(doc: NormalizedDoc): string {
    return this.blobs.put(JSON.stringify(Schema.encodeSync(NormalizedDoc)(doc)));
  }

  normalized(hash: string): NormalizedDoc | undefined {
    const b = this.blobs.get(hash);
    return b ? Schema.decodeUnknownSync(NormalizedDoc)(JSON.parse(Buffer.from(b).toString("utf8"))) : undefined;
  }

  snapshot(snapshot_id: string): Snapshot | undefined {
    const row = this.db.get<{ json: string }>("SELECT json FROM snapshots WHERE snapshot_id = ?", snapshot_id);
    return row ? (JSON.parse(row.json) as Snapshot) : undefined;
  }

  snapshotsFor(source_id: string): ReadonlyArray<Snapshot> {
    return this.db
      .all<{ json: string }>("SELECT json FROM snapshots WHERE source_id = ? ORDER BY fetched_at, snapshot_id", source_id)
      .map((r) => JSON.parse(r.json) as Snapshot);
  }

  latestSnapshot(source_id: string): Snapshot | undefined {
    const all = this.snapshotsFor(source_id);
    return all[all.length - 1];
  }

  snapshotDoc(snapshot_id: string): NormalizedDoc | undefined {
    const s = this.snapshot(snapshot_id);
    return s ? this.normalized(s.normalized_hash) : undefined;
  }
}

export class Engine extends Context.Tag("gcl/Engine")<Engine, EngineApi>() {}

export const makeEngine = (dataDir: string | undefined, config: Omit<EngineConfig, "dataDir"> = {}): EngineApi => {
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  if (!dataDir) {
    const engine = new EngineApi(openDatabase(":memory:"), new MemoryBlobStore(), config);
    engine.seedAuthorities();
    return engine;
  }
  const engine = new EngineApi(openDatabase(join(dataDir, "gcl.sqlite")), new FsBlobStore(join(dataDir, "blobs")), { ...config, dataDir });
  engine.seedAuthorities();
  return engine;
};

export const EngineLive = (dataDir?: string, config: Omit<EngineConfig, "dataDir"> = {}) =>
  Layer.scoped(
    Engine,
    Effect.acquireRelease(
      Effect.sync(() => makeEngine(dataDir, config)),
      (e) => Effect.sync(() => e.db.close()),
    ),
  );
