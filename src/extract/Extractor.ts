// Stage 3: extraction and interpretation (spec section 9).
//
// Modes:
//   coverage  an authority x domain with no records yet; drafts from its sources
//   change    a routed change record; drafts new, changed or retired versions
//   research  a country with few sources; a web research agent proposes official sources
//   tenant    a customer upload; drafts into that tenant's private layer
//
// Every mode runs two independent extractions, reconciles them, verifies every
// citation, and stores drafts as pending_review versions. AI never publishes:
// the most a draft can reach here is Researched, and only when every citation
// checks out.

import { Effect } from "effect";

import type { Authority } from "../domain/Authority.ts";
import { newId } from "../domain/ids.ts";
import type { ExtractionMeta, Layer, ObligationDomain, RequirementContent } from "../domain/Requirement.ts";
import type { ChangeRecord, NormalizedDoc, Source } from "../domain/Source.ts";
import { ancestors } from "../registry/authorities.ts";
import { Engine, type EngineApi, type ExtractionJob, type ExtractionRun } from "../store/Engine.ts";
import { type ConvertedDraft, type DraftContext, convertDraft } from "./draft.ts";
import { DEFAULT_CONFIGS, ModelClient, type ModelConfig, type ModelError } from "./ModelClient.ts";
import { EXTRACTION_SCHEMA, PROMPT_VERSION, type RawExtraction, SYSTEM_PROMPTS, type SourceExcerpt, buildUserMessage } from "./prompts.ts";
import { type Reconciled, reconcile } from "./reconcile.ts";
import { queueReview } from "../verify/workflow.ts";

const CHAR_BUDGET = 160_000;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

const keywordsFor = (domains: ReadonlyArray<ObligationDomain>) =>
  [...new Set(domains.flatMap((d) => `${d.name} ${d.typical_gates}`.toLowerCase().split(/[^a-z0-9-]+/)).filter((w) => w.length > 3))];

/** Keep whole documents when they fit; otherwise prefer nodes that mention the domain, in document order. */
export const selectNodes = (doc: NormalizedDoc, keywords: ReadonlyArray<string>, budget: number): ReadonlyArray<string> | undefined => {
  const total = doc.nodes.reduce((s, n) => s + n.text.length + n.path.length + 4, 0);
  if (total <= budget) return undefined;
  const scored = doc.nodes.map((n, i) => {
    const t = n.text.toLowerCase();
    const score = keywords.reduce((s, k) => s + (t.includes(k) ? 1 : 0), 0) + (n.kind === "section" ? 2 : 0);
    return { i, n, score };
  });
  const keep = new Set<number>();
  let used = 0;
  for (const s of [...scored].sort((a, b) => b.score - a.score || a.i - b.i)) {
    const cost = s.n.text.length + s.n.path.length + 4;
    if (used + cost > budget) continue;
    keep.add(s.i);
    used += cost;
  }
  return doc.nodes.filter((_, i) => keep.has(i)).map((n) => n.path);
};

const excerptFor = (engine: EngineApi, source: Source, budget: number, keywords: ReadonlyArray<string>, focus?: ReadonlyArray<string>): SourceExcerpt | undefined => {
  const snap = engine.latestSnapshot(source.source_id);
  const doc = snap && engine.normalized(snap.normalized_hash);
  if (!snap || !doc) return undefined;
  if (focus) {
    // Changed nodes plus their section headings and siblings.
    const parents = new Set(focus.map((p) => p.split("/").slice(0, -1).join("/")));
    const nodes = doc.nodes.filter((n) => focus.includes(n.path) || parents.has(n.path) || parents.has(n.path.split("/").slice(0, -1).join("/"))).map((n) => n.path);
    return { source, snapshot_id: snap.snapshot_id, doc, nodes };
  }
  return { source, snapshot_id: snap.snapshot_id, doc, nodes: selectNodes(doc, keywords, budget) };
};

const keyPrefix = (a: Authority) =>
  a.authority_id.replace(/^auth_/, "").replace(/_/g, ".").replace(/\.(city|county)$/, "-$1").replace(/^us$/, "us.fed");

// ---------------------------------------------------------------------------
// Running the two extractions
// ---------------------------------------------------------------------------

interface RunOutcome {
  readonly run: ExtractionRun;
  readonly output?: RawExtraction;
  readonly drafts: ReadonlyArray<ConvertedDraft>;
}

