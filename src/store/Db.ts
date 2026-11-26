// The database. SQLite (node:sqlite) for local runs and tests; the SQL is kept
// to what Postgres also accepts so the schema ports to the main platform's
// Postgres when this moves into the monorepo. JSON columns hold the typed
// records; the columns beside them exist for indexing and constraints.

import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { Context, Effect, Layer } from "effect";

export type Row = Record<string, SQLInputValue>;
export type Param = SQLInputValue;

export interface DbApi {
  readonly run: (sql: string, ...params: Param[]) => void;
  readonly get: <T = Row>(sql: string, ...params: Param[]) => T | undefined;
  readonly all: <T = Row>(sql: string, ...params: Param[]) => T[];
  /** Runs fn in a transaction. Nested calls join the outer transaction. */
  readonly tx: <A>(fn: () => A) => A;
  readonly close: () => void;
}

export class Db extends Context.Tag("gcl/Db")<Db, DbApi>() {}

const MIGRATIONS: ReadonlyArray<string> = [
  // 1: core tables
  `
  CREATE TABLE IF NOT EXISTS docs (
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (collection, id)
  );
  CREATE TABLE IF NOT EXISTS requirements (
    requirement_id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    authority_id TEXT NOT NULL,
    layer TEXT NOT NULL,
    owner_tenant_id TEXT,
    obligation_domain TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS requirements_authority ON requirements (authority_id, obligation_domain);
  CREATE TABLE IF NOT EXISTS requirement_versions (
    requirement_id TEXT NOT NULL REFERENCES requirements (requirement_id),
    version INTEGER NOT NULL,
    supersedes_version INTEGER,
    json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    PRIMARY KEY (requirement_id, version)
  );
  CREATE TABLE IF NOT EXISTS version_state_history (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL,
    trust_tier TEXT NOT NULL,
    json TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS version_state_lookup ON version_state_history (requirement_id, version, seq);
  CREATE TABLE IF NOT EXISTS requirement_timeline (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    valid_from TEXT NOT NULL,
    valid_to TEXT,
    recorded_at TEXT NOT NULL,
    superseded_at TEXT
  );
  CREATE INDEX IF NOT EXISTS timeline_lookup ON requirement_timeline (requirement_id, superseded_at);
  CREATE TABLE IF NOT EXISTS citation_index (
    requirement_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    field TEXT NOT NULL,
    source_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    node_path TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS citation_by_source ON citation_index (source_id, node_path);
  CREATE TABLE IF NOT EXISTS audit_ledger (
    seq INTEGER PRIMARY KEY,
    entry_id TEXT NOT NULL UNIQUE,
    ts TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    object_type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    object_version INTEGER,
    json TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_object ON audit_ledger (object_type, object_id);
  CREATE TABLE IF NOT EXISTS ledger_daily_roots (
    day TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL,
    root_hash TEXT NOT NULL,
    computed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS snapshots (
    snapshot_id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    normalized_hash TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    json TEXT NOT NULL,
    UNIQUE (source_id, content_hash)
  );
  CREATE INDEX IF NOT EXISTS snapshots_by_source ON snapshots (source_id, fetched_at);
  CREATE TABLE IF NOT EXISTS fetch_checks (
    check_id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    outcome TEXT NOT NULL,
    snapshot_id TEXT,
    content_hash TEXT,
    http_status INTEGER,
    duration_ms INTEGER,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS checks_by_source ON fetch_checks (source_id, checked_at);
  `,
];

/**
 * Refuses UPDATE and DELETE on the append-only tables, so the guarantee holds
 * even for code that bypasses the store modules (spec 16.4: no hard deletes).
 */
const IMMUTABILITY_TRIGGERS = `
  CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON audit_ledger BEGIN SELECT RAISE(ABORT, 'audit_ledger is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON audit_ledger BEGIN SELECT RAISE(ABORT, 'audit_ledger is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS versions_no_update BEFORE UPDATE ON requirement_versions BEGIN SELECT RAISE(ABORT, 'requirement versions are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS versions_no_delete BEFORE DELETE ON requirement_versions BEGIN SELECT RAISE(ABORT, 'requirement versions are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS snapshots_no_update BEFORE UPDATE ON snapshots BEGIN SELECT RAISE(ABORT, 'snapshots are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS snapshots_no_delete BEFORE DELETE ON snapshots BEGIN SELECT RAISE(ABORT, 'snapshots are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS state_no_update BEFORE UPDATE ON version_state_history BEGIN SELECT RAISE(ABORT, 'state history is append-only'); END;
`;

export const openDatabase = (path: string): DbApi => {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map((r) => r.version),
  );
  MIGRATIONS.forEach((sql, i) => {
    if (applied.has(i + 1)) return;
    db.exec("BEGIN");
    db.exec(sql);
    db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(i + 1, new Date().toISOString());
    db.exec("COMMIT");
  });
  db.exec(IMMUTABILITY_TRIGGERS);

  let depth = 0;
  const api: DbApi = {
    run: (sql, ...params) => void db.prepare(sql).run(...params),
    get: <T>(sql: string, ...params: Param[]) => db.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: Param[]) => db.prepare(sql).all(...params) as T[],
    tx: (fn) => {
      if (depth > 0) return fn();
      depth++;
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
    close: () => db.close(),
  };
  return api;
};

export const DbLive = (path: string) =>
  Layer.scoped(
    Db,
    Effect.acquireRelease(
      Effect.sync(() => openDatabase(path)),
      (db) => Effect.sync(() => db.close()),
    ),
  );

export const DbMemory = DbLive(":memory:");
