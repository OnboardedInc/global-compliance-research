// Write-time validation of requirement content. A version that fails here
// cannot be saved (GCL-EXT-01, GCL-PRD-03).

import { Either, ParseResult, Schema } from "effect";

import type { FactDictionary } from "./Fact.ts";
import { typeCheck } from "./Predicate.ts";
import {
  ACTION_SPEC_SCHEMAS,
  DEFAULT_DOMAINS,
  type ObligationDomain,
  RequirementContent,
} from "./Requirement.ts";

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface ValidationContext {
  readonly dictionary: FactDictionary;
  readonly domains?: ReadonlyArray<ObligationDomain>;
  readonly knownAuthorities?: (id: string) => boolean;
}

const TENANT_LAYERS = new Set(["tenant_cba", "tenant_client", "tenant_employer"]);

export const decodeContent = (input: unknown): Either.Either<RequirementContent, ReadonlyArray<ValidationIssue>> =>
  Schema.decodeUnknownEither(RequirementContent, { errors: "all", onExcessProperty: "error" })(input).pipe(
    Either.mapLeft((error) =>
      ParseResult.ArrayFormatter.formatErrorSync(error).map((issue) => ({
        path: issue.path.join(".") || "$",
        message: issue.message,
      })),
    ),
  );

/** Validate decoded content against the rules the schema alone cannot express. */
export const validateContent = (content: RequirementContent, ctx: ValidationContext): ReadonlyArray<ValidationIssue> => {
  const issues: ValidationIssue[] = [];
  const domains = ctx.domains ?? DEFAULT_DOMAINS;

  if (!domains.some((d) => d.key === content.obligation_domain)) {
    issues.push({ path: "obligation_domain", message: `Unknown obligation domain "${content.obligation_domain}".` });
  }
  if (ctx.knownAuthorities && !ctx.knownAuthorities(content.authority_id)) {
    issues.push({ path: "authority_id", message: `Authority "${content.authority_id}" is not in the registry.` });
  }
  if (TENANT_LAYERS.has(content.layer) && !content.owner_tenant_id) {
    issues.push({ path: "owner_tenant_id", message: "Tenant layers need an owner_tenant_id." });
  }
  if (!TENANT_LAYERS.has(content.layer) && content.owner_tenant_id) {
    issues.push({ path: "owner_tenant_id", message: "Only tenant layers carry an owner_tenant_id." });
  }
  if (!/^[a-z0-9]+(\.[a-z0-9-]+)+$/.test(content.key)) {
    issues.push({ path: "key", message: `Key "${content.key}" must be a lowercase dotted slug, e.g. us.fed.work-auth.i9-section-2.joiner.` });
  }
  const words = content.summary.trim().split(/\s+/).filter(Boolean).length;
  if (words >= 80) issues.push({ path: "summary", message: `Summary is ${words} words; it must be under 80.` });
  if (content.lifecycle_stage.length === 0) issues.push({ path: "lifecycle_stage", message: "At least one lifecycle stage is required." });

  if (content.kind !== "no_requirement") {
    const specSchema = ACTION_SPEC_SCHEMAS[content.action_type];
    const decoded = Schema.decodeUnknownEither(specSchema as Schema.Schema<unknown>, { errors: "all" })(content.action_spec);
    if (Either.isLeft(decoded)) {
      for (const issue of ParseResult.ArrayFormatter.formatErrorSync(decoded.left)) {
        issues.push({ path: ["action_spec", ...issue.path].join("."), message: issue.message });
      }
    }
    if (content.responsible_party.length === 0) issues.push({ path: "responsible_party", message: "At least one responsible party is required." });
  }

  if (content.fact_dictionary_version > ctx.dictionary.version) {
    issues.push({ path: "fact_dictionary_version", message: `Written against dictionary v${content.fact_dictionary_version}, but only v${ctx.dictionary.version} exists.` });
  }
  for (const e of typeCheck(content.applicability, ctx.dictionary)) issues.push({ path: `applicability${e.path.slice(1)}`, message: e.message });
  if (content.trigger.conditions) {
    for (const e of typeCheck(content.trigger.conditions, ctx.dictionary)) issues.push({ path: `trigger.conditions${e.path.slice(1)}`, message: e.message });
  }

  if (content.effective_to && content.effective_to <= content.effective_from) {
    issues.push({ path: "effective_to", message: "effective_to must be after effective_from." });
  }
  if (content.penalty && content.penalty.severity > content.risk_tier) {
    issues.push({ path: "risk_tier", message: `Penalty severity ${content.penalty.severity} is above risk tier ${content.risk_tier}; the risk tier should be at least the penalty severity.` });
  }
  for (const [i, c] of content.citations.entries()) {
    if (c.span.end <= c.span.start) issues.push({ path: `citations.${i}.span`, message: "Citation span is empty." });
  }
  return issues;
};

export const decodeAndValidate = (input: unknown, ctx: ValidationContext) => {
  const decoded = decodeContent(input);
  if (Either.isLeft(decoded)) return { ok: false as const, issues: decoded.left };
  const issues = validateContent(decoded.right, ctx);
  return issues.length === 0 ? { ok: true as const, content: decoded.right } : { ok: false as const, issues, content: decoded.right };
};
