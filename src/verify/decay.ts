// Trust decays (spec 10.3). Run daily (and after every watch):
//   - verification past its expiry shows "verification overdue", loses
//     indemnity eligibility, stays active (the law has not changed), and gets a
//     light re-verification review (GCL-DEC-01, GCL-DEC-04);
//   - a source change on a cited span marks the version under review at once
//     (GCL-DEC-02, done by the watcher);
//   - a new legal requirement in force before its version is verified becomes
//     at_risk, and stays visibly Researched (GCL-DEC-03);
//   - scheduled versions activate on their effective date, and the version
//     they replace is deprecated.

import type { EngineApi } from "../store/Engine.ts";
import { queueReview } from "./workflow.ts";

const DECAY = { kind: "service", id: "decay" } as const;

export interface DecayReport {
  readonly overdue: ReadonlyArray<string>;
  readonly at_risk: ReadonlyArray<string>;
  readonly activated: ReadonlyArray<string>;
  readonly deprecated: ReadonlyArray<string>;
}

export const runDecay = (engine: EngineApi, asOf: string = engine.now().slice(0, 10)): DecayReport => {
  const overdue: string[] = [];
  const at_risk: string[] = [];
  const activated: string[] = [];
  const deprecated: string[] = [];
  engine.db.tx(() => {
    for (const { version: latest } of engine.requirements.all()) {
      const id = latest.requirement_id;
      for (const { version: v, state } of engine.requirements.versions(id)) {
        const label = `${latest.content.key} v${v.version}`;
        // Overdue verification.
        if (state.verification && state.verification.expires_at < asOf && !state.flags.includes("verification_overdue") && ["active", "scheduled", "under_review"].includes(state.status)) {
          engine.requirements.setState(id, v.version, { add_flags: ["verification_overdue", "indemnity_ineligible:overdue"] }, DECAY, `verification expired ${state.verification.expires_at}`);
          queueReview(engine, id, v.version, "reverification");
          overdue.push(label);
        }
        // Scheduled versions whose day has come.
        if (state.status === "scheduled" && v.content.effective_from <= asOf) {
          engine.requirements.setState(id, v.version, { status: "active" }, DECAY, `effective ${v.content.effective_from}`);
          activated.push(label);
          for (const prev of engine.requirements.versions(id)) {
            if (prev.version.version < v.version && prev.state.status === "active") {
              engine.requirements.setState(id, prev.version.version, { status: "deprecated" }, DECAY, `replaced by v${v.version} from ${v.content.effective_from}`);
              deprecated.push(`${latest.content.key} v${prev.version.version}`);
            }
          }
        }
        // Expired law.
        if (state.status === "active" && v.content.effective_to && v.content.effective_to <= asOf) {
          engine.requirements.setState(id, v.version, { status: "deprecated" }, DECAY, `effective_to ${v.content.effective_to} passed`);
          deprecated.push(label);
        }
      }
      // In force but not yet verified.
      const lv = engine.requirements.latest(id)!;
      const inForce = lv.version.content.effective_from <= asOf && (!lv.version.content.effective_to || lv.version.content.effective_to > asOf);
      const unverified = ["draft", "pending_review"].includes(lv.state.status) && ["draft", "researched"].includes(lv.state.trust_tier);
      const newDuty = lv.version.content.kind !== "no_requirement" && (lv.version.extraction?.mode === "change" || (lv.version.supersedes_version !== undefined && lv.version.content.effective_from > (engine.requirements.getVersion(id, lv.version.supersedes_version)?.content.effective_from ?? "")));
      if (inForce && unverified && newDuty) {
        engine.requirements.setState(id, lv.version.version, { status: "at_risk", add_flags: ["notify_tenants:at_risk"] }, DECAY, `in force since ${lv.version.content.effective_from} and not yet verified`);
        at_risk.push(`${lv.version.content.key} v${lv.version.version}`);
      }
    }
  });
  return { overdue, at_risk, activated, deprecated };
};
