import { describe, expect, it } from "vitest";

import { SYSTEM } from "./AuditLedger.ts";
import { makeEngine } from "./Engine.ts";
import { i9Section2 } from "../../test/samples.ts";

const clock = () => {
  let t = Date.parse("2026-01-01T00:00:00Z");
  return () => new Date((t += 1000)).toISOString();
};

describe("RequirementStore", () => {
  it("creates versions that cannot be edited in place", () => {
    const e = makeEngine(undefined, { now: clock() });
    const { version } = e.requirements.create(i9Section2(), { actor: SYSTEM });
    expect(version.version).toBe(1);
    expect(() => e.db.run("UPDATE requirement_versions SET json = '{}'")).toThrow(/immutable/);
    expect(() => e.requirements.create(i9Section2(), { actor: SYSTEM })).toThrow(/already exists/);
  });

  it("keeps state history so past trust tiers can be read back", () => {
    const now = clock();
    const e = makeEngine(undefined, { now });
    const { version } = e.requirements.create(i9Section2(), { actor: SYSTEM });
    const id = version.requirement_id;
    const before = now();
    e.requirements.setState(id, 1, { status: "active", trust_tier: "verified" }, SYSTEM, "test");
    expect(e.requirements.state(id, 1)?.trust_tier).toBe("verified");
    expect(e.requirements.stateAsOf(id, 1, before)?.trust_tier).toBe("draft");
  });

  it("answers valid-time and transaction-time questions", () => {
    const now = clock();
    const e = makeEngine(undefined, { now });
    const { version } = e.requirements.create(i9Section2({ effective_from: "2023-08-01" }), { actor: SYSTEM });
    const id = version.requirement_id;
    e.requirements.place(id, 1, SYSTEM, "verified");
    const beforeChange = now();
    // The law changes from 2027-01-01: v2 takes over from then.
    e.requirements.addVersion(id, i9Section2({ effective_from: "2027-01-01", title: "Complete Form I-9 Section 2 (2027 edition)" }), { actor: SYSTEM });
    e.requirements.place(id, 2, SYSTEM, "verified");

    expect(e.requirements.asOf(id, "2026-06-01")?.version.version).toBe(1);
    expect(e.requirements.asOf(id, "2027-06-01")?.version.version).toBe(2);
    // Before v2 was recorded, the library said v1 applied in 2027 too.
    expect(e.requirements.asOf(id, "2027-06-01", beforeChange)?.version.version).toBe(1);
    expect(e.requirements.asOf(id, "2020-01-01")).toBeUndefined();
  });

  it("finds live versions citing changed spans", () => {
    const e = makeEngine(undefined, { now: clock() });
    e.requirements.create(i9Section2(), { actor: SYSTEM });
    expect(e.requirements.citing("src_test_ecfr", ["274a.2/b/1/ii"])).toHaveLength(1);
    expect(e.requirements.citing("src_test_ecfr", ["274a.2/c"])).toHaveLength(0);
  });
});

describe("AuditLedger", () => {
  it("chains every change and detects tampering", () => {
    const e = makeEngine(undefined, { now: clock() });
    const { version } = e.requirements.create(i9Section2(), { actor: SYSTEM });
    e.requirements.setState(version.requirement_id, 1, { status: "pending_review" }, SYSTEM, "queued");
    expect(e.ledger.verify()).toEqual({ ok: true, entries: 2 });
    expect(() => e.db.run("DELETE FROM audit_ledger")).toThrow(/append-only/);

    const root = e.ledger.sealDay("2026-01-01");
    expect(root?.last_seq).toBe(2);
    expect(e.ledger.verifyRoots()).toEqual([{ day: "2026-01-01", ok: true }]);

    // Simulate an attacker with direct database access.
    e.db.run("DROP TRIGGER ledger_no_update");
    e.db.run("UPDATE audit_ledger SET json = replace(json, 'queued', 'edited') WHERE seq = 2");
    const result = e.ledger.verify();
    expect(result.ok).toBe(false);
  });
});
