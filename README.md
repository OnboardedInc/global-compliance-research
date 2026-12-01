# Global Compliance Library: research engine

Package `@onboarded/compliance-research`.

Stages 1–4 of the Global Compliance Library build spec, plus the foundations they write into. It finds where authorities publish worker-lifecycle rules, notices when those sources change, drafts machine-readable requirements with AI, and puts every draft in front of qualified people before anyone relies on it.

```
sources ──► watchers ──► snapshots ──► change records ──► extraction (2 runs) ──► citation checks ──► review ──► Verified / Attested
   ▲                                          │                                                        │
   └──────── discovery + research agent ◄─────┘                 audit ledger (hash-chained) ◄──────────┘
```

Stages 5–7 (compile, release, runtime resolution, customer surfaces) are out of scope here. The schema, predicate language and store are built so they can plug in. [docs/SPEC_TRACE.md](docs/SPEC_TRACE.md) maps every requirement ID in the spec to its code and status.

## How this relates to existing repositories

- **`OnboardedInc/compliance-library`:** the forms content package (I-9, W-4, W-9, direct deposit), extracted from `onboarded-platform`. It owns definitions, PDFs, mappings and form release bundles. In the build spec's terms it is the compile stage's Forms output (the Factory side). This engine sits upstream of it: it decides which forms and obligations apply where, and cites why.
- **`onboarded-platform`:** owns the DSL, engine, CLI and the shared review workbench. The forms repo's plan says not to create a second DSL, workbench or runtime. Two pieces here overlap with that and need Ben's call before production:
  - **Predicate language:** the predicate AST is the spec's fallback option (GCL-PRD-02). If the platform DSL can express these operators, compile to it or replace the AST.
  - **Review Workbench:** the workbench here reviews *requirements*, not forms: field-level legal claims, citations, trust tiers. It is a working prototype of that flow. In production it should become a mode of the shared workbench, not a second tool.
- **`OnboardedInc/onboarded`:** the platform. Placement facts, the Policy Engine and Automations consume compiled output in stages 5–7.

## What it does

| Stage | What runs | Where |
| --- | --- | --- |
| Foundations | Requirement schema, Fact Dictionary v1, typed predicate AST with three-valued evaluation, 360-authority registry (every country, US and Canadian subdivisions, California pilot localities), business-day calendars and deadline math | `src/domain`, `src/registry` |
| Store | SQLite (Postgres-portable SQL). Immutable requirement versions, append-only state history, a valid-time × transaction-time timeline, and a hash-chained audit ledger with sealed daily roots | `src/store` |
| 1 Sources | Source registry with license terms, cadence and health. Link discovery, agencies named in drafts, and a web research agent propose new sources; a person approves | `src/ingest/discovery.ts`, `src/extract/research.ts`, `src/pilot/sources.ts` |
| 2 Watch | Polite fetching (robots.txt, crawl-delay, backoff), content-addressed snapshots, normalizers for CFR XML, HTML, PDF (with form fields) and Federal Register JSON, structural diffs, rule classification, cited-span routing, pending-rule tracking, relevance triage | `src/ingest` |
| 3 Extract | Coverage, change, tenant and research modes. Two independent runs, reconciled field by field. Every quote checked against the snapshot. Proposed facts, relations and risk tier. Eval harness with a regression gate | `src/extract`, `src/eval` |
| 4 Verify | Reviewer registry, review policy by risk tier, blind independent review, field-level decisions with reason codes, signed interpretation notes, generated scenarios, escalation, edits as new versions and labelled data, decay and re-verification, computed coverage | `src/verify`, `src/coverage` |
| Workbench | Local web app for reviewers: source text with cited spans highlighted beside the draft, the other run's values, scenarios, history, submit and escalate. Also change triage, coverage map, source console, proposals, ledger check | `src/server` |

## Run it

Needs Node 22.13+ and pnpm.

```bash
pnpm install
```

```bash
pnpm gcl init
```

```bash
pnpm gcl watch --mode record
```

```bash
pnpm gcl triage
```

```bash
pnpm gcl serve
```

`pnpm gcl` with no arguments lists every command. Fetch modes: `live`, `record` (live plus fixtures), `replay` (fixtures only, no network) and `fallback` (live, then fixtures; the default).

### All 50 states

```bash
pnpm gcl seed-states
```

This reads two official federal directories, the IRS "State government websites" pages and the DOL "State labor offices" table. From them it proposes each state's and DC's labor department, new-hire registry, revenue department, unemployment agency and, where the IRS page lists them, statutes and administrative code. It uses no model. Every proposal names the federal page it came from, and nothing is fetched until a person approves it:

```bash
pnpm gcl source approve-all --by <you> --states TX,NY --kinds labor,new_hire
```

