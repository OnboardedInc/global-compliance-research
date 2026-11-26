// The pilot's Source Registry seed: US federal and California (spec 17.2,
// Phase 1). Sources were chosen for official status and for whether they
// allow automated access. Sites that block automated clients are registered
// as manual sources: a person uploads captures, and the gap is visible.
//
// License terms: US federal works are public domain (17 U.S.C. 105).
// California state and local content is stored and quoted with attribution,
// but redistribution is off until legal confirms it (open decision 17.3,
// "Licensed source feeds and their redistribution rights").

import type { Source } from "../domain/Source.ts";

const FEDERAL_PD = {
  can_store: true,
  can_display_text: true,
  can_redistribute: true,
  attribution: "U.S. Government work (public domain)",
} as const;
const CA_GOV = {
  can_store: true,
  can_display_text: true,
  can_redistribute: false,
  attribution: "State of California",
  notes: "Redistribution pending legal review.",
} as const;
const LOCAL_GOV = { ...CA_GOV, attribution: "Local government" } as const;

type Seed = Omit<Source, "status" | "health" | "consecutive_failures" | "owner"> & { owner?: string };

const seed = (s: Seed): Source => ({
  owner: "compliance-research",
  status: "active",
  health: s.access.method === "manual" || s.access.method === "feed" ? "manual" : "unknown",
  consecutive_failures: 0,
  ...s,
});

/** A CFR section as two sources: annual text from GovInfo, amendments from eCFR. */
const cfrPair = (
  id: string,
  name: string,
  title: number,
  part: string,
  section: string | undefined,
  sectionnum: string | undefined,
  domains: ReadonlyArray<string>,
  cadence: Source["cadence"] = "monthly",
  authority_id = "auth_us",
): Source[] => {
  const q = new URLSearchParams({ "link-type": "xml", year: "mostrecent" });
  if (sectionnum) q.set("sectionnum", sectionnum);
  return [
    seed({ source_id: `src_us_cfr_${id}`, authority_id, name: `${name} (annual CFR text)`, source_type: "regulation_code", access: { method: "http", url: `https://www.govinfo.gov/link/cfr/${title}/${part}?${q.toString()}` }, format: "xml", language: "en", cadence, license_terms: FEDERAL_PD, domains }),
    seed({ source_id: `src_us_ecfrv_${id}`, authority_id, name: `${name} (eCFR amendment history)`, source_type: "regulation_code", access: { method: "ecfr_versions", title, part, ...(section ? { section } : {}) }, format: "json", language: "en", cadence: "daily", license_terms: FEDERAL_PD, domains, pairs_with: `src_us_cfr_${id}` }),
  ];
};

