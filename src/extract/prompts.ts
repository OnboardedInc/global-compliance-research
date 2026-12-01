// Extraction prompts and the structured output schema.
//
// The model's output schema is deliberately flat: structured outputs do not
// accept recursive schemas, so the predicate and the action spec travel as
// JSON strings and are parsed, schema-checked and type-checked in code
// (GCL-EXT-01, GCL-PRD-03).

import type { Authority } from "../domain/Authority.ts";
import type { FactDictionary } from "../domain/Fact.ts";
import type { ObligationDomain, RequirementContent } from "../domain/Requirement.ts";
import type { NormalizedDoc, Source } from "../domain/Source.ts";

export const PROMPT_VERSION = "extract@2026-12-01.2";

const str = { type: "string" } as const;
const strs = { type: "array", items: str } as const;
const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });
const obj = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

export const DRAFT_SCHEMA = obj({
  key: str,
  change_action: { type: "string", enum: ["new", "update", "retire", "unchanged"] },
  kind: { type: "string", enum: ["obligation", "prohibition", "no_requirement"] },
  obligation_domain: str,
  title: str,
  summary: str,
  action_type: str,
  action_spec_json: str,
  lifecycle_stage: strs,
  phase: str,
  trigger_event: str,
  trigger_changed_facts: strs,
  applicability_json: str,
  location_basis: strs,
  attaches_to: str,
  responsible_party: strs,
  timing: nullable(obj({ anchor: str, offset: { type: "integer" }, unit: str, bound: str })),
  recurrence_json: nullable(str),
  evidence: nullable(obj({ artifacts: strs, retention_period: nullable(str) })),
  forms: { type: "array", items: obj({ form_id: str, title: str, edition: nullable(str) }) },
  penalty: nullable(obj({ text: str, citation_locator: nullable(str), severity: { type: "integer" } })),
  effective_from: str,
  effective_to: nullable(str),
  citations: { type: "array", items: obj({ field: str, source_id: str, node_path: str, quote: str, locator: str }) },
  interpretation_notes: { type: "array", items: obj({ field: str, note: str, basis: str }) },
  risk_rubric: obj({
    penalty_severity: { type: "integer" },
    enforcement: { type: "string", enum: ["low", "medium", "high"] },
    blocks_start: { type: "boolean" },
    litigation_exposure: { type: "string", enum: ["low", "medium", "high"] },
    rationale: str,
  }),
  relations: { type: "array", items: obj({ type: str, key: str, rationale: str }) },
  field_confidence: { type: "array", items: obj({ field: str, confidence: { type: "number" } }) },
  open_questions: strs,
});

export const EXTRACTION_SCHEMA = obj({
  requirements: { type: "array", items: DRAFT_SCHEMA },
  proposed_facts: {
    type: "array",
    items: obj({ fact_key: str, family: str, type: str, description: str, allowed_values: strs, rationale: str }),
  },
  agencies_named: { type: "array", items: obj({ name: str, url: nullable(str), why: str }) },
  notes: str,
});

/** Structural slice of a draft, before conversion. Matches EXTRACTION_SCHEMA. */
export interface RawDraft {
  key: string;
  change_action: "new" | "update" | "retire" | "unchanged";
  kind: string;
  obligation_domain: string;
  title: string;
  summary: string;
  action_type: string;
  action_spec_json: string;
  lifecycle_stage: string[];
  phase: string;
  trigger_event: string;
  trigger_changed_facts: string[];
  applicability_json: string;
  location_basis: string[];
  attaches_to: string;
  responsible_party: string[];
  timing: { anchor: string; offset: number; unit: string; bound: string } | null;
  recurrence_json: string | null;
  evidence: { artifacts: string[]; retention_period: string | null } | null;
  forms: Array<{ form_id: string; title: string; edition: string | null }>;
  penalty: { text: string; citation_locator: string | null; severity: number } | null;
  effective_from: string;
  effective_to: string | null;
  citations: Array<{ field: string; source_id: string; node_path: string; quote: string; locator: string }>;
  interpretation_notes: Array<{ field: string; note: string; basis: string }>;
  risk_rubric: { penalty_severity: number; enforcement: "low" | "medium" | "high"; blocks_start: boolean; litigation_exposure: "low" | "medium" | "high"; rationale: string };
  relations: Array<{ type: string; key: string; rationale: string }>;
  field_confidence: Array<{ field: string; confidence: number }>;
  open_questions: string[];
}

