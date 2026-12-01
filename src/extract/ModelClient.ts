// Model access for the pipeline. AI drafts; it never decides (principle 1),
// so this is only used in stages 2-4, never at resolution time.
//
// Every call is identified by a hash of its full request. Live calls can be
// recorded as fixtures and replayed, so extraction runs are reproducible and
// tests never call the network. GCL-EXT-09: model id, prompt version, tokens,
// cost and latency are returned for every run.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import Anthropic from "@anthropic-ai/sdk";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { NoObjectGeneratedError, generateObject, generateText, jsonSchema } from "ai";
import { Context, Data, Effect, Layer } from "effect";

import { canonicalJson, sha256 } from "../domain/ids.ts";

export interface ModelConfig {
  /** Label recorded on runs, e.g. "A" or "B" for dual extraction. */
  readonly label: string;
  readonly model: string;
  readonly effort: "low" | "medium" | "high" | "xhigh" | "max";
  readonly max_tokens: number;
}

export interface ModelRequest {
  readonly config: ModelConfig;
  readonly prompt_version: string;
  readonly system: string;
  readonly user: string;
  /** JSON Schema for structured output. Omit for free text. */
  readonly schema?: Record<string, unknown>;
  /** Allow Anthropic-hosted web search and fetch (research mode only). */
  readonly web?: { readonly max_uses: number; readonly allowed_domains?: ReadonlyArray<string> };
}

export interface ModelResponse {
  readonly text: string;
  readonly json?: unknown;
  readonly model: string;
  readonly stop_reason: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_usd: number;
  readonly latency_ms: number;
  readonly request_hash: string;
  readonly replayed: boolean;
}

export class ModelError extends Data.TaggedError("ModelError")<{
  readonly reason: "no_credentials" | "no_fixture" | "api" | "refusal" | "truncated" | "invalid_json";
  readonly message: string;
  /** What a failed call still cost, so unit economics count it (GCL-ECO-01). */
  readonly usage?: { readonly input_tokens: number; readonly output_tokens: number; readonly cost_usd: number };
}> {}

export interface ModelClientApi {
  readonly complete: (req: ModelRequest) => Effect.Effect<ModelResponse, ModelError>;
  readonly describe: string;
}

export class ModelClient extends Context.Tag("gcl/ModelClient")<ModelClient, ModelClientApi>() {}

/** USD per million tokens (input, output). From Anthropic's published list prices. */
const PRICES: Record<string, readonly [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-fable-5-2": [8, 40],
};

export const costOf = (model: string, input: number, output: number) => {
  const [i, o] = PRICES[model] ?? [0, 0];
  return (input * i + output * o) / 1_000_000;
};

export const requestHash = (req: ModelRequest) =>
  sha256(canonicalJson({ model: req.config.model, effort: req.config.effort, prompt_version: req.prompt_version, system: req.system, user: req.user, schema: req.schema, web: req.web }));

/**
 * Default dual-extraction configurations (GCL-EXT-04): two independent runs
 * with different prompt configurations. Point GCL_MODEL_B at a different model
 * (for example claude-sonnet-5-5) to also vary the model.
 */
export const DEFAULT_CONFIGS: readonly [ModelConfig, ModelConfig] = [
  { label: "A", model: process.env.GCL_MODEL_A ?? "claude-opus-5-5", effort: "high", max_tokens: 128_000 },
  { label: "B", model: process.env.GCL_MODEL_B ?? "claude-opus-5-5", effort: "high", max_tokens: 128_000 },
];

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

const extractJson = (text: string): unknown => {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error("no JSON object in response");
  }
};

