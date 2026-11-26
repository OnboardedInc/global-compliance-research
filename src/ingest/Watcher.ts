// Watchers (spec 8.2, 8.3): fetch a source on cadence, keep an immutable
// snapshot when its content changes, normalize it, diff it against the last
// snapshot and open change records. A change that touches a span cited by a
// live requirement always goes to extraction (GCL-CHG-03).

import { Effect } from "effect";

import { newId } from "../domain/ids.ts";
import type { ChangeRecord, NormalizedDoc, Snapshot, Source } from "../domain/Source.ts";
import { CADENCE_DAYS } from "../domain/Source.ts";
import { SYSTEM } from "../store/AuditLedger.ts";
import { Engine, type EngineApi } from "../store/Engine.ts";
import { ROUTED_CLASSES, classifyDiffs, diffDocs } from "./diff.ts";
import { FetchError, Fetcher, type FetcherApi, type FetchResponse } from "./Fetcher.ts";
import { normalize } from "./normalize/index.ts";

export const WATCHER_ACTOR = { kind: "service", id: "watcher" } as const;

// ---------------------------------------------------------------------------
// Access adapters: turn a source's access method into a fetched document.
// ---------------------------------------------------------------------------

interface Fetched {
  readonly response: FetchResponse;
  /** When the source says its content last changed. */
  readonly sourceChangedAt?: string;
}

const ECFR = "https://www.ecfr.gov/api/versioner/v1";
const FR = "https://www.federalregister.gov/api/v1/documents.json";

export const federalRegisterUrl = (access: Extract<Source["access"], { method: "federal_register" }>) => {
  const q = new URLSearchParams();
  q.set("per_page", "20");
  q.set("order", "newest");
  for (const a of access.agencies) q.append("conditions[agencies][]", a);
  for (const t of access.types) q.append("conditions[type][]", t);
  if (access.terms) q.set("conditions[term]", access.terms);
  for (const f of ["document_number", "title", "type", "abstract", "publication_date", "effective_on", "comments_close_on", "html_url", "agencies", "action", "dates"])
    q.append("fields[]", f);
  return `${FR}?${q.toString()}`;
};

const fetchSource = (source: Source, fetcher: FetcherApi): Effect.Effect<Fetched, FetchError> => {
  const access = source.access;
  switch (access.method) {
    case "http":
      return fetcher.fetch({ url: access.url }).pipe(
        Effect.map((response) => ({ response, sourceChangedAt: response.lastModified ? new Date(response.lastModified).toISOString() : undefined })),
      );
    case "ecfr_versions": {
      const q = new URLSearchParams({ part: access.part });
      if (access.section) q.set("section", access.section);
      return fetcher.fetch({ url: `${ECFR}/versions/title-${access.title}.json?${q.toString()}` }).pipe(Effect.map((response) => ({ response })));
    }
    case "federal_register":
      return fetcher.fetch({ url: federalRegisterUrl(access) }).pipe(Effect.map((response) => ({ response })));
    case "manual":
    case "feed":
      return Effect.fail(
        new FetchError({ url: access.method === "manual" ? (access.url ?? "manual") : access.feed, reason: "http", message: `${access.method} sources are not fetched automatically` }),
      );
  }
};

// ---------------------------------------------------------------------------
// Watch one source
// ---------------------------------------------------------------------------

export type WatchOutcome =
  | { readonly outcome: "skipped"; readonly reason: string }
  | { readonly outcome: "unchanged"; readonly snapshot_id: string }
  | { readonly outcome: "new_snapshot"; readonly snapshot: Snapshot; readonly changes: ReadonlyArray<ChangeRecord> }
  | { readonly outcome: "failed"; readonly error: string; readonly health: Source["health"] };

export const isDue = (source: Source, nowIso: string): boolean => {
  if (!source.last_checked_at) return true;
  const days = (Date.parse(nowIso) - Date.parse(source.last_checked_at)) / 86_400_000;
  return days >= CADENCE_DAYS[source.cadence] - 0.01;
};

