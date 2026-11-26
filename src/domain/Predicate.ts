// The applicability predicate language (spec 6.2, 6.3).
//
// A predicate is a typed JSON AST over Fact Dictionary facts. It is checked
// statically against the dictionary before it can be saved (GCL-PRD-03) and
// evaluated with three-valued logic: a missing fact makes a branch unknown,
// never false (GCL-RES-01). Evaluation is a pure function of the predicate and
// the facts: no model, network or clock (GCL-PRD-04).
//
// This is the "new AST that compiles to the Ontology DSL later" option from
// open decision 17.3. If Ben chooses the DSL, `compile` targets go here.

import { Schema } from "effect";

import { type FactDefinition, type FactDictionary, type FactType, factIndex } from "./Fact.ts";

export type Literal = string | number | boolean;
export type CompareOp = "gt" | "gte" | "lt" | "lte";

export type Predicate =
  | { readonly and: ReadonlyArray<Predicate> }
  | { readonly or: ReadonlyArray<Predicate> }
  | { readonly not: Predicate }
  | { readonly eq: readonly [string, Literal] }
  | { readonly neq: readonly [string, Literal] }
  | { readonly in: readonly [string, ReadonlyArray<Literal>] }
  | { readonly gt: readonly [string, number | string] }
  | { readonly gte: readonly [string, number | string] }
  | { readonly lt: readonly [string, number | string] }
  | { readonly lte: readonly [string, number | string] }
  | { readonly between: readonly [string, number | string, number | string] }
  | { readonly exists: string }
  | { readonly within_authority: readonly [string, string] }
  | { readonly has_code: readonly [string, string] }
  | { readonly has_credential: readonly [string, string] }
  | {
      readonly count_where: {
        readonly fact: string;
        readonly where: Predicate;
        readonly op: CompareOp | "eq";
        readonly value: number;
      };
    };

const Lit = Schema.Union(Schema.String, Schema.Number, Schema.Boolean);
const Ordinal = Schema.Union(Schema.Number, Schema.String);
const Cmp = (key: CompareOp) => Schema.Struct({ [key]: Schema.Tuple(Schema.String, Ordinal) });

export const Predicate: Schema.Schema<Predicate> = Schema.Union(
  Schema.Struct({ and: Schema.Array(Schema.suspend((): Schema.Schema<Predicate> => Predicate)) }),
  Schema.Struct({ or: Schema.Array(Schema.suspend((): Schema.Schema<Predicate> => Predicate)) }),
  Schema.Struct({ not: Schema.suspend((): Schema.Schema<Predicate> => Predicate) }),
  Schema.Struct({ eq: Schema.Tuple(Schema.String, Lit) }),
  Schema.Struct({ neq: Schema.Tuple(Schema.String, Lit) }),
  Schema.Struct({ in: Schema.Tuple(Schema.String, Schema.Array(Lit)) }),
  Cmp("gt"),
  Cmp("gte"),
  Cmp("lt"),
  Cmp("lte"),
  Schema.Struct({ between: Schema.Tuple(Schema.String, Ordinal, Ordinal) }),
  Schema.Struct({ exists: Schema.String }),
  Schema.Struct({ within_authority: Schema.Tuple(Schema.String, Schema.String) }),
  Schema.Struct({ has_code: Schema.Tuple(Schema.String, Schema.String) }),
  Schema.Struct({ has_credential: Schema.Tuple(Schema.String, Schema.String) }),
  Schema.Struct({
    count_where: Schema.Struct({
      fact: Schema.String,
      where: Schema.suspend((): Schema.Schema<Predicate> => Predicate),
      op: Schema.Literal("gt", "gte", "lt", "lte", "eq"),
      value: Schema.Number,
    }),
  }),
) as unknown as Schema.Schema<Predicate>;

/** A predicate that is always true: applies with no conditions. */
export const ALWAYS: Predicate = { and: [] };

const opOf = (p: Predicate): string => Object.keys(p)[0]!;

// ---------------------------------------------------------------------------
// Static type checking (GCL-PRD-03)
// ---------------------------------------------------------------------------

export interface TypeError {
  readonly path: string;
  readonly message: string;
}

type FieldLookup = (key: string) => { type: FactType; allowed_values?: ReadonlyArray<string> | undefined } | undefined;

const isDate = (v: unknown): boolean => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

export const typeCheck = (predicate: Predicate, dict: FactDictionary): ReadonlyArray<TypeError> => {
  const index = factIndex(dict);
  const errors: TypeError[] = [];
  const top: FieldLookup = (key) => index.get(key);
  check(predicate, "$", top, errors, index);
  return errors;
};

