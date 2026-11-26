import { describe, expect, it } from "vitest";

import { FACT_DICTIONARY_V1 } from "./Fact.ts";
import { type Predicate, codeMatches, evaluate, referencedFacts, render, typeCheck } from "./Predicate.ts";

const i9: Predicate = {
  and: [
    { eq: ["worksite.country", "US"] },
    { eq: ["worker.classification", "employee"] },
  ],
};

describe("typeCheck", () => {
  it("accepts a well-typed predicate", () => {
    expect(typeCheck(i9, FACT_DICTIONARY_V1)).toEqual([]);
  });
  it("rejects unknown facts, wrong literals and wrong operators", () => {
    const bad: Predicate = {
      and: [
        { eq: ["worker.shoe_size", 9] },
        { eq: ["worker.classification", "freelancer"] },
        { gt: ["worker.is_minor", 3] },
        { has_code: ["worker.classification", "62"] },
      ],
    };
    const errors = typeCheck(bad, FACT_DICTIONARY_V1);
    expect(errors.map((e) => e.path)).toEqual(["$.and[0].eq", "$.and[1].eq", "$.and[2].gt", "$.and[3].has_code"]);
  });
  it("checks count_where item fields", () => {
    const p: Predicate = {
      count_where: { fact: "employer.headcount_by_authority", where: { and: [{ eq: ["item.authority_id", "auth_us_ca_los_angeles_city"] }, { gte: ["item.count", 5] }] }, op: "gte", value: 1 },
    };
    expect(typeCheck(p, FACT_DICTIONARY_V1)).toEqual([]);
    const bad: Predicate = { count_where: { fact: "employer.headcount_by_authority", where: { eq: ["item.nope", 1] }, op: "gte", value: 1 } };
    expect(typeCheck(bad, FACT_DICTIONARY_V1)).toHaveLength(1);
  });
});

describe("evaluate (three-valued)", () => {
  it("decides when all facts are present", () => {
    expect(evaluate(i9, { "worksite.country": "US", "worker.classification": "employee" }).value).toBe(true);
    expect(evaluate(i9, { "worksite.country": "CA", "worker.classification": "employee" }).value).toBe(false);
  });
  it("returns unknown with the deciding missing facts", () => {
    const r = evaluate(i9, { "worksite.country": "US" });
    expect(r.value).toBe("unknown");
    expect(r.missing).toEqual(["worker.classification"]);
  });
  it("a false branch decides AND even when other facts are missing", () => {
    const r = evaluate(i9, { "worksite.country": "MX" });
    expect(r.value).toBe(false);
    expect(r.missing).toEqual([]);
  });
  it("a true branch decides OR", () => {
    expect(evaluate({ or: [{ eq: ["worker.is_minor", true] }, { lt: ["worker.age", 18] }] }, { "worker.is_minor": true }).value).toBe(true);
  });
  it("NOT unknown is unknown", () => {
    expect(evaluate({ not: { exists: "worker.age" } }, {}).value).toBe(true); // exists is decided: absent
    expect(evaluate({ not: { eq: ["worker.is_minor", true] } }, {}).value).toBe("unknown");
  });
  it("matches hierarchical codes and authority sets", () => {
    expect(codeMatches("62", "622110")).toBe(true);
    expect(codeMatches("29-0000", "29-1141")).toBe(true);
    expect(codeMatches("29-1141", "29-2061")).toBe(false);
    const p: Predicate = { and: [{ within_authority: ["worksite.authorities", "auth_us_ca"] }, { has_code: ["employer.industry_codes", "72"] }] };
    expect(evaluate(p, { "worksite.authorities": ["auth_us", "auth_us_ca"], "employer.industry_codes": ["722511"] }).value).toBe(true);
  });
  it("count_where stays unknown only when unknown items could change the answer", () => {
    const p: Predicate = { count_where: { fact: "employer.headcount_by_authority", where: { gte: ["item.count", 5] }, op: "gte", value: 1 } };
    expect(evaluate(p, { "employer.headcount_by_authority": [{ count: 7 }] }).value).toBe(true);
    expect(evaluate(p, { "employer.headcount_by_authority": [{ count: 2 }] }).value).toBe(false);
    expect(evaluate(p, { "employer.headcount_by_authority": [{ authority_id: "x" }] }).value).toBe("unknown");
  });
});

describe("render", () => {
  it("renders canonical text", () => {
    expect(render(i9)).toBe('worksite.country = "US" AND worker.classification = "employee"');
    expect(referencedFacts(i9)).toEqual(["worker.classification", "worksite.country"]);
  });
});
