// The Requirement Store (spec 3.2): the bitemporal system of record.
//
// Three things are kept apart:
//   - Versions: immutable content. A change is a new version, never an edit.
//   - State: status and trust tier of each version. It changes as a version is
//     reviewed, so it is kept as an append-only history, not on the version.
//   - Timeline: which version is the library's answer for which legal dates
//     (valid time), and when the library said so (transaction time). Placing
//     a version on the timeline clips the versions it overlaps and keeps the
//     old rows, so both "what did the law require on D" and "what did the
//     library say on T about D" can be answered (principle 3).

import { canonicalJson, hashJson, newId } from "../domain/ids.ts";
import type {
  ExtractionMeta,
  RequirementContent,
  RequirementVersion,
  Status,
  TrustTier,
  Verification,
  VersionState,
} from "../domain/Requirement.ts";
import { type Actor, type AuditLedger, actorLabel } from "./AuditLedger.ts";
import type { DbApi } from "./Db.ts";

export interface StatePatch {
  readonly status?: Status;
  readonly trust_tier?: TrustTier;
  readonly verification?: Verification | null;
  readonly add_flags?: ReadonlyArray<string>;
  readonly remove_flags?: ReadonlyArray<string>;
}

export interface NewVersionOptions {
  readonly actor: Actor;
  readonly extraction?: ExtractionMeta;
  readonly status?: Status;
  readonly trust_tier?: TrustTier;
  readonly supersedes_version?: number;
  readonly reason?: string;
}

export interface VersionWithState {
  readonly version: RequirementVersion;
  readonly state: VersionState;
}

export class DuplicateKeyError extends Error {}
export class NotFoundError extends Error {}

