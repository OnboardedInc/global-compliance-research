// The Authority Registry seed (spec 4.2, GCL-AUT-05).
//
// Every country and territory is registered from day one, even with no
// requirements yet, so coverage can start at Not started. US and Canada carry
// their first-level subdivisions. California carries the counties, cities and
// districts the pilot needs. Boundaries are references into a boundary data
// provider that has not been chosen yet (open decision 17.3), so geographic
// authorities record "pending_provider" until it is.

import type { Authority } from "../domain/Authority.ts";
import countries from "./data/countries.json" with { type: "json" };

const EFFECTIVE = "1900-01-01";

const EU_MEMBERS = [
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
];

export const countryId = (alpha2: string) => `auth_${alpha2.toLowerCase()}`;
export const subdivisionId = (alpha2: string, sub: string) => `auth_${alpha2.toLowerCase()}_${sub.toLowerCase()}`;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

const pendingBoundary = (code: string) => [
  { effective_from: EFFECTIVE, geometry_ref: `pending:${code}`, provider: "pending_provider" },
];

const US_STATES: ReadonlyArray<[string, string, string]> = [
  ["AL", "Alabama", "America/Chicago"], ["AK", "Alaska", "America/Anchorage"], ["AZ", "Arizona", "America/Phoenix"],
  ["AR", "Arkansas", "America/Chicago"], ["CA", "California", "America/Los_Angeles"], ["CO", "Colorado", "America/Denver"],
  ["CT", "Connecticut", "America/New_York"], ["DE", "Delaware", "America/New_York"], ["DC", "District of Columbia", "America/New_York"],
  ["FL", "Florida", "America/New_York"], ["GA", "Georgia", "America/New_York"], ["HI", "Hawaii", "Pacific/Honolulu"],
  ["ID", "Idaho", "America/Boise"], ["IL", "Illinois", "America/Chicago"], ["IN", "Indiana", "America/Indiana/Indianapolis"],
  ["IA", "Iowa", "America/Chicago"], ["KS", "Kansas", "America/Chicago"], ["KY", "Kentucky", "America/New_York"],
  ["LA", "Louisiana", "America/Chicago"], ["ME", "Maine", "America/New_York"], ["MD", "Maryland", "America/New_York"],
  ["MA", "Massachusetts", "America/New_York"], ["MI", "Michigan", "America/Detroit"], ["MN", "Minnesota", "America/Chicago"],
  ["MS", "Mississippi", "America/Chicago"], ["MO", "Missouri", "America/Chicago"], ["MT", "Montana", "America/Denver"],
  ["NE", "Nebraska", "America/Chicago"], ["NV", "Nevada", "America/Los_Angeles"], ["NH", "New Hampshire", "America/New_York"],
  ["NJ", "New Jersey", "America/New_York"], ["NM", "New Mexico", "America/Denver"], ["NY", "New York", "America/New_York"],
  ["NC", "North Carolina", "America/New_York"], ["ND", "North Dakota", "America/Chicago"], ["OH", "Ohio", "America/New_York"],
  ["OK", "Oklahoma", "America/Chicago"], ["OR", "Oregon", "America/Los_Angeles"], ["PA", "Pennsylvania", "America/New_York"],
  ["RI", "Rhode Island", "America/New_York"], ["SC", "South Carolina", "America/New_York"], ["SD", "South Dakota", "America/Chicago"],
  ["TN", "Tennessee", "America/Chicago"], ["TX", "Texas", "America/Chicago"], ["UT", "Utah", "America/Denver"],
  ["VT", "Vermont", "America/New_York"], ["VA", "Virginia", "America/New_York"], ["WA", "Washington", "America/Los_Angeles"],
  ["WV", "West Virginia", "America/New_York"], ["WI", "Wisconsin", "America/Chicago"], ["WY", "Wyoming", "America/Denver"],
];

/**
 * US territories. ISO lists these both as countries (PR, GU...) and as US
 * subdivisions. They are registered as countries with the US as a parent,
 * because federal employment law reaches most of them.
 */
const US_TERRITORIES = ["PR", "GU", "VI", "AS", "MP", "UM"];