export interface RawExtraction {
  requirements: RawDraft[];
  proposed_facts: Array<{ fact_key: string; family: string; type: string; description: string; allowed_values: string[]; rationale: string }>;
  agencies_named: Array<{ name: string; url: string | null; why: string }>;
  notes: string;
}

// ---------------------------------------------------------------------------
// System prompts: two independent configurations for dual extraction.
// ---------------------------------------------------------------------------

const SHARED_RULES = `You draft records for Onboarded's Global Compliance Library: a machine-readable record of every requirement that gates a worker's joiner, mover or leaver journey. People review every draft before anyone relies on it. Your job is a faithful, well-cited first draft.

What counts as a requirement: one obligation (something that must happen), one prohibition (something that must not happen, such as asking about criminal history before a conditional offer), or a "no_requirement" assertion (the sources show this authority has no rule of this kind for this domain). One action per record. When one provision sets two deadlines for two parts of an obligation, draft two records and link them with a "related" relation.

Citations are the product. For every field that makes a legal claim (kind, action_spec, lifecycle_stage, phase, trigger, applicability, location_basis, responsible_party, timing, recurrence, evidence, languages, forms, penalty, effective_from), add a citation: the source_id, the node_path in square brackets before the text, the exact words copied from that node (a short span, verbatim, no ellipses), and a human locator such as "8 CFR 274a.2(b)(1)(ii)". Citations are checked by machine; a quote that does not appear verbatim in the named node is discarded and the field is flagged.

Keep extraction separate from interpretation. When a field goes beyond what the text says (for example, deciding that "employer" includes staffing agencies, or choosing a fact to express a condition), add an interpretation note on that field saying what you inferred and why. Reviewers look at these first.

Every legal-claim field you fill needs one or the other: a citation to the words that state it, or an interpretation note. Sources rarely state lifecycle_stage, phase, trigger, location_basis, responsible_party or timing outright: for a poster, say, the text says "must post" but not when in a worker's lifecycle. Cite the words that support the field when they exist; otherwise add a one-line note for that field naming your inference and its basis ("Posting is continuous; applies from the first hire at the worksite"). A field with neither keeps the record at Draft.

Keep records compact: plain values, short notes, no repetition across records. If the sources support more records than fit, draft the highest-risk ones and list the rest in notes.

Applicability is a predicate over the Fact Dictionary, written as JSON in applicability_json. Use only the listed facts and operators. If the text depends on a fact the dictionary lacks, do not force a near match: add it to proposed_facts and use the closest honest predicate, with an interpretation note and an open question. {"and": []} means "applies with no conditions".

action_spec_json is JSON matching the shape listed for the action_type.

Dates: effective_from is when the obligation took legal effect, if the sources say; otherwise the earliest date the sources support, with an interpretation note. Use YYYY-MM-DD.

Risk rubric: penalty_severity 1-4 (4 = statutory damages, criminal exposure or loss of the right to employ), enforcement intensity, whether the worker can start work without it (blocks_start), and litigation exposure. Reviewers set the final risk tier; answer the rubric honestly.

Field confidence: give 0-1 for each field you are unsure about. Open questions: anything a reviewer must decide.

If the sources do not contain enough to draft a record, draft fewer records. Never fill a gap from memory without saying so in an interpretation note.`;

export const SYSTEM_PROMPTS: Record<string, string> = {
  A: `${SHARED_RULES}

Method: read the sources clause by clause in order. For each clause that creates, removes or changes a duty tied to hiring, role or location change, or separation, draft a record. Then check the domain checklist for anything you missed.`,
  B: `${SHARED_RULES}

Method: start from the domain checklist. For each typical gate in the domain, search the sources for the governing text and draft a record if it exists, or a no_requirement record if the sources clearly show there is none for this authority. Then scan the sources for remaining duties.`,
};

