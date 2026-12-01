// CLI commands. Each command is an Effect over the Engine (and Fetcher, and
// for extraction the ModelClient).

import { readFileSync } from "node:fs";

import { Effect } from "effect";

import { decideSourceProposal, proposeDiscoveredSources, registerSources, sourceGaps } from "../ingest/discovery.ts";
import { uploadSnapshot, watchAll, watchSource } from "../ingest/Watcher.ts";
import { PILOT_SOURCES } from "../pilot/sources.ts";
import { DIRECTORY_SOURCES, PROPOSER, approveProposals, seedStateSources } from "../pilot/stateDirectories.ts";
import { isPilotAuthority } from "../registry/authorities.ts";
import { computeCoverage, summarize } from "../coverage/coverage.ts";
import type { Reviewer } from "../domain/Review.ts";
import { exportLabels, gate, loadGolden, runEval, writeReport } from "../eval/harness.ts";
import { extractChange, extractCoverage, rederiveJob } from "../extract/Extractor.ts";
import { researchSources, triageOpenChanges } from "../extract/research.ts";
import { Engine } from "../store/Engine.ts";
import { startWorkbench } from "../server/workbench.ts";
import { runDecay } from "../verify/decay.ts";
import { assignOpenReviews, reverify, submitReview, type Submission, verificationBlockers } from "../verify/workflow.ts";
import type { Args } from "./main.ts";

export interface Command {
  readonly help: string;
  readonly run: (args: Args) => Effect.Effect<unknown, unknown, any>;
}

const out = (args: Args, value: unknown, text: () => void) => (args.flags.json ? console.log(JSON.stringify(value, null, 2)) : text());

const table = (rows: ReadonlyArray<Record<string, unknown>>) => {
  if (rows.length === 0) return console.log("(none)");
  const keys = Object.keys(rows[0]!);
  const width = keys.map((k) => Math.min(60, Math.max(k.length, ...rows.map((r) => String(r[k] ?? "").length))));
  const line = (vals: ReadonlyArray<string>) => vals.map((v, i) => v.slice(0, width[i]).padEnd(width[i]!)).join("  ");
  console.log(line(keys));
  console.log(line(width.map((w) => "-".repeat(w))));
  rows.forEach((r) => console.log(line(keys.map((k) => String(r[k] ?? "")))));
};