export const makeAnthropicClient = (opts: { apiKey: string; baseURL?: string }): ModelClientApi => {
  // The base URL is set explicitly so the engine never inherits a proxy meant for something else.
  const client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL ?? "https://api.anthropic.com", maxRetries: 3 });
  return {
    describe: "anthropic",
    complete: (req) =>
      Effect.tryPromise({
        try: async () => {
          const started = Date.now();
          const tools: Array<Record<string, unknown>> = req.web
            ? [
                { type: "web_search_20260209", name: "web_search", max_uses: req.web.max_uses, ...(req.web.allowed_domains ? { allowed_domains: req.web.allowed_domains } : {}) },
                { type: "web_fetch_20260209", name: "web_fetch", max_uses: req.web.max_uses, ...(req.web.allowed_domains ? { allowed_domains: req.web.allowed_domains } : {}) },
              ]
            : [];
          const build = (constrained: boolean) => ({
            model: req.config.model,
            max_tokens: req.config.max_tokens,
            system: [
              { type: "text", text: req.system, cache_control: { type: "ephemeral" } },
              // Without a grammar, the schema travels as instructions; the caller validates and retries.
              ...(req.schema && !constrained
                ? [{ type: "text", text: `Respond with one JSON object and nothing else. It must match this JSON Schema:\n${JSON.stringify(req.schema)}` }]
                : []),
            ],
            messages: [{ role: "user", content: req.user }],
            output_config: {
              effort: req.config.effort,
              ...(req.schema && constrained ? { format: { type: "json_schema", schema: req.schema } } : {}),
            },
            ...(tools.length ? { tools } : {}),
            // Server-side refusal fallback: a declined request is re-run on a fallback model in the same call.
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          });
          // Streaming keeps long extraction responses clear of HTTP timeouts.
          const send = (constrained: boolean) =>
            client.beta.messages.stream(build(constrained) as unknown as Parameters<typeof client.beta.messages.stream>[0]).finalMessage();
          let message: Awaited<ReturnType<typeof send>>;
          try {
            message = await send(true);
          } catch (e) {
            // Large schemas can exceed the structured-output grammar limit; fall back to schema-as-instructions.
            if (req.schema && e instanceof Anthropic.BadRequestError && /grammar is too large/i.test(e.message)) message = await send(false);
            else throw e;
          }
          const spentIn = message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0);
          const spent = { input_tokens: spentIn, output_tokens: message.usage.output_tokens, cost_usd: costOf(req.config.model, spentIn, message.usage.output_tokens) };
          if (message.stop_reason === "refusal") throw new ModelError({ reason: "refusal", message: "The model declined this request.", usage: spent });
          if (message.stop_reason === "max_tokens") throw new ModelError({ reason: "truncated", message: `Output hit max_tokens (${req.config.max_tokens}).`, usage: spent });
          const text = message.content
            .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join("");
          let json: unknown;
          if (req.schema) {
            try {
              json = extractJson(text);
            } catch (e) {
              throw new ModelError({ reason: "invalid_json", message: String(e), usage: spent });
            }
          }
          const input = message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0);
          return {
            text,
            json,
            model: message.model,
            stop_reason: message.stop_reason ?? "end_turn",
            input_tokens: input,
            output_tokens: message.usage.output_tokens,
            cost_usd: costOf(req.config.model, input, message.usage.output_tokens),
            latency_ms: Date.now() - started,
            request_hash: requestHash(req),
            replayed: false,
          } satisfies ModelResponse;
        },
        catch: (e) => {
          if (e instanceof ModelError) return e;
          if (e instanceof Anthropic.APIError) return new ModelError({ reason: "api", message: `Anthropic API ${e.status ?? ""}: ${e.message}` });
          return new ModelError({ reason: "api", message: String(e) });
        },
      }),
  };
};

// ---------------------------------------------------------------------------
// OpenRouter (Onboarded's standard model gateway, as in the platform's AiUtils)
// ---------------------------------------------------------------------------

/** "claude-opus-5-5" -> "anthropic/claude-opus-5.5". Slugs with a "/" pass through. */
export const toOpenRouterSlug = (model: string) => {
  if (model.includes("/")) return model;
  const m = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(model);
  if (m) return `anthropic/claude-${m[1]}-${m[2]}.${m[3]}`;
  const n = /^claude-([a-z]+)-(\d+)$/.exec(model);
  return n ? `anthropic/claude-${n[1]}-${n[2]}` : model;
};