// ---------------------------------------------------------------------------
// User message
// ---------------------------------------------------------------------------

const ACTION_SPEC_SHAPES = `collect_document: {"acceptable_documents":[{"label":str,"documents":[str]}],"originals_required":bool,"expiry_rules"?:str}
verify: {"what":str,"system_or_vendor_category":str,"acceptable_outcomes":[str],"non_confirmation_handling"?:str}
complete_form: {"form_ref":str,"sections":[{"section":str,"completed_by":"employer"|"worker"|"client"|"staffing_agency"|"vendor"}],"signature_rules"?:str}
deliver_notice: {"content_ref":str,"delivery_methods":["paper"|"electronic"|"electronic_with_consent"|"posting"|"verbal"],"acknowledgment_required":bool}
display_poster: {"poster_ref":str,"physical_display":bool,"electronic_allowed":bool,"remote_worker_rule"?:str}
acknowledge: {"document_ref":str,"signature_type":"wet"|"electronic"|"any"}
train: {"topic":str,"minimum_duration_minutes"?:num,"frequency"?:str,"provider_rules"?:str}
screen: {"category":"criminal"|"drug"|"credit"|"driving"|"healthcare_sanctions"|"other","permitted_timing":str,"consent_and_disclosure"?:str,"adverse_action_steps"?:[str]}
verify_credential: {"credential_type":str,"issuing_authority":str,"primary_source_verification":bool}
health_check: {"test_or_immunization":str,"frequency"?:str,"accepted_evidence"?:[str],"exemptions"?:[str]}
enroll: {"target_system":"payroll"|"tax_withholding"|"benefits"|"retirement"|"other","data_required":[str]}
file_with_agency: {"agency":str,"filing_type":str,"data_elements":[str],"channel"?:str}
retain_record: {"what":str,"period":str,"anchor":str,"storage_rules"?:str}
restrict: {"prohibited":str,"during_phase":[str],"exceptions"?:[str]}
other: {"description":str}
no_requirement records: action_type "other", action_spec {"description": "what was looked for"}.
recurrence_json (null when the action happens once): {"rule":"every","every":{"value":24,"unit":"months"}} | {"rule":"annual","month":2,"day":1} (each year by Feb 1) | {"rule":"on_expiry"} (when a document or credential lapses) | {"rule":"on_event","event":"<trigger event>"}`;

const ENUMS = `lifecycle_stage: joiner | mover | leaver
phase: pre_offer | offer | pre_start | day_one | initial_period | ongoing | change_event | separation | post_separation
trigger_event: placement.created | offer.extended | offer.accepted | start_date.set | work.started | placement.changed | worker.relocated | role.changed | entity.changed | client.changed | status.changed | credential.expiring | document.expiring | separation.initiated | separation.effective | schedule | law.changed
location_basis: worksite | remote_location | residence | employer_address | client_site
attaches_to: placement | worker | worksite | employer_entity | client
responsible_party: employer | worker | client | staffing_agency | vendor
timing.unit: calendar_days | business_days | hours | months ; timing.bound: before | on_or_before | after | within (offset is a positive count; "3 business days after start" = within 3, "before work starts" = before 0)
relation types: preempts | preempted_by | floor_for | conflicts_with | depends_on | related
predicate operators: and, or, not, eq, neq, in, gt, gte, lt, lte, between, exists, within_authority, has_code, has_credential, count_where. Examples: {"eq":["worker.classification","employee"]}, {"within_authority":["worksite.authorities","auth_us_ca"]}, {"has_code":["employer.industry_codes","72"]}, {"count_where":{"fact":"employer.headcount_by_authority","where":{"and":[{"eq":["item.authority_id","auth_us_ca_los_angeles_city"]},{"gte":["item.count",5]}]},"op":"gte","value":1}}`;

export const factCatalog = (dict: FactDictionary) =>
  dict.facts
    .map((f) => `${f.fact_key} (${f.type}${f.allowed_values ? `: ${f.allowed_values.join("|")}` : ""}${f.item_fields ? `; items: ${Object.keys(f.item_fields).join(", ")}` : ""}) - ${f.description}`)
    .join("\n");