const check = (
  p: Predicate,
  path: string,
  lookup: FieldLookup,
  errors: TypeError[],
  index: Map<string, FactDefinition>,
): void => {
  const op = opOf(p);
  const err = (message: string) => errors.push({ path: `${path}.${op}`, message });
  const fact = (key: string, allowed: ReadonlyArray<FactType>) => {
    const def = lookup(key);
    if (!def) {
      err(`Unknown fact "${key}". Propose it as a new fact instead of mapping to a near match.`);
      return undefined;
    }
    if (!allowed.includes(def.type)) {
      err(`Fact "${key}" has type ${def.type}; operator ${op} needs ${allowed.join(" or ")}.`);
      return undefined;
    }
    return def;
  };
  const literalFits = (def: { type: FactType; allowed_values?: ReadonlyArray<string> | undefined }, v: Literal) => {
    switch (def.type) {
      case "boolean":
        if (typeof v !== "boolean") err(`Expected a boolean literal, got ${JSON.stringify(v)}.`);
        break;
      case "number":
        if (typeof v !== "number") err(`Expected a number literal, got ${JSON.stringify(v)}.`);
        break;
      case "date":
        if (!isDate(v)) err(`Expected a YYYY-MM-DD date literal, got ${JSON.stringify(v)}.`);
        break;
      case "enum":
        if (typeof v !== "string" || !def.allowed_values?.includes(v))
          err(`${JSON.stringify(v)} is not an allowed value (${def.allowed_values?.join(", ")}).`);
        break;
      case "string":
        if (typeof v !== "string") err(`Expected a string literal, got ${JSON.stringify(v)}.`);
        break;
      default:
        break;
    }
  };

  if ("and" in p || "or" in p) {
    const items = "and" in p ? p.and : p.or;
    items.forEach((child, i) => check(child, `${path}.${op}[${i}]`, lookup, errors, index));
    return;
  }
  if ("not" in p) return check(p.not, `${path}.not`, lookup, errors, index);
  if ("eq" in p || "neq" in p) {
    const [key, v] = "eq" in p ? p.eq : p.neq;
    const def = fact(key, ["string", "enum", "boolean", "number", "date"]);
    if (def) literalFits(def, v);
    return;
  }
  if ("in" in p) {
    const [key, values] = p.in;
    const def = fact(key, ["string", "enum", "number"]);
    if (def) values.forEach((v) => literalFits(def, v));
    if (values.length === 0) err("`in` needs at least one value.");
    return;
  }
  if ("gt" in p || "gte" in p || "lt" in p || "lte" in p) {
    const [key, v] = ("gt" in p ? p.gt : "gte" in p ? p.gte : "lt" in p ? p.lt : p.lte) as readonly [string, number | string];
    const def = fact(key, ["number", "date"]);
    if (def) literalFits(def, v);
    return;
  }
  if ("between" in p) {
    const [key, lo, hi] = p.between;
    const def = fact(key, ["number", "date"]);
    if (def) {
      literalFits(def, lo);
      literalFits(def, hi);
      if (lo > hi) err("`between` lower bound is above the upper bound.");
    }
    return;
  }
  if ("exists" in p) {
    if (!lookup(p.exists)) err(`Unknown fact "${p.exists}".`);
    return;
  }
  if ("within_authority" in p) {
    fact(p.within_authority[0], ["authority_set"]);
    return;
  }
  if ("has_code" in p) {
    fact(p.has_code[0], ["code_list"]);
    return;
  }
  if ("has_credential" in p) {
    fact(p.has_credential[0], ["credential_list"]);
    return;
  }
  if ("count_where" in p) {
    const { fact: key, where } = p.count_where;
    const def = fact(key, ["record_list"]);
    if (!def) return;
    const fields = index.get(key)?.item_fields ?? {};
    const itemLookup: FieldLookup = (k) =>
      k.startsWith("item.") ? fields[k.slice(5)] : index.get(k);
    check(where, `${path}.count_where.where`, itemLookup, errors, index);
    return;
  }
  errors.push({ path, message: `Unknown operator "${op}".` });
};

// ---------------------------------------------------------------------------
// Three-valued evaluation (GCL-RES-01..03)
// ---------------------------------------------------------------------------

export type Tri = true | false | "unknown";

export interface TraceStep {
  readonly path: string;
  readonly op: string;
  readonly fact?: string;
  readonly value: Tri;
}

export interface EvalResult {
  readonly value: Tri;
  /** Facts whose absence left the result unknown. Empty when the result is decided. */
  readonly missing: ReadonlyArray<string>;
  readonly trace: ReadonlyArray<TraceStep>;
}