const runOnce = (
  engine: EngineApi,
  config: ModelConfig,
  mode: ExtractionRun["mode"],
  user: string,
  ctx: DraftContext,
  input_ref: ExtractionRun["input_ref"],
): Effect.Effect<RunOutcome, never, ModelClient> =>
  Effect.gen(function* () {
    const model = yield* ModelClient;
    const run_id = newId("run");
    const started_at = engine.now();
    const errors: string[] = [];
    let attempts = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let cost = 0;
    let latency = 0;
    let replayed = false;
    let request_hash = "";
    let output: RawExtraction | undefined;
    let drafts: ConvertedDraft[] = [];
    let message = user;
    // One retry with the validation errors fed back (GCL-EXT-01).
    while (attempts < 2) {
      attempts++;
      const res = yield* Effect.either(
        model.complete({ config, prompt_version: PROMPT_VERSION, system: SYSTEM_PROMPTS[config.label] ?? SYSTEM_PROMPTS.A!, user: message, schema: EXTRACTION_SCHEMA }),
      );
      if (res._tag === "Left") {
        errors.push(`${res.left.reason}: ${res.left.message}`);
        // A failed attempt still costs what it generated.
        tokensIn += res.left.usage?.input_tokens ?? 0;
        tokensOut += res.left.usage?.output_tokens ?? 0;
        cost += res.left.usage?.cost_usd ?? 0;
        // Truncation will repeat at the same limit; don't pay for it twice.
        if (res.left.reason === "truncated") break;
        if ((res.left as ModelError).reason === "no_credentials" || (res.left as ModelError).reason === "no_fixture") break;
        continue;
      }
      const r = res.right;
      tokensIn += r.input_tokens;
      tokensOut += r.output_tokens;
      cost += r.cost_usd;
      latency += r.latency_ms;
      replayed = r.replayed;
      request_hash = r.request_hash;
      output = r.json as RawExtraction;
      if (!output || !Array.isArray(output.requirements)) {
        errors.push("output did not match the extraction schema");
        continue;
      }
      drafts = output.requirements.map((raw) => convertDraft(raw, ctx));
      const invalid = drafts.filter((d) => !d.content);
      if (invalid.length === 0 || attempts >= 2) break;
      message = `${user}\n\n<previous_attempt_errors>\nYour previous answer had records that failed validation. Return the full answer again with these fixed:\n${invalid
        .map((d) => `${d.raw.key}: ${d.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`)
        .join("\n")}\n</previous_attempt_errors>`;
    }
    const run: ExtractionRun = {
      run_id,
      mode,
      model: config.model,
      model_config: `${config.label}:${config.model}:${config.effort}`,
      prompt_version: PROMPT_VERSION,
      input_ref,
      request_hash,
      status: output ? (drafts.every((d) => d.content) ? "succeeded" : "invalid_output") : "failed",
      attempts,
      output,
      errors,
      input_tokens: tokensIn,
      output_tokens: tokensOut,
      cost_usd: cost,
      latency_ms: latency,
      replayed,
      started_at,
    };
    engine.runs.put(run);
    engine.ledger.append({
      actor: { kind: "model_run", id: run_id, model: config.model },
      action: "extraction.run",
      object_type: "run",
      object_id: run_id,
      after: { mode, status: run.status, attempts, cost_usd: cost, input_ref },
    });
    return { run, output, drafts };
  });

// ---------------------------------------------------------------------------
// Storing results
// ---------------------------------------------------------------------------

const storeReconciled = (
  engine: EngineApi,
  items: ReadonlyArray<Reconciled>,
  runs: ReadonlyArray<ExtractionRun>,
  mode: ExtractionJob["mode"],
  outputs: ReadonlyArray<RawExtraction | undefined>,
): { drafts: ExtractionJob["drafts"]; dropped: ExtractionJob["dropped"] } => {
  const drafts: Array<ExtractionJob["drafts"][number]> = [];
  const dropped: Array<ExtractionJob["dropped"][number]> = [];
  const proposedFacts = outputs.flatMap((o) => o?.proposed_facts ?? []);
  for (const item of items) {
    const content = item.primary.content!;
    const action = item.primary.raw.change_action;
    if (action === "unchanged") {
      drafts.push({ requirement_id: engine.requirements.byKey(content.key)?.requirement_id ?? "", version: 0, outcome: "unchanged" });
      continue;
    }
    const failed = [...item.primary.citations.failed];
    const uncited = item.primary.uncited;
    const extraction: ExtractionMeta = {
      mode,
      run_ids: runs.map((r) => r.run_id),
      model_ids: [...new Set(runs.map((r) => r.model))],
      prompt_version: PROMPT_VERSION,
      per_field_confidence: { ...item.confidence },
      reconciliation: {
        agreed_fields: [...item.agreed],
        disagreed_fields: [...item.disagreed],
        only_in_a: item.origin === "only_a" ? [content.key] : [],
        only_in_b: item.origin === "only_b" ? [content.key] : [],
        origin: item.origin,
        alternatives: { ...item.alternatives },
      },
      citation_check: {
        verified: item.primary.citations.verified.length,
        relocated: item.primary.citations.relocated,
        // Failures from the other run are shown too: a quote one run invented is worth a reviewer's look.
        failed: [...failed, ...(item.secondary?.citations.failed ?? []).map((f) => ({ ...f, reason: `(other run) ${f.reason}` }))],
        uncited_fields: [...uncited],
      },
      open_questions: [...item.primary.raw.open_questions, ...(item.secondary?.raw.open_questions ?? [])].filter((q, i, all) => all.indexOf(q) === i),
      proposed_facts: proposedFacts.length ? proposedFacts.map((f) => ({ ...f, family: f.family as never, type: f.type as never })) : undefined,
      risk_rubric: { ...item.primary.raw.risk_rubric },
    };
    // Researched means automated checks passed: every citation verified and every claim covered.
    const passed = failed.length === 0 && uncited.filter((f) => !content.interpretation_notes.some((n) => n.field === f)).length === 0 && content.citations.length > 0;
    const flags = [...failed.map((f) => `citation_failed:${f.field}`), ...uncited.map((f) => `uncited:${f}`), ...(item.origin !== "both" ? [`single_run:${item.origin}`] : [])];
    const existing = engine.requirements.byKey(content.key);
    const created = existing
      ? engine.requirements.addVersion(existing.requirement_id, action === "retire" && !content.effective_to ? { ...content, effective_to: engine.now().slice(0, 10) } : content, {
          actor: { kind: "service", id: "extractor" },
          extraction,
          status: "pending_review",
          trust_tier: passed ? "researched" : "draft",
          reason: `${mode} extraction: ${action}`,
        })
      : engine.requirements.create(content, { actor: { kind: "service", id: "extractor" }, extraction, status: "pending_review", trust_tier: passed ? "researched" : "draft", reason: `${mode} extraction` });
    if (flags.length) engine.requirements.setState(created.version.requirement_id, created.version.version, { add_flags: flags }, { kind: "service", id: "extractor" }, "automated citation checks");
    queueReview(engine, created.version.requirement_id, created.version.version, existing ? (mode === "change" ? "change" : "initial") : "initial");
    drafts.push({ requirement_id: created.version.requirement_id, version: created.version.version, outcome: existing ? (action === "retire" ? "retire_proposed" : "new_version") : "created" });
  }
  for (const r of runs) {
    for (const raw of (r.output as RawExtraction | undefined)?.requirements ?? []) {
      if (!items.some((i) => i.primary.raw === raw || i.secondary?.raw === raw)) {
        // Records that never validated are kept for a person to draft by hand.
        dropped.push({ key: raw.key, reason: `extraction_failed (${r.model_config}): did not validate after retry` });
      }
    }
  }
  for (const f of proposedFacts) {
    if (engine.dictionary.facts.some((x) => x.fact_key === f.fact_key)) continue;
    if (engine.proposals.list({ kind: "fact" }).some((p) => (p.payload as { fact_key: string }).fact_key === f.fact_key && p.status === "open")) continue;
    engine.proposals.put({ proposal_id: newId("prop"), kind: "fact", payload: f, proposed_by: "extractor", reason: f.rationale, status: "open", created_at: engine.now() });
  }
  return { drafts, dropped };
};

const proposeNamedAgencies = (engine: EngineApi, outputs: ReadonlyArray<RawExtraction | undefined>, authority_id: string) => {
  const known = new Set(engine.sources.list().map((s) => (s.access.method === "http" || s.access.method === "manual" ? s.access.url : undefined)));
  for (const a of outputs.flatMap((o) => o?.agencies_named ?? [])) {
    if (!a.url || known.has(a.url)) continue;
    if (engine.proposals.list({ kind: "source" }).some((p) => (p.payload as Source).access.method === "http" && ((p.payload as Source).access as { url: string }).url === a.url)) continue;
    const source: Source = {
      source_id: newId("src"),
      authority_id,
      name: a.name,
      source_type: "agency_page",
      access: { method: "http", url: a.url },
      format: "html",
      language: "en",
      cadence: "monthly",
      owner: "compliance-research",
      license_terms: { can_store: true, can_display_text: true, can_redistribute: false, notes: "Proposed by extraction; confirm license terms." },
      domains: [],
      status: "proposed",
      health: "unknown",
      consecutive_failures: 0,
      proposal: { proposed_by: "extractor:agencies_named", reason: a.why },
    };
    engine.proposals.put({ proposal_id: newId("prop"), kind: "source", payload: source, proposed_by: "extractor", reason: `Agency named in extracted text: ${a.name}. ${a.why}`, status: "open", created_at: engine.now() });
  }
};

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

interface ExtractInput {
  readonly mode: "coverage" | "change" | "tenant";
  readonly authority: Authority;
  readonly domains: ReadonlyArray<ObligationDomain>;
  readonly excerpts: ReadonlyArray<SourceExcerpt>;
  readonly layer: Layer;
  readonly owner_tenant_id?: string;
  readonly change?: ChangeRecord;
  readonly configs?: readonly [ModelConfig, ModelConfig];
}

const extract = (input: ExtractInput) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const byId = new Map(engine.authorities.list().map((a) => [a.authority_id, a]));
    const parentIds = ancestors(input.authority.authority_id, byId);
    const existing = engine.requirements.search({ authority_ids: [input.authority.authority_id] }).map((v) => v.version.content);
    const related = engine.requirements
      .search({ authority_ids: parentIds })
      .filter((v) => input.domains.some((d) => d.key === v.version.content.obligation_domain))
      .map((v) => v.version.content);
    const user = buildUserMessage({
      mode: input.mode,
      authority: input.authority,
      ancestors: parentIds.map((id) => byId.get(id)!).filter(Boolean),
      domains: input.domains,
      dictionary: engine.dictionary,
      excerpts: input.excerpts,
      existing: input.mode === "coverage" ? existing.filter((r) => input.domains.some((d) => d.key === r.obligation_domain)) : existing,
      related,
      change: input.change ? { summary: `${input.change.classification} in ${input.change.source_id} (${input.change.routing_reason})`, diffs: renderDiffs(input.change) } : undefined,
      key_prefix: input.layer.startsWith("tenant") ? `tenant.${input.owner_tenant_id}` : keyPrefix(input.authority),
      char_budget: CHAR_BUDGET,
    });
    const snapshots = new Map(
      input.excerpts.map((e) => [
        e.source.source_id,
        { snapshot_id: e.snapshot_id, doc: e.doc, can_display_text: e.source.license_terms.can_display_text, can_redistribute: e.source.license_terms.can_redistribute, attribution: e.source.license_terms.attribution },
      ]),
    );
    const ctx: DraftContext = {
      authority_id: input.authority.authority_id,
      layer: input.layer,
      owner_tenant_id: input.owner_tenant_id,
      dictionary: engine.dictionary,
      domains: engine.domains,
      snapshots,
      knownAuthorities: (id) => byId.has(id),
    };
    const input_ref = {
      authority_id: input.authority.authority_id,
      obligation_domain: input.domains.length === 1 ? input.domains[0]!.key : undefined,
      change_id: input.change?.change_id,
      snapshot_ids: input.excerpts.map((e) => e.snapshot_id),
      tenant_id: input.owner_tenant_id,
    };
    const [cfgA, cfgB] = input.configs ?? DEFAULT_CONFIGS;
    const [a, b] = yield* Effect.all([runOnce(engine, cfgA, input.mode, user, ctx, input_ref), runOnce(engine, cfgB, input.mode, user, ctx, input_ref)], { concurrency: 2 });
    const reconciled = reconcile(a.drafts, b.drafts);
    const stored = engine.db.tx(() => storeReconciled(engine, reconciled, [a.run, b.run], input.mode, [a.output, b.output]));
    proposeNamedAgencies(engine, [a.output, b.output], input.authority.authority_id);
    const job: ExtractionJob = {
      job_id: newId("run").replace("run_", "job_"),
      mode: input.mode,
      authority_id: input.authority.authority_id,
      obligation_domain: input_ref.obligation_domain,
      change_id: input.change?.change_id,
      run_ids: [a.run.run_id, b.run.run_id],
      drafts: stored.drafts,
      dropped: stored.dropped,
      status: a.run.status === "failed" && b.run.status === "failed" ? "failed" : stored.dropped.length || a.run.status !== "succeeded" || b.run.status !== "succeeded" ? "partial" : "completed",
      created_at: engine.now(),
      cost_usd: a.run.cost_usd + b.run.cost_usd,
    };
    engine.jobs.put(job);
    return { job, runs: [a.run, b.run] as const };
  });

