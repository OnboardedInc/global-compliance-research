// Summarize the latest extraction job for an authority: trust tiers, citation
// checks, and each model run's tokens, cost and errors.
//
//   pnpm tsx scripts/job-summary.ts auth_us_ca

import { makeEngine } from "../src/store/Engine.ts";

const e = makeEngine(".data");
const authority = process.argv[2] ?? "auth_us";
const job = e.jobs.list().filter((j) => j.authority_id === authority).at(-1);
if (!job) {
  console.log(`No extraction job for ${authority}`);
  process.exit(0);
}
const tiers: Record<string, number> = {};
let verified = 0;
let failed = 0;
let relocated = 0;
const rows: string[] = [];
for (const d of job.drafts) {
  if (!d.requirement_id) continue;
  const v = e.requirements.get(d.requirement_id, d.version);
  tiers[v.state.trust_tier] = (tiers[v.state.trust_tier] ?? 0) + 1;
  const cc = v.version.extraction?.citation_check;
  verified += cc?.verified ?? 0;
  failed += cc?.failed.length ?? 0;
  relocated += cc?.relocated ?? 0;
  const notes = [cc?.failed.length ? `${cc.failed.length} failed` : "", cc?.uncited_fields.length ? `uncited: ${cc.uncited_fields.join(",")}` : ""].filter(Boolean).join("; ");
  rows.push(`${v.state.trust_tier.padEnd(10)} r${v.version.content.risk_tier} ${v.version.content.kind.padEnd(14)} ${v.version.content.title.slice(0, 78)}${notes ? `  [${notes}]` : ""}`);
}
console.log(job.status, `$${job.cost_usd.toFixed(2)}`, tiers, { verified, failed, relocated, dropped: job.dropped.length });
console.log(rows.join("\n"));
for (const r of e.runs.list().filter((x) => job.run_ids.includes(x.run_id))) {
  console.log(r.model_config, r.status, `in=${r.input_tokens} out=${r.output_tokens}`, `$${r.cost_usd.toFixed(2)}`, `${Math.round(r.latency_ms / 1000)}s`, r.errors.map((x) => x.slice(0, 160)));
}