const CA_PROVINCES: ReadonlyArray<[string, string, string, string[]]> = [
  ["AB", "Alberta", "America/Edmonton", ["en"]], ["BC", "British Columbia", "America/Vancouver", ["en"]],
  ["MB", "Manitoba", "America/Winnipeg", ["en", "fr"]], ["NB", "New Brunswick", "America/Moncton", ["en", "fr"]],
  ["NL", "Newfoundland and Labrador", "America/St_Johns", ["en"]], ["NS", "Nova Scotia", "America/Halifax", ["en"]],
  ["ON", "Ontario", "America/Toronto", ["en"]], ["PE", "Prince Edward Island", "America/Halifax", ["en"]],
  ["QC", "Quebec", "America/Toronto", ["fr"]], ["SK", "Saskatchewan", "America/Regina", ["en"]],
  ["NT", "Northwest Territories", "America/Yellowknife", ["en", "fr"]], ["NU", "Nunavut", "America/Iqaluit", ["en", "iu", "fr"]],
  ["YT", "Yukon", "America/Whitehorse", ["en", "fr"]],
];

/** California counties in the pilot: the largest by population and those with their own worker rules. */
const CA_COUNTIES = [
  "Los Angeles", "San Diego", "Orange", "Riverside", "San Bernardino", "Santa Clara", "Alameda", "Sacramento",
  "Contra Costa", "Fresno", "San Francisco", "San Mateo", "Sonoma", "Marin",
];

/** California cities in the pilot, with their county. Many have local wage, leave or fair-chance ordinances. */
const CA_CITIES: ReadonlyArray<[string, string]> = [
  ["Los Angeles", "Los Angeles"], ["San Diego", "San Diego"], ["San Jose", "Santa Clara"], ["San Francisco", "San Francisco"],
  ["Fresno", "Fresno"], ["Sacramento", "Sacramento"], ["Long Beach", "Los Angeles"], ["Oakland", "Alameda"],
  ["Berkeley", "Alameda"], ["Emeryville", "Alameda"], ["Hayward", "Alameda"], ["Fremont", "Alameda"],
  ["Santa Monica", "Los Angeles"], ["Pasadena", "Los Angeles"], ["West Hollywood", "Los Angeles"], ["Malibu", "Los Angeles"],
  ["Mountain View", "Santa Clara"], ["Sunnyvale", "Santa Clara"], ["Santa Clara", "Santa Clara"], ["Palo Alto", "Santa Clara"],
  ["Milpitas", "Santa Clara"], ["Richmond", "Contra Costa"], ["El Cerrito", "Contra Costa"], ["San Mateo", "San Mateo"],
  ["Redwood City", "San Mateo"], ["Petaluma", "Sonoma"], ["Novato", "Marin"],
];