const renderDiffs = (c: ChangeRecord) =>
  c.diffs
    .slice(0, 60)
    .map((d) => `${d.change.toUpperCase()} [${d.path}]${d.before ? `\n  before: ${d.before.slice(0, 1200)}` : ""}${d.after ? `\n  after: ${d.after.slice(0, 1200)}` : ""}`)
    .join("\n");

/** Coverage mode: draft an authority x domain from its registered sources. */
/**
 * Re-run conversion, citation checks and reconciliation on a job's saved model
 * output, without calling a model. Use it when those checks improve: the new
 * results land as new versions and go to review like any draft.
 */
export const rederiveJob = (job_id: string) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const job = engine.jobs.get(job_id);
    if (!job) return yield* Effect.fail(new Error(`Unknown job ${job_id}`));
    const runs = job.run_ids.map((id) => engine.runs.get(id)).filter((r): r is ExtractionRun => !!r);
    const outputs = runs.map((r) => r.output as RawExtraction | undefined);
    if (outputs.every((o) => !o?.requirements)) return yield* Effect.fail(new Error(`Job ${job_id} has no saved model output to re-derive`));
    const byId = new Map(engine.authorities.list().map((a) => [a.authority_id, a]));
    const snapshotIds = [...new Set(runs.flatMap((r) => r.input_ref.snapshot_ids))];
    const snapshots = new Map(
      snapshotIds.flatMap((sid) => {
        const snap = engine.snapshot(sid);
        const doc = snap && engine.normalized(snap.normalized_hash);
        const src = snap && engine.sources.get(snap.source_id);
        return snap && doc && src
          ? [[src.source_id, { snapshot_id: sid, doc, can_display_text: src.license_terms.can_display_text, can_redistribute: src.license_terms.can_redistribute, attribution: src.license_terms.attribution }] as const]
          : [];
      }),
    );
    const ctx: DraftContext = {
      authority_id: job.authority_id,
      layer: "public",
      dictionary: engine.dictionary,
      domains: engine.domains,
      snapshots,
      knownAuthorities: (id) => byId.has(id),
    };
    const converted = outputs.map((o) => (o?.requirements ?? []).map((raw) => convertDraft(raw, ctx)));
    const reconciled = reconcile(converted[0] ?? [], converted[1] ?? []);
    const stored = engine.db.tx(() => storeReconciled(engine, reconciled, runs, job.mode, outputs));
    const rederived: ExtractionJob = { ...job, job_id: newId("run").replace("run_", "job_"), drafts: stored.drafts, dropped: stored.dropped, created_at: engine.now(), cost_usd: 0 };
    engine.jobs.put(rederived);
    engine.ledger.append({ actor: { kind: "service", id: "extractor" }, action: "extraction.rederived", object_type: "job", object_id: rederived.job_id, after: { from_job: job_id, drafts: stored.drafts.length }, reason: "conversion or checks changed; no model call" });
    return { job: rederived, runs };
  });

