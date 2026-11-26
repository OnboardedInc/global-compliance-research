// The Fact Dictionary (spec 6.1). Every fact a predicate may reference is
// defined here once, with a type, allowed values and a sensitivity class.
// Adding a fact is a versioned change: predicates record the dictionary
// version they were written against (GCL-FCT-03).

import { Schema } from "effect";

export const FactType = Schema.Literal(
  "string",
  "enum",
  "boolean",
  "number",
  "date",
  /** A list of codes in a hierarchical code system (NAICS, SOC...). */
  "code_list",
  /** The authority ids a location resolves to (spec 4.3). */
  "authority_set",
  /** A list of credential type keys the worker holds. */
  "credential_list",
  /** A list of records, evaluated with count_where. */
  "record_list",
);
export type FactType = typeof FactType.Type;

export const Sensitivity = Schema.Literal("public", "internal", "sensitive", "special_category");
export type Sensitivity = typeof Sensitivity.Type;

export const FactFamily = Schema.Literal(
  "location",
  "employer",
  "client",
  "worker",
  "role",
  "placement",
  "event",
);

export const FactDefinition = Schema.Struct({
  fact_key: Schema.String,
  family: FactFamily,
  type: FactType,
  description: Schema.String,
  allowed_values: Schema.optional(Schema.Array(Schema.String)),
  /** For code_list facts: the code system, e.g. "naics", "soc". */
  code_system: Schema.optional(Schema.String),
  /** For record_list facts: the fields each record carries. */
  item_fields: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Struct({ type: FactType, allowed_values: Schema.optional(Schema.Array(Schema.String)) }) }),
  ),
  unit: Schema.optional(Schema.String),
  /** Which Onboarded entity field supplies the value. */
  source: Schema.String,
  sensitivity: Sensitivity,
  /** A less sensitive fact that should be sent instead when it is enough (GCL-FCT-04). */
  prefer_instead: Schema.optional(Schema.String),
  added_in_version: Schema.Number,
});
export type FactDefinition = typeof FactDefinition.Type;

export const FactDictionary = Schema.Struct({
  version: Schema.Number,
  facts: Schema.Array(FactDefinition),
});
export type FactDictionary = typeof FactDictionary.Type;

const LOCATIONS = ["worksite", "remote_location", "residence", "employer_address", "client_site"] as const;

const location = (loc: (typeof LOCATIONS)[number]): FactDefinition[] => [
  {
    fact_key: `${loc}.authorities`,
    family: "location",
    type: "authority_set",
    description: `Every authority whose boundary contains the ${loc.replace("_", " ")} on the evaluation date.`,
    source: `placement.locations[${loc}] -> location resolution`,
    sensitivity: loc === "residence" ? "sensitive" : "internal",
    added_in_version: 1,
  },
  {
    fact_key: `${loc}.country`,
    family: "location",
    type: "string",
    description: `ISO 3166-1 alpha-2 country of the ${loc.replace("_", " ")}.`,
    source: `placement.locations[${loc}].country`,
    sensitivity: "internal",
    added_in_version: 1,
  },
];

const WORKER_CLASSIFICATIONS = ["employee", "contractor", "agency_worker", "intern", "volunteer"];
const EMPLOYMENT_TYPES = ["full_time", "part_time", "seasonal", "temporary"];
const PAY_BASIS = ["hourly", "salary", "piece_rate", "commission", "day_rate"];
const STAFFING = ["direct", "agency", "joint"];
const WORK_AUTH = ["citizen", "noncitizen_national", "lawful_permanent_resident", "authorized_alien", "unknown"];

const f = (
  fact_key: string,
  family: FactDefinition["family"],
  type: FactType,
  description: string,
  source: string,
  sensitivity: Sensitivity = "internal",
  extra: Partial<FactDefinition> = {},
): FactDefinition => ({ fact_key, family, type, description, source, sensitivity, added_in_version: 1, ...extra });