export const watchSource = (source_id: string, opts: { force?: boolean } = {}) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const fetcher = yield* Fetcher;
    const source = engine.sources.get(source_id);
    if (!source) return { outcome: "skipped", reason: `unknown source ${source_id}` } as WatchOutcome;
    if (source.status !== "active") return { outcome: "skipped", reason: `source is ${source.status}` } as WatchOutcome;
    if (source.access.method === "manual" || source.access.method === "feed")
      return { outcome: "skipped", reason: `${source.access.method} source: upload snapshots with \`gcl source upload\`` } as WatchOutcome;
    const now = engine.now();
    if (!opts.force && !isDue(source, now)) return { outcome: "skipped", reason: "not due" } as WatchOutcome;

    const started = Date.now();
    const result = yield* Effect.either(fetchSource(source, fetcher));
    if (result._tag === "Left") return recordFailure(engine, source, result.left, Date.now() - started);
    const { response, sourceChangedAt } = result.right;
    const doc = yield* Effect.tryPromise({
      try: () => normalize(response.body, response.contentType, { format: source.format, method: source.access.method, url: response.finalUrl }),
      catch: (e) => new FetchError({ url: response.url, reason: "http", message: `normalize failed: ${String(e)}` }),
    }).pipe(Effect.either);
    if (doc._tag === "Left") return recordFailure(engine, source, doc.left, Date.now() - started);
    return storeSnapshot(engine, source, response.body, doc.right, {
      origin: response.fromFixture ? "fixture" : "fetch",
      http_status: response.status,
      content_type: response.contentType,
      fetch_url: response.finalUrl,
      source_changed_at: sourceChangedAt,
      duration_ms: Date.now() - started,
    });
  });

const recordFailure = (engine: EngineApi, source: Source, error: FetchError, duration_ms: number): WatchOutcome => {
  const failures = source.consecutive_failures + 1;
  const health: Source["health"] = error.reason === "robots" || failures >= 3 ? "unhealthy" : "degraded";
  const now = engine.now();
  engine.db.tx(() => {
    engine.db.run(
      "INSERT INTO fetch_checks (check_id, source_id, checked_at, outcome, http_status, duration_ms, error) VALUES (?, ?, ?, 'error', ?, ?, ?)",
      newId("chk"),
      source.source_id,
      now,
      error.status ?? null,
      duration_ms,
      `${error.reason}: ${error.message}`,
    );
    engine.sources.put({ ...source, consecutive_failures: failures, health, last_checked_at: now });
    engine.ledger.append({
      actor: WATCHER_ACTOR,
      action: health === "unhealthy" && source.health !== "unhealthy" ? "source.unhealthy" : "source.fetch_failed",
      object_type: "source",
      object_id: source.source_id,
      before: { health: source.health },
      after: { health, consecutive_failures: failures },
      reason: `${error.reason}: ${error.message}`,
    });
  });
  return { outcome: "failed", error: `${error.reason}: ${error.message}`, health };
};

export interface StoreOptions {
  readonly origin: Snapshot["origin"];
  readonly http_status?: number;
  readonly content_type?: string;
  readonly fetch_url?: string;
  readonly source_changed_at?: string;
  readonly duration_ms?: number;
  readonly actor?: typeof WATCHER_ACTOR | { kind: "person"; id: string };
}

/** Store a capture: a check record if unchanged, else a snapshot plus change records. */
export const storeSnapshot = (engine: EngineApi, source: Source, bytes: Uint8Array, doc: NormalizedDoc, opts: StoreOptions): WatchOutcome => {
  const now = engine.now();
  const actor = opts.actor ?? WATCHER_ACTOR;
  return engine.db.tx(() => {
    const content_hash = engine.blobs.put(bytes);
    const previous = engine.latestSnapshot(source.source_id);
    const healthy = { ...source, consecutive_failures: 0, health: "healthy" as const, last_checked_at: now, last_success_at: now };

    if (previous?.content_hash === content_hash || engine.db.get("SELECT 1 FROM snapshots WHERE source_id = ? AND content_hash = ?", source.source_id, content_hash)) {
      engine.db.run(
        "INSERT INTO fetch_checks (check_id, source_id, checked_at, outcome, snapshot_id, content_hash, http_status, duration_ms) VALUES (?, ?, ?, 'unchanged', ?, ?, ?, ?)",
        newId("chk"),
        source.source_id,
        now,
        previous?.snapshot_id ?? null,
        content_hash,
        opts.http_status ?? null,
        opts.duration_ms ?? null,
      );
      engine.sources.put(healthy);
      return { outcome: "unchanged", snapshot_id: previous?.snapshot_id ?? "" } as WatchOutcome;
    }

    const normalized_hash = engine.saveNormalized(doc);
    const snapshot: Snapshot = {
      snapshot_id: newId("snap"),
      source_id: source.source_id,
      content_hash,
      normalized_hash,
      fetched_at: now,
      http_status: opts.http_status,
      content_type: opts.content_type,
      byte_length: bytes.byteLength,
      fetch_url: opts.fetch_url,
      origin: opts.origin,
    };
    engine.db.run(
      "INSERT INTO snapshots (snapshot_id, source_id, content_hash, normalized_hash, fetched_at, json) VALUES (?, ?, ?, ?, ?, ?)",
      snapshot.snapshot_id,
      source.source_id,
      content_hash,
      normalized_hash,
      now,
      JSON.stringify(snapshot),
    );
    engine.db.run(
      "INSERT INTO fetch_checks (check_id, source_id, checked_at, outcome, snapshot_id, content_hash, http_status, duration_ms) VALUES (?, ?, ?, 'new_snapshot', ?, ?, ?, ?)",
      newId("chk"),
      source.source_id,
      now,
      snapshot.snapshot_id,
      content_hash,
      opts.http_status ?? null,
      opts.duration_ms ?? null,
    );
    engine.sources.put(healthy);
    engine.ledger.append({
      actor,
      action: "snapshot.created",
      object_type: "source",
      object_id: source.source_id,
      after: { snapshot_id: snapshot.snapshot_id, content_hash, normalized_hash, nodes: doc.nodes.length, quality: doc.quality, origin: opts.origin },
    });

    const previousDoc = previous ? engine.normalized(previous.normalized_hash) : undefined;
    const changes = detectChanges(engine, source, previous, previousDoc, snapshot, doc, opts.source_changed_at);
    for (const c of changes) {
      engine.changes.put(c);
      engine.ledger.append({
        actor,
        action: "change.detected",
        object_type: "change",
        object_id: c.change_id,
        after: { classification: c.classification, confidence: c.confidence, routed: c.routed_to_extraction, cited_by: c.cited_by.length, source_id: c.source_id },
        reason: c.routing_reason,
      });
    }
    return { outcome: "new_snapshot", snapshot, changes } as WatchOutcome;
  });
};

