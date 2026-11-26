// The Audit Ledger (spec 10.4). Append-only and hash-chained: each entry's
// hash covers its content and the previous entry's hash, so changing or
// removing any entry breaks every hash after it. A daily root hash is written
// to a separate file as well as the database, so a rewrite of the database
// alone is detectable (GCL-AUD-03).

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { canonicalJson, newId, sha256 } from "../domain/ids.ts";
import type { DbApi } from "./Db.ts";

export type Actor =
  | { readonly kind: "person"; readonly id: string; readonly name?: string }
  | { readonly kind: "service"; readonly id: string }
  | { readonly kind: "model_run"; readonly id: string; readonly model: string };

export const actorLabel = (a: Actor) => `${a.kind}:${a.id}`;

export const SYSTEM: Actor = { kind: "service", id: "gcl-engine" };

export interface LedgerInput {
  readonly actor: Actor;
  readonly action: string;
  readonly object_type: string;
  readonly object_id: string;
  readonly object_version?: number;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly reason?: string;
  readonly evidence?: ReadonlyArray<string>;
}

export interface LedgerEntry extends LedgerInput {
  readonly seq: number;
  readonly entry_id: string;
  readonly ts: string;
  readonly prev_hash: string;
  readonly hash: string;
}

export const GENESIS = "0".repeat(64);

const entryHash = (prev: string, body: Omit<LedgerEntry, "hash" | "prev_hash">) => sha256(prev + canonicalJson(body));

export class AuditLedger {
  constructor(
    private readonly db: DbApi,
    private readonly now: () => string = () => new Date().toISOString(),
    /** Where daily roots are also written. Undefined keeps them in the database only (tests). */
    private readonly rootsFile?: string,
  ) {}

  append(input: LedgerInput): LedgerEntry {
    return this.db.tx(() => {
      const last = this.db.get<{ seq: number; hash: string }>("SELECT seq, hash FROM audit_ledger ORDER BY seq DESC LIMIT 1");
      const seq = (last?.seq ?? 0) + 1;
      const prev = last?.hash ?? GENESIS;
      const body = {
        seq,
        entry_id: newId("aud"),
        ts: this.now(),
        actor: input.actor,
        action: input.action,
        object_type: input.object_type,
        object_id: input.object_id,
        object_version: input.object_version,
        before: input.before,
        after: input.after,
        reason: input.reason,
        evidence: input.evidence,
      };
      const hash = entryHash(prev, body);
      this.db.run(
        "INSERT INTO audit_ledger (seq, entry_id, ts, actor, action, object_type, object_id, object_version, json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        seq,
        body.entry_id,
        body.ts,
        actorLabel(input.actor),
        input.action,
        input.object_type,
        input.object_id,
        input.object_version ?? null,
        canonicalJson(body),
        prev,
        hash,
      );
      return { ...body, prev_hash: prev, hash } as LedgerEntry;
    });
  }

  entriesFor(object_type: string, object_id: string): ReadonlyArray<LedgerEntry> {
    return this.db
      .all<{ json: string; prev_hash: string; hash: string }>(
        "SELECT json, prev_hash, hash FROM audit_ledger WHERE object_type = ? AND object_id = ? ORDER BY seq",
        object_type,
        object_id,
      )
      .map((r) => ({ ...JSON.parse(r.json), prev_hash: r.prev_hash, hash: r.hash }));
  }

  range(fromSeq = 1, limit = 1000): ReadonlyArray<LedgerEntry> {
    return this.db
      .all<{ json: string; prev_hash: string; hash: string }>(
        "SELECT json, prev_hash, hash FROM audit_ledger WHERE seq >= ? ORDER BY seq LIMIT ?",
        fromSeq,
        limit,
      )
      .map((r) => ({ ...JSON.parse(r.json), prev_hash: r.prev_hash, hash: r.hash }));
  }

  /** Recompute every hash. Returns the first broken sequence number, if any. */
  verify(): { ok: true; entries: number } | { ok: false; broken_at: number; reason: string } {
    let prev = GENESIS;
    let count = 0;
    for (const row of this.db.all<{ seq: number; json: string; prev_hash: string; hash: string }>(
      "SELECT seq, json, prev_hash, hash FROM audit_ledger ORDER BY seq",
    )) {
      count++;
      if (row.seq !== count) return { ok: false, broken_at: row.seq, reason: `gap: expected seq ${count}` };
      if (row.prev_hash !== prev) return { ok: false, broken_at: row.seq, reason: "prev_hash does not match the previous entry" };
      const recomputed = entryHash(prev, JSON.parse(row.json));
      if (recomputed !== row.hash) return { ok: false, broken_at: row.seq, reason: "entry content does not match its hash" };
      prev = row.hash;
    }
    return { ok: true, entries: count };
  }

  /** Seal a day: record the hash of its last entry as the day's root. */
  sealDay(day: string): { day: string; root_hash: string; last_seq: number } | undefined {
    const last = this.db.get<{ seq: number; hash: string }>(
      "SELECT seq, hash FROM audit_ledger WHERE substr(ts, 1, 10) <= ? ORDER BY seq DESC LIMIT 1",
      day,
    );
    if (!last) return undefined;
    const root = { day, root_hash: last.hash, last_seq: last.seq };
    this.db.run(
      "INSERT INTO ledger_daily_roots (day, last_seq, root_hash, computed_at) VALUES (?, ?, ?, ?) ON CONFLICT (day) DO NOTHING",
      day,
      last.seq,
      last.hash,
      this.now(),
    );
    if (this.rootsFile) {
      mkdirSync(dirname(this.rootsFile), { recursive: true });
      appendFileSync(this.rootsFile, JSON.stringify({ ...root, computed_at: this.now() }) + "\n");
    }
    return root;
  }

  /** Check sealed roots still match the chain. */
  verifyRoots(): ReadonlyArray<{ day: string; ok: boolean }> {
    return this.db
      .all<{ day: string; last_seq: number; root_hash: string }>("SELECT day, last_seq, root_hash FROM ledger_daily_roots ORDER BY day")
      .map((r) => {
        const row = this.db.get<{ hash: string }>("SELECT hash FROM audit_ledger WHERE seq = ?", r.last_seq);
        return { day: r.day, ok: row?.hash === r.root_hash };
      });
  }
}