export const extractCoverage = (authority_id: string, domain_keys: ReadonlyArray<string>, opts: { configs?: readonly [ModelConfig, ModelConfig]; source_ids?: ReadonlyArray<string> } = {}) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const authority = engine.authorities.get(authority_id);
    if (!authority) return yield* Effect.fail(new Error(`Unknown authority ${authority_id}`));
    const domains = engine.domains.filter((d) => domain_keys.includes(d.key));
    if (domains.length === 0) return yield* Effect.fail(new Error(`No known domains in ${domain_keys.join(", ")}`));
    const sources = engine.sources
      .list({ status: "active" })
      .filter((s) => s.authority_id === authority_id && (opts.source_ids ? opts.source_ids.includes(s.source_id) : s.domains.some((d) => domain_keys.includes(d))));
    const keywords = keywordsFor(domains);
    const excerpts = sources.map((s) => excerptFor(engine, s, Math.floor(CHAR_BUDGET / Math.max(1, sources.length)), keywords)).filter((e): e is SourceExcerpt => !!e);
    if (excerpts.length === 0) return yield* Effect.fail(new Error(`No snapshots for ${authority_id} in ${domain_keys.join(", ")}. Run \`gcl watch\` first.`));
    return yield* extract({ mode: "coverage", authority, domains, excerpts, layer: "public", configs: opts.configs });
  });

