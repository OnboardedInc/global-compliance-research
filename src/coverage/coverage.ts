// Coverage (spec 13.1). Computed, never set by hand (GCL-COV-01). The unit is
// authority x obligation domain x lifecycle stage. This research engine
// covers stages 1-4, so the highest state it can compute is Verified; Built
// and Maintained need the compiler, scenario harness and releases (stages
// 5-6), and are reported as not yet computable rather than assumed.

import type { RequirementContent, VersionState } from "../domain/Requirement.ts";
import type { EngineApi } from "../store/Engine.ts";

export type CoverageState = "not_started" | "researched" | "verified" | "built" | "maintained" | "degraded";
const ORDER: Record<CoverageState, number> = { not_started: 0, degraded: 1, researched: 2, verified: 3, built: 4, maintained: 5 };

export interface CoverageUnit {
  readonly authority_id: string;
  readonly domain: string;
  readonly stage: string;
  readonly state: CoverageState;
  readonly records: number;
  readonly sources: number;
  readonly reasons: ReadonlyArray<string>;
  /** Signals that would make a Maintained unit Degraded. */
  readonly degradation: ReadonlyArray<string>;
}

const LIVE = new Set(["draft", "pending_review", "active", "scheduled", "under_review", "at_risk"]);

const meetsVerified = (content: RequirementContent, state: VersionState, engine: EngineApi) => {
  const policy = engine.policyFor(content.risk_tier);
  const ok = policy.minimum_tier === "attested" ? state.trust_tier === "attested" : state.trust_tier === "verified" || state.trust_tier === "attested";
  return ok && !state.flags.includes("verification_overdue") && (state.status === "active" || state.status === "scheduled");
};

export const computeCoverage = (engine: EngineApi, authority_ids: ReadonlyArray<string>): ReadonlyArray<CoverageUnit> => {
  const sources = engine.sources.list({ status: "active" });
  const units: CoverageUnit[] = [];
  for (const authority_id of authority_ids) {
    const records = engine.requirements
      .search({ authority_ids: [authority_id], layer: "public" })
      .map((r) => {
        // The library's current answer: the latest verified-or-better version if one exists, else the latest draft.
        const all = engine.requirements.versions(r.version.requirement_id);
        const verified = [...all].reverse().find((v) => meetsVerified(v.version.content, v.state, engine));
        return verified ?? r;
      })
      .filter((r) => LIVE.has(r.state.status));
    const mySources = sources.filter((s) => s.authority_id === authority_id || (s.pairs_with && sources.find((x) => x.source_id === s.pairs_with)?.authority_id === authority_id));
    for (const domain of engine.domains) {
      const domSources = mySources.filter((s) => s.domains.includes(domain.key));
      for (const stage of domain.stages.filter((s) => s !== "ongoing")) {
        const inUnit = records.filter((r) => r.version.content.obligation_domain === domain.key && r.version.content.lifecycle_stage.includes(stage as "joiner"));
        const reasons: string[] = [];
        const degradation: string[] = [];
        let state: CoverageState;
        if (inUnit.length === 0) {
          state = "not_started";
          reasons.push("no requirement records");
        } else if (domSources.length === 0) {
          state = "not_started";
          reasons.push("records exist but no registered source covers this domain");
        } else if (inUnit.some((r) => r.state.trust_tier === "draft")) {
          state = "not_started";
          reasons.push(`${inUnit.filter((r) => r.state.trust_tier === "draft").length} record(s) still Draft (citation checks not passed)`);
        } else if (inUnit.every((r) => meetsVerified(r.version.content, r.state, engine))) {
          state = "verified";
          reasons.push("every record verified at the tier its risk requires; Built and Maintained need stages 5-6");
        } else {
          state = "researched";
          const pending = inUnit.filter((r) => !meetsVerified(r.version.content, r.state, engine));
          reasons.push(`${pending.length} record(s) not yet verified at the required tier`);
        }
        for (const s of domSources) if (s.health === "unhealthy" || s.health === "degraded") degradation.push(`source ${s.source_id} is ${s.health}`);
        for (const r of inUnit) {
          if (r.state.flags.includes("verification_overdue")) degradation.push(`${r.version.content.key}: verification overdue`);
          if (r.state.status === "at_risk") degradation.push(`${r.version.content.key}: at risk`);
          if (r.state.status === "under_review") degradation.push(`${r.version.content.key}: under review after a source change`);
        }
        units.push({ authority_id, domain: domain.key, stage, state, records: inUnit.length, sources: domSources.length, reasons, degradation });
      }
    }
  }
  return units;
};

/** A jurisdiction's headline is its lowest unit (GCL-COV-02). */
export const headline = (units: ReadonlyArray<CoverageUnit>, authority_id: string): CoverageState => {
  const mine = units.filter((u) => u.authority_id === authority_id);
  return mine.reduce<CoverageState>((low, u) => (ORDER[u.state] < ORDER[low] ? u.state : low), "maintained");
};

export const summarize = (units: ReadonlyArray<CoverageUnit>) => {
  const counts: Record<string, Record<CoverageState, number>> = {};
  for (const u of units) {
    counts[u.authority_id] ??= { not_started: 0, researched: 0, verified: 0, built: 0, maintained: 0, degraded: 0 };
    counts[u.authority_id]![u.state]++;
  }
  return Object.entries(counts).map(([authority_id, c]) => ({ authority_id, headline: headline(units, authority_id), ...c }));
};
