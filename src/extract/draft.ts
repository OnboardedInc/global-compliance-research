// From model output to a validated draft: parse the JSON-string fields,
// verify every citation against its snapshot, compute the proposed risk tier
// from the rubric, and validate against the requirement schema.

import { canonicalJson, sha256 } from "../domain/ids.ts";
import type { FactDictionary } from "../domain/Fact.ts";
import type { Predicate } from "../domain/Predicate.ts";
import { CITABLE_FIELDS, type Citation, type Layer, type ObligationDomain, type RequirementContent, type RiskTier } from "../domain/Requirement.ts";
import type { NormalizedDoc } from "../domain/Source.ts";
import { type ValidationIssue, decodeAndValidate } from "../domain/validate.ts";
import type { RawDraft } from "./prompts.ts";

// ---------------------------------------------------------------------------
// Risk rubric (GCL-EXT-08)
// ---------------------------------------------------------------------------

export const riskTierFromRubric = (r: RawDraft["risk_rubric"], kind: string): RiskTier => {
  if (kind === "no_requirement") return Math.max(1, Math.min(4, r.penalty_severity)) as RiskTier;
  let tier = Math.max(1, Math.min(4, Math.round(r.penalty_severity)));
  if (r.blocks_start) tier = Math.max(tier, 3);
  if (r.enforcement === "high" && r.litigation_exposure === "high") tier = Math.max(tier, 4);
  else if (r.enforcement === "high" || r.litigation_exposure === "high") tier = Math.max(tier, 3);
  return tier as RiskTier;
};

// ---------------------------------------------------------------------------
// Citation verification (GCL-EXT-02)
// ---------------------------------------------------------------------------

const norm = (s: string) =>
  s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Find a quote in text ignoring whitespace, case and quote style. Returns offsets in the original text. */
export const locateQuote = (text: string, quote: string): { start: number; end: number } | undefined => {
  const target = norm(quote);
  if (target.length < 4) return undefined;
  // Build the normalized text with a map back to original offsets.
  const map: number[] = [];
  let out = "";
  let lastSpace = true;
  for (let i = 0; i < text.length; i++) {
    let ch = text[i]!;
    if (/\s/.test(ch)) {
      if (lastSpace) continue;
      ch = " ";
      lastSpace = true;
    } else lastSpace = false;
    out += norm(ch) || ch.toLowerCase();
    map.push(i);
  }
  const at = out.indexOf(target);
  if (at < 0) return undefined;
  return { start: map[at]!, end: map[at + target.length - 1]! + 1 };
};

export interface CitationCheck {
  readonly verified: ReadonlyArray<Citation>;
  readonly failed: ReadonlyArray<{ field: string; source_id: string; node_path: string; quote: string; reason: string }>;
  readonly relocated: number;
}

export const verifyCitations = (
  raw: RawDraft["citations"],
  snapshots: ReadonlyMap<string, { snapshot_id: string; doc: NormalizedDoc }>,
): CitationCheck => {
  const verified: Citation[] = [];
  const failed: Array<CitationCheck["failed"][number]> = [];
  let relocated = 0;
  for (const c of raw) {
    const snap = snapshots.get(c.source_id);
    if (!snap) {
      failed.push({ ...c, reason: "source not provided in this extraction" });
      continue;
    }
    const nodePath = c.node_path.replace(/^\[|\]$/g, "");
    let node = snap.doc.nodes.find((n) => n.path === nodePath);
    let span = node && locateQuote(node.text, c.quote);
    if (!span) {
      // The quote may be real but attributed to the wrong node: search the whole snapshot.
      for (const n of snap.doc.nodes) {
        const s = locateQuote(n.text, c.quote);
        if (s) {
          node = n;
          span = s;
          relocated++;
          break;
        }
      }
    }
    if (!node || !span) {
      failed.push({ ...c, reason: node ? "quote not found in the cited node or anywhere in the snapshot" : "node path not in snapshot and quote not found" });
      continue;
    }
    const quote = node.text.slice(span.start, span.end);
    verified.push({
      field: c.field,
      source_id: c.source_id,
      snapshot_id: snap.snapshot_id,
      locator: c.locator,
      node_path: node.path,
      span,
      quote,
      quote_hash: sha256(norm(quote)),
      language: snap.doc.language,
    });
  }
  return { verified, failed, relocated };
};

