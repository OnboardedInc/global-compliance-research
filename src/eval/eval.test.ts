import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { ScriptedModel } from "../extract/ModelClient.ts";
import type { RawDraft } from "../extract/prompts.ts";
import { Engine, makeEngine } from "../store/Engine.ts";
import { type GoldenCase, gate, loadGolden, predicateAgreement, runEval } from "./harness.ts";

const golden: GoldenCase = {
  case_id: "toy",
  status: "candidate",
  authority_id: "auth_us",
  domains: ["notices_posters"],
  difficulty: "easy",
  language: "en",
  sources: [{ source_id: "src_toy", name: "toy", source_type: "regulation_code", doc: { language: "en", nodes: [{ path: "1903.2/a", kind: "clause", text: "(a) Each employer shall post and keep posted a notice in a conspicuous place.", level: 1 }], links: [], editions: [], quality: 1, normalizer: "test" } }],
  expected: [{ kind: "obligation", obligation_domain: "notices_posters", action_type: "display_poster", title: "Post the OSHA notice in a conspicuous place", fields: { attaches_to: "worksite" }, supporting_nodes: ["1903.2/a"] }],
};

const poster: RawDraft = {
  key: "eval.notices-posters.osha.joiner",
  change_action: "new",
  kind: "obligation",
  obligation_domain: "notices_posters",
  title: "Post the OSHA notice",
  summary: "Employers post the OSHA notice in a conspicuous place.",
  action_type: "display_poster",
  action_spec_json: JSON.stringify({ poster_ref: "osha.3165", physical_display: true, electronic_allowed: false }),
  lifecycle_stage: ["joiner"],
  phase: "ongoing",
  trigger_event: "placement.created",
  trigger_changed_facts: [],
  applicability_json: JSON.stringify({ eq: ["worksite.country", "US"] }),
  location_basis: ["worksite"],
  attaches_to: "worksite",
  responsible_party: ["employer"],
  timing: null,
  recurrence_json: null,
  evidence: null,
  forms: [],
  penalty: null,
  effective_from: "1971-04-28",
  effective_to: null,
  citations: [{ field: "action_spec", source_id: "src_toy", node_path: "1903.2/a", quote: "post and keep posted a notice", locator: "29 CFR 1903.2(a)" }],
  interpretation_notes: [],
  risk_rubric: { penalty_severity: 1, enforcement: "low", blocks_start: false, litigation_exposure: "low", rationale: "" },
  relations: [],
  field_confidence: [],
  open_questions: [],
};

describe("eval harness", () => {
  it("scores matched records, citations and fields, and gates regressions", async () => {
    const engine = makeEngine(undefined);
    const report = await Effect.runPromise(
      runEval([golden]).pipe(
        Effect.provide(Layer.merge(Layer.succeed(Engine, engine), ScriptedModel((req) => ({ requirements: req.config.label === "A" ? [poster] : [], proposed_facts: [], agencies_named: [], notes: "" })))),
      ),
    );
    const [a, b] = report.cases;
    expect(a).toMatchObject({ matched: 1, precision: 1, recall: 1, citation_accuracy: 1 });
    expect(a?.field_accuracy.attaches_to).toEqual({ correct: 1, total: 1 });
    expect(b).toMatchObject({ matched: 0, recall: 0 });
    expect(report.candidate_cases).toBe(1);
    expect(gate(report, report).passed).toBe(true);
    const worse = { ...report, totals: { ...report.totals, recall: report.totals.recall - 0.2 } };
    expect(gate(worse, report)).toMatchObject({ passed: false });
  });

  it("measures predicate agreement on generated scenarios", () => {
    const dict = makeEngine(undefined).dictionary;
    expect(predicateAgreement({ eq: ["worker.is_minor", true] }, { eq: ["worker.is_minor", true] }, dict)).toBe(1);
    expect(predicateAgreement({ eq: ["worker.is_minor", true] }, { eq: ["worker.is_minor", false] }, dict)).toBeLessThan(0.5);
  });

  it("loads the candidate golden set from disk", () => {
    const cases = loadGolden("eval/golden");
    expect(cases.length).toBeGreaterThanOrEqual(3);
    expect(cases.every((c) => c.status === "candidate")).toBe(true);
  });
});