/** Change mode: act on one routed change record. */
export const extractChange = (change_id: string, opts: { configs?: readonly [ModelConfig, ModelConfig] } = {}) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const change = engine.changes.get(change_id);
    if (!change) return yield* Effect.fail(new Error(`Unknown change ${change_id}`));
    if (!change.routed_to_extraction) return yield* Effect.fail(new Error(`Change ${change_id} was not routed to extraction: ${change.routing_reason}`));
    const source = engine.sources.get(change.source_id)!;
    // A change signal (eCFR history) is extracted against the text source it pairs with.
    const textSource = source.pairs_with ? engine.sources.get(source.pairs_with)! : source;
    const authority = engine.authorities.get(change.authority_id)!;
    const domains = engine.domains.filter((d) => source.domains.includes(d.key));
    const focus = change.classification === "initial_capture" || source.pairs_with ? undefined : change.diffs.map((d) => (d.change === "moved" ? (d.after ?? d.path) : d.path));
    const excerpt = excerptFor(engine, textSource, CHAR_BUDGET, keywordsFor(domains), focus);
    if (!excerpt) return yield* Effect.fail(new Error(`No snapshot for ${textSource.source_id}`));
    engine.changes.put({ ...change, status: "in_extraction" });
    const result = yield* extract({ mode: change.classification === "initial_capture" ? "coverage" : "change", authority, domains, excerpts: [excerpt], layer: "public", change, configs: opts.configs });
    engine.changes.put({ ...engine.changes.get(change_id)!, status: result.job.status === "failed" ? "open" : "resolved" });
    engine.ledger.append({ actor: { kind: "service", id: "extractor" }, action: "change.extracted", object_type: "change", object_id: change_id, after: { job_id: result.job.job_id, status: result.job.status } });
    return result;
  });

