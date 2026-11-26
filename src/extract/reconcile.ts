// Dual-run reconciliation (GCL-EXT-04). Two independent extractions of the
// same sources are paired record by record and compared field by field.
// Agreement raises confidence; disagreement is kept for the reviewer, who sees
// both values side by side.

import { canonicalJson } from "../domain/ids.ts";
import { REVIEWABLE_FIELDS, type RequirementContent } from "../domain/Requirement.ts";
import { similarity } from "../ingest/diff.ts";
import type { ConvertedDraft } from "./draft.ts";

export interface Reconciled {
  readonly primary: ConvertedDraft;
  readonly secondary?: ConvertedDraft;
  readonly agreed: ReadonlyArray<string>;
  readonly disagreed: ReadonlyArray<string>;
  /** The other run's value for each disagreed field. */
  readonly alternatives: Readonly<Record<string, unknown>>;
  readonly origin: "both" | "only_a" | "only_b";
  readonly confidence: Readonly<Record<string, number>>;
}

const TEXT_FIELDS = new Set(["title", "summary"]);

/** Order-insensitive comparison for arrays of scalars (stages, parties...). */
const canonValue = (v: unknown): string => {
  if (Array.isArray(v) && v.every((x) => typeof x !== "object")) return canonicalJson([...v].sort());
  return canonicalJson(v ?? null);
};

const fieldsAgree = (field: string, a: unknown, b: unknown): boolean => {
  if (TEXT_FIELDS.has(field)) return similarity(String(a ?? ""), String(b ?? "")) >= 0.5;
  if (field === "relations") {
    const keys = (v: unknown) => canonicalJson(((v as Array<{ type: string; key: string }>) ?? []).map((r) => `${r.type}:${r.key}`).sort());
    return keys(a) === keys(b);
  }
  return canonValue(a) === canonValue(b);
};

const pairScore = (a: RequirementContent, b: RequirementContent): number => {
  if (a.key === b.key) return 1;
  if (a.kind !== b.kind || a.action_type !== b.action_type || a.obligation_domain !== b.obligation_domain) return 0;
  return 0.4 + 0.6 * similarity(`${a.title} ${a.summary}`, `${b.title} ${b.summary}`);
};

export const reconcile = (runA: ReadonlyArray<ConvertedDraft>, runB: ReadonlyArray<ConvertedDraft>): ReadonlyArray<Reconciled> => {
  const a = runA.filter((d) => d.content);
  const b = runB.filter((d) => d.content);
  const used = new Set<number>();
  const out: Reconciled[] = [];
  for (const da of a) {
    let best = -1;
    let bestScore = 0.6;
    b.forEach((db, j) => {
      if (used.has(j)) return;
      const s = pairScore(da.content!, db.content!);
      if (s > bestScore) {
        bestScore = s;
        best = j;
      }
    });
    if (best < 0) {
      out.push({ primary: da, agreed: [], disagreed: [], alternatives: {}, origin: "only_a", confidence: confidenceFor(da, [], []) });
      continue;
    }
    used.add(best);
    const db = b[best]!;
    const agreed: string[] = [];
    const disagreed: string[] = [];
    const alternatives: Record<string, unknown> = {};
    for (const field of REVIEWABLE_FIELDS) {
      const va = (da.content as Record<string, unknown>)[field];
      const vb = (db.content as Record<string, unknown>)[field];
      if (fieldsAgree(field, va, vb)) agreed.push(field);
      else {
        disagreed.push(field);
        alternatives[field] = vb;
      }
    }
    // The run with fewer failed citations leads.
    const primary = da.citations.failed.length <= db.citations.failed.length ? da : db;
    const secondary = primary === da ? db : da;
    if (primary !== da) for (const f of disagreed) alternatives[f] = (da.content as Record<string, unknown>)[f];
    out.push({ primary, secondary, agreed, disagreed, alternatives, origin: "both", confidence: confidenceFor(primary, agreed, disagreed, secondary) });
  }
  b.forEach((db, j) => {
    if (!used.has(j)) out.push({ primary: db, agreed: [], disagreed: [], alternatives: {}, origin: "only_b", confidence: confidenceFor(db, [], []) });
  });
  return out;
};

const confidenceFor = (d: ConvertedDraft, agreed: ReadonlyArray<string>, disagreed: ReadonlyArray<string>, other?: ConvertedDraft): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const field of REVIEWABLE_FIELDS) {
    const stated = [d.field_confidence[field], other?.field_confidence[field]].filter((x): x is number => x !== undefined);
    const self = stated.length ? stated.reduce((s, x) => s + x, 0) / stated.length : 0.7;
    const base = agreed.includes(field) ? 0.9 : disagreed.includes(field) ? 0.3 : 0.5;
    let c = (base + self) / 2;
    if (d.uncited.includes(field)) c = Math.min(c, 0.3);
    out[field] = Math.round(c * 100) / 100;
  }
  return out;
};
