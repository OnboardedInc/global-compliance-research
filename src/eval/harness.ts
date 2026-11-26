// The Eval Harness (spec 9.3).
//
// A golden case is a set of source documents plus the requirements a correct
// extraction finds in them. The harness runs extraction on the case, matches
// predicted records to expected ones, and scores fields: precision and recall
// of records, field accuracy, citation accuracy, predicate correctness
// (does the predicted predicate decide the expected scenarios the same way),
// and no_requirement accuracy. Any change to models, prompts or extraction
// code is gated on the golden set: a regression past the threshold fails
// (GCL-EVL-03).
//
// Golden cases must be Verified requirements. Cases authored before review
// carry status "candidate" and every report says so.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";

import { canonicalJson } from "../domain/ids.ts";
import { type Predicate, evaluate, referencedFacts } from "../domain/Predicate.ts";
import type { RequirementContent } from "../domain/Requirement.ts";
import type { NormalizedDoc, Source } from "../domain/Source.ts";
import { convertDraft } from "../extract/draft.ts";
import { DEFAULT_CONFIGS, ModelClient, type ModelConfig } from "../extract/ModelClient.ts";
import { EXTRACTION_SCHEMA, PROMPT_VERSION, type RawExtraction, SYSTEM_PROMPTS, buildUserMessage } from "../extract/prompts.ts";
import { similarity } from "../ingest/diff.ts";
import { Engine, type EngineApi } from "../store/Engine.ts";
import { generateScenarios } from "../verify/scenarios.ts";

export interface GoldenExpected {
  readonly key?: string;
  readonly kind: RequirementContent["kind"];
  readonly obligation_domain: string;
  readonly action_type: RequirementContent["action_type"];
  readonly title: string;
  readonly fields: Partial<Pick<RequirementContent, "lifecycle_stage" | "phase" | "responsible_party" | "location_basis" | "timing" | "risk_tier" | "attaches_to">> & {
    readonly trigger_event?: string;
    readonly applicability?: Predicate;
  };
  /** Node paths that support the record. A predicted citation counts as accurate if it cites one of them. */
  readonly supporting_nodes: ReadonlyArray<string>;
}

export interface GoldenCase {
  readonly case_id: string;
  readonly status: "candidate" | "verified";
  readonly verified_by?: ReadonlyArray<string>;
  readonly authority_id: string;
  readonly domains: ReadonlyArray<string>;
  readonly difficulty: "easy" | "medium" | "hard";
  readonly language: string;
  /** The documents, as normalized snapshots. */
  readonly sources: ReadonlyArray<{ source_id: string; name: string; source_type: Source["source_type"]; doc: NormalizedDoc }>;
  readonly expected: ReadonlyArray<GoldenExpected>;
}

export interface CaseScore {
  readonly case_id: string;
  readonly config: string;
  readonly expected: number;
  readonly predicted: number;
  readonly matched: number;
  readonly precision: number;
  readonly recall: number;
  readonly field_accuracy: Record<string, { correct: number; total: number }>;
  readonly citation_accuracy: number;
  readonly predicate_agreement: number;
  readonly no_requirement_accuracy?: number;
  readonly invalid_records: number;
  readonly cost_usd: number;
  readonly error?: string;
}

export interface EvalReport {
  readonly prompt_version: string;
  readonly configs: ReadonlyArray<string>;
  readonly ran_at: string;
  readonly candidate_cases: number;
  readonly verified_cases: number;
  readonly cases: ReadonlyArray<CaseScore>;
  readonly totals: { precision: number; recall: number; citation_accuracy: number; predicate_agreement: number; field_accuracy: number; cost_usd: number };
}

export const loadGolden = (dir: string): ReadonlyArray<GoldenCase> =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as GoldenCase)
    : [];

const eq = (a: unknown, b: unknown) => {
  const canon = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x !== "object") ? canonicalJson([...v].sort()) : canonicalJson(v ?? null));
  return canon(a) === canon(b);
};

