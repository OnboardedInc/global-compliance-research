# Spec trace: Global Compliance Library build requirements

How the research engine covers each requirement in the build spec (Nov 26, 2026). Scope: stages 1–4 plus the foundations they need.

**Status key**
- **Done:** built and tested.
- **Partial:** built with a stated gap.
- **Later:** belongs to stages 5–7 or runtime.
- **Open:** waits on an open decision in spec 17.3.

## Foundations

| ID | Status | Where | Notes |
| --- | --- | --- | --- |
| GCL-AUT-01 | Partial | `src/domain/Authority.ts`, `src/registry/authorities.ts` | All fields exist. Country languages are CLDR first guesses; research mode should confirm official and required-notice languages. |
| GCL-AUT-02 | Open | `Authority.boundaries` | Effective-dated boundary versions are modeled. The geometry is `pending_provider` until the boundary data provider is chosen. |
| GCL-AUT-03 | Done | `authorities.ts` (FMCSA, CA BRN) | Scope is a predicate. |
| GCL-AUT-04 | Partial | `src/registry/calendars.ts` | US federal holidays per 5 U.S.C. 6103 with observance. The California calendar is a draft and is marked unverified. Other countries count weekends only, and resolution should flag that. |
| GCL-AUT-05 | Done | `src/registry/data/countries.json` | 250 countries and territories plus the EU. |
| GCL-LOC-01..05 | Later / Open | | Needs the boundary provider; runtime. |
| 5.1–5.3 schema | Done | `src/domain/Requirement.ts` | One deliberate change: status, trust tier and verification are kept as an append-only state history per version, not in the immutable version content. Reviewing a version does not create a new version. |
| 5.5 action specs | Done | `ACTION_SPEC_SCHEMAS` | One schema per `action_type`, validated at write time. |
| GCL-SCH-01..04 | Done | `Requirement.ts`, `calendars.ts` | Deadline computation is a pure function and unit-tested, including the I-9 three-business-day case. |
| GCL-FCT-01..04 | Done | `src/domain/Fact.ts` | Dictionary v1. Sensitive facts are classed, and `prefer_instead` points `worker.age` to `worker.is_minor`. New facts arrive as proposals. |
| GCL-PRD-01..04 | Done / Open | `src/domain/Predicate.ts` | JSON AST, static type check against the dictionary, canonical text. Whether to target the Ontology DSL instead is Ben's open decision. |
| GCL-RES-01..03 | Done | `evaluate()` | Three-valued evaluation, with missing facts and a trace. The Resolution Engine itself (RES-04..09) is Later. |
| Bitemporal store | Done | `src/store/RequirementStore.ts` | `asOf(id, validDate, recordedAsOf?)` answers both "what the law required then" and "what the library said then". |
| GCL-AUD-01..03 | Done | `src/store/AuditLedger.ts` | Hash chain, daily roots written to the database and to `ledger-roots.jsonl`. Database triggers block edits. |
| GCL-AUD-04 | Partial | Workbench history, ledger queries | Per-requirement history is available. Tenant and placement audit packs need runtime resolutions. |

## Stages 1–2: sources, ingestion, change detection

| ID | Status | Where | Notes |
| --- | --- | --- | --- |
| GCL-SRC-01 | Done | `src/domain/Source.ts` | Access methods: http, ecfr_versions, federal_register, manual, feed. |
| GCL-SRC-02 | Done | `sourceGaps()`, `pnpm gcl source gaps` | |
| GCL-SRC-03 | Done | `cadence`, `isDue()` | |
| GCL-SRC-04 | Done | `src/ingest/discovery.ts`, `src/extract/research.ts`, `src/pilot/stateDirectories.ts` | Proposals come from links, from agencies named in drafts, from the research agent, and from the IRS and DOL state directories (all 50 states and DC). All need approval. |
| GCL-SRC-05 | Partial | `access.method = "feed"` | Modeled. No feed adapter yet. The CA Legislature bulk database (pubinfo) is the first one to build. |
| GCL-ING-01 | Done | `src/ingest/Watcher.ts` | |
| GCL-ING-02 | Partial | `src/ingest/normalize/index.ts` | CFR and eCFR XML with legal paragraph paths, HTML, PDF text and form fields, Federal Register JSON. No OCR: low-text PDFs get quality 0.2 and are flagged `needs-ocr`. |
| GCL-ING-03 | Done | `BlobStore`, `fetch_checks` | |
| GCL-ING-04 | Done | `src/ingest/Fetcher.ts` | Honest user agent, RFC 9309 robots rules with crawl-delay, per-host rate limit, retries, health after 3 failures. |
| GCL-CHG-01 | Done | `src/ingest/diff.ts` | Section-level LCS alignment; renumbering shows as moves. |
| GCL-CHG-02 | Partial | `classifyDiffs()`, `triageOpenChanges()` | Rules classify and record confidence. A model classifier is used only for relevance triage (`--model`), not yet for cosmetic-vs-substantive. |
| GCL-CHG-03 | Done | `RequirementStore.citing()`, `flagCitedRequirements()` | |
| GCL-CHG-04 | Partial | Federal Register tracker | Federal rules are done. California bills are a manual source until the pubinfo adapter exists. |
| GCL-CHG-05 | Partial | `findEditions()` | Edition markers are detected and changes classified as form or poster versions. The "previous version acceptable until" date is not tracked yet. |
| GCL-CHG-06 | Partial | `source_changed_at` on change records | Captured. No latency report yet. |