const detectChanges = (
  engine: EngineApi,
  source: Source,
  previous: Snapshot | undefined,
  previousDoc: NormalizedDoc | undefined,
  snapshot: Snapshot,
  doc: NormalizedDoc,
  source_changed_at: string | undefined,
): ReadonlyArray<ChangeRecord> => {
  const now = snapshot.fetched_at;
  const base = {
    source_id: source.source_id,
    authority_id: source.authority_id,
    from_snapshot_id: previous?.snapshot_id,
    to_snapshot_id: snapshot.snapshot_id,
    detected_at: now,
    source_changed_at,
    status: "open" as const,
  };

  // Rule trackers: one change record per new document (GCL-CHG-04).
  if (source.access.method === "federal_register") {
    const seen = new Set((previousDoc?.records ?? []).map((r) => String(r.document_number)));
    return (doc.records ?? [])
      .filter((r) => !seen.has(String(r.document_number)))
      .map((r): ChangeRecord => {
        const type = String(r.type);
        const proposed = type === "Proposed Rule" || type === "PRORULE";
        const effective = (r.effective_on as string | null) ?? undefined;
        const future = effective !== undefined && effective > now.slice(0, 10);
        const classification = proposed ? "proposed_rule" : future ? "pending_bill" : "new_provision";
        return {
          ...base,
          change_id: newId("chg"),
          classification: classification === "pending_bill" ? "effective_date_change" : classification,
          confidence: 0.9,
          classified_by: "rules@1:federal_register_type",
          diffs: [{ path: `fr/${String(r.document_number)}`, change: "added", after: doc.nodes.find((n) => n.path === `fr/${String(r.document_number)}`)?.text }],
          cited_by: [],
          routed_to_extraction: true,
          routing_reason: proposed ? "proposed rule: start extraction early" : future ? "final rule with a future effective date" : "final rule published",
          pending: proposed || future
            ? { expected_effective_date: effective, document_number: String(r.document_number), url: r.html_url as string | undefined, title: String(r.title) }
            : undefined,
          source_changed_at: r.publication_date ? `${String(r.publication_date)}T00:00:00.000Z` : source_changed_at,
        };
      });
  }

  // Amendment trackers: one change record per amendment not seen before.
  if (source.access.method === "ecfr_versions") {
    const seen = new Set((previousDoc?.records ?? []).map((r) => `${String(r.date)}|${String(r.identifier)}`));
    const fresh = (doc.records ?? []).filter((r) => !seen.has(`${String(r.date)}|${String(r.identifier)}`));
    // On first capture, history is context, not news: record only amendments in the last year.
    const cutoff = previousDoc ? "0000" : new Date(Date.parse(now) - 365 * 86_400_000).toISOString().slice(0, 10);
    return fresh
      .filter((r) => String(r.date) >= cutoff)
      .map((r): ChangeRecord => {
        const substantive = r.substantive !== false;
        const removed = r.removed === true;
        const future = String(r.date) > now.slice(0, 10);
        return {
          ...base,
          change_id: newId("chg"),
          classification: removed ? "repeal" : future ? "effective_date_change" : substantive ? "substantive_text" : "cosmetic",
          confidence: 0.85,
          classified_by: "rules@1:ecfr_versions",
          diffs: [{ path: `v/${String(r.date)}/${String(r.identifier)}`, change: "added", after: String(r.name) }],
          cited_by: source.pairs_with ? engine.requirements.citingPrefix(source.pairs_with, String(r.identifier)).map((c) => ({ ...c })) : [],
          routed_to_extraction: substantive || removed,
          routing_reason: `eCFR shows ${removed ? "removal" : substantive ? "a substantive amendment" : "an editorial amendment"} of ${String(r.identifier)} on ${String(r.date)}. The annual CFR text lags: capture current text before extraction.`,
          pending: future ? { expected_effective_date: String(r.date), title: String(r.name) } : undefined,
          source_changed_at: `${String(r.amendment_date ?? r.date)}T00:00:00.000Z`,
        };
      });
  }

  if (!previous || !previousDoc) {
    return [
      {
        ...base,
        change_id: newId("chg"),
        classification: "initial_capture",
        confidence: 1,
        classified_by: "rules@1",
        diffs: [],
        cited_by: [],
        routed_to_extraction: true,
        routing_reason: "first capture of this source: route to coverage mode",
      },
    ];
  }

  const diffs = diffDocs(previousDoc, doc);
  const cls = classifyDiffs(diffs, { before: previousDoc, after: doc, source_type: source.source_type });
  const touched = diffs.filter((d) => d.change !== "added").map((d) => d.path);
  const cited_by = engine.requirements.citing(source.source_id, touched);
  // A cosmetic change that only renumbers cited text still matters: the citation must follow it.
  const citedSubstantive = cited_by.length > 0;
  const routed = citedSubstantive || ROUTED_CLASSES.has(cls.classification);
  if (cls.classification === "cosmetic" && !citedSubstantive && diffs.length === 0) return [];
  return [
    {
      ...base,
      change_id: newId("chg"),
      classification: cls.classification,
      confidence: cls.confidence,
      classified_by: cls.classified_by,
      diffs,
      cited_by: cited_by.map((c) => ({ requirement_id: c.requirement_id, version: c.version, node_path: c.node_path })),
      routed_to_extraction: routed,
      routing_reason: citedSubstantive
        ? `touches ${cited_by.length} cited span(s): always routed (GCL-CHG-03)`
        : routed
          ? `${cls.classification}: ${cls.reasons.join("; ")}`
          : `not routed: ${cls.reasons.join("; ")}`,
      edition: cls.edition,
    },
  ];
};