// ---------------------------------------------------------------------------
// Tenant mode (GCL-LYR-01, GCL-SEC-06)
// ---------------------------------------------------------------------------

/** Mask personal data before any model call. Conservative: masks anything that looks like contact or ID data. */
export const maskPersonalData = (text: string): { text: string; masked: number } => {
  let masked = 0;
  const sub = (re: RegExp, label: string) => (s: string) =>
    s.replace(re, () => {
      masked++;
      return `[${label}]`;
    });
  const steps = [
    sub(/\b\d{3}-\d{2}-\d{4}\b/g, "SSN"),
    sub(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "EMAIL"),
    sub(/(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, "PHONE"),
    sub(/\b\d{1,5}\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Way)\b\.?/g, "ADDRESS"),
    sub(/\b(?:Mr|Mrs|Ms|Dr)\.\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?/g, "NAME"),
  ];
  return { text: steps.reduce((t, f) => f(t), text), masked };
};

export const extractTenantDocument = (input: {
  tenant_id: string;
  authority_id: string;
  layer: "tenant_cba" | "tenant_client" | "tenant_employer";
  doc: NormalizedDoc;
  snapshot_id: string;
  source: Source;
  domain_keys: ReadonlyArray<string>;
  configs?: readonly [ModelConfig, ModelConfig];
}) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const authority = engine.authorities.get(input.authority_id);
    if (!authority || authority.owner_tenant_id !== input.tenant_id) return yield* Effect.fail(new Error(`Authority ${input.authority_id} is not owned by tenant ${input.tenant_id}`));
    let masked = 0;
    const doc: NormalizedDoc = {
      ...input.doc,
      nodes: input.doc.nodes.map((n) => {
        const m = maskPersonalData(n.text);
        masked += m.masked;
        return { ...n, text: m.text };
      }),
    };
    engine.ledger.append({ actor: { kind: "service", id: "extractor" }, action: "tenant.document_masked", object_type: "source", object_id: input.source.source_id, after: { masked }, reason: "GCL-SEC-06" });
    const domains = engine.domains.filter((d) => input.domain_keys.includes(d.key));
    return yield* extract({
      mode: "tenant",
      authority,
      domains: domains.length ? domains : engine.domains,
      excerpts: [{ source: input.source, snapshot_id: input.snapshot_id, doc }],
      layer: input.layer,
      owner_tenant_id: input.tenant_id,
      configs: input.configs,
    });
  });

export type { RequirementContent };
