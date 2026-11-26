// `pnpm gcl <command>`: the operator CLI for the research engine.
// Data lives in ./.data (override with GCL_DATA_DIR). HTTP fixtures live in
// ./fixtures/http.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Layer } from "effect";

import { Engine, EngineLive } from "../store/Engine.ts";
import { ModelClientLive } from "../extract/ModelClient.ts";
import { FetcherLive, type FetchMode } from "../ingest/Fetcher.ts";
import { COMMANDS } from "./commands.ts";

const DATA_DIR = process.env.GCL_DATA_DIR ?? join(process.cwd(), ".data");
export const FIXTURE_DIR = process.env.GCL_FIXTURE_DIR ?? join(process.cwd(), "fixtures", "http");
export const MODEL_FIXTURE_DIR = process.env.GCL_MODEL_FIXTURE_DIR ?? join(process.cwd(), "fixtures", "model");

export interface Args {
  readonly positional: ReadonlyArray<string>;
  readonly flags: Readonly<Record<string, string | true>>;
}

const parseArgs = (argv: ReadonlyArray<string>): Args => {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) flags[k] = argv[++i]!;
      else flags[k] = true;
    } else positional.push(a);
  }
  return { positional, flags };
};

const usage = () => {
  console.log("Global Compliance Library research engine\n\nUsage: pnpm gcl <command> [args]\n");
  for (const [name, c] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(26)} ${c.help}`);
  console.log("\nCommon flags: --mode live|replay|fallback|record (fetching; default fallback), --json");
};

const main = async () => {
  const argv = process.argv.slice(2);
  const name = [argv[0], argv[1]].filter(Boolean).join(" ");
  const cmd = COMMANDS[name] ? name : COMMANDS[argv[0] ?? ""] ? argv[0]! : undefined;
  if (!cmd) return usage();
  const args = parseArgs(argv.slice(cmd.split(" ").length));
  const mode = (args.flags.mode as FetchMode | undefined) ?? "fallback";
  const layer = Layer.mergeAll(EngineLive(DATA_DIR), FetcherLive(mode, FIXTURE_DIR), ModelClientLive(MODEL_FIXTURE_DIR));
  const program = Effect.gen(function* () {
    yield* Engine;
    return yield* COMMANDS[cmd]!.run(args);
  });
  await Effect.runPromise(program.pipe(Effect.provide(layer), Effect.scoped) as Effect.Effect<unknown, unknown, never>);
};

export const readInput = (path: string) => readFileSync(path);

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