/** Recheck a stored citation against its snapshot (used before Researched and in re-verification). */
export const citationHolds = (c: Citation, doc: NormalizedDoc | undefined): boolean => {
  const node = doc?.nodes.find((n) => n.path === c.node_path);
  if (!node) return false;
  return sha256(norm(node.text.slice(c.span.start, c.span.end))) === c.quote_hash;
};

/** Citable fields that carry a value but have no verified citation and no signed interpretation note. */
export const uncitedFields = (content: RequirementContent, opts: { requireSignedNotes: boolean } = { requireSignedNotes: true }): ReadonlyArray<string> => {
  const cited = new Set(content.citations.map((c) => c.field));
  const noted = new Set(content.interpretation_notes.filter((n) => !opts.requireSignedNotes || n.signed_by).map((n) => n.field));
  return CITABLE_FIELDS.filter((f) => {
    const v = (content as Record<string, unknown>)[f];
    const populated = v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0);
    // A no_requirement record makes claims only about kind and effective date.
    if (content.kind === "no_requirement" && f !== "kind") return false;
    return populated && !cited.has(f) && !noted.has(f);
  });
};

// ---------------------------------------------------------------------------
// Conversion
// ---------------------------------------------------------------------------

export interface DraftContext {
  readonly authority_id: string;
  readonly layer: Layer;
  readonly owner_tenant_id?: string;
  readonly dictionary: FactDictionary;
  readonly domains: ReadonlyArray<ObligationDomain>;
  readonly snapshots: ReadonlyMap<string, { snapshot_id: string; doc: NormalizedDoc; can_display_text: boolean; can_redistribute: boolean; attribution?: string }>;
  readonly knownAuthorities: (id: string) => boolean;
}

export interface ConvertedDraft {
  readonly raw: RawDraft;
  readonly content?: RequirementContent;
  readonly issues: ReadonlyArray<ValidationIssue>;
  readonly citations: CitationCheck;
  readonly uncited: ReadonlyArray<string>;
  readonly field_confidence: Record<string, number>;
}

const parseJsonField = (value: string | null | undefined, path: string, issues: ValidationIssue[]): unknown => {
  if (value === null || value === undefined || value.trim() === "") return undefined;
  try {
    return JSON.parse(value);
  } catch (e) {
    issues.push({ path, message: `Not valid JSON: ${String(e).slice(0, 120)}` });
    return undefined;
  }
};

/**
 * The model answers in the output schema's field names (trigger_event,
 * applicability_json...). Citations and notes name fields the same way, so
 * map them back to the record's own field names before any check uses them.
 */