export interface SourceExcerpt {
  readonly source: Source;
  readonly snapshot_id: string;
  readonly doc: NormalizedDoc;
  /** Node paths included; all when undefined. */
  readonly nodes?: ReadonlyArray<string>;
}

const renderExcerpt = (e: SourceExcerpt, budget: number) => {
  const nodes = e.nodes ? e.doc.nodes.filter((n) => e.nodes!.includes(n.path)) : e.doc.nodes;
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const n of nodes) {
    const line = `[${n.path}] ${n.text}`;
    if (used + line.length > budget) {
      omitted++;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return `<source source_id="${e.source.source_id}" snapshot_id="${e.snapshot_id}" name="${e.source.name}" type="${e.source.source_type}"${e.doc.editions.length ? ` editions="${e.doc.editions.map((x) => `${x.label}:${x.value}`).join("; ")}"` : ""}>
${lines.join("\n")}${omitted ? `\n[... ${omitted} more nodes omitted for length]` : ""}
</source>`;
};

export const buildUserMessage = (input: {
  mode: "coverage" | "change" | "tenant";
  authority: Authority;
  ancestors: ReadonlyArray<Authority>;
  domains: ReadonlyArray<ObligationDomain>;
  dictionary: FactDictionary;
  excerpts: ReadonlyArray<SourceExcerpt>;
  existing: ReadonlyArray<RequirementContent>;
  related: ReadonlyArray<RequirementContent>;
  change?: { summary: string; diffs: string };
  key_prefix: string;
  char_budget: number;
}) => {
  const perSource = Math.floor(input.char_budget / Math.max(1, input.excerpts.length));
  const brief = (r: RequirementContent) => `- ${r.key} [${r.kind}/${r.action_type}] ${r.title} (effective ${r.effective_from}${r.effective_to ? ` to ${r.effective_to}` : ""})`;
  const task =
    input.mode === "change"
      ? `A watched source changed. Decide what the change does to the library: draft new records ("new"), new versions of existing records ("update", same key), retirements ("retire", same key, with effective_to set), and list existing records you checked that need no change ("unchanged", with only key, title and change_action meaningful). Cite the new text.`
      : input.mode === "tenant"
        ? `This is a private document uploaded by a customer (a collective bargaining agreement, client contract or employer policy). Draft the onboarding, role-change and separation obligations it creates for that customer only. Personal data has been masked.`
        : `Draft every requirement these sources create for the obligation domain(s) below, for this authority only. Where a typical gate clearly does not apply in this authority, draft a no_requirement record. Skip anything already in the existing records unless the sources show it is wrong.`;
  return `<task>
${task}
</task>

<authority id="${input.authority.authority_id}" type="${input.authority.type}" name="${input.authority.name}">
Parents: ${input.ancestors.map((a) => `${a.authority_id} (${a.name})`).join(", ") || "none"}
Keys must start with "${input.key_prefix}." and use lowercase dotted slugs, e.g. "${input.key_prefix}.${input.domains[0]?.key.replace(/_/g, "-") ?? "domain"}.short-name.joiner".
</authority>

<domains>
${input.domains.map((d) => `${d.key}: ${d.name}. Typical gates: ${d.typical_gates}. Stages: ${d.stages.join(", ")}`).join("\n")}
</domains>
${input.change ? `\n<change>\n${input.change.summary}\n${input.change.diffs}\n</change>\n` : ""}
<existing_records authority="${input.authority.authority_id}">
${input.existing.map(brief).join("\n") || "none"}
</existing_records>

<related_records note="Records in parent and overlapping authorities. Propose preempts, floor_for, depends_on or related relations to these keys where they apply.">
${input.related.map(brief).join("\n") || "none"}
</related_records>

<fact_dictionary version="${input.dictionary.version}">
${factCatalog(input.dictionary)}
</fact_dictionary>

<enums>
${ENUMS}
</enums>

<action_spec_shapes>
${ACTION_SPEC_SHAPES}
</action_spec_shapes>

<sources>
${input.excerpts.map((e) => renderExcerpt(e, perSource)).join("\n\n")}
</sources>`;
};