export type Facts = Readonly<Record<string, unknown>>;

export const evaluate = (predicate: Predicate, facts: Facts): EvalResult => {
  const trace: TraceStep[] = [];
  const { value, missing } = evalNode(predicate, facts, "$", trace);
  return { value, missing: value === "unknown" ? [...missing].sort() : [], trace };
};

const has = (facts: Facts, key: string) => facts[key] !== undefined && facts[key] !== null;

const compare = (a: unknown, b: number | string, op: CompareOp | "eq"): boolean => {
  const x = a as number | string;
  switch (op) {
    case "gt":
      return x > b;
    case "gte":
      return x >= b;
    case "lt":
      return x < b;
    case "lte":
      return x <= b;
    case "eq":
      return x === b;
  }
};

/** Hierarchical code match: NAICS "62" matches "6221"; SOC "29-0000" matches "29-1141". */
export const codeMatches = (pattern: string, value: string): boolean => {
  const norm = (s: string) => s.replace(/[^0-9A-Za-z]/g, "");
  const pat = norm(pattern).replace(/0+$/, "");
  return pat.length === 0 ? true : norm(value).startsWith(pat);
};

const evalNode = (p: Predicate, facts: Facts, path: string, trace: TraceStep[]): { value: Tri; missing: Set<string> } => {
  const op = opOf(p);
  const leaf = (fact: string, value: Tri) => {
    trace.push({ path, op, fact, value });
    return { value, missing: value === "unknown" ? new Set([fact]) : new Set<string>() };
  };

  if ("and" in p || "or" in p) {
    const isAnd = "and" in p;
    const items = isAnd ? p.and : p.or;
    const results = items.map((child, i) => evalNode(child, facts, `${path}.${op}[${i}]`, trace));
    const dominant = isAnd ? false : true;
    let value: Tri;
    if (results.some((r) => r.value === dominant)) value = dominant;
    else if (results.some((r) => r.value === "unknown")) value = "unknown";
    else value = !dominant;
    const missing = new Set<string>();
    if (value === "unknown") results.forEach((r) => r.value === "unknown" && r.missing.forEach((m) => missing.add(m)));
    trace.push({ path, op, value });
    return { value, missing };
  }
  if ("not" in p) {
    const r = evalNode(p.not, facts, `${path}.not`, trace);
    const value: Tri = r.value === "unknown" ? "unknown" : !r.value;
    trace.push({ path, op, value });
    return { value, missing: r.missing };
  }
  if ("exists" in p) return leaf(p.exists, has(facts, p.exists));
  if ("eq" in p || "neq" in p) {
    const [key, v] = "eq" in p ? p.eq : p.neq;
    if (!has(facts, key)) return leaf(key, "unknown");
    const equal = facts[key] === v;
    return leaf(key, "eq" in p ? equal : !equal);
  }
  if ("in" in p) {
    const [key, values] = p.in;
    if (!has(facts, key)) return leaf(key, "unknown");
    return leaf(key, values.includes(facts[key] as Literal));
  }
  if ("gt" in p || "gte" in p || "lt" in p || "lte" in p) {
    const cmp = op as CompareOp;
    const [key, v] = (p as Record<string, readonly [string, number | string]>)[cmp]!;
    if (!has(facts, key)) return leaf(key, "unknown");
    return leaf(key, compare(facts[key], v, cmp));
  }
  if ("between" in p) {
    const [key, lo, hi] = p.between;
    if (!has(facts, key)) return leaf(key, "unknown");
    return leaf(key, compare(facts[key], lo, "gte") && compare(facts[key], hi, "lte"));
  }
  if ("within_authority" in p) {
    const [key, authority] = p.within_authority;
    if (!has(facts, key)) return leaf(key, "unknown");
    return leaf(key, (facts[key] as ReadonlyArray<string>).includes(authority));
  }
  if ("has_code" in p) {
    const [key, code] = p.has_code;
    if (!has(facts, key)) return leaf(key, "unknown");
    return leaf(key, (facts[key] as ReadonlyArray<string>).some((v) => codeMatches(code, v)));
  }
  if ("has_credential" in p) {
    const [key, cred] = p.has_credential;
    if (!has(facts, key)) return leaf(key, "unknown");
    return leaf(key, (facts[key] as ReadonlyArray<string>).includes(cred));
  }
  if ("count_where" in p) {
    const { fact: key, where, op: cmp, value } = p.count_where;
    if (!has(facts, key)) return leaf(key, "unknown");
    const items = facts[key] as ReadonlyArray<Record<string, unknown>>;
    let count = 0;
    let unknown = 0;
    items.forEach((item, i) => {
      const scoped: Record<string, unknown> = { ...facts };
      for (const [k, v] of Object.entries(item)) scoped[`item.${k}`] = v;
      const r = evalNode(where, scoped, `${path}.count_where[${i}]`, []);
      if (r.value === true) count++;
      else if (r.value === "unknown") unknown++;
    });
    // Decided only if every possible resolution of the unknown items agrees.
    const low = compare(count, value, cmp);
    const high = compare(count + unknown, value, cmp);
    return leaf(key, low === high ? low : "unknown");
  }
  throw new Error(`Unknown predicate operator "${op}" at ${path}`);
};