/** Fact Dictionary v1: the minimum fact families in GCL-FCT-02. */
export const FACT_DICTIONARY_V1: FactDictionary = {
  version: 1,
  facts: [
    ...LOCATIONS.flatMap(location),
    // Employer
    f("employer.entity_id", "employer", "string", "The employing legal entity.", "placement.employer_entity_id"),
    f("employer.headcount_total", "employer", "number", "Total employees of the employer across all locations.", "employer_entity.headcount", "internal", { unit: "employees" }),
    f("employer.registrations", "employer", "record_list", "Registrations the employer holds, by jurisdiction.", "employer_entity.registrations", "internal", {
      item_fields: { authority_id: { type: "string" }, kind: { type: "string" } },
    }),
    f("employer.headcount_by_authority", "employer", "record_list", "Employee counts per authority (for thresholds like 'employers with 5 or more employees in the city').", "employer_entity.headcount_by_jurisdiction", "internal", {
      item_fields: { authority_id: { type: "string" }, count: { type: "number" } },
    }),
    f("employer.industry_codes", "employer", "code_list", "Employer industry codes.", "employer_entity.naics_codes", "internal", { code_system: "naics" }),
    f("employer.is_federal_contractor", "employer", "boolean", "Holds a federal contract or subcontract that carries employment clauses.", "employer_entity.federal_contractor"),
    f("employer.is_public_entity", "employer", "boolean", "Is a government or public agency employer.", "employer_entity.public_entity"),
    f("employer.receives_public_funding", "employer", "boolean", "Receives public funding that carries employment conditions.", "employer_entity.public_funding"),
    f("employer.everify_enrolled", "employer", "boolean", "Enrolled in E-Verify.", "employer_entity.everify_enrolled"),
    // Client
    f("client.entity_id", "client", "string", "The staffing customer's client.", "placement.client_id"),
    f("client.industry_codes", "client", "code_list", "Client industry codes.", "client.naics_codes", "internal", { code_system: "naics" }),
    // Worker
    f("worker.classification", "worker", "enum", "How the worker is engaged.", "placement.worker_classification", "internal", { allowed_values: WORKER_CLASSIFICATIONS }),
    f("worker.is_minor", "worker", "boolean", "Worker is under 18 on the evaluation date.", "worker.date_of_birth -> derived", "sensitive"),
    f("worker.age", "worker", "number", "Worker age in whole years on the evaluation date. Send only when a threshold other than 18 matters.", "worker.date_of_birth -> derived", "sensitive", { unit: "years", prefer_instead: "worker.is_minor" }),
    f("worker.work_authorization_category", "worker", "enum", "Attested work authorization category.", "worker.i9.section1.status", "special_category", { allowed_values: WORK_AUTH }),
    f("worker.credentials", "worker", "credential_list", "Credential type keys the worker holds and are current.", "worker.credentials"),
    f("worker.union_member", "worker", "boolean", "Worker is a union member.", "worker.union_membership", "special_category"),
    f("worker.bargaining_unit", "worker", "string", "Bargaining unit the role falls into, if any.", "placement.bargaining_unit"),
    f("worker.is_rehire", "worker", "boolean", "Worker previously worked for this employer.", "worker.prior_employment"),
    f("worker.days_since_last_employment", "worker", "number", "Days since the worker last worked for this employer (for rehire windows).", "worker.prior_employment -> derived", "internal", { unit: "days" }),
    // Role
    f("role.occupation_codes", "role", "code_list", "Occupation codes for the role.", "job.soc_codes", "internal", { code_system: "soc" }),
    f("role.drives", "role", "boolean", "Role involves driving for work.", "job.duty_flags.drives"),
    f("role.drives_commercial_vehicle", "role", "boolean", "Role requires operating a commercial motor vehicle.", "job.duty_flags.cmv"),
    f("role.handles_food", "role", "boolean", "Role involves handling food.", "job.duty_flags.handles_food"),
    f("role.works_with_minors", "role", "boolean", "Role involves working with minors.", "job.duty_flags.minors"),
    f("role.works_with_vulnerable_adults", "role", "boolean", "Role involves working with vulnerable adults.", "job.duty_flags.vulnerable_adults"),
    f("role.accesses_health_data", "role", "boolean", "Role accesses protected health information.", "job.duty_flags.phi"),
    f("role.handles_cash", "role", "boolean", "Role handles cash.", "job.duty_flags.cash"),
    f("role.operates_machinery", "role", "boolean", "Role operates powered machinery.", "job.duty_flags.machinery"),
    f("role.is_supervisor", "role", "boolean", "Role supervises other employees.", "job.supervisory"),
    f("role.pay_rate", "role", "number", "Pay rate in the pay basis unit.", "job.pay_rate", "internal", { unit: "currency_per_basis" }),
    f("role.pay_basis", "role", "enum", "Pay basis.", "job.pay_basis", "internal", { allowed_values: PAY_BASIS }),
    f("role.exempt", "role", "boolean", "Role is classified exempt from overtime.", "job.flsa_exempt"),
    f("role.weekly_hours", "role", "number", "Scheduled hours per week.", "job.weekly_hours", "internal", { unit: "hours" }),
    f("role.employment_type", "role", "enum", "Employment type.", "job.employment_type", "internal", { allowed_values: EMPLOYMENT_TYPES }),
    // Placement
    f("placement.start_date", "placement", "date", "Planned or actual first day of work.", "placement.start_date"),
    f("placement.end_date", "placement", "date", "Planned end date, if any.", "placement.end_date"),
    f("placement.staffing_arrangement", "placement", "enum", "Direct hire, agency or joint employment.", "placement.staffing_arrangement", "internal", { allowed_values: STAFFING }),
    f("placement.is_remote", "placement", "boolean", "Work is performed remotely.", "placement.remote"),
    f("placement.expected_duration_days", "placement", "number", "Expected duration of the assignment.", "placement.end_date - start_date", "internal", { unit: "days" }),
    // Event context
    f("event.separation_type", "event", "enum", "Kind of separation, for leaver events.", "separation.type", "internal", {
      allowed_values: ["voluntary", "involuntary", "layoff", "end_of_assignment", "death", "retirement"],
    }),
    f("event.changed_facts", "event", "code_list", "Fact keys that changed in a mover event.", "placement.change_set", "internal", { code_system: "fact_key" }),
  ],
};

export const factIndex = (dict: FactDictionary): Map<string, FactDefinition> =>
  new Map(dict.facts.map((fact) => [fact.fact_key, fact]));

/** A fact the extractor needs but the dictionary lacks (GCL-EXT-05). */
export const ProposedFact = Schema.Struct({
  fact_key: Schema.String,
  family: FactFamily,
  type: FactType,
  description: Schema.String,
  allowed_values: Schema.optional(Schema.Array(Schema.String)),
  rationale: Schema.String,
});
export type ProposedFact = typeof ProposedFact.Type;