Leave out `--states` and `--kinds` to approve everything, then run `pnpm gcl watch`. The first run proposed 265 sources across all 51 jurisdictions. The IRS pages list no statutes for 19 jurisdictions and no administrative code for 43; research mode or a licensed legislative feed fills those gaps.

### Extraction needs a model key

Extraction goes through OpenRouter, the same gateway the platform uses (`@openrouter/ai-sdk-provider` with the `ai` SDK). Set `OPENROUTER_API_KEY` and every response is recorded under `fixtures/model/` for replay. Without a key, extraction replays recorded responses only, and fails clearly when there are none.

```bash
pnpm gcl extract coverage auth_us work_authorization,record_retention
```

```bash
pnpm gcl extract change <change_id>
```

```bash
pnpm gcl research auth_de
```

- **Models:** both runs use `anthropic/claude-opus-5.5` with different prompt strategies (clause-first and checklist-first). Set `GCL_MODEL_B` to vary the model as well, for example a non-Anthropic model for a more independent second opinion.
- **Fallback:** if the primary model errors or declines, OpenRouter retries on `GCL_OPENROUTER_FALLBACKS` (default `anthropic/claude-opus-4.8`).
- **Research mode:** uses OpenRouter's web plugin.
- **Direct Anthropic API:** set `GCL_MODEL_PROVIDER=anthropic` and `ANTHROPIC_API_KEY`.

### Review

```bash
pnpm gcl reviewer add ana --name "Ana" --jurisdictions auth_us,auth_us_ca
```

```bash
pnpm gcl reviewer add dee --name "Dee" --jurisdictions auth_us --attorney --bar auth_us
```

Then open the workbench (`pnpm gcl serve`), or use `pnpm gcl review list | show | submit`.

To see the review flow without a key, `pnpm tsx scripts/demo-workbench.ts` builds a separate `.demo-data/` set. It uses scripted drafts over the real captured text of 8 CFR 274a.2. The drafts are labelled DEMO and are not reviewed legal content.

### Checks

```bash
pnpm test
```

```bash
pnpm typecheck
```

```bash
pnpm gcl eval run --gate
```

## Rules the code enforces

- **AI never publishes.** A draft can reach Researched only when every citation verifies against its snapshot and every claim is cited or carries an interpretation note. Verified needs a qualified, named reviewer. Risk tier 4 needs a licensed attorney barred in that jurisdiction (Attested).
- **Every claim is cited.** Each legal-claim field needs a verified citation or a signed interpretation note. A quote that does not appear verbatim in the snapshot is discarded and flagged.
- **History is immutable.** Database triggers refuse updates and deletes on versions, snapshots and the ledger. `pnpm gcl ledger verify` recomputes the chain.
- **Changes to cited text are never missed.** A change touching a span cited by a live requirement is always routed to extraction, and the requirement goes under review.
- **Sites that block automated clients are not worked around.** Their sources are registered as manual, with instructions, so the gap is visible.
- **Tenant data is masked before any model call.**

## Pilot status (US federal + California)

- **Registry:** 37 sources. 31 are fetched automatically, all captured on the first run. 6 are manual because the site blocks bots (USCIS, e-verify.gov, CA leginfo codes and bills, LA wage office) or because GovInfo's link service rejects the section number (26 CFR 31.3402(f)(2)-1).
- **Regulations:** eCFR's robots.txt disallows its full-text endpoints. So the annual CFR from GovInfo supplies the text, and eCFR's amendment-history API supplies the daily change signal.
- **Federal Register:** the tracker picks up proposed and final DOL and USCIS rules. On the first run it surfaced a pending final rule on employee vs independent contractor status, effective 2027-01-22. Triage dismissed the exposure-standard rules.
- **Golden set:** 3 eval cases built from captured text. They are *candidates* until a qualified reviewer verifies them, and every eval report says so.
- **Not yet extracted:** no `OPENROUTER_API_KEY` is configured in this environment, so no requirements have been drafted from the pilot sources.

## Layout

```
src/domain      schemas: requirement, fact dictionary, predicate, authority, source, review
src/registry    authority registry seed, calendars, country data
src/store       database, audit ledger, requirement store, blob store, engine wiring
src/ingest      fetcher, normalizers, diff and classification, watcher, discovery
src/extract     model client, prompts, draft conversion and citation checks, reconciliation, modes, research, triage
src/verify      review workflow, scenarios, decay
src/coverage    coverage computation
src/eval        eval harness and gate
src/server      review workbench (API and single-page UI)
src/cli         `pnpm gcl`
eval/golden     golden cases (candidate until verified)
fixtures/http   recorded source responses for offline runs
```