/** Do two predicates decide the same way on the expected predicate's scenarios and the predicted one's? */
export const predicateAgreement = (expected: Predicate, predicted: Predicate, dict: EngineApi["dictionary"]): number => {
  const fake = (p: Predicate) => generateScenarios("req_eval0000000000", 1, { applicability: p, trigger: { event: "work.started" }, effective_from: "2026-06-01" } as RequirementContent, dict);
  const scenarios = [...fake(expected), ...fake(predicted)];
  if (scenarios.length === 0) return referencedFacts(expected).length === 0 && referencedFacts(predicted).length === 0 ? 1 : 0;
  const agree = scenarios.filter((s) => evaluate(expected, s.facts).value === evaluate(predicted, s.facts).value).length;
  return agree / scenarios.length;
};

const scoreCase = (golden: GoldenCase, predicted: ReadonlyArray<RequirementContent>, invalid: number, engine: EngineApi, config: string, cost: number): CaseScore => {
  const used = new Set<number>();
  const fields: Record<string, { correct: number; total: number }> = {};
  const bump = (f: string, ok: boolean) => {
    fields[f] ??= { correct: 0, total: 0 };
    fields[f].total++;
    if (ok) fields[f].correct++;
  };
  let citeOk = 0;
  let citeTotal = 0;
  let predAgree = 0;
  let predCount = 0;
  let nrCorrect = 0;
  let nrTotal = 0;
  let matched = 0;
  for (const exp of golden.expected) {
    let best = -1;
    let bestScore = 0.35;
    predicted.forEach((p, i) => {
      if (used.has(i) || p.kind !== exp.kind || p.action_type !== exp.action_type) return;
      const s = (exp.key && p.key === exp.key ? 1 : 0) + similarity(exp.title, `${p.title} ${p.summary}`);
      if (s > bestScore) {
        bestScore = s;
        best = i;
      }
    });
    if (exp.kind === "no_requirement") nrTotal++;
    if (best < 0) continue;
    used.add(best);
    matched++;
    const p = predicted[best]!;
    if (exp.kind === "no_requirement") nrCorrect++;
    const f = exp.fields;
    if (f.lifecycle_stage) bump("lifecycle_stage", eq(f.lifecycle_stage, p.lifecycle_stage));
    if (f.phase) bump("phase", f.phase === p.phase);
    if (f.responsible_party) bump("responsible_party", eq(f.responsible_party, p.responsible_party));
    if (f.location_basis) bump("location_basis", eq(f.location_basis, p.location_basis));
    if (f.attaches_to) bump("attaches_to", f.attaches_to === p.attaches_to);
    if (f.trigger_event) bump("trigger", f.trigger_event === p.trigger.event);
    if (f.timing !== undefined) bump("timing", eq(f.timing && { ...f.timing, calendar: undefined }, p.timing && { ...p.timing, calendar: undefined }));
    if (f.risk_tier) bump("risk_tier", f.risk_tier === p.risk_tier);
    if (f.applicability) {
      predAgree += predicateAgreement(f.applicability, p.applicability, engine.dictionary);
      predCount++;
    }
    for (const c of p.citations) {
      citeTotal++;
      if (exp.supporting_nodes.some((n) => c.node_path === n || c.node_path.startsWith(`${n}/`))) citeOk++;
    }
  }
  const total = Object.values(fields).reduce((s, x) => s + x.total, 0);
  return {
    case_id: golden.case_id,
    config,
    expected: golden.expected.length,
    predicted: predicted.length,
    matched,
    precision: predicted.length ? matched / predicted.length : golden.expected.length ? 0 : 1,
    recall: golden.expected.length ? matched / golden.expected.length : 1,
    field_accuracy: fields,
    citation_accuracy: citeTotal ? citeOk / citeTotal : 0,
    predicate_agreement: predCount ? predAgree / predCount : 1,
    ...(nrTotal ? { no_requirement_accuracy: nrCorrect / nrTotal } : {}),
    invalid_records: invalid,
    cost_usd: cost,
    ...(total === 0 && matched > 0 ? {} : {}),
  };
};