// ---------------------------------------------------------------------------
// Canonical text rendering and helpers
// ---------------------------------------------------------------------------

export const render = (p: Predicate): string => {
  const lit = (v: unknown) => JSON.stringify(v);
  if ("and" in p) return p.and.length === 0 ? "ALWAYS" : p.and.map((c) => wrap(c)).join(" AND ");
  if ("or" in p) return p.or.length === 0 ? "NEVER" : p.or.map((c) => wrap(c)).join(" OR ");
  if ("not" in p) return `NOT ${wrap(p.not)}`;
  if ("eq" in p) return `${p.eq[0]} = ${lit(p.eq[1])}`;
  if ("neq" in p) return `${p.neq[0]} != ${lit(p.neq[1])}`;
  if ("in" in p) return `${p.in[0]} IN (${p.in[1].map(lit).join(", ")})`;
  if ("gt" in p) return `${p.gt[0]} > ${lit(p.gt[1])}`;
  if ("gte" in p) return `${p.gte[0]} >= ${lit(p.gte[1])}`;
  if ("lt" in p) return `${p.lt[0]} < ${lit(p.lt[1])}`;
  if ("lte" in p) return `${p.lte[0]} <= ${lit(p.lte[1])}`;
  if ("between" in p) return `${p.between[0]} BETWEEN ${lit(p.between[1])} AND ${lit(p.between[2])}`;
  if ("exists" in p) return `EXISTS ${p.exists}`;
  if ("within_authority" in p) return `${p.within_authority[0]} WITHIN ${p.within_authority[1]}`;
  if ("has_code" in p) return `${p.has_code[0]} HAS CODE ${lit(p.has_code[1])}`;
  if ("has_credential" in p) return `${p.has_credential[0]} HAS CREDENTIAL ${lit(p.has_credential[1])}`;
  const c = p.count_where;
  return `COUNT(${c.fact} WHERE ${render(c.where)}) ${{ gt: ">", gte: ">=", lt: "<", lte: "<=", eq: "=" }[c.op]} ${c.value}`;
};

const wrap = (p: Predicate) => ("and" in p || "or" in p ? `(${render(p)})` : render(p));

export const referencedFacts = (p: Predicate): ReadonlyArray<string> => {
  const out = new Set<string>();
  const walk = (n: Predicate) => {
    if ("and" in n) return n.and.forEach(walk);
    if ("or" in n) return n.or.forEach(walk);
    if ("not" in n) return walk(n.not);
    if ("exists" in n) return void out.add(n.exists);
    if ("count_where" in n) {
      out.add(n.count_where.fact);
      return walk(n.count_where.where);
    }
    const args = Object.values(n)[0] as ReadonlyArray<unknown>;
    out.add(args[0] as string);
  };
  walk(p);
  return [...out].filter((k) => !k.startsWith("item.")).sort();
};

/** Numeric and date thresholds in the predicate, used to generate boundary scenarios (GCL-TST-02). */
export const boundaries = (p: Predicate): ReadonlyArray<{ fact: string; op: string; value: number | string }> => {
  const out: Array<{ fact: string; op: string; value: number | string }> = [];
  const walk = (n: Predicate) => {
    if ("and" in n) return n.and.forEach(walk);
    if ("or" in n) return n.or.forEach(walk);
    if ("not" in n) return walk(n.not);
    for (const op of ["gt", "gte", "lt", "lte"] as const) {
      if (op in n) {
        const [fact, value] = (n as Record<string, readonly [string, number | string]>)[op]!;
        out.push({ fact, op, value });
      }
    }
    if ("between" in n) {
      out.push({ fact: n.between[0], op: "gte", value: n.between[1] });
      out.push({ fact: n.between[0], op: "lte", value: n.between[2] });
    }
  };
  walk(p);
  return out;
};
