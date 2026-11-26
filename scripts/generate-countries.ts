// Regenerates src/registry/data/countries.json from the system tz database
// (iso3166.tab for the ISO 3166-1 list, zone.tab for time zones) and CLDR
// likely-subtags for a first-guess language. Languages are a starting point
// and are marked unverified; research mode confirms official and
// required-notice languages per country.
//
//   pnpm tsx scripts/generate-countries.ts

import { readFileSync, writeFileSync } from "node:fs";

const iso = readFileSync("/usr/share/zoneinfo/iso3166.tab", "utf8")
  .split("\n")
  .filter((l) => l && !l.startsWith("#"))
  .map((l) => l.split("\t") as [string, string]);
const zones = new Map<string, string[]>();
for (const line of readFileSync("/usr/share/zoneinfo/zone.tab", "utf8").split("\n")) {
  if (!line || line.startsWith("#")) continue;
  const [cc, , tz] = line.split("\t");
  if (!cc || !tz) continue;
  zones.set(cc, [...(zones.get(cc) ?? []), tz]);
}
const names = new Intl.DisplayNames(["en"], { type: "region" });
const rows = iso.map(([code, tzName]) => {
  let language = "und";
  try {
    language = new Intl.Locale(`und-${code}`).maximize().language;
  } catch {}
  return {
    alpha2: code,
    name: names.of(code) ?? tzName,
    time_zones: zones.get(code) ?? [],
    likely_language: language,
  };
});
// Kosovo uses the user-assigned code XK, which ISO 3166-1 does not list.
rows.push({ alpha2: "XK", name: "Kosovo", time_zones: ["Europe/Belgrade"], likely_language: "sq" });
rows.sort((a, b) => a.alpha2.localeCompare(b.alpha2));
writeFileSync("src/registry/data/countries.json", JSON.stringify(rows, null, 1) + "\n");
console.log(`${rows.length} countries and territories`);
