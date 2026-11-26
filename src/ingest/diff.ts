// Structural change detection (GCL-CHG-01, GCL-CHG-02).
//
// Diffs run node by node, within sections, so re-flowed layout, renumbered
// HTML paragraphs and whitespace don't show up as legal changes. Each diff
// is then classified by rules; low-confidence results can be sent to a model
// classifier (see extract/classifyChange.ts), and every classification
// records who made it and how sure it was.

import type { ChangeClass, DocNode, NodeDiff, NormalizedDoc, SourceType } from "../domain/Source.ts";

const canon = (s: string) =>
  s
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\s*([.,;:!?)])/g, "$1")
    .trim();

const tokens = (s: string) => new Set(canon(s).split(/[^a-z0-9§$%]+/).filter(Boolean));

export const similarity = (a: string, b: string): number => {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 && tb.size === 0) return 1;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
};

const parentOf = (path: string) => {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
};

/** Longest common subsequence of two node lists by canonical text. */
const lcsPairs = (a: ReadonlyArray<DocNode>, b: ReadonlyArray<DocNode>): Array<[number, number]> => {
  const n = a.length;
  const m = b.length;
  const ca = a.map((x) => canon(x.text));
  const cb = b.map((x) => canon(x.text));
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i]![j] = ca[i] === cb[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ca[i] === cb[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
};

export const diffDocs = (before: NormalizedDoc, after: NormalizedDoc): ReadonlyArray<NodeDiff> => {
  const group = (doc: NormalizedDoc) => {
    const g = new Map<string, DocNode[]>();
    for (const node of doc.nodes) {
      const key = node.kind === "section" ? `§${node.path}` : parentOf(node.path);
      g.set(key, [...(g.get(key) ?? []), node]);
    }
    return g;
  };
  const gb = group(before);
  const ga = group(after);
  const diffs: NodeDiff[] = [];
  const unmatchedBefore: DocNode[] = [];
  const unmatchedAfter: DocNode[] = [];

  for (const key of new Set([...gb.keys(), ...ga.keys()])) {
    const bs = gb.get(key) ?? [];
    const as = ga.get(key) ?? [];
    const pairs = lcsPairs(bs, as);
    const mb = new Set(pairs.map((p) => p[0]));
    const ma = new Set(pairs.map((p) => p[1]));
    for (const [i, j] of pairs) {
      // Same text, different path: renumbering. Kept so citations can follow it.
      if (bs[i]!.path !== as[j]!.path) diffs.push({ path: bs[i]!.path, change: "moved", before: bs[i]!.path, after: as[j]!.path, similarity: 1 });
    }
    const restB = bs.filter((_, i) => !mb.has(i));
    const restA = as.filter((_, j) => !ma.has(j));
    // Pair leftovers in order when they look like edits of each other.
    const usedA = new Set<number>();
    for (const nb of restB) {
      let best = -1;
      let bestSim = 0;
      restA.forEach((na, j) => {
        if (usedA.has(j)) return;
        const s = nb.path === na.path ? Math.max(0.5, similarity(nb.text, na.text)) : similarity(nb.text, na.text);
        if (s > bestSim) {
          bestSim = s;
          best = j;
        }
      });
      if (best >= 0 && bestSim >= 0.45) {
        usedA.add(best);
        diffs.push({ path: nb.path, change: "modified", before: nb.text, after: restA[best]!.text, similarity: Math.round(bestSim * 100) / 100 });
      } else unmatchedBefore.push(nb);
    }
    restA.forEach((na, j) => {
      if (!usedA.has(j)) unmatchedAfter.push(na);
    });
  }

  // Text that moved between sections is a move, not a removal plus an addition.
  const afterByText = new Map<string, DocNode[]>();
  for (const n of unmatchedAfter) afterByText.set(canon(n.text), [...(afterByText.get(canon(n.text)) ?? []), n]);
  for (const nb of unmatchedBefore) {
    const candidates = afterByText.get(canon(nb.text));
    const na = candidates?.shift();
    if (na) diffs.push({ path: nb.path, change: "moved", before: nb.path, after: na.path, similarity: 1 });
    else diffs.push({ path: nb.path, change: "removed", before: nb.text });
  }
  for (const list of afterByText.values()) for (const na of list) diffs.push({ path: na.path, change: "added", after: na.text });

  return diffs.sort((x, y) => x.path.localeCompare(y.path));
};

export interface Classification {
  readonly classification: ChangeClass;
  readonly confidence: number;
  readonly classified_by: string;
  readonly reasons: ReadonlyArray<string>;
  readonly edition?: { before?: string; after: string };
}

export const RULES_CLASSIFIER = "rules@1";

const DATE_RE = /\b(effective|operative|beginning|on or after|no later than|until)\b|\b(19|20)\d{2}\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}/i;
const REPEAL_RE = /\[\s*reserved\s*\]|\brepealed\b|\bremoved and reserved\b/i;