const OUTPUT_FIELD_ALIASES: Readonly<Record<string, string>> = {
  trigger_event: "trigger",
  trigger_changed_facts: "trigger",
  applicability_json: "applicability",
  action_spec_json: "action_spec",
  recurrence_json: "recurrence",
};
export const canonicalField = (field: string) => {
  const base = field.trim().replace(/^content\./, "").split(/[.[]/)[0]!;
  return OUTPUT_FIELD_ALIASES[base] ?? base;
};

/** Accept an iCalendar RRULE where the model writes one, mapped to the record's recurrence shape. */
export const normalizeRecurrence = (value: unknown): unknown => {
  const r = value as { rule?: unknown } | undefined;
  const text = typeof value === "string" ? value : typeof r?.rule === "string" && /FREQ=/i.test(r.rule) ? r.rule : undefined;
  if (!text) return value;
  const parts = Object.fromEntries(text.replace(/^RRULE:/i, "").split(";").map((kv) => kv.split("=") as [string, string]).map(([k, v]) => [k.toUpperCase(), v]));
  const interval = Number(parts.INTERVAL ?? 1);
  switch ((parts.FREQ ?? "").toUpperCase()) {
    case "YEARLY":
      return parts.BYMONTH && parts.BYMONTHDAY
        ? { rule: "annual", month: Number(parts.BYMONTH), day: Number(parts.BYMONTHDAY) }
        : { rule: "every", every: { value: interval, unit: "years" } };
    case "MONTHLY":
      return { rule: "every", every: { value: interval, unit: "months" } };
    case "DAILY":
      return { rule: "every", every: { value: interval, unit: "days" } };
    case "WEEKLY":
      return { rule: "every", every: { value: 7 * interval, unit: "days" } };
    default:
      return value;
  }
};

export const convertDraft = (input: RawDraft, ctx: DraftContext): ConvertedDraft => {
  const raw: RawDraft = {
    ...input,
    citations: input.citations.map((c) => ({ ...c, field: canonicalField(c.field) })),
    interpretation_notes: input.interpretation_notes.map((n) => ({ ...n, field: canonicalField(n.field) })),
  };
  const issues: ValidationIssue[] = [];
  const citations = verifyCitations(raw.citations, ctx.snapshots);
  const action_spec = parseJsonField(raw.action_spec_json, "action_spec_json", issues) ?? {};
  const applicability = (parseJsonField(raw.applicability_json, "applicability_json", issues) ?? { and: [] }) as Predicate;
  const recurrence = normalizeRecurrence(
    raw.recurrence_json && /^\s*(RRULE:)?FREQ=/i.test(raw.recurrence_json) ? raw.recurrence_json.trim() : parseJsonField(raw.recurrence_json, "recurrence_json", issues),
  );
  // Display rights travel with the record from the most restrictive cited source (GCL-DAT-03).
  const cited = [...new Set(citations.verified.map((c) => c.source_id))].map((id) => ctx.snapshots.get(id)!);
  const display_rights = cited.length
    ? {
        can_display_text: cited.every((s) => s.can_display_text),
        can_redistribute: cited.every((s) => s.can_redistribute),
        attribution: [...new Set(cited.map((s) => s.attribution).filter(Boolean))].join("; ") || undefined,
      }
    : undefined;

  const candidate = {
    key: raw.key,
    authority_id: ctx.authority_id,
    layer: ctx.layer,
    owner_tenant_id: ctx.owner_tenant_id,
    kind: raw.kind,
    obligation_domain: raw.obligation_domain,
    title: raw.title,
    summary: raw.summary,
    action_type: raw.action_type,
    action_spec,
    lifecycle_stage: raw.lifecycle_stage,
    phase: raw.phase,
    trigger: { event: raw.trigger_event, ...(raw.trigger_changed_facts.length ? { changed_facts: raw.trigger_changed_facts } : {}) },
    applicability,
    fact_dictionary_version: ctx.dictionary.version,
    location_basis: raw.location_basis,
    attaches_to: raw.attaches_to,
    responsible_party: raw.responsible_party,
    timing: raw.timing ? { ...raw.timing } : undefined,
    recurrence,
    evidence: raw.evidence ? { artifacts: raw.evidence.artifacts, ...(raw.evidence.retention_period ? { retention_period: raw.evidence.retention_period } : {}) } : undefined,
    forms: raw.forms.length ? raw.forms.map((f) => ({ form_id: f.form_id, title: f.title, ...(f.edition ? { edition: f.edition } : {}) })) : undefined,
    penalty: raw.penalty
      ? { text: raw.penalty.text, ...(raw.penalty.citation_locator ? { citation_locator: raw.penalty.citation_locator } : {}), severity: Math.max(1, Math.min(4, raw.penalty.severity)) }
      : undefined,
    risk_tier: riskTierFromRubric(raw.risk_rubric, raw.kind),
    relations: raw.relations.length ? raw.relations.map((r) => ({ type: r.type, key: r.key, rationale: r.rationale })) : undefined,
    effective_from: raw.effective_from,
    effective_to: raw.effective_to || undefined,
    citations: citations.verified,
    interpretation_notes: raw.interpretation_notes.map((n) => ({ field: n.field, note: n.note, basis: n.basis })),
    display_rights,
  };
  // Strip undefined so excess-property checks see a clean object.
  const clean = JSON.parse(canonicalJson(candidate));
  const result = decodeAndValidate(clean, { dictionary: ctx.dictionary, domains: ctx.domains, knownAuthorities: ctx.knownAuthorities });
  issues.push(...(result.ok ? [] : result.issues));
  const content = result.content;
  const field_confidence = Object.fromEntries(raw.field_confidence.map((f) => [f.field, Math.max(0, Math.min(1, f.confidence))]));
  return {
    raw: input,
    content: issues.length === 0 ? content : undefined,
    issues,
    citations,
    uncited: content ? uncitedFields(content, { requireSignedNotes: false }) : [],
    field_confidence,
  };
};
