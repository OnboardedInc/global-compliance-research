// The Review Workbench (spec 14.2, GCL-UI-04): a reviewer verifies a typical
// requirement without leaving one screen - source text with the cited spans
// highlighted, the draft field by field with confidence and the other run's
// value, scenarios to confirm, history, and the submit/escalate controls.
//
// It also carries the other internal surfaces in a first form: change triage,
// coverage, source console and proposals. Every action writes to the audit
// ledger with the acting reviewer (GCL-UI-05).
//
// Local tool: it binds to 127.0.0.1 and takes the reviewer from a picker.
// Before it is shared, put it behind Onboarded SSO and derive the reviewer
// from the session.

import { readFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { computeCoverage } from "../coverage/coverage.ts";
import { decideSourceProposal } from "../ingest/discovery.ts";
import { isPilotAuthority } from "../registry/authorities.ts";
import type { EngineApi } from "../store/Engine.ts";
import { answerEscalation, escalate, reverify, type Submission, submitReview, verificationBlockers, visibleDecisions } from "../verify/workflow.ts";

const here = dirname(fileURLToPath(import.meta.url));

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Body is not valid JSON");
  }
};

/** Citation with the surrounding node text, honouring display rights (GCL-LYR-08). */
const citationContext = (engine: EngineApi, c: { snapshot_id: string; node_path: string; span: { start: number; end: number }; source_id: string }) => {
  const doc = engine.snapshotDoc(c.snapshot_id);
  const node = doc?.nodes.find((n) => n.path === c.node_path);
  const source = engine.sources.get(c.source_id);
  const latest = engine.latestSnapshot(c.source_id);
  return {
    node_text: node?.text,
    before: node?.text.slice(Math.max(0, c.span.start - 400), c.span.start),
    quote: node?.text.slice(c.span.start, c.span.end),
    after: node?.text.slice(c.span.end, c.span.end + 400),
    source_name: source?.name,
    source_url: source?.access.method === "http" ? source.access.url : source?.access.method === "manual" ? source.access.url : undefined,
    stale: latest ? latest.snapshot_id !== c.snapshot_id : false,
  };
};

