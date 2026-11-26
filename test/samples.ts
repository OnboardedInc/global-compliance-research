// Sample records for tests. The legal content is illustrative, not verified.

import type { RequirementContent } from "../src/domain/Requirement.ts";

export const i9Section2 = (overrides: Partial<RequirementContent> = {}): RequirementContent => ({
  key: "us.fed.work-auth.i9-section-2.joiner",
  authority_id: "auth_us",
  layer: "public",
  kind: "obligation",
  obligation_domain: "work_authorization",
  title: "Complete Form I-9 Section 2",
  summary: "The employer must examine the employee's identity and work authorization documents and complete Section 2 of Form I-9 within three business days of the first day of work.",
  action_type: "complete_form",
  action_spec: { form_ref: "uscis.i-9", sections: [{ section: "Section 2", completed_by: "employer" }], signature_rules: "Employer or authorized representative attests under penalty of perjury." },
  lifecycle_stage: ["joiner"],
  phase: "initial_period",
  trigger: { event: "work.started" },
  applicability: { and: [{ eq: ["worksite.country", "US"] }, { eq: ["worker.classification", "employee"] }] },
  fact_dictionary_version: 1,
  location_basis: ["worksite"],
  attaches_to: "placement",
  responsible_party: ["employer"],
  timing: { anchor: "work.started", offset: 3, unit: "business_days", calendar: "cal_us_federal", bound: "within" },
  risk_tier: 4,
  relations: [{ type: "depends_on", key: "us.fed.work-auth.i9-section-1.joiner" }],
  effective_from: "2023-08-01",
  citations: [
    {
      field: "timing",
      source_id: "src_test_ecfr",
      snapshot_id: "snap_test",
      locator: "8 CFR 274a.2(b)(1)(ii)",
      node_path: "274a.2/b/1/ii",
      span: { start: 0, end: 10 },
      quote: "within three business days",
      quote_hash: "x",
      language: "en",
    },
  ],
  interpretation_notes: [],
  ...overrides,
});
