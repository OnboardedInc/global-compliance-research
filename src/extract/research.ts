// Research mode (spec 9.1) and change triage.
//
// Research: for a country with few or no sources, a web research agent finds
// the official places where worker-lifecycle obligations are published and
// proposes them to the Source Registry. People approve them; watchers then
// capture them and coverage mode drafts from the captures, so every draft is
// cited against a snapshot we hold and can reach Researched only after the
// automated citation checks pass.
//
// Triage: rule trackers (Federal Register, bill feeds) return everything an
// agency publishes. Triage dismisses what cannot gate a worker's lifecycle,
// with a recorded reason, so reviewers see only relevant changes.

import { Effect } from "effect";

import { newId } from "../domain/ids.ts";
import type { ChangeRecord, Source } from "../domain/Source.ts";
import { Engine } from "../store/Engine.ts";
import { DEFAULT_CONFIGS, ModelClient, type ModelConfig } from "./ModelClient.ts";

export const RESEARCH_PROMPT_VERSION = "research@2026-11-26.1";

const SOURCE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sources", "notes"],
  properties: {
    notes: { type: "string" },
    sources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "url", "publisher", "source_type", "domains", "language", "official_basis"],
        properties: {
          name: { type: "string" },
          url: { type: "string" },
          publisher: { type: "string" },
          source_type: { type: "string", enum: ["statute_code", "regulation_code", "gazette", "agency_page", "form_library", "poster_library", "licensing_board", "bill_tracker"] },
          domains: { type: "array", items: { type: "string" } },
          language: { type: "string" },
          official_basis: { type: "string" },
        },
      },
    },
  },
} as const;

interface ProposedSource {
  name: string;
  url: string;
  publisher: string;
  source_type: Source["source_type"];
  domains: string[];
  language: string;
  official_basis: string;
}

/** Find official sources for a country. Two calls: web research, then structuring. */
export const researchSources = (authority_id: string, opts: { config?: ModelConfig; max_searches?: number } = {}) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const model = yield* ModelClient;
    const authority = engine.authorities.get(authority_id);
    if (!authority) return yield* Effect.fail(new Error(`Unknown authority ${authority_id}`));
    const config = opts.config ?? DEFAULT_CONFIGS[0];
    const domains = engine.domains.map((d) => `- ${d.key}: ${d.name} (${d.typical_gates})`).join("\n");
    const research = yield* model.complete({
      config,
      prompt_version: RESEARCH_PROMPT_VERSION,
      system:
        "You are a legal research assistant building a source registry for an employment compliance library. Find only official, primary sources: legislation databases, official gazettes, government agency pages, official form and poster libraries, and licensing boards. Prefer the authority's own publications over secondary summaries, law firm articles or vendor blogs. Report what you found and say plainly where you could not find an official source.",
      user: `Find the official sources that publish the rules gating hiring, role or location changes, and separation for workers in ${authority.name} (${authority.iso_codes?.alpha2 ?? authority_id}). For each obligation domain below, give the official URL(s), the publisher, the language, and why it is official. Note sources that need a login or block automated access.\n\nDomains:\n${domains}`,
      web: { max_uses: opts.max_searches ?? 15 },
    });
    const structured = yield* model.complete({
      config: { ...config, effort: "medium", max_tokens: 16_000 },
      prompt_version: RESEARCH_PROMPT_VERSION,
      system: "Convert a research report into structured source proposals. Include only sources with a URL the report gives. Use domain keys exactly as listed.",
      user: `Domain keys: ${engine.domains.map((d) => d.key).join(", ")}\n\n<report>\n${research.text}\n</report>`,
      schema: SOURCE_SCHEMA as unknown as Record<string, unknown>,
    });
    const proposals = ((structured.json as { sources?: ProposedSource[] })?.sources ?? []).filter((s) => /^https?:\/\//.test(s.url));
    const known = new Set(engine.sources.list().flatMap((s) => (s.access.method === "http" ? [s.access.url] : [])));
    let created = 0;
    for (const p of proposals) {
      if (known.has(p.url)) continue;
      const source: Source = {
        source_id: newId("src"),
        authority_id,
        name: p.name,
        source_type: p.source_type,
        access: { method: "http", url: p.url },
        format: /\.pdf($|\?)/i.test(p.url) ? "pdf" : "html",
        language: p.language || authority.languages[0] || "en",
        cadence: p.source_type === "gazette" || p.source_type === "bill_tracker" ? "daily" : "monthly",
        owner: "compliance-research",
        license_terms: { can_store: true, can_display_text: true, can_redistribute: false, notes: "Proposed by research mode. Confirm license terms before approval." },
        domains: p.domains.filter((d) => engine.domains.some((x) => x.key === d)),
        status: "proposed",
        health: "unknown",
        consecutive_failures: 0,
        proposal: { proposed_by: "research_agent", reason: `${p.publisher}: ${p.official_basis}` },
      };
      engine.proposals.put({ proposal_id: newId("prop"), kind: "source", payload: source, proposed_by: "research_agent", reason: `${p.publisher}. ${p.official_basis}`, status: "open", created_at: engine.now() });
      created++;
    }
    const run_id = newId("run");
    engine.runs.put({
      run_id,
      mode: "research",
      model: config.model,
      model_config: `${config.label}:${config.model}:${config.effort}+web`,
      prompt_version: RESEARCH_PROMPT_VERSION,
      input_ref: { authority_id, snapshot_ids: [] },
      request_hash: research.request_hash,
      status: "succeeded",
      attempts: 1,
      output: { report: research.text, proposals },
      errors: [],
      input_tokens: research.input_tokens + structured.input_tokens,
      output_tokens: research.output_tokens + structured.output_tokens,
      cost_usd: research.cost_usd + structured.cost_usd,
      latency_ms: research.latency_ms + structured.latency_ms,
      replayed: research.replayed,
      started_at: engine.now(),
    });
    engine.ledger.append({ actor: { kind: "model_run", id: run_id, model: config.model }, action: "research.sources_proposed", object_type: "authority", object_id: authority_id, after: { proposed: created } });
    return { proposed: created, report: research.text };
  });