export const makeOpenRouterClient = (opts: { apiKey: string; fallbackModels?: ReadonlyArray<string>; fetch?: typeof fetch }): ModelClientApi => {
  const openrouter = createOpenRouter({ apiKey: opts.apiKey, headers: { "X-Title": "Onboarded compliance research" }, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  return {
    describe: "openrouter",
    complete: (req) =>
      Effect.tryPromise({
        try: async () => {
          const started = Date.now();
          const slug = toOpenRouterSlug(req.config.model);
          const model = openrouter.chat(slug, {
            usage: { include: true },
            // OpenRouter takes low/medium/high; deeper levels map to high.
            reasoning: { effort: req.config.effort === "low" || req.config.effort === "medium" ? req.config.effort : "high" },
            // If the primary model errors or declines, OpenRouter retries on these in order.
            ...(opts.fallbackModels?.length ? { models: [slug, ...opts.fallbackModels.map(toOpenRouterSlug)] } : {}),
            ...(req.web ? { plugins: [{ id: "web" as const, max_results: Math.min(20, req.web.max_uses) }] } : {}),
          });
          const common = { model, system: req.system, prompt: req.user, maxOutputTokens: req.config.max_tokens, abortSignal: AbortSignal.timeout(15 * 60_000) };
          const result = req.schema
            ? await generateObject({ ...common, schema: jsonSchema(req.schema as Parameters<typeof jsonSchema>[0]) })
            : await generateText(common);
          const accounting = result.providerMetadata?.openrouter?.usage as { cost?: number } | undefined;
          const input = result.usage.inputTokens ?? 0;
          const output = result.usage.outputTokens ?? 0;
          const spent = { input_tokens: input, output_tokens: output, cost_usd: accounting?.cost ?? costOf(req.config.model, input, output) };
          if (result.finishReason === "length") throw new ModelError({ reason: "truncated", message: `Output hit max tokens (${req.config.max_tokens}).`, usage: spent });
          if (result.finishReason === "content-filter") throw new ModelError({ reason: "refusal", message: "The model declined this request.", usage: spent });
          const json = "object" in result ? result.object : undefined;
          return {
            text: "object" in result ? JSON.stringify(result.object) : result.text,
            json,
            model: result.response.modelId ?? slug,
            stop_reason: result.finishReason,
            input_tokens: input,
            output_tokens: output,
            cost_usd: accounting?.cost ?? costOf(req.config.model, input, output),
            latency_ms: Date.now() - started,
            request_hash: requestHash(req),
            replayed: false,
          } satisfies ModelResponse;
        },
        catch: (e) => {
          if (e instanceof ModelError) return e;
          if (NoObjectGeneratedError.isInstance(e)) return new ModelError({ reason: "invalid_json", message: e.message });
          return new ModelError({ reason: "api", message: `OpenRouter: ${e instanceof Error ? e.message : String(e)}` });
        },
      }),
  };
};

// ---------------------------------------------------------------------------
// Fixtures: record and replay
// ---------------------------------------------------------------------------

export const recordModelFixture = (dir: string, req: ModelRequest, res: ModelResponse) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${res.request_hash}.json`), JSON.stringify({ request: { ...req, user: undefined, user_hash: sha256(req.user) }, response: res }, null, 2));
};

export const makeReplayClient = (dir: string): ModelClientApi => ({
  describe: `replay:${dir}`,
  complete: (req) => {
    const hash = requestHash(req);
    const path = join(dir, `${hash}.json`);
    if (!existsSync(path)) return Effect.fail(new ModelError({ reason: "no_fixture", message: `No recorded model response for request ${hash.slice(0, 12)}` }));
    const { response } = JSON.parse(readFileSync(path, "utf8")) as { response: ModelResponse };
    return Effect.succeed({ ...response, replayed: true });
  },
});

export const withRecording = (inner: ModelClientApi, dir: string): ModelClientApi => ({
  describe: `${inner.describe}+record`,
  complete: (req) => inner.complete(req).pipe(Effect.tap((res) => Effect.sync(() => recordModelFixture(dir, req, res)))),
});

/**
 * Live when credentials exist (recording every response), replay otherwise.
 * OpenRouter is the default, matching the platform; set GCL_MODEL_PROVIDER=anthropic
 * to call the Anthropic API directly.
 */
export const ModelClientLive = (fixtureDir: string) =>
  Layer.sync(ModelClient, () => {
    const provider = process.env.GCL_MODEL_PROVIDER ?? (process.env.OPENROUTER_API_KEY ? "openrouter" : process.env.ANTHROPIC_API_KEY ? "anthropic" : "replay");
    if (provider === "openrouter" && process.env.OPENROUTER_API_KEY) {
      const fallbackModels = (process.env.GCL_OPENROUTER_FALLBACKS ?? "anthropic/claude-opus-4.8").split(",").map((m) => m.trim()).filter(Boolean);
      return withRecording(makeOpenRouterClient({ apiKey: process.env.OPENROUTER_API_KEY, fallbackModels }), fixtureDir);
    }
    if (provider === "anthropic" && process.env.ANTHROPIC_API_KEY) {
      return withRecording(makeAnthropicClient({ apiKey: process.env.ANTHROPIC_API_KEY, baseURL: process.env.GCL_ANTHROPIC_BASE_URL }), fixtureDir);
    }
    return makeReplayClient(fixtureDir);
  });

/** A scripted model for tests. Each call gets the next answer for its config label. */
export const ScriptedModel = (script: (req: ModelRequest, call: number) => unknown) => {
  let call = 0;
  return Layer.succeed(ModelClient, {
    describe: "scripted-test-model",
    complete: (req) =>
      Effect.sync(() => {
        const json = script(req, call++);
        const text = typeof json === "string" ? json : JSON.stringify(json);
        return {
          text,
          json: typeof json === "string" ? undefined : json,
          model: `test:${req.config.model}`,
          stop_reason: "end_turn",
          input_tokens: Math.ceil((req.system.length + req.user.length) / 4),
          output_tokens: Math.ceil(text.length / 4),
          cost_usd: 0,
          latency_ms: 1,
          request_hash: requestHash(req),
          replayed: false,
        } satisfies ModelResponse;
      }),
  });
};
