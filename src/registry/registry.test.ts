import { describe, expect, it } from "vitest";

import { ancestors, buildAuthorityRegistry, isPilotAuthority } from "./authorities.ts";
import { US_FEDERAL, addBusinessDays, computeDeadline, holidaysFor, isBusinessDay } from "./calendars.ts";

describe("authority registry", () => {
  const all = buildAuthorityRegistry();
  const byId = new Map(all.map((a) => [a.authority_id, a]));
  it("registers every country and territory", () => {
    expect(all.filter((a) => a.type === "national").length).toBeGreaterThanOrEqual(249);
    expect(byId.get("auth_fr")?.parent_ids).toContain("auth_eu");
  });
  it("has unique ids and resolvable parents", () => {
    expect(byId.size).toBe(all.length);
    for (const a of all) for (const p of a.parent_ids) expect(byId.has(p), `${a.authority_id} -> ${p}`).toBe(true);
  });
  it("links California cities up to the US", () => {
    expect(ancestors("auth_us_ca_los_angeles_city", byId)).toEqual(["auth_us_ca_los_angeles_county", "auth_us_ca", "auth_us"]);
    expect(isPilotAuthority("auth_us_ca_lawa_lax", byId)).toBe(true);
    expect(isPilotAuthority("auth_us_ny", byId)).toBe(false);
  });
});

describe("business-day calendars", () => {
  it("computes US federal holidays with weekend observance", () => {
    const h2026 = holidaysFor(US_FEDERAL, 2026).map((h) => `${h.date} ${h.name}`);
    expect(h2026).toContain("2026-07-03 Independence Day"); // July 4, 2026 is a Saturday
    expect(h2026).toContain("2026-11-26 Thanksgiving Day");
    expect(h2026).toContain("2026-01-19 Birthday of Martin Luther King, Jr.");
    expect(h2026).toContain("2026-05-25 Memorial Day");
  });
  it("skips weekends and holidays", () => {
    expect(isBusinessDay("2026-11-26", US_FEDERAL)).toBe(false);
    expect(addBusinessDays("2026-11-23", 3, US_FEDERAL)).toBe("2026-11-27"); // Mon + 3 skipping Thanksgiving
  });
  it("computes an I-9 Section 2 style deadline", () => {
    // Work starts Monday 2026-03-02; three business days later is Thursday.
    expect(computeDeadline({ offset: 3, unit: "business_days", bound: "within" }, "2026-03-02", US_FEDERAL).due).toBe("2026-03-05");
    expect(computeDeadline({ offset: 0, unit: "calendar_days", bound: "before" }, "2026-03-02", US_FEDERAL).due).toBe("2026-03-01");
  });
});