export class RequirementStore {
  constructor(
    private readonly db: DbApi,
    private readonly ledger: AuditLedger,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  // -------------------------------------------------------------------------
  // Versions
  // -------------------------------------------------------------------------

  create(content: RequirementContent, opts: NewVersionOptions): VersionWithState {
    return this.db.tx(() => {
      if (this.byKey(content.key)) throw new DuplicateKeyError(`Requirement key "${content.key}" already exists`);
      const requirement_id = newId("req");
      this.db.run(
        "INSERT INTO requirements (requirement_id, key, authority_id, layer, owner_tenant_id, obligation_domain, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        requirement_id,
        content.key,
        content.authority_id,
        content.layer,
        content.owner_tenant_id ?? null,
        content.obligation_domain,
        this.now(),
      );
      return this.insertVersion(requirement_id, 1, content, opts);
    });
  }

  addVersion(requirement_id: string, content: RequirementContent, opts: NewVersionOptions): VersionWithState {
    return this.db.tx(() => {
      const latest = this.latest(requirement_id);
      if (!latest) throw new NotFoundError(`Requirement ${requirement_id} not found`);
      if (content.key !== latest.version.content.key) throw new Error("A requirement's key cannot change between versions");
      if (content.authority_id !== latest.version.content.authority_id) throw new Error("A requirement's authority cannot change between versions");
      return this.insertVersion(requirement_id, latest.version.version + 1, content, {
        ...opts,
        supersedes_version: opts.supersedes_version ?? latest.version.version,
      });
    });
  }

  private insertVersion(requirement_id: string, version: number, content: RequirementContent, opts: NewVersionOptions): VersionWithState {
    const record: RequirementVersion = {
      requirement_id,
      version,
      supersedes_version: opts.supersedes_version,
      content,
      content_hash: hashJson(content),
      extraction: opts.extraction,
      recorded_at: this.now(),
      recorded_by: actorLabel(opts.actor),
    };
    this.db.run(
      "INSERT INTO requirement_versions (requirement_id, version, supersedes_version, json, content_hash, recorded_at, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      requirement_id,
      version,
      opts.supersedes_version ?? null,
      canonicalJson(record),
      record.content_hash,
      record.recorded_at,
      record.recorded_by,
    );
    for (const c of content.citations) {
      this.db.run(
        "INSERT INTO citation_index (requirement_id, version, field, source_id, snapshot_id, node_path) VALUES (?, ?, ?, ?, ?, ?)",
        requirement_id,
        version,
        c.field,
        c.source_id,
        c.snapshot_id,
        c.node_path,
      );
    }
    this.ledger.append({
      actor: opts.actor,
      action: "requirement.version_created",
      object_type: "requirement",
      object_id: requirement_id,
      object_version: version,
      after: { content_hash: record.content_hash, key: content.key, supersedes_version: opts.supersedes_version },
      reason: opts.reason,
      evidence: opts.extraction?.run_ids,
    });
    const state = this.writeState(
      requirement_id,
      version,
      { status: opts.status ?? "draft", trust_tier: opts.trust_tier ?? "draft", verification: undefined, flags: [] },
      opts.actor,
      "initial state",
      undefined,
    );
    return { version: record, state };
  }

  byKey(key: string): { requirement_id: string } | undefined {
    return this.db.get<{ requirement_id: string }>("SELECT requirement_id FROM requirements WHERE key = ?", key);
  }

  getVersion(requirement_id: string, version: number): RequirementVersion | undefined {
    const row = this.db.get<{ json: string }>(
      "SELECT json FROM requirement_versions WHERE requirement_id = ? AND version = ?",
      requirement_id,
      version,
    );
    return row ? (JSON.parse(row.json) as RequirementVersion) : undefined;
  }

  versions(requirement_id: string): ReadonlyArray<VersionWithState> {
    return this.db
      .all<{ json: string }>("SELECT json FROM requirement_versions WHERE requirement_id = ? ORDER BY version", requirement_id)
      .map((r) => {
        const version = JSON.parse(r.json) as RequirementVersion;
        return { version, state: this.state(requirement_id, version.version)! };
      });
  }

  latest(requirement_id: string): VersionWithState | undefined {
    const row = this.db.get<{ version: number }>(
      "SELECT MAX(version) AS version FROM requirement_versions WHERE requirement_id = ?",
      requirement_id,
    );
    if (!row?.version) return undefined;
    return { version: this.getVersion(requirement_id, row.version)!, state: this.state(requirement_id, row.version)! };
  }

  get(requirement_id: string, version: number): VersionWithState {
    const v = this.getVersion(requirement_id, version);
    const s = this.state(requirement_id, version);
    if (!v || !s) throw new NotFoundError(`Requirement ${requirement_id} v${version} not found`);
    return { version: v, state: s };
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  state(requirement_id: string, version: number): VersionState | undefined {
    const row = this.db.get<{ json: string }>(
      "SELECT json FROM version_state_history WHERE requirement_id = ? AND version = ? ORDER BY seq DESC LIMIT 1",
      requirement_id,
      version,
    );
    return row ? (JSON.parse(row.json) as VersionState) : undefined;
  }

  /** The state the library held for a version at a past moment (transaction time). */
  stateAsOf(requirement_id: string, version: number, recordedAt: string): VersionState | undefined {
    const row = this.db.get<{ json: string }>(
      "SELECT json FROM version_state_history WHERE requirement_id = ? AND version = ? AND recorded_at <= ? ORDER BY seq DESC LIMIT 1",
      requirement_id,
      version,
      recordedAt,
    );
    return row ? (JSON.parse(row.json) as VersionState) : undefined;
  }

  setState(requirement_id: string, version: number, patch: StatePatch, actor: Actor, reason: string): VersionState {
    return this.db.tx(() => {
      const current = this.state(requirement_id, version);
      if (!current) throw new NotFoundError(`Requirement ${requirement_id} v${version} not found`);
      const flags = new Set(current.flags);
      patch.add_flags?.forEach((f) => flags.add(f));
      patch.remove_flags?.forEach((f) => flags.delete(f));
      return this.writeState(
        requirement_id,
        version,
        {
          status: patch.status ?? current.status,
          trust_tier: patch.trust_tier ?? current.trust_tier,
          verification: patch.verification === null ? undefined : (patch.verification ?? current.verification),
          flags: [...flags].sort(),
        },
        actor,
        reason,
        current,
      );
    });
  }

  private writeState(
    requirement_id: string,
    version: number,
    s: Omit<VersionState, "requirement_id" | "version" | "updated_at">,
    actor: Actor,
    reason: string,
    before: VersionState | undefined,
  ): VersionState {
    const state: VersionState = { requirement_id, version, ...s, updated_at: this.now() };
    this.db.run(
      "INSERT INTO version_state_history (requirement_id, version, status, trust_tier, json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
      requirement_id,
      version,
      state.status,
      state.trust_tier,
      canonicalJson(state),
      state.updated_at,
    );
    if (before) {
      this.ledger.append({
        actor,
        action: "requirement.state_changed",
        object_type: "requirement",
        object_id: requirement_id,
        object_version: version,
        before: { status: before.status, trust_tier: before.trust_tier, flags: before.flags, verification: before.verification },
        after: { status: state.status, trust_tier: state.trust_tier, flags: state.flags, verification: state.verification },
        reason,
      });
    }
    return state;
  }

  // -------------------------------------------------------------------------
  // Timeline (valid time x transaction time)
  // -------------------------------------------------------------------------

  /** Make a version the library's answer for its effective period. */
  place(requirement_id: string, version: number, actor: Actor, reason: string): void {
    this.db.tx(() => {
      const v = this.getVersion(requirement_id, version);
      if (!v) throw new NotFoundError(`Requirement ${requirement_id} v${version} not found`);
      const from = v.content.effective_from;
      const to = v.content.effective_to ?? null;
      const now = this.now();
      const current = this.db.all<{ seq: number; version: number; valid_from: string; valid_to: string | null }>(
        "SELECT seq, version, valid_from, valid_to FROM requirement_timeline WHERE requirement_id = ? AND superseded_at IS NULL",
        requirement_id,
      );
      for (const row of current) {
        const overlaps = (to === null || row.valid_from < to) && (row.valid_to === null || row.valid_to > from);
        if (!overlaps) continue;
        this.db.run("UPDATE requirement_timeline SET superseded_at = ? WHERE seq = ?", now, row.seq);
        if (row.valid_from < from) this.insertTimeline(requirement_id, row.version, row.valid_from, from, now);
        if (to !== null && (row.valid_to === null || row.valid_to > to)) this.insertTimeline(requirement_id, row.version, to, row.valid_to, now);
      }
      this.insertTimeline(requirement_id, version, from, to, now);
      this.ledger.append({
        actor,
        action: "requirement.placed",
        object_type: "requirement",
        object_id: requirement_id,
        object_version: version,
        after: { valid_from: from, valid_to: to },
        reason,
      });
    });
  }

  /** Take a version off the timeline (retired, or rejected after placement). */
  unplace(requirement_id: string, version: number, actor: Actor, reason: string): void {
    this.db.tx(() => {
      this.db.run(
        "UPDATE requirement_timeline SET superseded_at = ? WHERE requirement_id = ? AND version = ? AND superseded_at IS NULL",
        this.now(),
        requirement_id,
        version,
      );
      this.ledger.append({ actor, action: "requirement.unplaced", object_type: "requirement", object_id: requirement_id, object_version: version, reason });
    });
  }

  private insertTimeline(requirement_id: string, version: number, from: string, to: string | null, recorded_at: string) {
    this.db.run(
      "INSERT INTO requirement_timeline (requirement_id, version, valid_from, valid_to, recorded_at) VALUES (?, ?, ?, ?, ?)",
      requirement_id,
      version,
      from,
      to,
      recorded_at,
    );
  }

  /**
   * Which version answered for legal date `validDate`. With `recordedAsOf`,
   * answers as the library would have at that moment.
   */
  asOf(requirement_id: string, validDate: string, recordedAsOf?: string): VersionWithState | undefined {
    const row = recordedAsOf
      ? this.db.get<{ version: number }>(
          `SELECT version FROM requirement_timeline
           WHERE requirement_id = ? AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)
             AND recorded_at <= ? AND (superseded_at IS NULL OR superseded_at > ?)
           ORDER BY seq DESC LIMIT 1`,
          requirement_id,
          validDate,
          validDate,
          recordedAsOf,
          recordedAsOf,
        )
      : this.db.get<{ version: number }>(
          `SELECT version FROM requirement_timeline
           WHERE requirement_id = ? AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?) AND superseded_at IS NULL
           ORDER BY seq DESC LIMIT 1`,
          requirement_id,
          validDate,
          validDate,
        );
    if (!row) return undefined;
    const version = this.getVersion(requirement_id, row.version)!;
    const state = recordedAsOf ? this.stateAsOf(requirement_id, row.version, recordedAsOf)! : this.state(requirement_id, row.version)!;
    return { version, state };
  }

  timeline(requirement_id: string) {
    return this.db.all<{ version: number; valid_from: string; valid_to: string | null; recorded_at: string; superseded_at: string | null }>(
      "SELECT version, valid_from, valid_to, recorded_at, superseded_at FROM requirement_timeline WHERE requirement_id = ? ORDER BY seq",
      requirement_id,
    );
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /** Latest version of every requirement matching the filters. */
  search(filter: {
    authority_ids?: ReadonlyArray<string>;
    obligation_domain?: string;
    layer?: string;
    status?: ReadonlyArray<Status>;
    trust_tier?: ReadonlyArray<TrustTier>;
  } = {}): ReadonlyArray<VersionWithState> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.authority_ids?.length) {
      clauses.push(`authority_id IN (${filter.authority_ids.map(() => "?").join(", ")})`);
      params.push(...filter.authority_ids);
    }
    if (filter.obligation_domain) {
      clauses.push("obligation_domain = ?");
      params.push(filter.obligation_domain);
    }
    if (filter.layer) {
      clauses.push("layer = ?");
      params.push(filter.layer);
    }
    const ids = this.db.all<{ requirement_id: string }>(
      `SELECT requirement_id FROM requirements ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY key`,
      ...params,
    );
    return ids
      .map((r) => this.latest(r.requirement_id)!)
      .filter((v) => (!filter.status || filter.status.includes(v.state.status)) && (!filter.trust_tier || filter.trust_tier.includes(v.state.trust_tier)));
  }

  /** Versions in force or awaiting review that cite any of the given snapshot nodes (GCL-CHG-03). */
  citing(source_id: string, node_paths: ReadonlyArray<string>): ReadonlyArray<{ requirement_id: string; version: number; node_path: string }> {
    if (node_paths.length === 0) return [];
    const rows = this.db.all<{ requirement_id: string; version: number; node_path: string }>(
      `SELECT DISTINCT requirement_id, version, node_path FROM citation_index WHERE source_id = ? AND node_path IN (${node_paths.map(() => "?").join(", ")})`,
      source_id,
      ...node_paths,
    );
    const live: ReadonlyArray<Status> = ["active", "scheduled", "under_review", "at_risk", "pending_review", "draft"];
    return rows.filter((r) => {
      const latest = this.latest(r.requirement_id);
      const state = this.state(r.requirement_id, r.version);
      // Only the latest version of a requirement, and only while it is live.
      return latest?.version.version === r.version && state && live.includes(state.status);
    });
  }

  /** Live versions citing any node under a path prefix of a source (for change signals that name a section, not a span). */
  citingPrefix(source_id: string, prefix: string): ReadonlyArray<{ requirement_id: string; version: number; node_path: string }> {
    const rows = this.db.all<{ node_path: string }>(
      "SELECT DISTINCT node_path FROM citation_index WHERE source_id = ? AND (node_path = ? OR node_path LIKE ?)",
      source_id,
      prefix,
      `${prefix}/%`,
    );
    return this.citing(source_id, rows.map((r) => r.node_path));
  }

  all(): ReadonlyArray<VersionWithState> {
    return this.search();
  }
}