export const buildAuthorityRegistry = (): ReadonlyArray<Authority> => {
  const out: Authority[] = [];

  out.push({
    authority_id: "auth_eu",
    type: "supranational",
    name: "European Union",
    parent_ids: [],
    languages: ["bg", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "ga", "hr", "hu", "it", "lt", "lv", "mt", "nl", "pl", "pt", "ro", "sk", "sl", "sv"],
    time_zones: [],
    effective_from: EFFECTIVE,
    layer: "public",
    boundaries: pendingBoundary("EU"),
  });

  for (const c of countries) {
    const parents: string[] = [];
    if (EU_MEMBERS.includes(c.alpha2)) parents.push("auth_eu");
    if (US_TERRITORIES.includes(c.alpha2)) parents.push("auth_us");
    out.push({
      authority_id: countryId(c.alpha2),
      type: "national",
      name: c.name,
      parent_ids: parents,
      iso_codes: { alpha2: c.alpha2 },
      languages: c.likely_language && c.likely_language !== "und" ? [c.likely_language] : [],
      time_zones: c.time_zones,
      business_day_calendar_id: c.alpha2 === "US" ? "cal_us_federal" : "cal_weekend_only",
      effective_from: EFFECTIVE,
      layer: "public",
      boundaries: pendingBoundary(c.alpha2),
    });
  }

  for (const [code, name, tz] of US_STATES) {
    out.push({
      authority_id: subdivisionId("US", code),
      type: "subnational_1",
      name,
      parent_ids: ["auth_us"],
      iso_codes: { alpha2: "US", subdivision: `US-${code}` },
      languages: ["en"],
      time_zones: [tz],
      business_day_calendar_id: code === "CA" ? "cal_us_ca" : "cal_us_federal",
      effective_from: EFFECTIVE,
      layer: "public",
      boundaries: pendingBoundary(`US-${code}`),
    });
  }

  for (const [code, name, tz, langs] of CA_PROVINCES) {
    out.push({
      authority_id: subdivisionId("CA", code),
      type: "subnational_1",
      name,
      parent_ids: ["auth_ca"],
      iso_codes: { alpha2: "CA", subdivision: `CA-${code}` },
      languages: langs,
      time_zones: [tz],
      business_day_calendar_id: "cal_weekend_only",
      effective_from: EFFECTIVE,
      layer: "public",
      boundaries: pendingBoundary(`CA-${code}`),
    });
  }

  const caState = "auth_us_ca";
  const countyId = (name: string) => `auth_us_ca_${slug(name)}_county`;
  for (const county of CA_COUNTIES) {
    out.push({
      authority_id: countyId(county),
      type: "subnational_2",
      name: `${county} County`,
      parent_ids: [caState],
      iso_codes: { alpha2: "US", subdivision: "US-CA" },
      languages: ["en"],
      time_zones: ["America/Los_Angeles"],
      business_day_calendar_id: "cal_us_ca",
      effective_from: EFFECTIVE,
      layer: "public",
      boundaries: pendingBoundary(`US-CA:county:${slug(county)}`),
    });
  }
  for (const [city, county] of CA_CITIES) {
    out.push({
      authority_id: `auth_us_ca_${slug(city)}_city`,
      type: "municipal",
      name: city === "San Francisco" ? "City and County of San Francisco" : `City of ${city}`,
      parent_ids: [countyId(county)],
      iso_codes: { alpha2: "US", subdivision: "US-CA" },
      languages: ["en"],
      time_zones: ["America/Los_Angeles"],
      business_day_calendar_id: "cal_us_ca",
      effective_from: EFFECTIVE,
      layer: "public",
      boundaries: pendingBoundary(`US-CA:city:${slug(city)}`),
    });
  }

  // Special districts with their own worker rules (airport and port living-wage programs).
  out.push(
    {
      authority_id: "auth_us_ca_lawa_lax",
      type: "special_district",
      name: "Los Angeles World Airports (LAX)",
      parent_ids: ["auth_us_ca_los_angeles_city"],
      languages: ["en"],
      time_zones: ["America/Los_Angeles"],
      business_day_calendar_id: "cal_us_ca",
      effective_from: EFFECTIVE,
      layer: "public",
      boundaries: pendingBoundary("US-CA:district:lax"),
    },
    {
      authority_id: "auth_us_ca_port_of_oakland",
      type: "special_district",
      name: "Port of Oakland",
      parent_ids: ["auth_us_ca_oakland_city"],
      languages: ["en"],
      time_zones: ["America/Los_Angeles"],
      business_day_calendar_id: "cal_us_ca",
      effective_from: EFFECTIVE,
      layer: "public",
      boundaries: pendingBoundary("US-CA:district:port_of_oakland"),
    },
  );

  // Non-geographic authorities in the pilot.
  out.push(
    {
      authority_id: "auth_us_dot_fmcsa",
      type: "regulator",
      name: "Federal Motor Carrier Safety Administration",
      parent_ids: ["auth_us"],
      languages: ["en"],
      time_zones: [],
      business_day_calendar_id: "cal_us_federal",
      effective_from: EFFECTIVE,
      layer: "public",
      scope: { and: [{ within_authority: ["worksite.authorities", "auth_us"] }, { eq: ["role.drives_commercial_vehicle", true] }] },
    },
    {
      authority_id: "auth_us_ca_brn",
      type: "licensing_board",
      name: "California Board of Registered Nursing",
      parent_ids: ["auth_us_ca"],
      languages: ["en"],
      time_zones: ["America/Los_Angeles"],
      business_day_calendar_id: "cal_us_ca",
      effective_from: EFFECTIVE,
      layer: "public",
      scope: { and: [{ within_authority: ["worksite.authorities", "auth_us_ca"] }, { has_code: ["role.occupation_codes", "29-1141"] }] },
    },
  );

  return out;
};

/** All ancestors of an authority, nearest first. */
export const ancestors = (id: string, byId: ReadonlyMap<string, Authority>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const queue = [...(byId.get(id)?.parent_ids ?? [])];
  const out: string[] = [];
  while (queue.length) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    seen.add(next);
    out.push(next);
    queue.push(...(byId.get(next)?.parent_ids ?? []));
  }
  return out;
};

export const PILOT_AUTHORITY_PREFIXES = ["auth_us", "auth_us_ca"] as const;

/** Authorities in the pilot scope: US federal, California, and everything under California. */
export const isPilotAuthority = (id: string, byId: ReadonlyMap<string, Authority>): boolean =>
  id === "auth_us" || id === "auth_us_dot_fmcsa" || id === "auth_us_ca" || ancestors(id, byId).includes("auth_us_ca");
