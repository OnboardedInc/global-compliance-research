// CLI commands. Each command is an Effect over the Engine (and Fetcher, and
// for extraction the ModelClient).

import { readFileSync } from "node:fs";

import { Effect } from "effect";

import { decideSourceProposal, proposeDiscoveredSources, registerSources, sourceGaps } from "../ingest/discovery.ts";
import { uploadSnapshot, watchAll, watchSource } from "../ingest/Watcher.ts";
import { PILOT_SOURCES } from "../pilot/sources.ts";
import { isPilotAuthority } from "../registry/authorities.ts";
import { Engine } from "../store/Engine.ts";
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
        const sources = registerSources(engine, PILOT_SOURCES);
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
};