// ---------------------------------------------------------------------------
// Change triage
// ---------------------------------------------------------------------------

const LIFECYCLE = /\b(hir(e|ing)|new hire|onboard|employ(ee|er|ment)|worker|independent contractor|i-9|employment eligibility|e-verify|verification|poster|posting|notice to employees|recordkeeping|records? to be kept|wage|overtime|leave|background|consumer report|drug test|minor|child labor|work permit|separation|termination|layoff|warn|withholding|w-4|training|harassment)\b/i;
const NOT_LIFECYCLE = /\b(exposure|carcinogen|permissible exposure limit|chemical|benzene|asbestos|lead|arsenic|cadmium|formaldehyde|silica|respirator|crane|scaffold|ladder|machine guarding|ventilation)\b/i;

export interface TriageResult {
  readonly change_id: string;
  readonly relevant: boolean;
  readonly reason: string;
  readonly by: string;
}

/** Rule triage for tracker changes; uncertain ones are left open for a person (or the model, with --model). */
export const triageChange = (change: ChangeRecord): TriageResult | undefined => {
  if (change.classification !== "proposed_rule" && change.classification !== "pending_bill" && !change.diffs.some((d) => d.path.startsWith("fr/"))) return undefined;
  const text = `${change.pending?.title ?? ""} ${change.diffs.map((d) => d.after ?? "").join(" ")}`;
  const life = LIFECYCLE.test(text);
  const not = NOT_LIFECYCLE.test(text);
  if (not && !life) return { change_id: change.change_id, relevant: false, reason: "Workplace exposure or equipment standard; does not gate hiring, role change or separation.", by: "triage-rules@1" };
  if (life && !not) return { change_id: change.change_id, relevant: true, reason: "Mentions a worker-lifecycle obligation.", by: "triage-rules@1" };
  return undefined;
};

const TRIAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["relevant", "reason", "domains"],
  properties: { relevant: { type: "boolean" }, reason: { type: "string" }, domains: { type: "array", items: { type: "string" } } },
} as const;

export const triageOpenChanges = (opts: { useModel?: boolean } = {}) =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const results: TriageResult[] = [];
    for (const change of engine.changes.list({ status: "open" })) {
      let r = triageChange(change);
      if (!r && opts.useModel && (change.classification === "proposed_rule" || change.diffs.some((d) => d.path.startsWith("fr/")))) {
        const model = yield* ModelClient;
        const res = yield* Effect.either(
          model.complete({
            config: { ...DEFAULT_CONFIGS[0], effort: "low", max_tokens: 2000 },
            prompt_version: "triage@2026-11-26.1",
            system: "Decide whether a published rule could change what an employer must do when hiring a worker, changing a worker's role or location, or separating a worker. Exposure limits, equipment and process safety standards do not count unless they add onboarding training, medical surveillance at hire, or notices.",
            user: `Domains: ${engine.domains.map((d) => d.key).join(", ")}\n\n${change.pending?.title ?? ""}\n${change.diffs.map((d) => d.after ?? "").join("\n").slice(0, 6000)}`,
            schema: TRIAGE_SCHEMA as unknown as Record<string, unknown>,
          }),
        );
        if (res._tag === "Right") {
          const j = res.right.json as { relevant: boolean; reason: string };
          r = { change_id: change.change_id, relevant: j.relevant, reason: j.reason, by: `triage-model:${res.right.model}` };
        }
      }
      if (!r) continue;
      results.push(r);
      if (!r.relevant) {
        engine.changes.put({ ...change, status: "dismissed", routed_to_extraction: false, routing_reason: `dismissed by ${r.by}: ${r.reason}` });
        engine.ledger.append({ actor: { kind: "service", id: r.by }, action: "change.dismissed", object_type: "change", object_id: change.change_id, reason: r.reason });
      }
    }
    return results;
  });
