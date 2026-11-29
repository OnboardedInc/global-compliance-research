import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { makeOpenRouterClient, toOpenRouterSlug } from "./ModelClient.ts";

const completion = (content: string, finish = "stop") => ({
  id: "gen-1",
  object: "chat.completion",
  created: 1,
  model: "anthropic/claude-opus-5.5",
  choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content } }],
  usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, cost: 0.0108 },
});

const fakeFetch = (body: unknown, seen: Array<Record<string, unknown>>) =>
  (async (_url: unknown, init?: { body?: unknown }) => {
    seen.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

describe("OpenRouter client", () => {
  it("maps model ids to OpenRouter slugs", () => {
    expect(toOpenRouterSlug("claude-opus-5-5")).toBe("anthropic/claude-opus-5.5");
    expect(toOpenRouterSlug("claude-opus-5")).toBe("anthropic/claude-opus-5");
    expect(toOpenRouterSlug("google/gemini-pro-latest")).toBe("google/gemini-pro-latest");
  });

  it("sends a structured request with fallbacks and reads the object, tokens and cost", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const client = makeOpenRouterClient({ apiKey: "test", fallbackModels: ["anthropic/claude-opus-4.8"], fetch: fakeFetch(completion(JSON.stringify({ requirements: [], notes: "none" })), seen) });
    const res = await Effect.runPromise(
      client.complete({
        config: { label: "A", model: "claude-opus-5-5", effort: "xhigh", max_tokens: 64000 },
        prompt_version: "t",
        system: "sys",
        user: "hello",
        schema: { type: "object", additionalProperties: false, required: ["requirements", "notes"], properties: { requirements: { type: "array", items: { type: "object" } }, notes: { type: "string" } } },
      }),
    );
    expect(res.json).toEqual({ requirements: [], notes: "none" });
    expect(res).toMatchObject({ input_tokens: 1200, output_tokens: 300, cost_usd: 0.0108, replayed: false });
    const body = seen[0]!;
    expect(body.model).toBe("anthropic/claude-opus-5.5");
    expect(body.models).toEqual(["anthropic/claude-opus-5.5", "anthropic/claude-opus-4.8"]);
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(JSON.stringify(body.response_format)).toContain("json_schema");
  });

  it("asks for the web plugin in research mode and reports truncation", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const client = makeOpenRouterClient({ apiKey: "test", fetch: fakeFetch(completion("partial", "length"), seen) });
    const res = await Effect.runPromise(
      Effect.either(client.complete({ config: { label: "A", model: "claude-opus-5-5", effort: "medium", max_tokens: 100 }, prompt_version: "t", system: "s", user: "u", web: { max_uses: 5 } })),
    );
    expect(seen[0]!.plugins).toEqual([{ id: "web", max_results: 5 }]);
    expect(res._tag === "Left" && res.left.reason).toBe("truncated");
  });
});