const editionValue = (doc: NormalizedDoc) =>
  doc.editions.find((e) => e.label === "edition" || e.label === "revision" || e.label === "poster_revised")?.value;

/** Rule-based classification of a diff set. Low confidence means "ask a model or a person". */
export const classifyDiffs = (
  diffs: ReadonlyArray<NodeDiff>,
  ctx: { before: NormalizedDoc; after: NormalizedDoc; source_type: SourceType },
): Classification => {
  const reasons: string[] = [];
  const be = editionValue(ctx.before);
  const ae = editionValue(ctx.after);
  if (ae && be !== ae && (ctx.source_type === "form_library" || ctx.source_type === "poster_library")) {
    const cls: ChangeClass = ctx.source_type === "form_library" ? "form_new_version" : "poster_new_version";
    return { classification: cls, confidence: 0.9, classified_by: RULES_CLASSIFIER, reasons: [`edition marker changed: ${be ?? "none"} -> ${ae}`], edition: { before: be, after: ae } };
  }
  const substantive = diffs.filter((d) => {
    if (d.change === "moved") return false;
    if (d.change === "modified" && canon(d.before ?? "") === canon(d.after ?? "")) return false;
    return true;
  });
  if (substantive.length === 0) {
    reasons.push(diffs.length ? "only renumbering, whitespace or punctuation changed" : "no node changed");
    return { classification: "cosmetic", confidence: 0.95, classified_by: RULES_CLASSIFIER, reasons };
  }
  const added = substantive.filter((d) => d.change === "added");
  const removed = substantive.filter((d) => d.change === "removed");
  const modified = substantive.filter((d) => d.change === "modified");

  if ([...added, ...modified].some((d) => REPEAL_RE.test(d.after ?? "")) || (removed.length > 0 && added.length === 0 && modified.length === 0)) {
    return { classification: "repeal", confidence: 0.75, classified_by: RULES_CLASSIFIER, reasons: ["text removed or marked reserved/repealed"] };
  }
  if (modified.length > 0 && added.length === 0 && removed.length === 0) {
    const dateOnly = modified.every((d) => {
      const strip = (s: string) => canon(s).replace(/\b(19|20)\d{2}\b|\d{1,2}\/\d{1,2}\/\d{2,4}|\b(january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2}/g, "#");
      return strip(d.before ?? "") === strip(d.after ?? "") && DATE_RE.test(d.after ?? "");
    });
    if (dateOnly) return { classification: "effective_date_change", confidence: 0.8, classified_by: RULES_CLASSIFIER, reasons: ["only dates changed in modified text"] };
    const minSim = Math.min(...modified.map((d) => d.similarity ?? 0));
    return {
      classification: "substantive_text",
      // Small edits to long text are where rules are least sure.
      confidence: minSim > 0.9 ? 0.6 : 0.8,
      classified_by: RULES_CLASSIFIER,
      reasons: [`${modified.length} node(s) changed wording (min similarity ${minSim})`],
    };
  }
  if (added.length > 0 && modified.length === 0 && removed.length === 0) {
    return { classification: "new_provision", confidence: 0.75, classified_by: RULES_CLASSIFIER, reasons: [`${added.length} node(s) added`] };
  }
  return {
    classification: "substantive_text",
    confidence: 0.7,
    classified_by: RULES_CLASSIFIER,
    reasons: [`${added.length} added, ${removed.length} removed, ${modified.length} modified`],
  };
};

/** Classes that always go to extraction, cited or not. */
export const ROUTED_CLASSES: ReadonlySet<ChangeClass> = new Set([
  "substantive_text",
  "new_provision",
  "repeal",
  "form_new_version",
  "poster_new_version",
  "effective_date_change",
  "pending_bill",
  "proposed_rule",
  "initial_capture",
]);
