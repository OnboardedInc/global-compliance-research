// Scenario drafts (GCL-TST-01..03). Generated deterministically from the
// predicate, confirmed by the reviewer during verification. Each scenario is a
// fact set, an event and a date, with the expected status. The minimum set:
// one where it applies, one where it doesn't, one at each threshold, and one
// that is conditional on a missing fact.

import type { FactDictionary } from "../domain/Fact.ts";
import { factIndex } from "../domain/Fact.ts";
import { type Facts, type Predicate, boundaries, evaluate, referencedFacts } from "../domain/Predicate.ts";
import type { RequirementContent } from "../domain/Requirement.ts";
import type { Scenario } from "../domain/Review.ts";
import { addDays } from "../registry/calendars.ts";

const literals = (p: Predicate, out = new Map<string, Set<unknown>>()) => {
  const add = (k: string, v: unknown) => out.set(k, (out.get(k) ?? new Set()).add(v));
  const walk = (n: Predicate) => {
    if ("and" in n) return n.and.forEach(walk);
    if ("or" in n) return n.or.forEach(walk);
    if ("not" in n) return walk(n.not);
    if ("exists" in n) return;
    if ("count_where" in n) return;
    if ("in" in n) return n.in[1].forEach((v) => add(n.in[0], v));
    if ("between" in n) {
      add(n.between[0], n.between[1]);
      add(n.between[0], n.between[2]);
      return;
    }
    const [k, v] = Object.values(n)[0] as [string, unknown];
    add(k, v);
  };
  walk(p);
  return out;
};

const step = (v: number | string, dir: 1 | -1): number | string =>
  typeof v === "number" ? v + dir : /^\d{4}-\d{2}-\d{2}$/.test(v) ? addDays(v, dir) : v;

/** Candidate values per fact: literals, their neighbours, allowed values, and type defaults. */
const candidates = (p: Predicate, dict: FactDictionary): Map<string, unknown[]> => {
  const index = factIndex(dict);
  const lits = literals(p);
  const out = new Map<string, unknown[]>();
  for (const key of referencedFacts(p)) {
    const def = index.get(key);
    const vals = new Set<unknown>(lits.get(key) ?? []);
    switch (def?.type) {
      case "boolean":
        vals.add(true).add(false);
        break;
      case "enum":
        def.allowed_values?.forEach((v) => vals.add(v));
        break;
      case "number":
      case "date":
        for (const v of [...vals]) {
          vals.add(step(v as number | string, 1));
          vals.add(step(v as number | string, -1));
        }
        if (vals.size === 0) vals.add(def.type === "number" ? 0 : "2026-01-01");
        break;
      case "string": {
        vals.add("__other__");
        break;
      }
      case "authority_set": {
        const ids = [...vals].filter((v): v is string => typeof v === "string");
        out.set(key, [ids, []]);
        continue;
      }
      case "code_list":
      case "credential_list": {
        const ids = [...vals].filter((v): v is string => typeof v === "string");
        out.set(key, [ids, ["__none__"]]);
        continue;
      }
      case "record_list":
        out.set(key, [[], [{ authority_id: "__any__", count: 1000, kind: "__any__" }]]);
        continue;
    }
    out.set(key, [...vals]);
  }
  // within_authority facts need the authority itself in the set.
  const walk = (n: Predicate) => {
    if ("and" in n) return n.and.forEach(walk);
    if ("or" in n) return n.or.forEach(walk);
    if ("not" in n) return walk(n.not);
    if ("within_authority" in n) {
      const [k, a] = n.within_authority;
      const cur = (out.get(k) ?? [[], []]) as string[][];
      out.set(k, [[...new Set([...(cur[0] ?? []), a])], []]);
    }
  };
  walk(p);
  return out;
};

/** Search fact combinations for one that evaluates to the target. Bounded and deterministic. */
const find = (p: Predicate, cands: Map<string, unknown[]>, target: true | false, base: Facts = {}): Facts | undefined => {
  const keys = [...cands.keys()];
  const sizes = keys.map((k) => cands.get(k)!.length);
  const total = sizes.reduce((a, b) => a * b, 1);
  const limit = Math.min(total, 4096);
  for (let i = 0; i < limit; i++) {
    let n = total <= 4096 ? i : Math.floor((i * 2654435761) % total);
    const facts: Record<string, unknown> = { ...base };
    keys.forEach((k, j) => {
      const opts = cands.get(k)!;
      facts[k] = opts[n % sizes[j]!];
      n = Math.floor(n / sizes[j]!);
    });
    if (evaluate(p, facts).value === target) return facts;
  }
  return undefined;
};

export const generateScenarios = (requirement_id: string, version: number, content: RequirementContent, dict: FactDictionary): ReadonlyArray<Scenario> => {
  const p = content.applicability;
  const event = content.trigger.event;
  const as_of = content.effective_from > "2026-01-01" ? content.effective_from : "2026-06-01";
  const out: Scenario[] = [];
  const mk = (name: string, kind: Scenario["kind"], facts: Facts, expected: Scenario["expected_status"], missing?: ReadonlyArray<string>): Scenario => ({
    scenario_id: `scn_${requirement_id.slice(4, 14)}_${version}_${out.length + 1}`,
    requirement_id,
    version,
    name,
    kind,
    facts: { ...facts },
    event,
    as_of,
    expected_status: expected,
    ...(missing ? { expected_missing_facts: [...missing] } : {}),
  });
  if (referencedFacts(p).length === 0) {
    out.push(mk("Applies with no conditions", "applies", {}, "applies"));
    return out;
  }
  const cands = candidates(p, dict);
  const yes = find(p, cands, true);
  const no = find(p, cands, false);
  if (yes) out.push(mk("Applies", "applies", yes, "applies"));
  if (no) out.push(mk("Does not apply", "not_applies", no, "not_applicable"));
  // Boundaries: at the threshold and one step either side, starting from an applying fact set.
  for (const b of boundaries(p)) {
    if (!yes) break;
    for (const v of [b.value, step(b.value, -1), step(b.value, 1)]) {
      const facts = { ...yes, [b.fact]: v };
      const r = evaluate(p, facts);
      if (r.value === "unknown") continue;
      out.push(mk(`Boundary: ${b.fact} = ${String(v)} (${b.op} ${String(b.value)})`, "boundary", facts, r.value ? "applies" : "not_applicable"));
    }
  }
  // Conditional: drop each fact from the applying set until the result becomes unknown.
  if (yes) {
    for (const k of Object.keys(yes)) {
      const facts = { ...yes };
      delete facts[k];
      const r = evaluate(p, facts);
      if (r.value === "unknown") {
        out.push(mk(`Conditional on ${r.missing.join(", ")}`, "conditional", facts, "conditional", r.missing));
        break;
      }
    }
  }
  return out;
};

/** Run a scenario against a predicate. Used when a reviewer edits applicability after confirming scenarios. */
export const scenarioPasses = (s: Scenario, p: Predicate): boolean => {
  const r = evaluate(p, s.facts);
  const status = r.value === "unknown" ? "conditional" : r.value ? "applies" : "not_applicable";
  if (status !== s.expected_status) return false;
  if (s.expected_missing_facts && status === "conditional") return s.expected_missing_facts.every((f) => r.missing.includes(f));
  return true;
};
