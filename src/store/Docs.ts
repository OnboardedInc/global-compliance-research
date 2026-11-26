// A small typed document store over the `docs` table, for records that do not
// need their own table: sources, change records, extraction runs, reviewers,
// review tasks, decisions, scenarios, proposals and eval labels. Each
// collection decodes its records with its Effect Schema on the way out.

import { Schema } from "effect";

import type { DbApi } from "./Db.ts";

export class Collection<A, I = A> {
  constructor(
    private readonly db: DbApi,
    readonly name: string,
    private readonly schema: Schema.Schema<A, I>,
    private readonly idOf: (a: A) => string,
    private readonly now: () => string,
  ) {}

  private decode = (json: string): A => Schema.decodeUnknownSync(this.schema)(JSON.parse(json));

  put(value: A): A {
    const encoded = Schema.encodeSync(this.schema)(value);
    const ts = this.now();
    this.db.run(
      `INSERT INTO docs (collection, id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (collection, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      this.name,
      this.idOf(value),
      JSON.stringify(encoded),
      ts,
      ts,
    );
    return value;
  }

  get(id: string): A | undefined {
    const row = this.db.get<{ json: string }>("SELECT json FROM docs WHERE collection = ? AND id = ?", this.name, id);
    return row ? this.decode(row.json) : undefined;
  }

  /** List records, optionally where top-level JSON fields equal the given values. */
  list(where: Record<string, string | number | boolean> = {}): A[] {
    const clauses = Object.keys(where).map((k) => `json_extract(json, '$.${k.replace(/[^a-zA-Z0-9_.]/g, "")}') = ?`);
    const params = Object.values(where).map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v));
    const sql = `SELECT json FROM docs WHERE collection = ?${clauses.map((c) => ` AND ${c}`).join("")} ORDER BY id`;
    return this.db.all<{ json: string }>(sql, this.name, ...params).map((r) => this.decode(r.json));
  }

  update(id: string, fn: (a: A) => A): A {
    const current = this.get(id);
    if (!current) throw new Error(`${this.name} ${id} not found`);
    return this.put(fn(current));
  }
}