export const runEval = (cases: ReadonlyArray<GoldenCase>, configs: ReadonlyArray<ModelConfig> = DEFAULT_CONFIGS) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const model = yield* ModelClient;
    const scores: CaseScore[] = [];
    for (const golden of cases) {
      const authority = engine.authorities.get(golden.authority_id);
      if (!authority) continue;
      const domains = engine.domains.filter((d) => golden.domains.includes(d.key));
      const excerpts = golden.sources.map((s) => ({
        source: { source_id: s.source_id, name: s.name, source_type: s.source_type, license_terms: { can_store: true, can_display_text: true, can_redistribute: true } } as Source,
        snapshot_id: `snap_golden_${s.source_id}`,
        doc: s.doc,
      }));
      const user = buildUserMessage({ mode: "coverage", authority, ancestors: [], domains, dictionary: engine.dictionary, excerpts, existing: [], related: [], key_prefix: "eval", char_budget: 160_000 });
      for (const config of configs) {
        const res = yield* Effect.either(model.complete({ config, prompt_version: PROMPT_VERSION, system: SYSTEM_PROMPTS[config.label] ?? SYSTEM_PROMPTS.A!, user, schema: EXTRACTION_SCHEMA }));
        if (res._tag === "Left") {
          scores.push({ ...scoreCase(golden, [], 0, engine, config.label, 0), error: `${res.left.reason}: ${res.left.message}` });
          continue;
        }
        const out = res.right.json as RawExtraction;
        const snapshots = new Map(excerpts.map((e) => [e.source.source_id, { snapshot_id: e.snapshot_id, doc: e.doc, can_display_text: true, can_redistribute: true }]));
        const converted = (out?.requirements ?? []).map((r) => convertDraft(r, { authority_id: golden.authority_id, layer: "public", dictionary: engine.dictionary, domains: engine.domains, snapshots, knownAuthorities: (id) => !!engine.authorities.get(id) }));
        const valid = converted.filter((c) => c.content).map((c) => c.content!);
        scores.push(scoreCase(golden, valid, converted.length - valid.length, engine, `${config.label}:${config.model}`, res.right.cost_usd));
      }
    }
    const ok = scores.filter((s) => !s.error);
    const avg = (f: (s: CaseScore) => number) => (ok.length ? ok.reduce((t, s) => t + f(s), 0) / ok.length : 0);
    const fieldAcc = (s: CaseScore) => {
      const v = Object.values(s.field_accuracy);
      const total = v.reduce((t, x) => t + x.total, 0);
      return total ? v.reduce((t, x) => t + x.correct, 0) / total : 0;
    };
    const report: EvalReport = {
      prompt_version: PROMPT_VERSION,
      configs: configs.map((c) => `${c.label}:${c.model}:${c.effort}`),
      ran_at: engine.now(),
      candidate_cases: cases.filter((c) => c.status === "candidate").length,
      verified_cases: cases.filter((c) => c.status === "verified").length,
      cases: scores,
      totals: {
        precision: avg((s) => s.precision),
        recall: avg((s) => s.recall),
        citation_accuracy: avg((s) => s.citation_accuracy),
        predicate_agreement: avg((s) => s.predicate_agreement),
        field_accuracy: avg(fieldAcc),
        cost_usd: scores.reduce((t, s) => t + s.cost_usd, 0),
      },
    };
    return report;
  });

export interface GateResult {
  readonly passed: boolean;
  readonly regressions: ReadonlyArray<string>;
}

/** Compare a report with the stored baseline. A drop larger than the threshold on any total fails. */
export const gate = (report: EvalReport, baseline: EvalReport | undefined, threshold = 0.03): GateResult => {
  if (!baseline) return { passed: true, regressions: [] };
  const regressions: string[] = [];
  for (const k of ["precision", "recall", "citation_accuracy", "predicate_agreement", "field_accuracy"] as const) {
    const drop = baseline.totals[k] - report.totals[k];
    if (drop > threshold) regressions.push(`${k}: ${baseline.totals[k].toFixed(3)} -> ${report.totals[k].toFixed(3)} (-${drop.toFixed(3)})`);
  }
  if (report.cases.some((c) => c.error)) regressions.push(`${report.cases.filter((c) => c.error).length} case run(s) errored`);
  return { passed: regressions.length === 0, regressions };
};

export const writeReport = (path: string, report: EvalReport) => writeFileSync(path, JSON.stringify(report, null, 2) + "\n");

/** Reviewer edits as a labelled dataset (GCL-EVL-04), ready to seed new golden cases. */
export const exportLabels = (engine: EngineApi) => engine.labels.list().map((l) => ({ ...l, key: engine.requirements.getVersion(l.requirement_id, l.final_version)?.content.key }));