export const COMMANDS: Record<string, Command> = {
  init: {
    help: "Seed the authority registry and the pilot sources (US federal + California)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const authorities = engine.seedAuthorities();
        const sources = registerSources(engine, [...PILOT_SOURCES, ...DIRECTORY_SOURCES]);
        out(args, { authorities, sources }, () =>
          console.log(`Authorities: ${engine.authorities.list().length} registered (${authorities} new). Pilot sources: ${sources} new, ${engine.sources.list().length} total.`),
        );
      }),
  },

  "source list": {
    help: "List sources with health and last success",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const rows = engine.sources.list().map((s) => ({
          source_id: s.source_id,
          authority: s.authority_id,
          type: s.source_type,
          access: s.access.method,
          status: s.status,
          health: s.health,
          last_success: s.last_success_at?.slice(0, 16) ?? "",
          snapshots: engine.snapshotsFor(s.source_id).length,
        }));
        out(args, rows, () => table(rows));
      }),
  },

  "source gaps": {
    help: "Domains with no registered source, per pilot authority (GCL-SRC-02)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const byId = new Map(engine.authorities.list().map((a) => [a.authority_id, a]));
        const ids = [...new Set(engine.sources.list().map((s) => s.authority_id))].filter((id) => isPilotAuthority(id, byId));
        const gaps = sourceGaps(engine, ids);
        out(args, gaps, () =>
          gaps.forEach((g) => console.log(`${g.authority_id}\n  missing: ${g.missing_domains.join(", ") || "none"}\n  unhealthy: ${g.unhealthy.join(", ") || "none"}`)),
        );
      }),
  },

  "source upload": {
    help: "Upload a capture of a manual source: source upload <source_id> <file> --by <person> [--type text/html]",
    run: (args) =>
      Effect.gen(function* () {
        const [source_id, file] = args.positional;
        if (!source_id || !file || typeof args.flags.by !== "string") return yield* Effect.fail(new Error("usage: source upload <source_id> <file> --by <person>"));
        const type = typeof args.flags.type === "string" ? args.flags.type : file.endsWith(".pdf") ? "application/pdf" : file.endsWith(".txt") ? "text/plain" : "text/html";
        const result = yield* uploadSnapshot(source_id, readFileSync(file), type, args.flags.by);
        out(args, result, () => console.log(result.outcome === "new_snapshot" ? `Snapshot ${result.snapshot.snapshot_id}; ${result.changes.length} change record(s).` : result.outcome));
      }),
  },

  "seed-states": {
    help: "Propose every state's labor, new-hire, revenue and legislature sources from the IRS and DOL directories (--states AL,AK)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        registerSources(engine, DIRECTORY_SOURCES);
        const states = typeof args.flags.states === "string" ? args.flags.states.split(",") : undefined;
        const r = yield* seedStateSources({ states });
        out(args, r, () => {
          console.log(`${r.states} states, ${r.candidates} candidates, ${r.proposed} new proposals.`);
          for (const f of r.failed) console.log(`  could not fetch ${f.url}: ${f.error}`);
          const missing = (k: string) => Object.entries(r.byState).filter(([, v]) => !(v as Record<string, number>)[k]).map(([c]) => c);
          for (const k of ["labor", "new_hire", "revenue", "legislature", "regulations"]) {
            const m = missing(k);
            console.log(`  ${k}: found for ${r.states - m.length}/${r.states}${m.length ? ` (missing: ${m.join(", ")})` : ""}`);
          }
          console.log("Review with `pnpm gcl source proposals`; approve with `pnpm gcl source approve-all --by <you>`.");
        });
      }),
  },

  "source approve-all": {
    help: "Approve open source proposals in bulk: source approve-all --by <person> [--from seed:state-directories] [--states AL,AK] [--kinds labor,new_hire]",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        if (typeof args.flags.by !== "string") return yield* Effect.fail(new Error("usage: source approve-all --by <person>"));
        const list = (k: string) => (typeof args.flags[k] === "string" ? (args.flags[k] as string).split(",") : undefined);
        const n = approveProposals(engine, {
          by: args.flags.by,
          proposed_by: typeof args.flags.from === "string" ? args.flags.from : PROPOSER,
          states: list("states"),
          kinds: list("kinds") as never,
        });
        out(args, { approved: n }, () => console.log(`Approved ${n} source(s). Run \`pnpm gcl watch\` to capture them.`));
      }),
  },

  discover: {
    help: "Propose new sources from links on registered sources (needs approval)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const n = proposeDiscoveredSources(engine, Number(args.flags.limit ?? 50));
        out(args, { proposed: n }, () => console.log(`${n} source proposal(s) created. Review with \`pnpm gcl source proposals\`.`));
      }),
  },

  "source proposals": {
    help: "List open source proposals",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const rows = engine.proposals.list({ kind: "source", status: "open" }).map((p) => {
          const s = p.payload as { name: string; authority_id: string; access: { url?: string } };
          return { proposal_id: p.proposal_id, authority: s.authority_id, name: s.name, url: s.access.url ?? "" };
        });
        out(args, rows, () => table(rows));
      }),
  },

  "source approve": {
    help: "Approve a source proposal: source approve <proposal_id> --by <person> [--domains a,b]",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = args.positional[0];
        if (!id || typeof args.flags.by !== "string") return yield* Effect.fail(new Error("usage: source approve <proposal_id> --by <person>"));
        const domains = typeof args.flags.domains === "string" ? args.flags.domains.split(",") : [];
        const s = decideSourceProposal(engine, id, true, args.flags.by, domains);
        console.log(`Activated ${s?.source_id}`);
      }),
  },

  "source reject": {
    help: "Reject a source proposal: source reject <proposal_id> --by <person>",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = args.positional[0];
        if (!id || typeof args.flags.by !== "string") return yield* Effect.fail(new Error("usage: source reject <proposal_id> --by <person>"));
        decideSourceProposal(engine, id, false, args.flags.by);
        console.log("Rejected.");
      }),
  },

  watch: {
    help: "Run due watchers (--force to ignore cadence, --source <id> for one)",
    run: (args) =>
      Effect.gen(function* () {
        const force = args.flags.force === true;
        if (typeof args.flags.source === "string") {
          const r = yield* watchSource(args.flags.source, { force });
          return out(args, r, () => console.log(JSON.stringify(r, (k, v) => (k === "diffs" ? `${(v as unknown[]).length} diffs` : v), 2)));
        }
        const results = yield* watchAll({ force });
        const rows = results.map(({ source_id, result }) => ({
          source_id,
          outcome: result.outcome,
          detail:
            result.outcome === "new_snapshot"
              ? result.changes.map((c) => `${c.classification}${c.routed_to_extraction ? " (routed)" : ""}`).join(", ") || "no change record"
              : result.outcome === "failed"
                ? `${result.health}: ${result.error}`
                : result.outcome === "skipped"
                  ? result.reason
                  : "",
        }));
        out(args, rows, () => table(rows));
      }),
  },

  changes: {
    help: "List change records (--open for unresolved only, --routed for routed only)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const rows = engine.changes
          .list(args.flags.open ? { status: "open" } : {})
          .filter((c) => !args.flags.routed || c.routed_to_extraction)
          .map((c) => ({
            change_id: c.change_id,
            source: c.source_id,
            class: c.classification,
            conf: c.confidence,
            routed: c.routed_to_extraction ? "yes" : "no",
            cited_by: c.cited_by.length,
            status: c.status,
            pending: c.pending?.expected_effective_date ?? (c.pending ? "?" : ""),
            title: c.pending?.title ?? "",
          }));
        out(args, rows, () => table(rows));
      }),
  },

  "ledger verify": {
    help: "Recompute the audit ledger hash chain and sealed daily roots",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const chain = engine.ledger.verify();
        const roots = engine.ledger.verifyRoots();
        out(args, { chain, roots }, () => {
          console.log(chain.ok ? `Chain OK: ${chain.entries} entries.` : `CHAIN BROKEN at seq ${chain.broken_at}: ${chain.reason}`);
          roots.forEach((r) => console.log(`  root ${r.day}: ${r.ok ? "ok" : "MISMATCH"}`));
        });
      }),
  },

  "ledger seal": {
    help: "Seal today's ledger root (also written to .data/ledger-roots.jsonl)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const day = typeof args.flags.day === "string" ? args.flags.day : engine.now().slice(0, 10);
        const root = engine.ledger.sealDay(day);
        out(args, root, () => console.log(root ? `Sealed ${day}: ${root.root_hash} (seq ${root.last_seq})` : "Ledger is empty."));
      }),
  },

  triage: {
    help: "Dismiss tracker changes that cannot gate the worker lifecycle (--model to ask the model on unclear ones)",
    run: (args) =>
      Effect.gen(function* () {
        const results = yield* triageOpenChanges({ useModel: args.flags.model === true });
        const rows = results.map((r) => ({ change_id: r.change_id, relevant: r.relevant ? "yes" : "no", by: r.by, reason: r.reason }));
        out(args, rows, () => table(rows));
      }),
  },

  "extract coverage": {
    help: "Coverage mode: extract coverage <authority_id> <domain[,domain]> [--sources id,id] (needs a model key, or recorded fixtures)",
    run: (args) =>
      Effect.gen(function* () {
        const [authority, domains] = args.positional;
        if (!authority || !domains) return yield* Effect.fail(new Error("usage: extract coverage <authority_id> <domain[,domain]>"));
        const source_ids = typeof args.flags.sources === "string" ? args.flags.sources.split(",") : undefined;
        const { job, runs } = yield* extractCoverage(authority, domains.split(","), { source_ids });
        out(args, { job, runs }, () => printJob(job, runs));
      }),
  },

  "extract rederive": {
    help: "Re-run checks on a job's saved model output without a model call: extract rederive <job_id>",
    run: (args) =>
      Effect.gen(function* () {
        const id = args.positional[0];
        if (!id) return yield* Effect.fail(new Error("usage: extract rederive <job_id>"));
        const { job, runs } = yield* rederiveJob(id);
        out(args, { job }, () => printJob(job, runs));
      }),
  },

  "extract change": {
    help: "Change mode: extract change <change_id>",
    run: (args) =>
      Effect.gen(function* () {
        const id = args.positional[0];
        if (!id) return yield* Effect.fail(new Error("usage: extract change <change_id>"));
        const { job, runs } = yield* extractChange(id);
        out(args, { job, runs }, () => printJob(job, runs));
      }),
  },

  research: {
    help: "Research mode: research <country_authority_id> - web agent proposes official sources for approval",
    run: (args) =>
      Effect.gen(function* () {
        const id = args.positional[0];
        if (!id) return yield* Effect.fail(new Error("usage: research <authority_id>"));
        const r = yield* researchSources(id);
        out(args, r, () => console.log(`${r.proposed} source proposal(s). Review with \`pnpm gcl source proposals\`.`));
      }),
  },

  "reviewer add": {
    help: "Register a reviewer: reviewer add <id> --name N --jurisdictions auth_us,auth_us_ca [--domains *] [--languages en] [--attorney --bar auth_us_ca]",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = args.positional[0];
        const list = (k: string, d: string[]) => (typeof args.flags[k] === "string" ? (args.flags[k] as string).split(",") : d);
        if (!id || typeof args.flags.name !== "string") return yield* Effect.fail(new Error("usage: reviewer add <id> --name <name> --jurisdictions <ids>"));
        const r: Reviewer = {
          reviewer_id: id.startsWith("rvr_") ? id : `rvr_${id}`,
          name: args.flags.name,
          email: typeof args.flags.email === "string" ? args.flags.email : undefined,
          jurisdictions: list("jurisdictions", []),
          domains: list("domains", ["*"]),
          languages: list("languages", ["en"]),
          is_attorney: args.flags.attorney === true,
          bar_jurisdictions: list("bar", []),
          organization: (args.flags.org as Reviewer["organization"]) ?? "onboarded",
          max_open_reviews: Number(args.flags.max ?? 25),
          active: true,
        };
        engine.reviewers.put(r);
        engine.ledger.append({ actor: { kind: "service", id: "cli" }, action: "reviewer.registered", object_type: "reviewer", object_id: r.reviewer_id, after: r });
        const n = assignOpenReviews(engine);
        out(args, r, () => console.log(`Registered ${r.reviewer_id}. ${n} waiting review(s) assigned.`));
      }),
  },

  "review list": {
    help: "Review queue (--reviewer <id>, --all)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const rows = engine.reviews
          .list()
          .filter((t) => args.flags.all || !["completed", "rejected", "superseded"].includes(t.status))
          .filter((t) => typeof args.flags.reviewer !== "string" || t.assignments.some((a) => a.reviewer_id === args.flags.reviewer))
          .map((t) => {
            const v = engine.requirements.get(t.requirement_id, t.version);
            return { review_id: t.review_id, key: v.version.content.key, v: t.version, kind: t.kind, risk: v.version.content.risk_tier, trust: v.state.trust_tier, status: t.status, due: t.due_at, reviewers: t.assignments.map((a) => `${a.role}:${a.reviewer_id}:${a.status}`).join(" ") };
          });
        out(args, rows, () => table(rows));
      }),
  },

  "review show": {
    help: "Show a review's record, citations and blockers: review show <review_id>",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const t = engine.reviews.get(args.positional[0] ?? "");
        if (!t) return yield* Effect.fail(new Error("unknown review"));
        const v = engine.requirements.get(t.requirement_id, t.version);
        const blockers = verificationBlockers(engine, t.requirement_id, t.version, v.version.content);
        const scenarios = engine.scenarios.list({ requirement_id: t.requirement_id, version: t.version });
        out(args, { review: t, version: v, scenarios, blockers }, () => console.log(JSON.stringify({ review: t, content: v.version.content, state: v.state, extraction: v.version.extraction, scenarios, blockers }, null, 2)));
      }),
  },

  "review submit": {
    help: "Submit decisions from a JSON file: review submit <review_id> <submission.json>",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const [id, file] = args.positional;
        if (!id || !file) return yield* Effect.fail(new Error("usage: review submit <review_id> <submission.json>"));
        const sub = JSON.parse(readFileSync(file, "utf8")) as Submission;
        const res = submitReview(engine, id, sub);
        out(args, res, () => console.log(`${res.outcome}${res.blockers?.length ? `\n  ${res.blockers.join("\n  ")}` : ""}${res.new_version ? ` (new version v${res.new_version})` : ""}`));
      }),
  },

  "review reverify": {
    help: "Light re-verification: review reverify <review_id> --by <reviewer_id>",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const id = args.positional[0];
        if (!id || typeof args.flags.by !== "string") return yield* Effect.fail(new Error("usage: review reverify <review_id> --by <reviewer_id>"));
        const res = reverify(engine, id, args.flags.by);
        out(args, res, () => console.log(`${res.outcome}${res.blockers?.length ? `\n  ${res.blockers.join("\n  ")}` : ""}`));
      }),
  },

  decay: {
    help: "Run trust decay: overdue verification, at-risk, scheduled activation (--as-of YYYY-MM-DD)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const report = runDecay(engine, typeof args.flags["as-of"] === "string" ? args.flags["as-of"] : undefined);
        out(args, report, () => console.log(JSON.stringify(report, null, 2)));
      }),
  },

  coverage: {
    help: "Coverage by authority x domain x stage for the pilot (--authority <id> for detail)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const byId = new Map(engine.authorities.list().map((a) => [a.authority_id, a]));
        const ids =
          typeof args.flags.authority === "string"
            ? [args.flags.authority]
            : engine.authorities.list().filter((a) => isPilotAuthority(a.authority_id, byId)).map((a) => a.authority_id);
        const units = computeCoverage(engine, ids);
        if (typeof args.flags.authority === "string") {
          const rows = units.map((u) => ({ domain: u.domain, stage: u.stage, state: u.state, records: u.records, sources: u.sources, why: u.reasons.join("; "), degradation: u.degradation.join("; ") }));
          return out(args, units, () => table(rows));
        }
        const rows = summarize(units);
        out(args, rows, () => table(rows));
      }),
  },

  "eval run": {
    help: "Run the golden set (--gate to fail on regression vs eval/baseline.json, --save-baseline)",
    run: (args) =>
      Effect.gen(function* () {
        const cases = loadGolden("eval/golden");
        const report = yield* runEval(cases);
        writeReport("eval/last-report.json", report);
        let baseline;
        try {
          baseline = JSON.parse(readFileSync("eval/baseline.json", "utf8"));
        } catch {}
        const g = gate(report, baseline);
        if (args.flags["save-baseline"]) writeReport("eval/baseline.json", report);
        out(args, { report, gate: g }, () => {
          console.log(`Cases: ${cases.length} (${report.candidate_cases} candidate, ${report.verified_cases} verified)`);
          console.log(JSON.stringify(report.totals, null, 2));
          for (const c of report.cases) if (c.error) console.log(`  ${c.case_id} ${c.config}: ${c.error}`);
          console.log(g.passed ? "Gate: passed" : `Gate: FAILED\n  ${g.regressions.join("\n  ")}`);
        });
        if (args.flags.gate && !g.passed) process.exitCode = 1;
      }),
  },

  "eval labels": {
    help: "Export reviewer edits as labelled data (JSON)",
    run: () =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        console.log(JSON.stringify(exportLabels(engine), null, 2));
      }),
  },

  serve: {
    help: "Start the Review Workbench on http://127.0.0.1:4310 (--port N)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const port = Number(args.flags.port ?? 4310);
        startWorkbench(engine, port);
        console.log(`Review Workbench: http://127.0.0.1:${port}  (Ctrl+C to stop)`);
        yield* Effect.never;
      }),
  },

  costs: {
    help: "Unit economics so far: model spend by mode, reviews completed (GCL-ECO-01)",
    run: (args) =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const runs = engine.runs.list();
        const byMode: Record<string, { runs: number; cost_usd: number; tokens_in: number; tokens_out: number }> = {};
        for (const r of runs) {
          byMode[r.mode] ??= { runs: 0, cost_usd: 0, tokens_in: 0, tokens_out: 0 };
          byMode[r.mode]!.runs++;
          byMode[r.mode]!.cost_usd += r.cost_usd;
          byMode[r.mode]!.tokens_in += r.input_tokens;
          byMode[r.mode]!.tokens_out += r.output_tokens;
        }
        const reqs = engine.requirements.all().length;
        const total = runs.reduce((t, r) => t + r.cost_usd, 0);
        const reviews = engine.reviews.list().filter((t) => t.status === "completed").length;
        out(args, { byMode, requirements: reqs, reviews_completed: reviews, model_cost_per_requirement: reqs ? total / reqs : 0 }, () => {
          console.log(JSON.stringify(byMode, null, 2));
          console.log(`Requirements: ${reqs}. Model cost per requirement: $${(reqs ? total / reqs : 0).toFixed(4)}. Reviews completed: ${reviews}. Reviewer minutes are not tracked yet.`);
        });
      }),
  },
};

const printJob = (job: { job_id: string; status: string; drafts: ReadonlyArray<{ requirement_id: string; version: number; outcome: string }>; dropped: ReadonlyArray<{ key: string; reason: string }>; cost_usd: number }, runs: ReadonlyArray<{ run_id: string; model_config: string; status: string; errors: ReadonlyArray<string>; replayed: boolean }>) => {
  console.log(`Job ${job.job_id}: ${job.status}, $${job.cost_usd.toFixed(4)}`);
  for (const r of runs) console.log(`  run ${r.run_id} ${r.model_config} ${r.status}${r.replayed ? " (replayed)" : ""}${r.errors.length ? `: ${r.errors.join("; ")}` : ""}`);
  for (const d of job.drafts) console.log(`  draft ${d.requirement_id} v${d.version}: ${d.outcome}`);
  for (const d of job.dropped) console.log(`  dropped ${d.key}: ${d.reason}`);
};