/** Mark cited live versions under review when a change touches them (GCL-DEC-02). */
export const flagCitedRequirements = (engine: EngineApi, change: ChangeRecord): number => {
  let n = 0;
  if (change.classification === "cosmetic") return 0;
  for (const c of change.cited_by) {
    const state = engine.requirements.state(c.requirement_id, c.version);
    if (!state) continue;
    if (state.status === "active" || state.status === "scheduled") {
      engine.requirements.setState(
        c.requirement_id,
        c.version,
        { status: "under_review", add_flags: [`change:${change.change_id}`] },
        WATCHER_ACTOR,
        `source change ${change.change_id} touches cited span ${c.node_path}`,
      );
      n++;
    }
  }
  return n;
};

/** Run every due watcher. */
export const watchAll = (opts: { force?: boolean; authority_prefix?: string } = {}) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const sources = engine.sources
      .list({ status: "active" })
      .filter((s) => !opts.authority_prefix || s.authority_id.startsWith(opts.authority_prefix));
    const results: Array<{ source_id: string; name: string; result: WatchOutcome }> = [];
    for (const s of sources) {
      const result = yield* watchSource(s.source_id, opts);
      if (result.outcome === "new_snapshot") for (const c of result.changes) flagCitedRequirements(engine, c);
      results.push({ source_id: s.source_id, name: s.name, result });
    }
    return results;
  });

/** A person uploads a capture of a manual or licensed source. */
export const uploadSnapshot = (source_id: string, bytes: Uint8Array, contentType: string, person: string) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const source = engine.sources.get(source_id);
    if (!source) return yield* Effect.fail(new Error(`unknown source ${source_id}`));
    if (!source.license_terms.can_store) return yield* Effect.fail(new Error(`license terms for ${source_id} do not allow storing copies`));
    const doc = yield* Effect.promise(() => normalize(bytes, contentType, { format: source.format, method: "http" }));
    const result = storeSnapshot(engine, source, bytes, doc, { origin: "manual_upload", content_type: contentType, actor: { kind: "person", id: person } });
    if (result.outcome === "new_snapshot") for (const c of result.changes) flagCitedRequirements(engine, c);
    return result;
  });

export const SYSTEM_ACTOR = SYSTEM;
