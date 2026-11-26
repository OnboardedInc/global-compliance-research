// Builds candidate golden cases from captured snapshots in ./.data.
// The expected records here are a starting point written by an engineer; each
// case stays "candidate" until a qualified reviewer verifies it, and eval
// reports say how many candidate cases they ran on.
//
//   pnpm tsx scripts/build-golden.ts

import { writeFileSync } from "node:fs";

import type { GoldenCase } from "../src/eval/harness.ts";
import { normalize } from "../src/ingest/normalize/index.ts";
import { makeEngine } from "../src/store/Engine.ts";

const engine = makeEngine(".data");

const docFor = async (source_id: string) => {
  const s = engine.latestSnapshot(source_id);
  if (!s) throw new Error(`No snapshot for ${source_id}; run \`pnpm gcl watch\` first`);
  const src = engine.sources.get(source_id)!;
  return normalize(engine.blobs.get(s.content_hash)!, s.content_type ?? "", { format: src.format, method: src.access.method, url: s.fetch_url });
};

const US_EMPLOYEE = { and: [{ eq: ["worksite.country", "US"] }, { eq: ["worker.classification", "employee"] }] } as const;

const cases: GoldenCase[] = [
  {
    case_id: "us-fed-i9-274a2",
    status: "candidate",
    authority_id: "auth_us",
    domains: ["work_authorization", "record_retention"],
    difficulty: "hard",
    language: "en",
    sources: [{ source_id: "src_us_cfr_8_274a_2", name: "8 CFR 274a.2", source_type: "regulation_code", doc: await docFor("src_us_cfr_8_274a_2") }],
    expected: [
      { kind: "obligation", obligation_domain: "work_authorization", action_type: "complete_form", title: "Worker completes Form I-9 Section 1 at the time of hire", fields: { lifecycle_stage: ["joiner"], applicability: US_EMPLOYEE }, supporting_nodes: ["274a.2/b/1/i"] },
      {
        kind: "obligation",
        obligation_domain: "work_authorization",
        action_type: "complete_form",
        title: "Employer examines documents and completes Form I-9 Section 2 within three business days of hire",
        fields: { lifecycle_stage: ["joiner"], responsible_party: ["employer"], timing: { anchor: "work.started", offset: 3, unit: "business_days", bound: "within" }, applicability: US_EMPLOYEE },
        supporting_nodes: ["274a.2/b/1/ii"],
      },
      { kind: "obligation", obligation_domain: "work_authorization", action_type: "complete_form", title: "Reverify employment authorization on Form I-9 when it expires", fields: { responsible_party: ["employer"] }, supporting_nodes: ["274a.2/b/1/vii"] },
      { kind: "obligation", obligation_domain: "record_retention", action_type: "retain_record", title: "Retain Form I-9 for three years after hire or one year after termination, whichever is later", fields: { responsible_party: ["employer"] }, supporting_nodes: ["274a.2/b/2"] },
    ],
  },
  {
    case_id: "us-fed-osha-poster-1903-2",
    status: "candidate",
    authority_id: "auth_us",
    domains: ["notices_posters"],
    difficulty: "easy",
    language: "en",
    sources: [{ source_id: "src_us_cfr_29_1903_2", name: "29 CFR 1903.2", source_type: "regulation_code", doc: await docFor("src_us_cfr_29_1903_2") }],
    expected: [
      { kind: "obligation", obligation_domain: "notices_posters", action_type: "display_poster", title: "Post the OSHA job safety and health notice in a conspicuous place", fields: { attaches_to: "worksite", responsible_party: ["employer"] }, supporting_nodes: ["1903.2/a"] },
    ],
  },
  {
    case_id: "ca-edd-de4",
    status: "candidate",
    authority_id: "auth_us_ca",
    domains: ["tax_payroll_enrollment"],
    difficulty: "medium",
    language: "en",
    sources: [{ source_id: "src_ca_edd_de4", name: "EDD DE 4", source_type: "form_library", doc: await docFor("src_ca_edd_de4") }],
    expected: [
      { kind: "obligation", obligation_domain: "tax_payroll_enrollment", action_type: "complete_form", title: "Offer the DE 4 withholding certificate to new employees for California withholding", fields: { lifecycle_stage: ["joiner"] }, supporting_nodes: ["page-1"] },
    ],
  },
];

for (const c of cases) writeFileSync(`eval/golden/${c.case_id}.json`, JSON.stringify(c, null, 1) + "\n");
console.log(`Wrote ${cases.length} candidate golden cases to eval/golden/`);