export const PILOT_SOURCES: ReadonlyArray<Source> = [
  // --- US federal: regulations ----------------------------------------------
  // Text: GovInfo's annual CFR edition (official; robots allow it).
  // Change signal: eCFR amendment history (eCFR's robots.txt disallows its full-text endpoints).
  ...cfrPair("8_274a_2", "8 CFR 274a.2 Verification of identity and employment authorization", 8, "274a", "274a.2", "2", ["work_authorization", "record_retention"], "weekly"),
  ...cfrPair("8_274a_1", "8 CFR 274a.1 Definitions", 8, "274a", "274a.1", "1", ["work_authorization"]),
  ...cfrPair("29_1903_2", "29 CFR 1903.2 Posting of notice (OSHA)", 29, "1903", "1903.2", "2", ["notices_posters", "safety"]),
  ...cfrPair("29_516", "29 CFR Part 516 Records to be kept by employers (FLSA)", 29, "516", undefined, undefined, ["record_retention", "notices_posters", "wage_pay_notices"]),
  ...cfrPair("29_825_300", "29 CFR 825.300 Employer notice requirements (FMLA)", 29, "825", "825.300", "300", ["leave_benefits_notices", "notices_posters"]),
  ...cfrPair("48_52_222_54", "48 CFR 52.222-54 Employment Eligibility Verification (FAR E-Verify clause)", 48, "52", "52.222-54", "222-54", ["work_authorization"]),
  ...cfrPair("49_382_301", "49 CFR 382.301 Pre-employment testing (FMCSA)", 49, "382", "382.301", "301", ["drug_alcohol_testing", "industry_specific"], "monthly", "auth_us_dot_fmcsa"),
  seed({ source_id: "src_us_cfr_26_31_3402f2_1", authority_id: "auth_us", name: "26 CFR 31.3402(f)(2)-1 Withholding exemption certificates", source_type: "regulation_code", access: { method: "manual", url: "https://www.ecfr.gov/current/title-26/section-31.3402(f)(2)-1", instructions: "GovInfo's link service rejects this section number. Capture the section by hand until a bulk CFR adapter exists." }, format: "xml", language: "en", cadence: "monthly", license_terms: FEDERAL_PD, domains: ["tax_payroll_enrollment"] }),

  // --- US federal: statutes (GovInfo, official U.S. Code) --------------------
  seed({ source_id: "src_us_usc_15_1681b", authority_id: "auth_us", name: "15 U.S.C. 1681b Permissible purposes of consumer reports (FCRA)", source_type: "statute_code", access: { method: "http", url: "https://www.govinfo.gov/link/uscode/15/1681b?link-type=html" }, format: "html", language: "en", cadence: "monthly", license_terms: FEDERAL_PD, domains: ["background_screening"] }),
  seed({ source_id: "src_us_usc_42_653a", authority_id: "auth_us", name: "42 U.S.C. 653a State Directory of New Hires", source_type: "statute_code", access: { method: "http", url: "https://www.govinfo.gov/link/uscode/42/653a?link-type=html" }, format: "html", language: "en", cadence: "monthly", license_terms: FEDERAL_PD, domains: ["new_hire_reporting"] }),

  // --- US federal: rule trackers (Federal Register API) ---------------------
  seed({ source_id: "src_us_fr_uscis", authority_id: "auth_us", name: "Federal Register: USCIS/DHS employment verification rules", source_type: "bill_tracker", access: { method: "federal_register", agencies: ["u-s-citizenship-and-immigration-services", "homeland-security-department"], terms: "\"employment eligibility verification\" | \"Form I-9\"", types: ["RULE", "PRORULE"] }, format: "json", language: "en", cadence: "daily", license_terms: FEDERAL_PD, domains: ["work_authorization"] }),
  seed({ source_id: "src_us_fr_dol", authority_id: "auth_us", name: "Federal Register: DOL notice, poster and recordkeeping rules", source_type: "bill_tracker", access: { method: "federal_register", agencies: ["wage-and-hour-division", "occupational-safety-and-health-administration"], terms: "notice | poster | recordkeeping", types: ["RULE", "PRORULE"] }, format: "json", language: "en", cadence: "daily", license_terms: FEDERAL_PD, domains: ["notices_posters", "record_retention", "wage_pay_notices", "leave_benefits_notices"] }),

  // --- US federal: forms and posters -----------------------------------------
  seed({ source_id: "src_us_dol_whd_posters", authority_id: "auth_us", name: "DOL Wage and Hour Division workplace posters", source_type: "poster_library", access: { method: "http", url: "https://www.dol.gov/agencies/whd/posters" }, format: "html", language: "en", cadence: "weekly", license_terms: FEDERAL_PD, domains: ["notices_posters"] }),
  seed({ source_id: "src_us_eeoc_poster", authority_id: "auth_us", name: "EEOC \"Know Your Rights\" poster", source_type: "poster_library", access: { method: "http", url: "https://www.eeoc.gov/poster" }, format: "html", language: "en", cadence: "weekly", license_terms: FEDERAL_PD, domains: ["notices_posters"] }),
  seed({ source_id: "src_us_irs_w4", authority_id: "auth_us", name: "IRS Form W-4 page", source_type: "form_library", access: { method: "http", url: "https://www.irs.gov/forms-pubs/about-form-w-4" }, format: "html", language: "en", cadence: "weekly", license_terms: FEDERAL_PD, domains: ["tax_payroll_enrollment"] }),
  seed({ source_id: "src_us_uscis_i9", authority_id: "auth_us", name: "USCIS Form I-9 (form and instructions)", source_type: "form_library", access: { method: "manual", url: "https://www.uscis.gov/i-9", instructions: "uscis.gov blocks automated clients. Download the current Form I-9 and instructions PDFs and upload them with `gcl source upload`." }, format: "pdf", language: "en", cadence: "weekly", license_terms: FEDERAL_PD, domains: ["work_authorization"] }),
  seed({ source_id: "src_us_everify_contractors", authority_id: "auth_us", name: "E-Verify federal contractor guidance", source_type: "agency_page", access: { method: "manual", url: "https://www.e-verify.gov/employers/federal-contractors", instructions: "e-verify.gov blocks automated clients. Save the page as HTML or PDF and upload it." }, format: "html", language: "en", cadence: "monthly", license_terms: FEDERAL_PD, domains: ["work_authorization"] }),

  // --- California -----------------------------------------------------------
  seed({ source_id: "src_ca_dir_postings", authority_id: "auth_us_ca", name: "CA DIR Workplace Postings", source_type: "poster_library", access: { method: "http", url: "https://www.dir.ca.gov/wpnodb.html" }, format: "html", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["notices_posters"] }),
  seed({ source_id: "src_ca_dir_wtpa", authority_id: "auth_us_ca", name: "CA Labor Commissioner: Wage Theft Prevention Act notice (Lab. Code 2810.5)", source_type: "agency_page", access: { method: "http", url: "https://www.dir.ca.gov/dlse/Governor_signs_Wage_Theft_Protection_Act_of_2011.html" }, format: "html", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["wage_pay_notices"] }),
  seed({ source_id: "src_ca_dir_psl", authority_id: "auth_us_ca", name: "CA Labor Commissioner: Paid sick leave", source_type: "agency_page", access: { method: "http", url: "https://www.dir.ca.gov/dlse/paid_sick_leave.htm" }, format: "html", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["leave_benefits_notices", "notices_posters"] }),
  seed({ source_id: "src_ca_dwc_time_of_hire", authority_id: "auth_us_ca", name: "CA DWC workers' compensation time-of-hire notice", source_type: "form_library", access: { method: "http", url: "https://www.dir.ca.gov/dwc/DWCPamphlets/TimeOfHirePamphlet.pdf" }, format: "pdf", language: "en", cadence: "monthly", license_terms: CA_GOV, domains: ["notices_posters", "leave_benefits_notices"] }),
  seed({ source_id: "src_ca_edd_new_hire", authority_id: "auth_us_ca", name: "CA EDD New Employee Registry (new hire reporting)", source_type: "agency_page", access: { method: "http", url: "https://edd.ca.gov/en/payroll_taxes/new_hire_reporting/" }, format: "html", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["new_hire_reporting"] }),
  seed({ source_id: "src_ca_edd_de4", authority_id: "auth_us_ca", name: "CA EDD DE 4 Employee's Withholding Allowance Certificate", source_type: "form_library", access: { method: "http", url: "https://edd.ca.gov/siteassets/files/pdf_pub_ctr/de4.pdf" }, format: "pdf", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["tax_payroll_enrollment"] }),
  seed({ source_id: "src_ca_crd_shpt", authority_id: "auth_us_ca", name: "CA Civil Rights Department: Sexual harassment prevention training", source_type: "agency_page", access: { method: "http", url: "https://calcivilrights.ca.gov/shpt/" }, format: "html", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["training"] }),
  seed({ source_id: "src_ca_crd_fair_chance", authority_id: "auth_us_ca", name: "CA Civil Rights Department: Fair Chance Act", source_type: "agency_page", access: { method: "http", url: "https://calcivilrights.ca.gov/fair-chance-act/" }, format: "html", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["background_screening"] }),
  seed({ source_id: "src_ca_crd_posters", authority_id: "auth_us_ca", name: "CA Civil Rights Department: Required posters", source_type: "poster_library", access: { method: "http", url: "https://calcivilrights.ca.gov/posters/?openTab=1" }, format: "html", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["notices_posters"] }),
  seed({ source_id: "src_ca_leginfo_codes", authority_id: "auth_us_ca", name: "California codes (Labor, Government, Unemployment Insurance)", source_type: "statute_code", access: { method: "manual", url: "https://leginfo.legislature.ca.gov/", instructions: "leginfo blocks automated clients. Next step: a feed adapter for the Legislature's bulk database (downloads.leginfo.legislature.ca.gov, pubinfo). Until then, upload code sections by hand." }, format: "html", language: "en", cadence: "weekly", license_terms: CA_GOV, domains: ["wage_pay_notices", "background_screening", "training", "leave_benefits_notices", "minors", "separation", "privacy_consent"] }),
  seed({ source_id: "src_ca_leginfo_bills", authority_id: "auth_us_ca", name: "California Legislature bill tracker", source_type: "bill_tracker", access: { method: "manual", url: "https://leginfo.legislature.ca.gov/faces/billSearchClient.xhtml", instructions: "Pending the pubinfo feed adapter (bill tables). Log chaptered employment bills by hand." }, format: "html", language: "en", cadence: "daily", license_terms: CA_GOV, domains: ["wage_pay_notices", "background_screening", "notices_posters"] }),

  // --- California localities -------------------------------------------------
  seed({ source_id: "src_ca_la_city_wages", authority_id: "auth_us_ca_los_angeles_city", name: "City of Los Angeles Office of Wage Standards (incl. Fair Chance Initiative)", source_type: "agency_page", access: { method: "manual", url: "https://wagesla.lacity.gov/", instructions: "wagesla.lacity.gov blocks automated clients. Save and upload the ordinance and notice pages." }, format: "html", language: "en", cadence: "monthly", license_terms: LOCAL_GOV, domains: ["background_screening", "notices_posters", "wage_pay_notices"] }),
  seed({ source_id: "src_ca_sf_olse", authority_id: "auth_us_ca_san_francisco_city", name: "San Francisco Office of Labor Standards Enforcement", source_type: "agency_page", access: { method: "http", url: "https://www.sf.gov/departments--office-labor-standards-enforcement" }, format: "html", language: "en", cadence: "weekly", license_terms: LOCAL_GOV, domains: ["notices_posters", "background_screening", "wage_pay_notices"] }),
];