export const handleApi = async (engine: EngineApi, method: string, url: URL, body: () => Promise<unknown>): Promise<unknown> => {
  const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"
  const q = (k: string) => url.searchParams.get(k) ?? undefined;
  const [a, b, c] = parts;

  if (method === "GET" && a === "reviewers") return engine.reviewers.list();

  if (method === "GET" && a === "queue") {
    const reviewer = q("reviewer");
    return engine.reviews
      .list()
      .filter((t) => q("all") || !["completed", "rejected", "superseded"].includes(t.status))
      .filter((t) => !reviewer || t.assignments.some((x) => x.reviewer_id === reviewer))
      .map((t) => {
        const v = engine.requirements.get(t.requirement_id, t.version);
        return { ...t, key: v.version.content.key, title: v.version.content.title, authority_id: v.version.content.authority_id, risk_tier: v.version.content.risk_tier, trust_tier: v.state.trust_tier, flags: v.state.flags };
      })
      .sort((x, y) => Number(y.emergency) - Number(x.emergency) || x.due_at.localeCompare(y.due_at));
  }

  if (a === "review" && b) {
    const task = engine.reviews.get(b);
    if (!task) throw new HttpError(404, "Unknown review");
    if (method === "GET" && !c) {
      const viewer = q("viewer") ?? "";
      const { version, state } = engine.requirements.get(task.requirement_id, task.version);
      return {
        review: task,
        policy: engine.reviewPolicies.find((p) => p.policy_id === task.policy_id),
        version,
        state,
        citations: version.content.citations.map((ct) => ({ ...ct, ...citationContext(engine, ct) })),
        scenarios: engine.scenarios.list({ requirement_id: task.requirement_id, version: task.version }),
        decisions: visibleDecisions(engine, b, viewer),
        blockers: verificationBlockers(engine, task.requirement_id, task.version, version.content),
        escalations: engine.escalations.list({ review_id: b }),
        versions: engine.requirements.versions(task.requirement_id).map((v) => ({ version: v.version.version, status: v.state.status, trust_tier: v.state.trust_tier, recorded_at: v.version.recorded_at, recorded_by: v.version.recorded_by })),
        history: engine.ledger.entriesFor("requirement", task.requirement_id).slice(-40),
        dictionary: engine.dictionary.facts.map((f) => f.fact_key),
      };
    }
    if (method === "POST" && c === "submit") return submitReview(engine, b, (await body()) as Submission);
    if (method === "POST" && c === "reverify") return reverify(engine, b, ((await body()) as { reviewer_id: string }).reviewer_id);
    if (method === "POST" && c === "escalate") {
      const e = (await body()) as { raised_by: string; target: "attorney" | "source_authority" | "policy_queue"; question: string };
      if (!e.raised_by || !e.question) throw new HttpError(400, "raised_by and question are required");
      return escalate(engine, b, e.raised_by, e.target, e.question);
    }
  }

  if (method === "GET" && a === "escalations") return engine.escalations.list({ status: "open" });
  if (method === "POST" && a === "escalation" && b && c === "answer") {
    const e = (await body()) as { answered_by: string; answer: string };
    answerEscalation(engine, b, e.answered_by, e.answer);
    return { ok: true };
  }

  if (method === "GET" && a === "changes") {
    return engine.changes
      .list(q("status") ? { status: q("status")! } : {})
      .map((ch) => ({ ...ch, diffs: ch.diffs.slice(0, 25), diff_count: ch.diffs.length }))
      .sort((x, y) => (x.pending?.expected_effective_date ?? "9999").localeCompare(y.pending?.expected_effective_date ?? "9999") || y.detected_at.localeCompare(x.detected_at));
  }
  if (method === "POST" && a === "changes" && b && c === "dismiss") {
    const { by, reason } = (await body()) as { by: string; reason: string };
    if (!by || !reason) throw new HttpError(400, "by and reason are required");
    const ch = engine.changes.get(b);
    if (!ch) throw new HttpError(404, "Unknown change");
    engine.changes.put({ ...ch, status: "dismissed", routed_to_extraction: false, routing_reason: `dismissed by ${by}: ${reason}` });
    engine.ledger.append({ actor: { kind: "person", id: by }, action: "change.dismissed", object_type: "change", object_id: b, reason });
    return { ok: true };
  }

  if (method === "GET" && a === "coverage") {
    const byId = new Map(engine.authorities.list().map((x) => [x.authority_id, x]));
    const ids = q("authority") ? [q("authority")!] : [...byId.keys()].filter((id) => isPilotAuthority(id, byId));
    return { domains: engine.domains.map((d) => d.key), authorities: ids.map((id) => ({ id, name: byId.get(id)?.name })), units: computeCoverage(engine, ids) };
  }

  if (method === "GET" && a === "sources") {
    return engine.sources.list().map((s) => ({ ...s, snapshots: engine.snapshotsFor(s.source_id).length, latest: engine.latestSnapshot(s.source_id)?.fetched_at }));
  }

  if (method === "GET" && a === "proposals") return engine.proposals.list({ status: "open" });
  if (method === "POST" && a === "proposals" && b && (c === "approve" || c === "reject")) {
    const { by, domains } = (await body()) as { by: string; domains?: string[] };
    if (!by) throw new HttpError(400, "by is required");
    const p = engine.proposals.get(b);
    if (p?.kind === "source") return decideSourceProposal(engine, b, c === "approve", by, domains ?? []) ?? { ok: true };
    if (!p) throw new HttpError(404, "Unknown proposal");
    engine.proposals.put({ ...p, status: c === "approve" ? "accepted" : "rejected", decided_by: by });
    engine.ledger.append({ actor: { kind: "person", id: by }, action: `proposal.${c}d`, object_type: "proposal", object_id: b, after: p.payload });
    return { ok: true };
  }

  if (method === "GET" && a === "ledger") return { verify: engine.ledger.verify(), roots: engine.ledger.verifyRoots() };

  throw new HttpError(404, `No route for ${method} ${url.pathname}`);
};

export const startWorkbench = (engine: EngineApi, port = 4310, host = "127.0.0.1") => {
  const html = readFileSync(join(here, "workbench.html"), "utf8");
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://${host}`);
    const send = (status: number, value: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(type === "application/json" ? JSON.stringify(value) : String(value));
    };
    try {
      if (url.pathname === "/" || url.pathname === "/index.html") return send(200, html, "text/html; charset=utf-8");
      if (url.pathname.startsWith("/api/")) return send(200, await handleApi(engine, req.method ?? "GET", url, () => readBody(req)));
      send(404, { error: "not found" });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : e instanceof Error && /^(Decide|Edit|Reject|Rejecting|Unknown|No open|.* has no open|.* is not)/.test(e.message) ? 400 : 500;
      send(status, { error: e instanceof Error ? e.message : String(e) });
    }
  });
  server.listen(port, host);
  return server;
};