## Stage 3: extraction

| ID | Status | Where | Notes |
| --- | --- | --- | --- |
| Change mode | Done | `extractChange()` | eCFR change signals are extracted against their paired GovInfo text source. |
| Coverage mode | Done | `extractCoverage()` | |
| Research mode | Done (shape differs) | `researchSources()` | The agent proposes official sources using web search. After approval, sources are watched and drafted in coverage mode, so every citation points at a snapshot the library holds. |
| Tenant mode | Partial | `extractTenantDocument()`, `maskPersonalData()` | Extraction, masking and tenant reviewers work. Not built: an upload API or UI, and per-tenant storage isolation. |
| GCL-EXT-01 | Done | `runOnce()` | Schema validation, one retry with the errors, then `extraction_failed` recorded on the job. |
| GCL-EXT-02 | Done | `verifyCitations()` | A quote must appear in the cited node. Quotes found in another node are relocated; quotes found nowhere are discarded and flagged. |
| GCL-EXT-03 | Done | `interpretation_notes` | Notes must be signed before Verified. |
| GCL-EXT-04 | Done | `src/extract/reconcile.ts` | The other run's values for disagreed fields are shown in the workbench. |
| GCL-EXT-05 | Done | `proposed_facts` → proposals | |
| GCL-EXT-06 | Partial | Citation language | Translation storage is not built. |
| GCL-EXT-07 | Partial | Related records in the prompt | The model proposes relations to records in parent authorities. No deterministic relation search yet. |
| GCL-EXT-08 | Done | `riskTierFromRubric()` | |
| GCL-EXT-09 | Done | `ExtractionRun` | Model, prompt version, request hash, tokens, cost, latency. |
| GCL-EVL-01 | Partial | `eval/golden/` | 3 candidate cases. They need reviewer verification, and more strata (language, domain, difficulty). |
| GCL-EVL-02 | Done | `src/eval/harness.ts` | Record precision and recall, field accuracy, citation accuracy, predicate agreement, no-requirement accuracy. |
| GCL-EVL-03 | Done | `gate()`, `.github/workflows/ci.yml` | CI runs the gate on pull requests once `OPENROUTER_API_KEY` is a repository secret. A baseline is saved with `pnpm gcl eval run --save-baseline` after the first verified golden cases. |
| GCL-EVL-04 | Done | `labels`, `pnpm gcl eval labels` | |

## Stage 4: verification

| ID | Status | Where | Notes |
| --- | --- | --- | --- |
| 10.1 trust tiers | Done | `finishVerification()` | Tier 4 without attorney sign-off is held at `awaiting_attorney` and never shown as Verified. |
| 10.2 review policy | Done | `DEFAULT_REVIEW_POLICIES` | Configuration. |
| GCL-VER-01 | Done | `isQualified()` | Jurisdiction (with descendants), domain, language, attorney bar. |
| GCL-VER-02 | Done | `visibleDecisions()` | |
| GCL-VER-03 | Done | `submitReview()` | |
| GCL-VER-04 | Done | `escalate()`, `answerEscalation()` | |
| GCL-DEC-01..04 | Done | `src/verify/decay.ts`, `reverify()` | Tenant notification for at-risk records is a flag; delivery comes later. |
| GCL-TST-01..03 | Done (drafting) | `src/verify/scenarios.ts` | Scenarios are generated and confirmed in review. Running them against compiled artifacts is stage 5. |
| GCL-COV-01..03 | Partial | `src/coverage/coverage.ts` | Computed per unit up to Verified. Built and Maintained need stages 5–6. |
| GCL-UI-04, 05 | Done (local) | `src/server` | Needs SSO before it is shared. |
| GCL-ECO-01 | Partial | `pnpm gcl costs` | Model spend is tracked. Reviewer and attorney minutes are not. |
| GCL-LYR-06, SEC-02 | Later | | Single-tenant SQLite here. Postgres row-level security when this moves into the platform. |
| GCL-SEC-06 | Done | `maskPersonalData()` | Regex masking only. Consider a dedicated PII detector before real CBAs are uploaded. |

## Deliberate choices to confirm

1. **State outside content.** Verification is state on a version, not a new version. Signing a note or editing a field does create a new version.
2. **Research mode shape.** It discovers sources rather than drafting from live web pages, so nothing reaches Researched without a stored snapshot.
3. **eCFR plus GovInfo.** eCFR's robots.txt disallows its text endpoints. The pairing means text lags amendments until someone uploads a capture or the next annual edition is published. A licensed or agreed eCFR feed would close that gap.
4. **Stack.** TypeScript, Effect, Effect Schema and vitest, to match the platform. The main repo uses Prisma and Kysely on Postgres; this uses `node:sqlite` with plain SQL so it runs anywhere and ports cleanly.
5. **Overlap with `onboarded-platform`.** The existing forms repo's plan rules out a second DSL or workbench. The predicate AST and Review Workbench here are prototypes of requirement-level review. Decide with Ben whether they fold into the platform DSL and shared workbench, or the platform adopts them.
