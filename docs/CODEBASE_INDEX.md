# Apex CRM - Codebase Index

Generated: 2026-11-04 - Scope: all first-party code under `src/`, `server/`, `scripts/`, `test/`
(excludes `node_modules/`, `dist/`, `.apex-data/`)

> Every count below reflects the working tree as of 2026-12-28 (Schema v32; see Sections 9.45-9.50)
> and includes ADR-0018 (compiler token headroom expansion, dynamic 150s-180s
> single-candidate timeout scaling, canonical isTransientLLMError retry unification, and nuance-preserving
> multi-anchor evidence windowing across 24k chars without profile category deletions),
> ADR-0019 (single-candidate 210s timeout headroom and cross-provider judge retry escalation),
> ADR-0022 (Langfuse v4 OpenTelemetry ingestion migration; Section 9.39),
> model-aware cost/token accounting with Schema v30 (Section 9.40),
> the 2026-12-09 full-stack audit remediation with Schema v31 (Section 9.45),
> the 2026-12-24 session efficiency optimization passes 1 & 2 (Section 9.46), and
> the 2026-12-27 Account-First Entity Graph + Typed IcpSpec + Zero-Thinking Fact-Card Ingest with Schema v32 (Section 9.47).
> `tsc --noEmit` passes with 0 errors (verified 2026-12-27).
> `npm test` on 2026-12-28: **1,534 pass / 0 fail**, exit 0 across **213 suites**
> (218 top-level `.test.ts` files plus `test/queryIntelligence.eval.ts`; 223 files in `test/`).
> Line counts are physical lines (blank lines included).
> Re-measured 2026-11-26 against modified targets on `main` (Schema v30); see Sections 9.14, 9.35, 9.39, 9.40, 9.42, and 9.43.

---

## 1. What this is

Apex CRM is a single-user, local-first prospect-scouting CRM. A natural-language "prospect
brief" is compiled into a strict **Prospect Contract**, executed as a multi-lane retrieval
session (Tavily + Bright Data + LLM) through a 9-stage pipelined engine, judged against
cited evidence, enriched with company-website and LinkedIn-post intent signals,
checkpointed at stage boundaries for resumability, and persisted into a local SQLite
store. React 19 UI for review/pipeline/outreach; Express 5 backend; all outreach on
LinkedIn stays manual.

Primary reference docs:

- [`README.md`](../README.md) - product overview, architecture diagrams, API table
- [`CONTEXT.md`](../CONTEXT.md) - domain glossary
- [`docs/adr/0001`...`0023`](adr/) - twenty-three ADRs covering the engine, checkpointing, hardening,
  lean collection, deterministic pre-filtering, quality grounding, industry-agnostic dual concurrency,
  mining-feedback-driven bottleneck elimination, primary quad concurrency with micro-batching,
  dev-server HMR forced-reload containment, the Byesu primary (GPT-6.1)
  routing and concurrency policy (ADR-0014, superseded as primary by ADR-0016), engine bottleneck remediation (streaming judge seam,
  signature/market-slice caches, saturation response, queue-wait telemetry),
  post-overhaul remediation (8-slot extraction, judge coalescing, post-intent parallelism,
  retrieval streaming, DB lifecycle, delta hydration), the grounded engine-write invariant (ADR-0015),
  OmniRoute primary architecture with unconstrained Gemini 4 Hydrogen reasoning (ADR-0016),
  High-Concurrency Micro-Splitting, Intent Isolation, and Cooldown Resilience (ADR-0017),
  LLM Error Elimination, Nuance Preservation, and Dynamic Timeout Hardening (ADR-0018),
  Single-Candidate Timeout Headroom (210s) and Cross-Provider Judge Retry Escalation (ADR-0019),
  Bright Data MCP v4.6.0 Upgrade, FastMCP Schema Alignment, and Search Batch Parallelization (ADR-0020),
  Full-Stack Audit Remediation, Concurrency Safety, and Systemic Hardening (ADR-0021), and
  Langfuse v4 OpenTelemetry Ingestion Migration and Legacy Endpoint Sunset Remediation (ADR-0022),
  Bright Data MCP v4.10.0 Upgrade and Cash-Billing Containment (ADR-0023)

The audit trail has been retired from the tree. The 2026-09-12 and 2026-09-13 audits, their
2026-09-15 verification, and the 2026-09-15 bug report are all superseded: every finding is
either fixed (commits `4c385da`, `e3c851d`, `4ae2193`) and pinned by a regression test, or
carried forward in Section 9 below. Recover them from git history if the detail is ever needed.

## 2. Quick stats

| Metric                                                           | Value                                                                      |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Frontend (`src/`)                                                | 16,963 lines across 63 TypeScript files (`components/` alone: 36 files / 11,321 lines)                                   |
| Backend engine (`server/leadSearch/`)                            | 56 modules + 9 `stages/` + 6 `accountGraph/` (see Section 9.47)                                   |
| Server core (`server.ts`, `db.ts`, `routes/api.ts`, `services/`) | 18,493+ lines (db/llm/api/brightdata expanded for Schema v32)                                                             |
| REST routes                                                      | 46 (all under `/api`, also mounted at `/api/v1`; +4 Account Graph/ICP endpoints)                           |
| SQLite                                                           | 27 base tables + `leads_fts` (fts5) + `leads_fts_map`, schema **v32**, WAL                   |
| Test suite                                                       | 221 files: 216 top-level `.test.ts` + 1 `.eval.ts` (`queryIntelligence.eval.ts`) + 1 helper (`test/helpers/mockLlm.ts`) + 1 corpus module (`test/fixtures/prospectContractCorpus.ts`) + 2 `.json` replay fixtures; executes via `npm test` (`tsx`, verified 2026-12-27: **1,514 pass / 0 fail**, 213 suites) |
| Total first-party LOC                                            | ~105k+ TypeScript lines (370+ TypeScript files, incl. tests)                                    |
| Anchor                                                           | updated 2026-12-27 (Schema v32)                                    |

## 3. Tech stack

- **Frontend**: React 19 · Vite · Tailwind CSS 4 · Radix UI · Motion · Lucide ·
  `@tanstack/react-table` + `react-virtual` · TypeScript
- **Backend**: Express 5 · `node:sqlite` (schema-versioned, migrated in-transaction with
  pre-migration backups pruned to 3) · TypeScript, run by `node`
- **Retrieval/LLM**: Tavily (search + extract), Bright Data MCP v4.10 (credit-covered search/fetch/scraper tools;
  cash-billed dataset lane off by default),
  cross-round query retrieval cache, OpenAI-compatible LLM with OmniRoute primary (Gemini 4 Hydrogen ·
  8 runtime slots, unconstrained 65k output tokens), Byesu secondary fallback (GPT-6.1 ·
  8 runtime slots), Groq/OpenRouter failsafe tier, Langfuse telemetry
- **Discipline**: `tsc --noEmit` under `strict`, `noImplicitAny`, `noUnusedLocals`,
  `noUnusedParameters`; `prebuild` gates on typecheck; strict ASCII enforced by
  `test/encodingHygiene.test.ts`

## 4. Repository layout

```
server.ts                    Express app + static Vite serve (380 lines) · socketGuard.ts — extracted socket-error handling & SSE disconnect cleanup used by server.ts and server/routes/api.ts (105 lines)
server/db.ts                 SQLite layer: schema v30, migrations 1-30, 40+ readers/writers (5,953)
server/routes/api.ts         42 REST routes + multi-preset CSV export + binary outcome / cluster feedback (2,879)
server/services/             llm.ts (3,789, OmniRoute primary provider, Gemini 4 Hydrogen, Byesu
                             secondary fallback, providerRateLimitBackoffUntil 429 reset tracking, dynamic timeouts, completion cache, queue-wait telemetry) ·
                             brightdata.ts (3,526, incl. `brightDataGetPersonProfilesBatch`) · keyRotator.ts (389) · sessionStreamHub.ts (220, SSE) ·
                             linkedinEvidence.ts (304, owns canonicalLinkedInIdentity) · privateHosts.ts (162, SSRF) ·
                             outboundPrompt.ts (167) · langfuse.ts (393) · sleepUtils.ts (39, shared sleep)
server/leadSearch/           the discovery engine
  discoveryEngine.ts         session loop, round budget, checkpoints, resume, both streaming
                             seams (now unconditional) + finalizeExternalSession (3,508)
  leadDomain.ts              EngineLead domain type bridging pipeline state/checkpoints to the
                             `Lead` contract (56)
  liveRollingPool.ts         bounded live rolling-window pool for streaming judge execution across
                             enrichment (ADR-0012; sole judge pool after the `rollingPool` consolidation)
  planCache.ts               signature-keyed & market-slice query plan cache (ADR-0012)
  plannerRouting.ts          fast-tier route resolver for strategist/plan families (ADR-0012)
  agentBrainRunner.ts        Agent Brain path (committed `10c384b`, upgraded 2026-11-26/27):
                             contract-driven query generation (`buildAgentBrainSearchPlan`), incremental per-wave qualification, real-time SSE log wiring,
                             batch BrightData Pro (`brightDataGetPersonProfilesBatch`), geo/IC/vertical filtering, and ADR-0015 quote-grounded writes (1,434; see §9.22 / §9.43)
  domainBlocklists.ts        canonical social/search/directory/email-domain blocklists, single source
                             of truth shared by siteProbe, companyDomainLookup, companyIntent,
                             observations and db (152)
  prospectContract.ts        brief -> contract compilation + validation, clausal intent tail isolation, roleOfMatches prepositional disambiguation, known-metro registry (2,549)
  finalistJudge.ts           strict citation grounding, polarity-guarded fuzzy quotes, verdict reuse (1,588)
  scoring.ts                 normalizeToTenScale, Kalman fusion, MMR/Pareto, brief-gated authority weighting (811)
  queryUnderstanding.ts      complexity classifier (vague/standard/rich), resolveGeo (pronoun guard), salience compression
  querySignature.ts          role/org/topic/geo signatures for near-duplicate and exhausted-query detection (305)
  stallLadder.ts             bounded low-yield recovery levels, direct grid and directory query generation (322)
  companyDomainLookup.ts     Tavily-backed company-domain discovery with host exclusions and negative caching (186)
  titleResolution.ts         evidence-grounded title backfill from passing qualification requirements (136)
  candidateVerdicts.ts       persistent qualification and hard-fail verdict cache (Schema v30, evidence-anchor normalized)
  defaultRoles.ts            open-ended role and business function extractor for any industry
  geo.ts                     universal ISO 3166-1 country code resolution via Intl
  retrievalCache.ts          cross-round query-hash-keyed search retrieval cache (normalized query tokens)
  aliasMap.ts                symmetrical bidirectional role/geo/company/tool alias normalization for hot loops
  queryRewriter.ts           bounded complexity-aware zero-yield rewriter (Tier-1 immutable anchor protection)
  companyAttribution.ts      gated company-to-prospect LLM attribution + business-model contradiction gating (Schema v30)
  profileQuality.ts          deterministic social-proof parsing, ghost/company-page & company-scoped contradiction gates
  providerQueue.ts           bounded-concurrency provider task queue (runProviderQueue)
  searchSpec.ts · strategist.ts · adaptiveScheduler.ts (open-ended MAB clusters, outcome boost, hard-fail penalty) ·
  collectionCapacity.ts · constraintAblation.ts · evidenceSelection.ts (alias-aware, location provenance guard) ·
  intentSignals.ts (abbreviated units, 45d neutral undated age) · intentEnrichment.ts ·
  companyIntent.ts · linkedinPostIntent.ts (annotate-only) · siteProbe.ts (provenance-tagged, press-URL guard, subpath probe) ·
  signalStore.ts · telemetry.ts (831; model-aware cost rates, reasoning/cached tokens, search credits) · featureFlags.ts · freeTier.ts · discoveryRouting.ts · leadMapping.ts ·
  sessionHelpers.ts · observations.ts (company-hint sanitizer: slogans, ellipses,
                             marketing taglines) · profileEnrichment.ts · rejections.ts ·
  roundDiagnostics.ts · scoutScoring.ts · verification.ts ·
  evidence.ts · llmBudget.ts · pipelineTypes.ts · titleTriage.ts (alias-aware,
                             student/intern/trainee denial)
  stages/                    plan (resolveGeo, cluster MAB, cross-session companies, outcome rate,
                             near-duplicate/exhausted query suppression, stall recovery) ·
                             retrieve (retrieval cache + vagueness-aware depth + rewriter on both paths) ·
                             fuse (symmetrical alias-aware) ·
                             extract (Stage 2.5 gate + deterministic LinkedIn parse + domain handle rejection & website rescue) ·
                             verify (identity-anchor and decision-maker filtering before attribution) ·
                             enrich (company-domain lookup, title resolution, provenance-tagged site probe + annotate-only
                             post intent) · judge (strict grounding + polarity guard +
                             verdict reuse + primary admission gate with enterprise protection + 1-candidate micro-splits) · select ·
                             persist (CRM workflow preservation + derived session status)
src/                         App.tsx (tab shell + error boundaries) · context/ (LeadContext,
                             ToastContext, ThemeContext) · components/ (CRM dashboard, pipeline,
                             prospect table/drawer, outreach, trace terminal, overview/, prospects/,
                             shared controls, ExportModal) · lib/ (navigation, saved views, workflow, stats, theme) ·
                             utils/ (csvExport: 4 export presets + formula-injection guard, csvFieldMapping,
                             leadDedupe, leadScore)
                             Design tokens + light/dark theme live in index.css; public/ holds
                             theme-init.js (no-flash theme, CSP-safe), favicons, and the manifest
test/                        217 files: 212 top-level `.test.ts` + `queryIntelligence.eval.ts` + `test/helpers/mockLlm.ts` + `test/fixtures/prospectContractCorpus.ts` + 2 `.json` replay fixtures; 36,151 lines; runs via `npm test` (`tsx`, which now also runs `queryIntelligence.eval.ts`; last attested full run: 2026-11-04, 1,385 pass / 0 fail)
scripts/dev.ts               spawns Vite + Express (148 lines)
scripts/agent-brain.ts       CLI for the Agent Brain path (committed `10c384b`; `agent:mine` / `agent:verify`; §9.22 / §9.43) (197 lines)
```

## 5. The discovery pipeline

Order is defined by `StageName` in `server/leadSearch/pipelineTypes.ts`:

1. **plan** - CRM negative-domain exclusion, JSON-aware metro-saturation avoidance
   (`$.profile.location` / `$.profile.city`), cross-session `discovered_companies` seeding
   (`readDiscoveredCompanyNames(25)`), fast planner provider order (`primary` -> `openrouter`)
   with capped timeouts (20s/25s) to eliminate strategist stall cascades, token-dieted
   `historicalYield` (top 12), continuous cross-session query signature saturation detection
   ($S_{market} \ge 0.60$ from SQLite), adaptive single-metro preservation with vertical
   sub-niche specialization, `resolveGeo` with pronoun-collision and city-only geo guards,
   and `readOutcomeRate().rate` injection into `scheduleAdaptiveRetrievalTasks` (`planStage.ts`).
   Replenishment metros are suffixed with their own canonical country rather than the
   session's `targetCountry`, and `namesKnownMetro` stops the context requirement from appending
   a second country to a query that already names a city (`prospectContract.ts`, `discoveryEngine.ts`)
2. **retrieve** - two-wave parallel Tavily + Bright Data lanes, intent-aware lane alignment
   (keeping `local_market`, `company_type`, and `industry_vertical` in the `person` lane on
   person briefs to prevent open-web profile starvation), conditional supplemental fallback
   when Tavily yield is low, vagueness-aware `maxResults`/depth (`vague: 20`, `rich: precision-tuned`),
   bounded `queryRewriter` rescue dispatched across both credit-reservation and standard paths with
   `demotedRequirementId` threading and Tier-1 immutable anchor protection (`retrieveStage.ts`, `searchSpec.ts`, `queryRewriter.ts`)
3. **fuse** - corroboration fusion, dedupe, ablation tagging, symmetrical bidirectional
   alias-aware term scoring (`MD` <-> `managing director`, `US` <-> `United States`)
   (`fuseStage.ts`, `aliasMap.ts`)
4. **extract** - Stage 2.5 zero-LLM pre-filter gate + token-dieted LLM extraction, chunked;
   dual-channel extraction that routes non-person search results with organizational context
   directly into `signalStore.addCompanySignal(...)` instead of dropping them; deterministic
   LinkedIn parser splits pipe-delimited headlines and refuses company values that
   `looksLikeCompanyHint` flags as slogan, ellipsis, or marketing tagline (`extractStage.ts`, `observations.ts`)
5. **verify** - hard-requirement verification, borderline survival band, and **Multi-Tier
   Company Entity Resolution** (`verifyStage.ts`): resolves value-prop headlines (e.g. "Founder & CEO | Helping B2B firms...")
   via Tier 1 headline delimiters (`at`, `@`, `|`, `-`), Tier 2 domain stem, Tier 3 vanity handle
   brand tokens, and Tier 4 Independent Practice designation (`[FullName] (Independent Practice)`)
   with provisional entity tagging (`isProvisionalEntity: true`)
6. **enrich** - consolidated site probing on the shortlisted candidate pool ahead of finalist judging
   (tagging `_locationProvenance = 'company_site'`, rejecting non-matching press URLs via
   `urlHostSharesCompanyToken`, and firing `onTargetsReady` into the streaming judge seam)
   (`enrichStage.ts`, `siteProbe.ts`)
7. **judge** - pre-judge role triage (`MD`/`VP`/`CTO` expanded; clear ICs, students, interns,
   mayors, politicians, retired individuals, accountants, and customer support are discarded in 0ms;
   while nuanced roles like `founding member` and `practice lead` are protected), tri-partition by
   evidence, `EVIDENCE_GROUNDING_MODE=strict` quote enforcement with negation polarity guard,
   company-scoped `b2b_saas` contradiction checks, `hard_fail` precedence, contract-aware ranking,
   and primary admission gate (`evaluatePrimaryAdmission`). Post-judging saves a segregated
   checkpoint with strictly qualified leads in `acceptedLeads` and segregated audit records in
   `disqualifiedCandidates` (`judgeStage.ts`, `titleTriage.ts`, `discoveryEngine.ts`, `server/db.ts`)
8. **select** - Phase 4 company website intent + Phase 5 LinkedIn post intent probing on top
   qualified candidates (`ceil(targetLimit * 1.5)` pool) to activate all 4 Pareto dimensions,
   followed by Pareto skyline + MMR diversification (`selectStage.ts`)
9. **persist** - identity-keyed upserts preserving CRM-owned workflow fields (`stage`,
   `reviewStatus`, `nextAction`, `notes` protected unless `forceOverwrite: true`), FTS
   maintenance, exclude-list append, and session/log status (`success | partial_success | error`)
   derived from actual `persistenceStatus` (`persistStage.ts`, `db.ts`)

Cross-cutting invariants:

- **Primary Provider Architecture** (`llm.ts`, ADR-0016/0019): the Tier 1 primary is configured from
  `OPENAI_BASE`/`OPENAI_MODEL` (the shipped configuration is OmniRoute proxying `gemini-helium-medium` as of 2026-12-28; legacy `gemini-4-hydrogen-sonar` and Gemini 3.8 tags alias to it)
  with up to `OPENAI_CONCURRENT_SLOTS` slots (runtime 8, unconstrained 65k output tokens). Byesu
  (`gpt-6.1-sol`, `BYESU_CONCURRENT_SLOTS=8`) is the Tier 2 secondary fallback; Groq (950 output token
  cap) and OpenRouter/Mistral form the resilient failsafe tier, invoked only when both primary and
  secondary are out (fatal auth failure, exhausted quota 429/1300, or consecutive circuit-breaker trips).
  The fast-tier strategist resolves `["primary", "byesu", "openrouter", "groq"]` (`plannerRouting.ts`),
  and a timed-out judge retry escalates with `tierProviderOrder: ["byesu", "primary", "openrouter",
  "groq"]` (ADR-0019). Dynamic reasoning effort: `high` for finalist judging, `medium` for
  contract/strategist, `low` for extraction and attribution. Slot utilization is observable via
  `/api/llm-health` (`activeSlots`/`slotLimit`).
- **Streaming pipeline seams (ADR-0012/0013)**: `retrieveStage` fires `onQuerySettled` per query
  (early fuse+extract pool; `LEAD_STREAMING_EXTRACTION`, default on) and `enrichStage` fires
  `onTargetsReady` into a live rolling pool (`liveRollingPool.ts`) judged in coalesced
  micro-batches (`LEAD_PIPELINE_STREAMING_JUDGE`, default on; `LEAD_STREAMING_JUDGE_BATCH_TARGET=3`,
  `LEAD_STREAMING_JUDGE_FLUSH_MS=120`). Judge prompts exclude site-probe signals, so pre-probe
  verdicts match post-probe ones; a drain-time `survivedEnrichment` re-check guards late rejects.
- **Cache leverage layer (ADR-0012)**: `computeEvidenceHash` (evidence ids + normalized lengths,
  so re-scraped profiles reuse `candidate_verdicts` rows), `buildRetrievalSignatureKey`
  (market-slice keys alongside exact-query keys in `search_cache`), and the in-memory
  `planCache.ts` (LRU 64 entries, 6h TTL; gated to non-speculative, non-recovery, post-first,
  non-stall rounds).
- **CRM saturation response (ADR-0012)**: when duplicate-existing-lead rejections reach 50%+ of
  a round (and the brief is not metro-locked), the task boost rises to 2.0x, the saturated-metro
  threshold tightens 20 -> 10 CRM leads, a CRM-saturation directive enters the strategist prompt,
  and 1-3 account-lane flywheel queries (`buildAccountFlywheelItems`) target signal-store accounts.
- **Adaptive judge concurrency**: `min(8, max(FINALIST_JUDGE_CONCURRENCY, freePrimarySlots))`;
  calibrated in `.env` (2026-12-24) to `FINALIST_JUDGE_MICRO_BATCH_SIZE=3`,
  `LLM_JUDGE_REASONING_EFFORT=medium`, `LLM_JUDGE_MIN_OUTPUT_FLOOR=10000` (code defaults remain
  `high` / `20,000` when unset).
- **Stage-boundary checkpoints** (`mining_sessions.checkpoint_json`, 512KB guard) power
  1-click resume; resume rebuilds `seenCandidateKeys` and _replaces_ checkpoint counters.
- **Per-provider circuit breaker** with cooldown ladders, key rotation, and health probes.
- `ExecuteDiscoveryOptions` supports `parentSessionId`/`deltaBrief` follow-ups
  and `interactive=false` headless expander fallback. The MAB pools priors by
  24 quantized brief centroids while preserving all `contract_guard` tasks above the
  `maxTasks+2` cap so hard-requirement coverage is never pruned.

## 6. Configuration surface

134 keys in `.env` (144 in `.env.example`). Notable:

- `EVIDENCE_GROUNDING_MODE` (`.env.example` = `"strict"`) - enforces verbatim, alias, or
  polarity-guarded fuzzy quote citations on every `pass` verdict (`"legacy"`/`"permissive"`
  restores pre-G1 behavior).
- `LEAD_SEARCH_MAX_ROUNDS` (`.env` = `"6"`) - authoritative round budget; the in-loop
  extension ceiling now defers to it when set (was hard-coded 10, which is how a run
  configured for 6 reached 10).
- **Runtime concurrency & batching** (`.env`, updated 2026-12-24): `OPENAI_CONCURRENT_SLOTS="8"`,
  `BYESU_CONCURRENT_SLOTS="8"`, `LEAD_EXTRACTION_CONCURRENCY="8"`, `FINALIST_JUDGE_CONCURRENCY="8"`,
  `FINALIST_JUDGE_MICRO_BATCH_SIZE="3"`, `LEAD_EXTRACTION_MAX_BLOCKS_PER_CHUNK="3"`,
  `LEAD_EXTRACTION_COALESCE_TARGET="6"`, `LEAD_EXTRACTION_COALESCE_MS="600"`,
  `COMPANY_ATTRIBUTION_BATCH_SIZE="6"`, `LLM_JUDGE_REASONING_EFFORT="medium"`,
  `LLM_JUDGE_MIN_OUTPUT_FLOOR="10000"`, `ENRICH_SHORTFALL_LEADS="false"`.
  Code fallbacks preserve safe defaults when unset (`judge` effort `high`, floor `20,000`).
- **ADR-0012/0013 streaming seams (graduated 2026-10-17)**: the on/off gates
  `LEAD_STREAMING_EXTRACTION` and `LEAD_PIPELINE_STREAMING_JUDGE` were hard-deleted; streaming
  is now unconditional. Remaining tunables: `LEAD_STREAMING_JUDGE_BATCH_TARGET` (default 3),
  `LEAD_STREAMING_JUDGE_FLUSH_MS` (default 120).
- `LEAD_RETRIEVAL_CACHE_TTL_DAYS` (default 3; 0 disables, max 30) - market-slice + exact-query
  retrieval reuse.
- `LLM_MAX_RETRIES=0` is now honoured; a 429 falls through immediately with a 5s cooldown.
- `BRIGHTDATA_SCRAPE_BATCH_MAX_URLS` clamped 1-5 (default 5) satisfying @brightdata/mcp schema.
- `LEAD_SEARCH_TIMEOUT_MS="1800000"` enables a 30-minute safety timeout (0 disables).
- `APEX_LLM_BRAIN="agent"` (committed `10c384b`, 9.22) reroutes `POST /find-leads` to the Agent Brain path.
- `server/configValidation.ts` emits non-fatal boot warnings for misconfigurations.

`featureFlags.ts` exposes env-overridable flags (Option B 2026-12-30 retired `ACCOUNT_FIRST_ENGINE_ENABLED`,
`ACCOUNT_HYBRID_FALLBACK_ENABLED`, `ACCOUNT_FIRST_ENGINE_MODE`, and `ACCOUNT_GRAPH_SHADOW_ENABLED`;
`LEAD_ADAPTIVE_REWARD_V2` and `LEAD_MARGINAL_YIELD_STOP_ENABLED` default-off in code and enabled `"true"`
in `.env` as of 2026-12-24). Earlier graduated flags -
now joined by the two streaming seams (2026-10-17) - live on as unconditional architectural
invariants.

## 7. Test suite

Unit/integration suites in `test/`, 1 eval file (`queryIntelligence.eval.ts`), `test/helpers/mockLlm.ts`, `test/fixtures/prospectContractCorpus.ts`, and 2 `.json` replay fixtures (`npm test` runs the `.test.ts` files and the eval file). Under Option B (2026-12-30), `accountFirstEngine.test.ts` (and standalone `factCardExtractor` tests) are removed while `accountGraphSchema`, `icpSpecEvaluator`, and `hybridEngine` (sync/seed/query tests) remain. Historical baseline (2026-12-27, Schema v32 Hybrid Cascade):
**1,520 pass / 0 fail**, exit 0 across **213 suites**. Earlier baselines (`1,514/0`, `1,385/0` on 2026-11-04, `1,287/0`, `1,370/0`, `1,381/0`, and `1,064/13` at `b60a6dc`) predate Hybrid Cascade. Composition:

- **Query & intelligence eval**: `queryIntelligence.eval` (13 tests over 30 gold briefs,
  pronoun-collision guard G21, plural-persona extraction G22, city-only geo anchoring G24,
  and qualified-yield baseline)
- **Engine behaviour**: `deepAuditRegression` (25), `prospectQuality` (31), `contractShape`
  (34), `constraintAblation` (16), `scoutPipeline` (12), `progressiveQualification` (12),
  `attributionSpotCheck` (3), `fuzzyQuoteGrounding`, `profileQuality`, `siteProbe`, `adaptiveScheduler`
- **Engine remediation (ADR-0012/0013)**: `engineBottleneckRemediation` (streaming judge seam,
  caches, saturation response), `engineRemediationWiring` + `engineRemediationWiring2`
  (retrieval streaming, coalesced judge submissions, delta hydration), `schemaV27QueueWait`
  (queue-wait telemetry column), `liveRollingPool`, `planCache`
- **Provider/resilience**: `brightDataUpgrade` (53), `llmFallback` (29), `byesuConcurrency`,
  `byesuProvider`, `llmRoutingPolicy`, `llmRoutingTier`, `keyRotator`,
  `tavilyRotation`, `kalmanStability`, `serverResilience`, `sessionStreamHubPruning`
- **Persistence**: `leadPersistence` (incl. G15 CRM workflow preservation), `leadDedupe`,
  `leadIdentityMigration`, `sessionPersistenceAndResume`, `concurrencyShieldAndBulkDelete`,
  `crmNegativeExclusions` (incl. G13 JSON metro saturation)
- **Judge parallelism**: `judgeRollingQueue` (micro-batch fan-out with admission-gate ordering;
  the non-live `rollingPool` was deleted in the 2026-10-17 pool consolidation, historical record
  in `9.13`), `compactJudgeGrounding`, and `criticalPathTelemetry` (wall-clock attribution added
  in `1743313`)
- **Hardening overlay suites (2026-10-16/17, `9.25`)**: `identityCanonicalization` (canonical
  `linkedin:*` wire format), `judgePromptPurity` (site-probe signals never reach the judge
  prompt), `groundedWriteInvariant` (ADR-0015 demotion gate), `promptVersionTelemetry`
  (semver stamps in stage logs), `replayGate` (fixture-driven golden replay over isolated SQLite)
- **Contracts**: `uiContracts`, `themeContrast` (WCAG AA token pairs + no raw palette classes), `encodingHygiene`, `contractShape`
- **UI logic**: `prospectViews`, `overviewStats`, `leadHash`, `linkProspectNames`, `senderProfile`
- Curated subsets are wired as named `npm run test:*` scripts (incl. `npm run test:eval`).

## 8. Assessment - what is strong

- **Verification discipline is real.** Every recent fix is pinned by a named regression
  test, and `deepAuditRegression.test.ts` was explicitly checked for non-vacuousness
  (reverting finding 1 makes exactly the 2 ranking assertions fail).
- **The audit loop closed correctly.** The 2026-09-15 verification classified 23 findings as
  18 fixed / 3 partial / 2 not fixed; the two "not fixed" items were then picked up by the
  2026-09-15 bug pass (findings 3 and 4) and fixed in `e3c851d`.
- **The SSRF surface is now correct.** `siteProbe.ts` follows redirects manually with
  per-hop re-validation, and `privateHosts.ts` canonicalises decimal/hex/octal/shortened
  IPv4 forms and blocks `224.0.0.0/4`, `240.0.0.0/4`, `192.0.0.0/24`.
- **Score normalization is centralized.** `normalizeToTenScale` (`scoring.ts:43`) is the
  single implementation of the exclusive `< 1.0` rule, with the rationale documented at
  the definition so the two halves of the engine cannot drift apart again.
- **Bounded everywhere.** session logs (1,500 lines), trace events (2MB), checkpoints
  (512KB), backups (3 newest), trace terminal buffers.

## 9. Assessment - open issues

Ordered by leverage, not severity.

### 9.1 Documentation drift - RESOLVED (2026-09-16)

`CONTEXT.md:50` now states the derived caps (3 rounds up to target 30, 4 up to 50, 6 above),
the `MAX_COLLECTION_ROUNDS = 24` ceiling, and the `LEAD_SEARCH_MAX_ROUNDS` override, instead
of the incorrect "2-4 rounds". The README badge now reads `681_Tests_Passing`, matching the
measured suite. Generating the badge from the test run remains an option but it is no longer
wrong. *(2026-09-25 note: the badge has since been simplified to `Lead_Engine-Passing`;
current counts live in Section 2.)*

*(2026-10-05 note: the README badge has been simplified to `Lead_Engine-Passing-10B981`
so it does not drift; this index and Section 2 carry the authoritative counts.)*

### 9.2 `executeJudgeStage` dead code - RESOLVED (2026-09-16)

Confirmed dead before removal: no production caller, and no stage registry or dynamic
dispatch resolved to it. `discoveryEngine.ts` called `evaluateIncrementalJudgeBatches`
only (lines 1754, 2064). The function spanned lines 115-795 - ~680 lines, 56% of the file.

Three findings changed the remedy from the original "delete it and migrate its two test
callers":

1. **Two of the four dependent tests asserted on write-only state.** `stats.rerank.poolSize`
   and `stats.rerank.judge` were written only by the dead function and read by nothing in
   `server/` or `src/`, so there was nothing meaningful to migrate them to.
2. **`candidatePoolCap` and `judgeOutcomeTotals` were dead-only, not duplicated.** The live
   path bounds its pool upstream via `collectionCapacity.candidateCeiling` and
   `postTriage.needsJudge`. Anyone wanting these in production must build them in the live
   path, not migrate a test.
3. **The safety net had drifted, and the LIVE copy was the untested one.** The live safety
   net (`discoveryEngine.ts:2086`) is marked deprecated and had different semantics, adding
   dedupe against already-qualified leads plus `_autoFailed`, contradiction and
   `disqualified` checks. Its three shared checks lived in the exported
   `isEligibleForSafetyNet`, which the live filter was duplicating inline.

What was done:

- The live safety-net promotion loop was extracted into an exported, tested
  `promoteSafetyNetCandidates` (`judgeStage.ts`), and the live eligibility filter now calls
  `isEligibleForSafetyNet` instead of duplicating it. Both changes are behaviour-preserving.
- `executeJudgeStage` plus `JudgeStageInput` / `JudgeStageOutput` were deleted.
  `judgeStage.ts` went from 1,303 to 608 lines. Eight now-unused imports were dropped:
  `finalistCandidateFromLead`, `partitionCandidatesByStrictEvidence`, `runProviderQueue`,
  `buildFallbackEvidence`, `findEvidenceForLead`, `SessionEvidenceMeta`, `EvidenceMeta`,
  `normalizeDedupeValue`.
- `discoveryEngine.ts` shed four now-unused imports: `rankLeadForFinalSelection`,
  `isEligibleForSafetyNet`, and the `effectiveScore` / `sharedEffectiveScore` alias.
- The four dead-path tests were removed. Coverage was **replaced, not lost**: eleven
  assertions now cover `isEligibleForSafetyNet` and `promoteSafetyNetCandidates` directly,
  where previously the only tests exercised a copy that production never ran.

**Note for future readers:** `candidatePoolCap` and `judgeOutcomeTotals` no longer exist
anywhere in the codebase. If pool capping or judge-outcome telemetry is wanted in
production, it must be built in the live path - the deleted tests were the only record of
the intent.

### 9.3 Residual `<= 1.0` score inversion - RESOLVED (2026-09-16)

The bug report fixed five of six sites and added `normalizeToTenScale`; the sixth was in the
frontend. `src/context/LeadContext.tsx` no longer contains an executable `<= 1.0` comparison.
Both call sites - `handleLeadAdded` and the bulk-import path - now use a shared
`normalizeServerScore` (`src/utils/leadScore.ts`) that mirrors `normalizeToTenScale` in
`server/leadSearch/scoring.ts`, so the client and server halves of the rule cannot drift
apart again. It returns `undefined` for absent input so each caller keeps its own fallback
(`scoreLeadDeterministically` vs `0`) rather than adopting a default inside the helper.

Pinned by `test/verifiedBugfixes.test.ts` ("Client-side score normalization"), which covers
the unit rule, the full composite math (`compositeFrom(1) === 10`, not `100`), and a source
guard that fails if an executable `<= 1.0` comparison is reintroduced in `LeadContext.tsx`.
Non-vacuousness was verified by reintroducing the original expression at the call site and
confirming the guard fails.

### 9.4 No LLM completion cache - RESOLVED (2026-09-25)

`server/services/llm.ts` now consults a durable completion cache before dispatching:
`getLlmCacheEntry(promptHash)` (llm.ts:2192) short-circuits repeat completions, and
fresh responses are persisted via `upsertLlmCacheEntry` (llm.ts:2240, :2307). The cache
is backed by the `llm_completion_cache` table (`prompt_hash` PK, provider/model/response/
usage payload, `expires_at` TTL with `purgeLlmCacheExpired` sweeps). Pinned by
`test/llmCompletionCache.test.ts`. This was the highest-leverage performance item
(79% of session wall clock in LLM latency); whether it moved the needle still requires
the re-measurement in Section 10.6.

### 9.5 Uncommitted work - RESOLVED (2026-09-16)

The working tree is clean. The engine fixes, the `deepAuditRegression` suite and the
documentation are committed (`e3c851d`, `4ae2193`), so nothing is at risk from a stash or
an accidental reset.

### 9.6 Flag surface that no longer means anything - RESOLVED (2026-09-17)

Six deprecated architecture flags in `server/leadSearch/featureFlags.ts` (`taxonomy`, `distributedQuery`, `semanticGrouping`, `enhancedDiagnostics`, `transientNegativeCache`, `proactiveTokenRegulator`) have been graduated into permanent architectural invariants that return `true` unconditionally, eliminating the risk of operators unintentionally degrading engine correctness via env vars.

### 9.7 Test isolation hazard - RESOLVED (2026-09-17)

Wholesale `delete process.env[key]` wipe loops in `test/llmUntrustedMessage.test.ts`, `test/llmFallback.test.ts`, `test/tavilyRotation.test.ts`, and `test/brightDataUpgrade.test.ts` have been replaced with scoped `MANAGED_KEYS` snapshots. This eliminates cross-suite test pollution during parallel `node:test` execution.

### 9.8 Carried-forward audit leftovers - RESOLVED (2026-09-17)

- `server/db.ts:recordQueryPerformance`: Protected `runs` decay behind `runs = CASE WHEN excluded.runs > 0 THEN CAST(ROUND(query_performance.runs * 0.95 + excluded.runs) AS INTEGER) ELSE query_performance.runs END`, preventing single-lead CRM reviews (`runs: 0`) from degrading historical query run counts.
- `server/leadSearch/prospectContract.ts`: Dropped ungrounded hard requirements are now recorded in `contract.droppedUngroundedRequirements`, surfaced in compilation log diagnostics, and emitted as structured trace telemetry events (`contract_dropped_ungrounded`) in `discoveryEngine.ts`.
- `server/leadSearch/stages/selectStage.ts`: All conversion funnel counts (`rawCandidates`, `uniqueCandidates`, `extractedCandidates`, `acceptedCandidates`, `duplicateCandidates`, `searchLatencyMs`, `providerUnits`) are now written to `recordQueryPerformance`.
- `server/leadSearch/stages/planStage.ts`: `requirementFailDigest` is now populated in `historicalYield`, restoring the frequent failure prompt guidance.

### 9.9 `LLM_MAX_RETRIES` is overridden on the 429 path - RESOLVED (2026-09-17)

`server/services/llm.ts` now strictly honors configured `LLM_MAX_RETRIES` on 429 and 5xx responses:
```ts
const statusMaxRetries = maxRetries;
```
When `LLM_MAX_RETRIES=0` (or `1`), the engine cascades immediately after the configured retry count rather than forcing a 2-retry minimum. Furthermore, the request timeout timer is armed only once queued HTTP execution begins, preventing queue wait starvation.

### 9.10 Intelligence Gap Remediation (G1-G24) - RESOLVED (2026-09-23, `5a052c4`)

All 24 findings from the 2026-09-22 intelligence gap audit have been resolved across 34 files and verified across 860 unit/integration tests + 13 eval tests:

- **Evidence Integrity & Grounding (G1, G2, G3, G4, G9)**: Added `EVIDENCE_GROUNDING_MODE=strict` (default), polarity-guarded fuzzy quote verification (`0.7 * window + 0.3 * setOverlap`), `hard_fail` precedence over `fabricatedPass`, `_locationProvenance = 'company_site'` exclusion from `person_location` auto-pass, `urlHostSharesCompanyToken` press-URL rejection, and symmetrical bidirectional alias matching (`aliasIncludes`).
- **Retrieval Determinism & Planning (G5, G6, G7, G8, G10, G13, G16, G21, G22, G24)**: Added top-level `discoveryFamily`/`discoveryLane` persistence, cluster-keyed `historicalYield` (`domain_cluster|family|lane|provider`), `contract_guard` retention above `maxTasks+2`, seeded PRNG (`seedAdaptiveRandom`), non-reservation `queryRewriter` dispatch with `demotedRequirementId` and Tier-1 anchor protection, company-scoped `b2b_saas` contradiction checks, SQLite JSON `$.profile.location` saturation counting, derived persistence status (`success | partial_success | error`), 2-char pronoun-collision geo guards, plural-persona role matching, and city-only geo anchoring without vertical-equals-location collisions.
- **Intent, Learning & Persistence (G11, G12, G14, G15, G17, G20)**: Added `UNKNOWN_AGE_DAYS = 45` neutral undated freshness and abbreviated recency units (`2d`, `1w`, `3mo`, `1y`, `2h`), annotate-only post-intent enrichment, cross-session `discovered_companies` seeding into `planStage`, CRM workflow field preservation (`stage`, `reviewStatus`, `nextAction`, `notes` protected unless `forceOverwrite: true`), schema v23 `lead_outcomes` binary feedback (`REPLIED`, `KEEP`, `CONVERTED` vs `REJECT`, `LOST`) wired into `scoreAdaptiveArm` alongside `hard_failed_candidates` penalties, and the `npm run test:eval` golden-brief harness.

### 9.11 Industry-Agnostic Engine, Schema v24-v26, and Dual-Provider Concurrency - RESOLVED (2026-10-02, `129173a`)

Resolved across 50 files and verified across 976 unit & integration tests (176 suites) + 13 eval tests:

- **Industry-Agnostic Generalization**:
  - Removed agency and SaaS-specific prompt and pipeline hardcoding. Added `openIndustryClusters` in `adaptiveScheduler.ts` allowing arbitrary brief domains to form isolated MAB bandit learning scopes.
  - Added dynamic role title and business function extraction (`defaultRoles.ts`, `prospectContract.ts`) with strictly bounded term-synonym expansion.
  - Added universal ISO 3166-1 alpha-2 geographic resolution (`geo.ts`) via native ECMAScript `Intl.DisplayNames`, recognizing all 249 ISO countries without synthetic US anchor invention.
  - Scoped decision-maker authority weighting in `scoring.ts` to trigger only when the user's brief explicitly requests authority or executive leadership.
- **SQLite Schema v24-v26 Migrations**:
  - **Schema v24**: Added `lead_outcomes.scope_key` column and index for domain-cluster-scoped disposition attribution.
  - **Schema v25 & v26**: Added `candidate_verdicts` table (`identity_key`, `requirement_hash`, `evidence_hash`, `qualification_json`, `verdict`, `reason`, `failed_requirement_id`), enabling 0ms evaluation reuse across rounds when candidate evidence is unchanged.
  - Added persistent company taxonomy (`company_profiles`) and per-brief company attribution verdicts (`company_attribution_verdicts`).
  - Added cross-round query retrieval cache (`retrievalCache.ts` backed by `search_cache`).
- **Provider-Affinity Dual Concurrency & Atria Reasoning Headroom**:
  - Configured independent per-provider concurrency slots (`ATRIA_CONCURRENT_SLOTS=1`, `BYESU_CONCURRENT_SLOTS=1`).
  - In `withProviderFallback` (`server/services/llm.ts`), dispatches to Atria as the prioritized primary model when idle, and immediately overflows to Byesu concurrently when Atria is in-flight, achieving safe parallel dual-model concurrency without triggering 429 rate limits or 524 gateway timeouts.
  - Elevated `ATRIA_MAX_TIMEOUT_MS` to `600_000ms` (10 minutes) with a `120_000ms` floor and token-scaling coefficients (`computeAtriaDynamicTimeoutMs`), preventing reasoning aborts on deep chain-of-thought models.

### 9.12 Primary admission gate, triage/tagline hygiene, and contradictory-geo guard - LANDED (2026-10-05, `35f29bd`, `767f65e`)

Two commits landed after the previous index generation; all four fixes are pinned by
`test/primaryAdmission.test.ts` (new) and `test/titleTriage.test.ts` (extended), and the
whole suite passes 1047 tests:

- **Primary admission gate** (`evaluatePrimaryAdmission`, `judgeStage.ts`): the judge maps
  an `unknown` on a context requirement to `qualified_partial` (15% discount), which is
  right for incidental context but wrong for the requirement that *defines* the brief. A
  hard `company_type` requirement must now be positively proven before a judged lead counts
  toward the target (`any_of` groups need one passing member), and a fresh company
  attribution that is neither `verified_fit` nor `matches_brief` overrides a judge `pass`.
  Stored-profile attributions are exempt (their `adjacent/unverified` values are
  placeholders), ablated requirements are exempt, and cached verdict reuse runs the same
  gate so a cached `pass` cannot smuggle a lead past it. Withheld leads score `-1`.
- **Student/intern founder denial** (`titleTriage.ts`): `STUDENT_INTERN_ROLE_REGEX`
  demotes student, intern, trainee, and apprentice titles to IC with confidence 1 -
  before executive alias expansion, so "Founder & Student" is never triaged as a
  decision-maker. Lookbehind guards `former`/`ex-`.
- **SERP company-tagline sanitization** (`extractStage.ts`, `observations.ts`): the
  deterministic LinkedIn parser splits `Name | Title | Company` headlines, validates the
  company token through `looksLikeCompanyHint`, falls back to the `at`/`@` clause, and
  otherwise returns `null` so the LLM path takes over. `looksLikeCompanyHint` now rejects
  truncated `...`/`?` values, a wider set of marketing-verb openers (`helping`,
  `empowering`, `transforming`, `automating`, -), and `grow your` / `scale your` /
  `help businesses` phrasings.
- **Contradictory query geos** (`prospectContract.ts`, `discoveryEngine.ts`):
  `ALL_KNOWN_METROS` / `namesKnownMetro` gate the context-requirement suffix so a query
  already naming a city is not rewritten into `"Dallas Canada"`, and metro replenishment
  now suffixes each metro with its *own* canonical country instead of the session
  `targetCountry`, decoupling multi-country briefs.

### 9.13 LLM queue, dead-code, and flag-surface cleanup (A1-A9, B1-B8, C) - LANDED (2026-10-05, `5a7b566`-`b60a6dc`)

Eight commits that shrink the LLM/lead-search surface without changing behaviour, all
measured here at `b60a6dc`:

- **A1/A2 (`000f6d3`)** - the legacy single-mutex queue in `llm.ts` is gone; provider
  affinity is now expressed solely by the independent Atria/Byesu slots. The former bounded-concurrency
  test suite was deleted with it, so the suite dropped from 165 to 164 `.test.ts` files.
- **A3/B8 (`fe0c021`)** - Token Harbor leftovers and `ProviderTrafficController` removed
  from `llm.ts`, `keyRotator.ts`, and `companyIntent.ts`; `llm.ts` shrank 3,427 - 3,261.
- **A4 (`4a4f6c5`)** - the six graduated `() => true` flags were deleted outright rather
  than left as no-ops; `featureFlags.ts` now exposes exactly 10 env-overridable flags.
- **A6 (`4553486`)** - write-only `stats.rerank.*` fields dropped from
  `discoveryEngine.ts` / `selectStage.ts`, closing the loose end 9.2 flagged when
  `executeJudgeStage` was removed.
- **A7-A9 (`5a7b566`)** - dead exports removed and module-local symbols scoped across
  `discoveryRouting`, `finalistJudge`, `rejections`, `scoring`, `searchSpec`,
  `titleTriage`, `brightdata`, `linkedinEvidence`, `llm`.
- **Judge parallelism (`1743313`)** - the former non-live rolling pool module ran judge micro-batches in a
  bounded rolling window (a finished item frees its slot instead of holding a
  `Promise.all` wave), with `telemetry.ts` gaining critical-path wall-clock attribution.
  Four suites originally pinned it: the deleted non-live pool suite, `judgeRollingQueue`, `compactJudgeGrounding`,
  `criticalPathTelemetry`.
- **B1-B7 (`c22ea8e`)** - `CONTEXT.md`, `README.md`, and this index re-synchronized;
  the README test badge lost its hardcoded count.
- **C (`b60a6dc`)** - `.env.example` re-synced with active runtime keys.

### 9.14 Source guard is CRLF-sensitive - FIXED (2026-11-25; originally reproduced at `b60a6dc`, 2026-10-05)

`test/verifiedBugfixes.test.ts:223` ("keeps no executable `<= 1.0` score comparison in the
client") originally stripped comments after splitting on `'\n'`, which left trailing `\r`
on Windows CRLF checkouts and prevented `/\/\/.*$/` from matching `// ... <= 1.0` prose.
Updated `test/verifiedBugfixes.test.ts` on 2026-11-25 to split with `/\r?\n/`, making all 8
tests in `verifiedBugfixes.test.ts` pass on CRLF checkouts (`LeadContext.tsx`).

### 9.15 Market-depth and yield optimization - LANDED (`dc5ce3d`, `a237c91`, 2026-10-06)

The two commits after `b60a6dc` add a broader recovery and prospect-quality path, plus a
substantial CRM interface refresh:

- **Market-depth planning (`dc5ce3d`)**: added `querySignature.ts` for role/org/topic/geo
  similarity and exhausted-query suppression, plus `stallLadder.ts` for deterministic
  grid and directory recovery as rounds stall. The planner tracks novelty across rounds;
  depleted signatures are filtered and recovery slots can be backfilled with fresh query
  families. `companyDomainLookup.ts` adds bounded, host-filtered company-domain discovery.
- **Grounded titles (`dc5ce3d`)**: `titleResolution.ts` backfills a missing lead title only
  from a passing role qualification and attributable evidence; `leadMapping.ts` applies
  the same resolver as a persistence backstop.
- **Yield and qualification (`a237c91`)**: replenishment queries use broader natural
  vocabulary, deterministic LinkedIn headline parsing can recover company names from
  `@`, `at`, and pipe-delimited fields, and identity-anchor / non-decision-maker checks
  reject weak candidates before attribution work. Round extension uses a configured
  ceiling when no explicit override is set. `test/yieldOptimization.test.ts` and added
  `titleTriage.test.ts` cases cover these changes.
- **CRM UI (`dc5ce3d`)**: the app was reorganized around dedicated prospect filtering and
  saved views, a standalone lead drawer, overview charts, theme controls, and shared UI
  primitives. PWA icons/manifest and CSP-safe theme initialization were added.
- **Current verification**: `npm run typecheck` (`tsc --noEmit`) passes with 0 errors after pruning the unused import in `yieldOptimization.test.ts`. The targeted yield optimization test suite (`test/yieldOptimization.test.ts` + `test/titleTriage.test.ts`) is 100% green (45/45 assertions passed).

### 9.16 Terminal Telemetry and Duration Formatting - LANDED (2026-10-08)

Refined time formatting and live telemetry display across both web terminal UI and backend logs:

- **Hours-aware Session Duration (`TraceTerminal.tsx`)**: `formatDuration` handles hours when session duration $\ge 1\text{ hour}$ (`${hours}h ${minutes}m ${seconds}s`), avoiding large unsegmented minute numbers (e.g., `1h 25m 0s` instead of `85m 0s`) while preserving active ticking seconds.
- **LLM Call Telemetry in Seconds (`TraceTerminal.tsx`, `terminalLog.ts`, engine stages)**: Added `formatLatencySeconds` to format raw millisecond latencies into clean seconds representations (e.g., `117.1s`, `45.0s`, `2.5s`). Updated terminal log parser (`LLM_200_STRUCTURED_RE`) to accept both `ms` and `s` tokens, and converted backend LLM 200 OK log emission to seconds across `discoveryEngine.ts`, `planStage.ts`, `extractStage.ts`, `judgeStage.ts`, `linkedinPostIntent.ts`, and `llm.ts`.
- **Test Coverage**: Added test cases in `test/uiContracts.test.ts` (18/18 passing) and `test/terminalLog.test.ts` (8/8 passing).

### 9.17 Lead Intelligence, Drawer Editing, Dedupe Merging & State Retention - LANDED (2026-10-08)

Resolved critical data-loss vectors, UI mismatches, and surfaced dormant LLM intelligence across the CRM layer:

- **Pipeline Stage Preservation on CSV Re-Import (`csvFieldMapping.ts`, `LeadTable.tsx`)**: Added `stage` alias mappings (`CSV_FIELD_ALIASES.stage`: `['pipeline stage', 'pipelinestage', 'stage', 'status', 'pipeline']`). Re-imported CSV records now map their incoming stage against `PIPELINE_STAGES` instead of being silently reset to `'SCRAPED'`.
- **Contact Profile Direct Editing (`LeadDrawer.tsx`, `LeadContext.tsx`)**: Added an inline contact editing mode in the Lead Drawer for Full Name, Current Title, Current Company, Corporate Email, Phone, and LinkedIn Profile URL. Emits `PATCH /api/leads/:id` with optimistic updates, saving indicators, and rollback on error.
- **Activity Audit Timeline (`LeadDrawer.tsx`, `types.ts`)**: Added a 5th tab ("Activities") to the Lead Drawer querying `GET /api/leads/:id/activities` to display a chronological audit timeline of creation, discovery additions, stage shifts, note edits, deduplication merges, and outreach generation with relative timestamps.
- **Surfaced Dormant LLM Intelligence (`LeadDrawer.tsx`)**: Surfaced previously unrendered enrichment data in candidate profiles: tech stack hints (`techStackHints` badges), observed pain indicators (`painIndicators` list), seniority level badges, and company size chips.
- **Non-Destructive Server-Side Duplicate Merging (`LeadTable.tsx`)**: Replaced destructive duplicate hard-deletion with server-side consolidation (`handleServerMergeLead`), which combines winner and duplicate records into a single canonical entry, merging tags, notes, activity history, and preserving canonical identities.
- **Outreach Studio State Retention (`App.tsx`, `OutreachStudio.tsx`)**: Added `outreach` to `mountedJobTabs` in `App.tsx` and styled with `hidden={activeTab !== 'outreach'}` so in-flight LLM streaming, user drafts, and custom prompts survive tab switches without being unmounted. Standardized prospect selection with accessible Radix UI `<Select />`, added direct LinkedIn external navigation, and 1-click stage progression ("Move to Sequence Active").
- **UI Layout Rhythm & Design Consistency (`App.tsx`, `PageHeader.tsx`)**: Standardized `<PageHeader />` layout rhythm across the Prospects view to match the rest of the application, and replaced raw HTML `<select>` elements with Radix UI dropdown primitives.
- **Test Coverage**: Added regression tests in `test/csvFieldMapping.test.ts`, verified `test/uiContracts.test.ts` (18/18 passing), `test/leadDedupe.test.ts` (24/24 passing), `test/encodingHygiene.test.ts`, and full typecheck (`npm run typecheck`, 0 errors).

### 9.18 Dev-Server HMR Forced-Reload Containment (ADR-0010) - LANDED (2026-10-09)

Eliminated unprompted full-page browser reloads during active discovery sessions in development:

- **HMR Kill Switch (`server.ts`)**: Gated both `ws` and `hmr` configurations on `DISABLE_HMR` (`ws: hmrDisabled - false : { server }, hmr: hmrDisabled - false : { server }`), fixing the issue where inline server configs overrode `vite.config.ts`.
- **Hardened Watcher Ignores (`vite.config.ts`)**: Expanded `server.watch.ignored` to cover runtime files (`**/*.sqlite*`, `**/*.log`, `**/*.tmp`, `**/*.bak`, `**/scratch/**`), preventing non-module files from triggering Vite's unconditional `full-reload` broadcast.
- **WebSocket Upgrade Instrumentation (`server.ts`)**: Added logging for HMR websocket connection upgrades and close events on the shared HTTP listener for full observability.
- **Lossless Recovery and Rehydration (`App.tsx`, `ScrapeWorkspace.tsx`)**: `ScrapeWorkspace` records running session IDs to `sessionStorage` (`apex-active-mining-session-id`), and `App.tsx` force-mounts the `workspace` tab across reloads (with persisted `apex-mounted-job-tabs`), automatically re-attaching the live SSE trace to ongoing sessions.
- **Strict Regression Suite (`test/hmrReloadGuard.test.ts`)**: Added comprehensive tests verifying HMR gating, watcher ignores, session rehydration, pre-bundled dependencies, and 0 runtime-discovered dependencies. Entire test suite passing cleanly (1,244/1,244 tests).

### 9.19 ADR-0011 Atria-Primary / Byesu Second-Priority Chain - LANDED (`d15a19a`, 2026-10-09)

The provider model moved from "dual affinity, one slot each" to an ordered chain:

- Atria serves every default-tier stage up to `ATRIA_CONCURRENT_SLOTS` (runtime 8); when its
  slots are saturated the call **spills to Byesu** (`BYESU_CONCURRENT_SLOTS`, runtime 10)
  instead of queueing, and a failed Atria attempt (5xx, timeout, truncation, parse failure)
  cascades to Byesu immediately.
- The fast tier (query strategist) passes an explicit order (`["primary","atria","openrouter"]`
  via `resolvePlannerProviderOrder`) so planning runs on the low-latency router.
- Groq and OpenRouter/Mistral remain failsafes, invoked only when both primaries are out.
- Stage concurrency must be able to fill the slots: `LEAD_EXTRACTION_CONCURRENCY=8`,
  `FINALIST_JUDGE_CONCURRENCY=6` (heaviest reasoning stage capped below the slot ceiling).
- Slot observability: `/api/llm-health` exposes `activeSlots`/`slotLimit` per provider.

### 9.20 ADR-0012 Engine Bottleneck Remediation - LANDED (`2366792`, 2026-10-09)

- **Streaming enrichment-judge seam**: `enrichStage` fires `onTargetsReady` at each enrichment
  completion point; `discoveryEngine` feeds a live rolling pool (`liveRollingPool.ts`) running
  `evaluateIncrementalJudgeBatches` while enrichment continues. Quality-preserving because the
  judge prompt never contains site-probe signals; a drain-time `survivedEnrichment` re-check
  guards late rejects (`LEAD_PIPELINE_STREAMING_JUDGE`, default on).
- **Cache leverage**: `computeEvidenceHash` (evidence ids + normalized lengths), market-slice
  `buildRetrievalSignatureKey`, and `planCache.ts` (LRU 64, 6h TTL; gated to non-speculative,
  non-recovery, post-first, non-stall rounds).
- **CRM saturation response**: >= 50% duplicate-existing-lead rejections in a round triggers a
  2.0x task boost, saturated-metro threshold 20 -> 10, a strategist directive, and 1-3
  account-lane flywheel queries (`buildAccountFlywheelItems`).
- **Queue-wait telemetry (schema v27)**: `llm_stage_logs.queue_wait_ms` plus adaptive judge
  concurrency `min(8, max(FINALIST_JUDGE_CONCURRENCY, freeAtriaSlots))`.

### 9.21 ADR-0013 Post-Overhaul Engine Remediation - LANDED (`8d4c4b8`, 2026-10-10)

- **Retrieval-extraction streaming seam**: `retrieveStage` fires `onQuerySettled` per query;
  `discoveryEngine` fuses and extracts each settled wave early (`LEAD_STREAMING_EXTRACTION`,
  default on; `false` restores the wholesale pass). The final pass excludes early items by
  object identity so `rawCandidates` stays exact; wave failures are re-marked for retry.
- **Coalesced streaming judge submissions**: ready leads buffer to
  `LEAD_STREAMING_JUDGE_BATCH_TARGET` (3) or flush after `LEAD_STREAMING_JUDGE_FLUSH_MS` (120ms);
  the pool runs two groups at once, bounded by the 8 primary provider slots. The buffer always flushes
  before drain.
- **Delta lead hydration (client)**: `LeadContext.tsx` keeps an id-keyed hydration map plus a
  server `updated_at` high-water mark; rehydrates fetch with `updatedSince=<mark>` and merge
  only changed rows (KB instead of the full ~24MB payload set), with a row-count mismatch
  falling back to a full refetch. Per-lead derived values are cached by
  `updatedAt|revision`.
- **UI**: jump-to-page numeric input in `LeadTable` pagination (`ab87401`, 2026-10-12).

### 9.22 Agent Brain path - COMMITTED (`10c384b`, 2026-10-16)

The alternative discovery route that bypasses the 9-stage engine is now committed:

- `server/leadSearch/agentBrainRunner.ts` (441 lines): standalone `executeAgentBrainDiscovery`
  - direct `tavilySearch` retrieval over US metro hubs, regex decision-maker/IC filters
  (`DISQUALIFIED_TITLE_REGEX`, `DECISION_MAKER_REGEX`, `NON_AGENCY_ENTITY_REGEX`), then standard
  persistence (`upsertLeadsWithIdentity`, `insertLeadActivity`, `upsertMiningSession`,
  `insertSearchLog`). Identity keys route through `canonicalLinkedInIdentity`, and its
  heuristically-positive writes are demoted to `UNREVIEWED` by the ADR-0015 grounded-write gate.
- `scripts/agent-brain.ts` (148 lines): CLI runner with a manual SQLite/FTS/identity
  verification suite; wired as `npm run agent:mine` / `npm run agent:verify`.
- `server/routes/api.ts`: `POST /find-leads` dispatches to the Agent Brain when
  `body.brain === "agent"`, `body.discoveryMode === "agent_brain"`, or `APEX_LLM_BRAIN=agent`.
- **Resolved**: the `encodingHygiene` failure against the old untracked overlay (non-ASCII
  glyphs) was cleared by the ASCII cleanup; the full suite is green (1,287 pass / 0 fail).

### 9.23 Documentation drift - README schema version - RESOLVED (2026-10-16)

`README.md` claimed **Schema v26** in current-state spots (badge, both mermaid diagram labels,
the Persistence tech-stack bullet, the feature bullet at line 33, the `## Database & Schema`
heading, and the `db.ts` file-table entry) while `server/db.ts` is at
`LATEST_SCHEMA_VERSION = 27` (v27 = `llm_stage_logs.queue_wait_ms`).
All seven current-state claims were re-synced to v27 during this index refresh. The remaining
`(Schema v26)` attributions on `candidate_verdicts` / `company_profiles` / `company_attribution_verdicts`
(lines 169, 455, 463) are introduction-version facts and stay as-is, matching
`CONTEXT.md`.

### 9.24 Byesu Primary (GPT-6.1) Architecture - LANDED (2026-10-16)

Decommissioned Atria completely after exhausting tokens:
- Byesu (`id: "primary"`, `https://byesu.com/v1`) established as the sole Tier 1 Primary Default LLM provider across all stages.
- Default primary model exclusively locked to GPT-6.1 (`gpt-6.1-sol`), removing legacy `gpt-5.5` references.
- Stripped all `ATRIA_*` provider registration, vLLM workarounds, 10-minute timeouts, and environment placeholders.
- Retained Groq (`id: "groq"`) and OpenRouter/Mistral (`id: "openrouter"`) as resilient Tier 2 failsafes.
- Stage and planner routing defaults updated to `["primary", "openrouter", "groq"]`.

### 9.25 Architecture hardening overlay - UNCOMMITTED (2026-10-16/17)

Implements the accepted hardening plan (`docs/superpowers/plans/
2026-10-16-architecture-hardening-plan.md`) on top of `10c384b`; sits uncommitted in the
working tree:

- **W3 canonical LinkedIn identity**: `canonicalLinkedInIdentity()` in
  `server/services/linkedinEvidence.ts` is now the single constructor of `linkedin:*` identity
  keys (replaced ~9 hand-rolled sites across pipelineTypes, stages, sessionHelpers,
  observations, and the Agent Brain runner); wire format unchanged; pinned by
  `test/identityCanonicalization.test.ts`.
- **W1 seam typing**: new `leadDomain.ts` (`EngineLead` bridging engine payloads to the domain
  `Lead`), typed `PipelineSessionState` / `MiningSessionCheckpoint` lead arrays, and typed
  `onQuerySettled` / `onTargetsReady` streaming-callback signatures on both sides of the seams.
- **W5 judge-purity guard**: `test/judgePromptPurity.test.ts` proves site-probe-only field
  markers never reach the judge prompt (`selectEvidenceForFinalist` + prompt builder), guarding
  the quality-preserving stream invariant.
- **W2 grounded engine-write invariant (ADR-0015)**: `upsertLeadsWithIdentity` demotes engine
  writes lacking verified requirement quotes or a cached verdict to `UNREVIEWED` + `NONE`
  next action + `TIER 3: WATCH`, appends an `ungrounded_write_demotion` audit activity, and
  exempts non-engine (CSV/manual) writes; pinned by `test/groundedWriteInvariant.test.ts` +
  exercised by the replay gate.
- **W5 graduated streaming seams**: the `LEAD_STREAMING_EXTRACTION` /
  `LEAD_PIPELINE_STREAMING_JUDGE` on/off gates and their wholesale fallbacks were deleted from
  `discoveryEngine.ts` (streaming unconditional; only the micro-batch tunables remain), and the
  non-live `rollingPool.ts` was deleted with `liveRollingPool.ts` as the sole judge pool.
- **W5 prompt-version stamping**: `STRATEGIST_PROMPT_VERSION` / `JUDGE_PROMPT_VERSION` /
  extraction version constants flowed into trace events and terminal log lines
  (`test/promptVersionTelemetry.test.ts`).
- **W4 golden replay gate**: `test/replayGate.test.ts` replays curated session checkpoints from
  `test/fixtures/replay/` (`target-met.json`, `multi-round-stall.json`) over an isolated SQLite
  DB - funnel monotonicity, identity stability, candidate triage partitioning, grounded
  persistence, and cost envelope - wired as `npm run test:replay` and included in
  `test:lead-engine`.
- **Deviations from the plan, all operator-consistent**: ADR-0014 was taken by the Byesu
  decommissioning, so the grounded invariant landed as ADR-0015 (labels in `db.ts` and the
  test suite corrected). The former rolling-pool, `atriaConcurrency`, and
  `atriaProvider` test suites were deleted along with their subjects; `byesuConcurrency` /
  `byesuProvider` pin the new provider order. Result: typecheck 0 errors, 192 `.test.ts` +
  helpers, 194 suites, **1,287 pass / 0 fail** (~1m50s).

### 9.26 Engine Audit Remediation (Packages 1-3) - (2026-10-24)

Remediates all 17 verified engine drags and test assertion mismatches from discovery session `68002f20-a016-40a2-904f-82d438e7c93b`:

- **Package 1 (Unbreak HEAD & Hygiene)**: Replaced non-ASCII Unicode section characters in `stallLadder.ts:270/275` with ASCII `(Pin 2)` / `(Pin 1)`; aligned `test/engineRemediationWiring.test.ts` with WS4 batch-4 default; aligned `test/stallLadder.test.ts` with `orthogonal_matrix` family.
- **Package 2 (Routing, Cost, and Deduplication)**:
  - B1: Enabled fast-tier failsafe escalation directly to `byesu -> openrouter -> groq` on primary timeout when `tierProviderOrder` is specified; corrected telemetry `fallbackUsed` to only flag when a fallback attempt actually ran.
  - B4: Fixed double-counting of `duplicate_existing_lead` in `duplicateCollisionRate`; capped `round > 1` Tavily queries to `Math.min(baseMaxResults + 2, 14)` on low duplication rounds.
  - B2: Disambiguated `owner-principal` into distinct role classes (`founder`, `owner`, `executive`), allowing both owner and founder queries to survive near-duplicate filtering.
  - B5: Passed `maxTasks: Math.min(maxTasks, rawTasks.length)` in `planStage.ts` to activate MAB in production while preserving library test contracts.
  - B6: Added `[unattributed]` fallback bucket in `state.queryRuns` so non-attributed candidate verdicts maintain volume and failure fidelity.
  - B9: Sanitized `buildAccountFlywheelItems` against role phrases and non-company strings.
  - B12: Exposed `fulfillmentStatus` on session records and marked `derivedStatus = "partial_success"` when delivery falls short.
- **Package 3 (CRM Saturation, Provenance & Checkpoint Safety)**:
  - B3: Scoped CRM negative company terms strictly to `person` lane tasks when CRM saturation dominates, preserving `account` flywheel tasks.
  - B11: Replaced static step-jumps with calibrated continuous confidence scoring (0-10) in `verification.ts`.
  - B13: Stamped symmetrical `provenance: "engine"` and `provenance: "agent_brain"`, replacing `VERIFIED_FOUNDER` with `AGENT_BRAIN_CANDIDATE`.
  - B17: Tightened checkpoint evidence cap from 240 to 100, and debug log tail from 100 to 25.
- **Total Test Suite Status at that time**: 203 TypeScript files (200 `.test.ts`), **1,353 pass / 0 fail** (100% green). Superseded by the 201-file suite; see `9.29` for the current inventory.

### 9.27 OmniRoute Primary Architecture & Unconstrained Gemini Reasoning (ADR-0016) — (2026-10-24)

Remediated all legacy Cloudflare-era bounds, token caps, thinking suppressions, and concurrency limits across the discovery engine:

- **OmniRoute Primary & Byesu Secondary**:
  - Configured OmniRoute (`http://localhost:20128/v1`, `OPENAI_MODEL="gemini-4-hydrogen-sonar"`) as the Tier 1 primary LLM provider with 8 concurrent slots (`OPENAI_CONCURRENT_SLOTS="8"`), matching Byesu parity.
  - Preserved Byesu (`https://byesu.com/v1`, `BYESU_MODEL="gpt-6.1-sol"`, `BYESU_CONCURRENT_SLOTS="8"`) as the Tier 2 secondary fallback provider.
  - Retained Groq (`GROQ_MAX_OUTPUT_TOKENS="4096"`) and OpenRouter/Mistral as resilient Tier 3 disaster recovery failsafes.
- **Thinking Unsuppression & Calibrated Reasoning Effort**:
  - Removed `<think>` ban when JSON mode is enabled (`server/services/llm.ts`); Gemini Flash High is permitted to use internal chain-of-thought deliberation in JSON mode.
  - Calibrated `TASK_REASONING_EFFORT` by stage complexity: `high` on judge, `medium` on contract/strategist, and `low` on extraction and attribution for fast ~10-15s execution.
- **High-Concurrency Distributed Micro-Batching**:
  - Unclamped judge and extraction concurrency to 8 parallel workers (`FINALIST_JUDGE_CONCURRENCY="8"`, `LEAD_EXTRACTION_CONCURRENCY="8"`), micro-batching into rapid parallel chunks (`LEAD_EXTRACTION_CHUNK_CHARS="8000"`, `LEAD_EXTRACTION_MAX_BLOCKS_PER_CHUNK="3"`, `FINALIST_JUDGE_MICRO_BATCH_SIZE="2"`, later refined to `"1"` in ADR-0017).
  - Synchronized `computeJudgeBatchCapacity` reasoning overhead to 10,000 tokens and dynamic timeout rates to 15ms/tok for reasoning models.
  - Relaxed company attribution concurrency to 8 workers (defaulting to 4).
  - Decoupled Cloudflare 115s timeout ceiling for non-Byesu targets (scaling dynamically up to 300s).
  - Extended planner hard timeout (`PLANNER_PROVIDER_HARD_TIMEOUT_MS.primary`) to 75s and `/api/llm-health` probe timeout to 20s.
  - Raised Groq failsafe output limit from 950 to 4,096 tokens to prevent truncation on fallback.

### 9.28 High-Concurrency Micro-Splitting, Intent Isolation, and Cooldown Resilience (ADR-0017) — (2026-10-28)

Remediated latency thrashing under high reasoning effort, intent phrase contamination in firmographic entities, enterprise candidate withholding, cascading 429 retries, and domain handle false-flags:

- **1-Candidate Micro-Splits for Finalist Judging**:
  - Configured `FINALIST_JUDGE_MICRO_BATCH_SIZE=1` as the default in `judgeStage.ts`, isolating Gemini 4 Hydrogen chain-of-thought deliberation to single candidates.
  - Scaled evaluations across 8 parallel slots (`FINALIST_JUDGE_CONCURRENCY=8`) to achieve steady 30-45s per-candidate throughput and instant rolling-pool early-stop halts.
  - Scaled dynamic judge timeouts to 120s base for 1 candidate, scaling proportionally if micro-batch size is explicitly increased.
- **Clausal Intent Tail Isolation & Soft Intent Routing**:
  - Preprocessed briefs in `prospectContract.ts` to strip trailing clausal phrases (`who post about...`, `interested in...`, `focused on...`, `specializing in...`, `scaling with...`, `building...`, `using...`) before company entity extraction.
  - Routed isolated clausal topics into soft `signal` requirements (`addWithAlternatives('signal', ...)`), keeping company name slots clean while boosting candidate MMR ranking.
- **Prepositional Company Extraction Disambiguation**:
  - Implemented `FUNCTION_ALT` expansion and `roleOfMatches` disambiguation in `prospectContract.ts` to distinguish functional leadership roles (`[Role] of [Function]`, e.g. "Head of Sales", "Director of Engineering") from true employer associations (`at [Company]`).
  - Prevented functional discipline nouns from leaking into `company_name` or `company_type` query constraints.
- **Enterprise Admission Gate Protection**:
  - Updated `evaluatePrimaryAdmission` in `judgeStage.ts` with `isAgencyContract(contract)` and contract archetype guards.
  - Protected corporate enterprise candidates from false-positive withholding on non-agency briefs.
- **OmniRoute 429 Cooldown & Reset Tracking**:
  - Introduced `providerRateLimitBackoffUntil` map in `server/services/llm.ts` parsing `reset_seconds`, `retry-after`, and `model_cooldown` error bodies from HTTP 429 responses.
  - Paused provider queue dispatch until cooldown windows elapse, preventing retry storms across the 8 concurrent slots.
- **LinkedIn Domain Rejection & Website Rescue**:
  - Updated `isValidLinkedInHandle` in `src/utils/leadDedupe.ts` to reject handles containing top-level domain extensions (`.com`, `.ai`, `.org`, etc.).
  - Added corporate handle sanitization in `extractStage.ts`, discarding company handles and rescuing website URLs to `contactDetails.website`.
  - Pinned by new unit tests in `test/contractShape.test.ts` and `test/leadDedupe.test.ts`.

### 9.29 Multi-Preset CSV Export & Re-Measurement - LANDED (`153dab3`, 2026-10-28)

Re-pinned this index to `153dab3`. The previous pin (`8e6b74f`) predated the CSV export feature,
so the frontend, route, test, and total counts above had drifted. What landed:

- **`src/utils/csvExport.ts` (932 lines, new)**: four export presets (`outreach`, `crm`, `diagnostic`,
  `legacy`) as declarative `ExportColumnDef` tables, plus `sanitizeFormulaInjection` (CSV formula-injection
  guard), `formatCsvCell` / `formatTsvCell`, `serializeLeadsToCsv` / `serializeLeadsToTsv`, and
  `downloadCsvFile`. Derived-field extractors: `extractCleanDomain`, `extractSeniorityLevel`,
  `extractIcebreakerQuote`, `getLeadPriorityTier`, `extractHiringOrSourceUrl`, `extractIntentCategoryLabel`,
  `extractDecisionMakerLabel`, `splitFullName`.
- **`src/components/ExportModal.tsx` (387 lines, new)**: preset picker with scope selection
  (`all` / `filtered` / `selected`), persisted via `apex_crm_export_preset` in local storage.
- **`server/routes/api.ts` (+60)**: new `GET /api/leads/export` route taking `preset`, `stage`,
  `reviewStatus`, `nextAction`, `search`, and `ids`, reusing the same `serializeLeadsToCsv` and
  `EXPORT_PRESETS` as the client. Route count stays at 42.
- **`src/components/LeadTable.tsx` (-142)**: export logic extracted out of the table into the modal.
- **`test/csvExport.test.ts` (283 lines, new)**: covers presets, cell formatting, and formula-injection
  sanitization. This is what moves the suite from 200 to 201 `.test.ts` files.

Verification at this re-measurement: `npm run typecheck` (`tsc --noEmit`) passes with 0 errors. The
full suite was **not** re-run for this pass, so no pass/fail total is claimed here.
### 9.30 Full Suite Run at `153dab3` - 5 FAILURES (2026-10-29)

First end-to-end `npm test` recorded against the current tree: **1,577 pass / 5 fail** across 1,582
tests. `npm run typecheck` is clean, so these are runtime/contract failures, not type errors. All
five trace to the two most recent commits (`153dab3`, `8e6b74f`):

1. **`test/encodingHygiene.test.ts:36` - non-ASCII in `src/utils/csvExport.ts:157`** (U+201C, a
   curly left double quote). Violates the strict-ASCII rule this repo enforces in code. Introduced
   by the CSV export commit. Fix: replace with a plain `"`.
2. **`test/uiContracts.test.ts:129` - `ExportModal.tsx` uses `text-[10px]` and three `text-[11px]`**
   (lines 268, 287, 305, 323). The UI contract test forbids sub-12px type. Introduced by the CSV
   export commit. Fix: raise to `text-xs` (12px) or the project token.
3. **`test/symbioticEntityParsing.test.ts:5` - company `sourcePhrase` resolves to `"LinkedIn active"`**
   instead of `"marketing agency"` for the brief "Founder or owner of a marketing agency with 5-50
   employees, US or Canada, LinkedIn active". The ADR-0017 clausal intent tail isolation strips
   `who post about` / `interested in` / `focused on` / `specializing in` / `scaling with` / `building`
   / `using`, but not the trailing `LinkedIn active` clause, so it wins the company slot.
4. **`test/freeTierYieldAndExclusions.test.ts:30` - trailing location prepositions not stripped from
   company types.** Same `prospectContract.ts` extraction path as (3).
5. **`test/intentFulfillmentGating.test.ts:161` - `enforceContractQueries` no longer repairs bare
   identity query plans with intent terms.** Same contract-compilation surface.

Items 3-5 are one root cause: the ADR-0017 intent-tail isolation changed `prospectContract.ts`
extraction behaviour and three contract tests were not updated with it. Items 1-2 are two small
hygiene regressions in the new export files. None of these are documentation drift - they are
live code defects that the docs were previously claiming did not exist.
### 9.31 The Five Failures in `9.30` - FIXED (2026-10-29)

All five resolved. `npm test` now reports **1,370 pass / 0 fail** (exit 0) and `npm run typecheck`
is clean. Two were hygiene slips in the new export files; three were one extraction defect in
`prospectContract.ts` plus one intent-repair defect in `enforceContractQueries`.

**Hygiene (2)**

- `src/utils/csvExport.ts:157` - the curly quotes in the hiring-signal regex are now `\u201C` /
  `\u201D` escapes, so the pattern still matches smart quotes while the file stays strict ASCII.
- `src/components/ExportModal.tsx` - four `text-[10px]` / `text-[11px]` classes raised to `text-xs`.

**Extraction (3, one root cause)**

The `company_type` `sourcePhrase` was being taken from `extractedCompanyTypes[0]`, and three
separate paths could put a wrong phrase in slot 0 before the real vertical arrived:

1. `prefixCompanyMatch` captured a role phrase. For "Founder or owner of a marketing agency" the
   Pattern-B prefix capture returned `"Founder or"`, which passed `FUNCTIONAL_AREA_PATTERN` and
   became a company candidate. It is now rejected when the capture contains a role word or ends in
   a dangling conjunction.
2. Platform status was treated as a vertical. `"LinkedIn active"` reached `addCompanyType` via the
   comma-segment loop. `addCompanyType` now rejects `<platform> active|presence|profile|verified|
   available` outright.
3. A vertical followed by a place was discarded as a bare location. `"consultancies in Manchester"`
   hit the `isLikelyLocation` guard because it ends in a known metro, so the vertical was lost. The
   segment now has its location tail stripped first and the remainder is added as a vertical.

Additionally the `openCompanyMatch` (the `[Role] of <verticals>` capture, the most complete phrase)
is now emitted before the segment loop rather than after, so the leading vertical - `"AI agencies"`
in "AI agencies and consultancies" - is the primary `sourcePhrase` instead of a later segment.

**Intent repair (1)**

`enforceContractQueries` gated its repair pass on `signalQueries.length < 2` and counted signal-lane
queries toward intent coverage. A plan with two signal queries therefore skipped repair entirely and
left bare identity queries (`"agency owner Austin"`) unqualified. The gate now always runs when
tooling qualifiers exist, and coverage counts person-lane queries only, so bare identity queries get
the qualifier appended.

Net effect on the three briefs that were failing:

| Brief | Before | After |
| --- | --- | --- |
| Founder or owner of a marketing agency ... LinkedIn active | `LinkedIn active` | `marketing agency` |
| Find founders of AI agencies and consultancies in Manchester | `AI agencies and consultancies` | `AI agencies` |
| Agency owners ... posting about n8n workflows | 1 query with intent | 3 queries with intent |
### 9.32 Dead Code, Config Drift, and a Clamp Bug - FIXED (2026-10-29)

A static audit pass over the whole tree (unreferenced exports, env-key coverage, duplicate
constants, numeric-sort and radix hazards, duplicated route definitions). `npm test` stays at
**1,370 pass / 0 fail** and `npm run typecheck` is clean after every change below.

**Dead code removed (7)**

Each was confirmed to have zero references outside its own declaration, including in tests:

- `server/services/llm.ts` - `ATRIA_MAX_TIMEOUT_MS` (600_000). Atria was decommissioned; the
  constant outlived it.
- `server/leadSearch/evidence.ts` - `sourceProviderForScore`, an identity function that returned
  its own argument.
- `server/leadSearch/adaptiveScheduler.ts` - `scoreQueryPerformanceRow` (alias of `scoreAdaptiveArm`)
  and `setAdaptiveRandomSource` (unused test hook; `seedAdaptiveRandom` is the one tests use).
- `server/leadSearch/prospectContract.ts` - `validateCompiledProspectContract`, an alias of
  `normalizeProspectContract`. Callers already import the real name.
- `server/leadSearch/stallLadder.ts` - `STALL_PRODUCTIVE_ACCEPTED_THRESHOLD` (2), never read.

**Bug fixed: `clampEnvInt` / `clampEnvFloat` bounds asymmetry**

Both helpers gated on `raw >= min` before clamping. The result: a value *above* `max` clamped
correctly to `max`, but a value *below* `min` silently discarded the operator's setting and fell
back to the hardcoded default. Setting `LEAD_VERIFY_BORDERLINE_PER_ROUND=-1` gave you 5 (the
fallback), not 0 (the floor). Now any finite value clamps to the nearest bound and only an unset or
non-numeric value falls back. Affects every `clampEnvInt`/`clampEnvFloat` call site in the engine.

**Config drift fixed**

- **23 undocumented keys** that the engine reads were added to `.env.example` with their real code
  defaults: streaming-judge batch target and flush interval, extraction round token ceiling, the
  three parked-candidate limits, reinjection cap, finalist single-candidate timeouts, session buffer
  retention, extended round ceiling, plan cache and deterministic planner toggles, company-intent
  concurrency, Bright Data dataset lane settings, citation-quote enforcement, Agent Brain routing,
  test DB switch, checkpoint retention, `NO_COLOR`, and `LANGFUSE_BASEURL`.
- **`DISABLE_HMR`** was read by `server.ts` and `vite.config.ts` but never documented. Added.
- **`STORAGE_ENCRYPTION_KEY` was a false security claim.** `.env.example` described it as the key
  that encrypts provider credentials in SQLite at rest. No code path reads it, and there is no
  `createCipher`/`createDecipher` anywhere in the tree - provider keys are stored in plaintext.
  The entry now says RESERVED - NOT YET IMPLEMENTED instead of implying protection that does not
  exist. This is a real gap, not a doc nit: see `10` item 14.

**Vestigial test-only flags (documented, not removed)**

`ENHANCED_DIAGNOSTICS_ENABLED`, `SEMANTIC_GROUPING_ENABLED`, and `LLM_GATEWAY_MODE` are set only by
tests. Production never reads them: `buildRoundDiagnostics` always computes `classSummary`, and
`validateFinalistJudgments` always applies any_of semantic grouping. The tests still describe
flag-gated behaviour that graduated to unconditional. Left in place because deleting the flags
means rewriting three test files, but the flags no longer control anything.

**Checked and clean**

- No duplicate REST route definitions (42 routes, all unique).
- No constants with divergent values across files.
- All 14 bare `.sort()` calls are string sorts, where the default comparator is correct.
- Both `parseInt` calls in `privateHosts.ts` pass radix 16 explicitly.
- `.env` is gitignored and untracked; no credentials are committed.
- The 6 remaining `console.log` calls in server code are intentional operator-facing output
  (LLM 200 OK lines, scrape progress, backup pruning), not debug leftovers.
### 9.33 LLM Error Elimination & Nuance Preservation (ADR-0018) — (2026-10-30)

Forensic remediation of all 5 LLM errors observed in session `7885bcac` (1 compiler truncation + 4 judge timeouts) while preserving 100% of prospect profile nuance:

- **Contract Compiler Headroom Expansion**:
  - In `discoveryEngine.ts`, raised `contractMaxTokens` floor from 2,500 to 4,096 tokens ($0.75\times$ prompt scale) to accommodate Gemini 4 Hydrogen reasoning deliberation alongside complete schema JSON. Prevents `finish_reason: length` truncations and un-cached fallback degradation.
- **Dynamic Single-Candidate Timeout Scaling**:
  - In `judgeStage.ts`, dynamically scales single-candidate timeouts to 150s base for standard profiles and 180s for dense Tier 3 profiles (>2,000 estimated input tokens), matching the 130–145s reasoning runway required for multi-predicate verification.
- **Dual-Layer Timeout Decoupling**:
  - In `server/services/llm.ts`, modified `computeByesuDynamicTimeoutMs` so `singleCeiling` respects caller `requestedTimeoutMs` and defaults to 180s on non-Cloudflare targets, while strictly preserving the 115s safety boundary on Cloudflare endpoints (Byesu) to prevent HTTP 524 gateway timeouts.
- **Canonical Transient Error Retry Unification**:
  - Replaced the ad-hoc `/timeout/i` regex in `judgeStage.ts` with canonical `isTransientLLMError(error)` from `sessionHelpers.ts`, resolving a defect where error messages containing `"timed out"` with a space failed regex matching and were marked unverified without retry.
- **Nuance-Preserving Multi-Anchor Windowing**:
  - In `finalistJudge.ts`, expanded `clean()` raw scan capacity from 4,200 to 24,000 characters.
  - Implemented `extractNuancedEvidenceWindows` to extract contextual spans ($\pm 350$ chars) around all distinct contract terms across work history, client recommendations, certifications, and project descriptions without deleting or stripping any profile categories.
- **Clean Hoisting in `searchSpec.ts`**:
  - Hoisted `DISCOVERY_MODES` before `normalizeSearchSpec` to eliminate TypeScript temporal dead-zone warnings.
- **Unit Test Coverage**:
  - Added test coverage in `test/byesuConcurrency.test.ts` (caller timeout respect and 180s single ceiling) and `test/architecturalImprovements.test.ts` (multi-anchor nuance windowing across 12k char profiles and `isTransientLLMError` matching).

### 9.34 Single-Candidate Timeout Headroom & Cross-Provider Judge Retry Escalation (ADR-0019) - (2026-10-30)

Forensic remediation of judge timeouts observed in session `ae1f471d`:

- **Single-Candidate Timeout Headroom (210s)**:
  - In `server/services/llm.ts`, elevated `computeByesuDynamicTimeoutMs` non-Cloudflare single-candidate ceiling to 210s (`210_000` ms), giving deep chain-of-thought evaluations on `gemini-4-hydrogen-sonar` a 35-45s safety margin beyond typical 160-175s deliberation times.
  - In `judgeStage.ts`, dynamically scales single-candidate floors to 180s standard and 210s dense (>2,000 estimated input tokens).
- **Cross-Provider Judge Retry Escalation**:
  - In `server/leadSearch/plannerRouting.ts`, added `resolveJudgeRetryProviderOrder()` returning `["byesu", "primary", "openrouter", "groq"]` with `LEAD_JUDGE_RETRY_PROVIDER_ORDER` override.
  - In `judgeStage.ts`, passes `tierProviderOrder: resolveJudgeRetryProviderOrder()` on transient retries (`retries > 0`).
  - When an initial single-candidate evaluation times out on OmniRoute (`primary`), the retry immediately shifts to Byesu (`gpt-6.1-sol`), bypassing stalled upstream pods and completing evaluation in ~30-50s.
- **Strict Tier Provider Order Enforcement**:
  - In `server/services/llm.ts`, `withProviderFallback` now detects explicit `tierProviderOrder` and sorts all non-out configured providers strictly by caller rank, ensuring caller-specified failover sequences are honored.
- **Unit Test Coverage**:
  - Added `test/crossProviderRetryEscalation.test.ts` verifying the 210s ceiling, `resolveJudgeRetryProviderOrder` resolution, and Byesu-first retry dispatch. Expanded `test/plannerRoutingOverride.test.ts`.

### 9.35 Comprehensive Defect Remediation & Technical Debt Elimination - (2026-11-04)

Resolution of all findings identified in the Outstanding Defect Report on HEAD `f45170e`:

- **Test Suite & ASCII Hygiene Alignment**:
  - Synchronized `test/byesuConcurrency.test.ts` assertion and test title with ADR-0019's 210s single-candidate ceiling (`210_000` ms).
  - Sanitized non-ASCII en-dashes in `README.md` and `docs/CODEBASE_INDEX.md` to maintain strict UTF-8 / ASCII-only compliance (`codePoint <= 127`).
- **Configuration & Storage Security Alignment (Option A)**:
  - Pruned unused `STORAGE_ENCRYPTION_KEY` from `.env.example` and local `.env`. Documented transparent at-rest SQLite storage model secured via loopback interface binding (`127.0.0.1`) and filesystem DACLs in `.env.example`, `CONTEXT.md`, and `README.md`.
  - Added optional `API_TOKEN` documentation in `.env.example` as legacy alias for `BRIGHTDATA_API_TOKEN`.
- **Dead Code & Dependency Pruning**:
  - Deleted orphaned UI components `src/components/ui/separator.tsx` and `src/components/ui/tooltip.tsx`.
  - Removed unused dependencies `@radix-ui/react-separator`, `@radix-ui/react-tooltip`, and `autoprefixer` from `package.json` and `vite.config.ts`.
  - Removed 14 unreachable exported symbols: `readStoredLeads`, `leadIdentityKey`, `getIcpHypothesisCache`, `upsertIcpHypothesisCache` in `server/db.ts`; `fetchCompanyFirmographics` in `companyIntent.ts`; `filterTasksForBrightData` in `discoveryRouting.ts`; `resetJudgeEvidenceTelemetry` in `finalistJudge.ts`; `extractCompanyHintFromSignal` in `observations.ts`; `summarizeProviders`, `summarizePhases` in `telemetry.ts`; `isBrightDataProviderDisabledError`, `isBrightDataTransientTargetError` in `brightdata.ts`; `leadsArraySchema` in `llm.ts`.
- **Deduplication of Constants & Lists**:
  - Canonicalized `DISCOVERY_MODES` in `server/leadSearch/searchSpec.ts` and reused across `discoveryEngine.ts` and `searchSpec.ts`.
  - Canonicalized `TAVILY_SEARCH_DEPTHS` and `isValidTavilySearchDepth` validator in `searchSpec.ts`, eliminating duplicate literals in `prospectContract.ts` and `strategist.ts`.
  - Wired `ATS_SEARCH_DOMAINS` into `buildAtsLaneQueries` in `prospectContract.ts`.
  - Formally documented intentional role classification divergence for `"founding partner"` between `querySignature.ts` (founder) and `stallLadder.ts` (partner).
- **Error Observability & Route Parameter Validation**:
  - Added explicit `console.error` diagnostic logging in `server/db.ts` write failure catch blocks (identity migration and ungrounded write demotion).
  - Added strict parameter format guards (`isSafeSessionId`, `isSafeLeadId`) to `GET /search-logs/:id`, `DELETE /saved-searches/:id`, and `GET /mining-sessions/:sessionId/trace` in `server/routes/api.ts`.

### 9.36 Bright Data MCP v4.6.0 Upgrade & Engine Capability Expansion (ADR-0020) - (2026-11-08)

Full modernization and architectural hardening of the Bright Data integration, upgrading `@brightdata/mcp` from `2.11.1` to `4.6.0`:

- **Production Hardening & Trap Remediation**:
  - Implemented `unwrapBrightDataUntrustedContent` with exact cryptographic boundary backreferences (`\1`) in `server/services/brightdata.ts` to unwrap FastMCP untrusted nonce envelopes (`=====UNTRUSTED_<nonce>_BEGIN=====`) before deserialization.
  - Set `CONTENT_GATE: process.env.CONTENT_GATE || "off"` in `connectLocalClient` child process overrides, eliminating the 2-second silent web data withholding refusal.
  - Aligned search argument building in `buildBrightDataSearchArguments` with FastMCP `.strict()` Zod schemas: mapped `country` (ISO-2), clamped `page = Math.max(0, page)`, clamped Bing `time_range` (`hour`/`month` -> `day`), and stripped obsolete parameters (`start`, `cursor`, `geo_location`).
  - Extended `classifyBrightDataError` with pattern matches for v4.6.0 error strings (`the search engine answer was not json`, `Search failed: Google search failed`), unblocking the sticky Bing failover threshold in `brightDataSearch`.
  - Migrated legacy endpoints (`web_data_linkedin_*`, `scrape_as_html`) to Web Scraper API (`run_scraper` on datasets `gd_l1viktl72bvl7bjuj0` and `gd_l1vikfnt1wgvvqz95w`) with status polling and an error guard that returns `null` on failed profile records to prevent cache poisoning.
  - Elevated `agentBrainRunner.ts` profile enrichment timeout to 60s, preventing premature 40s aborts before the 45s internal scraper wait completes.
- **5-Query Batch Search Parallelization (`search_engine_batch`)**:
  - Added `brightDataSearchBatch` mapping queries to `search_schema` objects, unpacking results from `entry.result.organic`, and preserving sticky Bing failover and tool listing caching.
  - Wired 5-query chunking into `retrieveStage.ts` with batch credit reservations, Page 2 offset support (`page: 1`), and `onQuerySettled` callbacks per query to unblock early-extraction waves immediately (ADR-0013).
  - Wired full trace recording, credit reservations, and provider units accounting into the batch Tavily fallback path.
- **Zero-Cost Schema.org JSON-LD Extraction**:
  - Implemented `extractSchemaOrgSignals` in `siteProbe.ts` to parse Schema.org `Organization`, `Corporation`, and `LocalBusiness` JSON-LD from HTML already retrieved via `brightDataScrapeAsHtml`.
  - Extracted `legalName`, `founders` (singular and plural), `headcount`, `location`, and social links without additional paid API calls, and appended them to `evidenceLines` in `applySiteProbeSignals` while preserving `lead.evidence` object integrity.
- **Test Suite & Tooling Alignment**:
  - Added 7 new tests in `test/brightDataUpgrade.test.ts` (53 tests total), updated `test/brightdataProTransport.test.ts` to reflect v4.6.0 capabilities, and added pipe-delimited evidence block and `lead.evidence` preservation tests in `test/siteProbe.test.ts` (15 tests total).
  - Exported `resetBrightDataModuleState()` from `brightdata.ts` to eliminate dynamic query-param import failures under esbuild bundling.
  - Verified 322+ tests passing with 0 failures across all relevant suites.

### 9.37 Full-Stack Audit Remediation & Systemic Hardening (ADR-0021) - (2026-11-11)

Comprehensive remediation and verification of 50 defects identified during the full-system audit across all six tiers:

- **Tier 1: LLM Service & Circuit Breaker Hardening**:
  - Implemented `withBodyTimeout` in `server/services/llm.ts` to guard non-stream `res.text()` and `res.json()`, preventing mid-body network stalls from holding provider slots permanently.
  - Aligned completion cache read/write to populate and return both camelCase (`inputTokens`, `outputTokens`, `totalTokens`) and snake_case (`input_tokens`, `output_tokens`, `total_tokens`) usage fields.
  - Extended `isExhaustedQuotaError` to catch HTTP 402, 432, 433 and quota message patterns across all providers.
  - Resolved dynamic queue timeout down to 1s rather than clamping to 130s (`resolveDynamicQueueTimeoutMs`).
  - Added `breaker.failureCounts[pid] = 0` reset on provider success in `recordProviderSuccess`.
- **Tier 2: Bright Data MCP & Crawler Resilience**:
  - Fixed `isEmptyBodySerpTransientError` to recognize `classified.reasonCode === "empty_body_transient"`, enabling the automatic 1x self-healing retry on momentary provider hiccups.
  - Wrapped `initBrightDataClient` in try/catch to close half-opened clients and terminate child stdio processes and transports on connection failure or timeout.
  - Classified HTTP 429 as `provider_rate_limit` and HTTP 500 as retryable 5xx, setting `disabledUntil` cooldown to eliminate tight retry loops.
  - Protected `closeBrightDataClient` against concurrent double-closing.
- **Tier 3: Server Routing & API Boundaries**:
  - Mounted terminal arity-4 error handler on `/api` and `/api/v1` in `server.ts` emitting JSON `{ apiVersion: 1, error }` for errors thrown by mounted `/api` routes. (At 1f9cfb4, unmatched `/api` paths still fell through to the SPA catch-all and 500 responses echoed the internal message; both fixed in the post-v29 follow-up — see 9.38.)
  - Added `paidRouteLimit` to `/llm-health` (10/min) and `/mining-sessions/:sessionId/resume` (20/min with HTTP 503 + `Retry-After: 30`).
  - Protected resumable session DELETE and cancel routes by consulting `activeAgentBrainSessions.has(id)` alongside `discoveryEngine.isActive`.
  - Added JSON payload string validation in `/api/leads` fast path to prevent syntax poisoning from corrupted records.
  - Moved `invalidateLeadsStatsCache()` strictly post-COMMIT in bulk delete operations.
  - Preserved `previousLead.createdAt` on PATCH updates.
  - Capped outreach request bodies at 50k and enforced `isSafeLeadId` on route parameters.
- **Tier 4: SQLite Database Engine & Migration 28**:
  - Implemented Migration 28 in `server/db.ts` to encapsulate legacy MCP column backfills and create the compound covering index `idx_leads_stage_created` on `leads(stage, created_at DESC, updated_at DESC)` (always-run boot DDL updated to match; v28 drops/recreates the index for pre-v28 databases).
  - Enforced revision check when `requireExisting` is set in bulk lead upserts. (Note: at 1f9cfb4, bulk blind overwrite remained the default — missing revision on an existing lead sailed through. Post-v29 follow-up: `requireRevisionIfExists` is now enforced by default on bulk writes; see 9.38.)
  - Handled `LIMIT -1 OFFSET ?` when offset is supplied without limit in `readLeadsSummary`.
  - Added comprehensive in-memory cache resetting in `closeLeadsDb()`.
  - Cleaned up orphaned activities and drafts in `replaceStoredLeads`.
- **Tier 5: Engine Scoring & Deduplication**:
  - Implemented registrable domain stem extraction in `CompanyRegistry` (e.g. `blog.acme.com` -> `acme`).
  - Joined `lead.qualification.requirements` back with `contract.requirements` by ID to restore soft requirement importance and soft coverage boosting.
  - Divided 0-100 scales (`compositeScore`, `predictiveScore`) by 10 before `normalizeToTenScale` in `getLeadScore`.
  - Propagated post-intent score adjustments to `qualification.finalScore` and `finalSelectionScore`.
  - Recalibrated finalist ranking base weights to sum to 1.00.
  - Returned baseline authority fit (5) when `contract.authorityRequired` is false.
  - Replaced unguarded `Math.max(Number(...))` calls with `boundedNumber` and `clampEnvInt` across all 9 stages.
  - Canonicalized `buildLeadIdentityKeys` (the DB identity-key writer) with `normalizeCompanyName` to strip legal suffixes, aligning it with `fuseStage`. (Note: at 1f9cfb4, symmetry was incomplete — `readExistingIdentityKeys`'s rebuilt-keys path, `candidateStableId`, `normalizeCandidateKey`, `agentBrainRunner.ts`, and pre-v28 `lead_identities` rows still used old spellings. All remediated in the post-v29 follow-up — see 9.38.)
- **Tier 6: Frontend State & Mutation Safety**:
  - Settled revision conflict promise with `serverLead` on Esc or backdrop dismissal, permanently unblocking the lead's serial mutation queue.
  - Preserved already-committed chunks in local state during partial bulk write/delete failures and rolled back only uncommitted ids (no automatic server rehydration is triggered).
  - Added network failure counting in `ScrapeWorkspace.tsx` polling loop with error toast escalation after 10 failures.
  - Allowed deep link drawer to close cleanly when CRM has 0 leads.
- **Verification**:
  - Full TypeScript typecheck (`tsc --noEmit`): **PASSED (0 errors)** (verified 2026-11-11).
  - The full test suite executes only via `npm test` (tsx with query-suffix import cache-busting); `npm test` / `npm run test:*` are the sanctioned exception to the ad-hoc `npx` / `tsx` ban in `AGENTS.md`, so agent tooling can run the suite through those npm scripts. It contains **212 top-level `.test.ts` files plus `test/queryIntelligence.eval.ts` (217 files in `test/` total, including 4 helper/fixture files)**. The "102/102 tests passed" figure recorded during remediation is unattested - the last attested run is **1,385 pass / 0 fail on 2026-11-04** (see Section 9.36). Treat current pass/fail counts as unknown until the suite is run.

### 9.38 Post-v28 Follow-up Remediation & Schema v29 (2026-11-11)

Follow-up to 9.37 (ADR-0021): docs vs. code reconciliation, then remediation of the defects left open (including two remediation-introduced regressions). Landed on the working tree on top of `1f9cfb4`:

- **Revision guard regression (introduced by 9.37)**: Migration 9.37 added `!options?.forceOverwrite` to the optimistic-concurrency guard in `upsertLeadInExistingTransaction`, silently re-enabling blind overwrite for PATCH `/leads/:id` when a stale revision was submitted. Removed the exemption; `patchRevision.test.ts` (409 stale) passes again.
- **Legacy digest migration dropped by 9.37**: the `;`-delimited legacy `requirement_fail_digest` parser was removed instead of preserved, so `leadPersistence.test.ts`'s legacy seed lost its counts. Restored the split-merge as a *fallback only* (whole-JSON parse takes precedence; legacy segments merge first, additive digest then applies). Test updated to the additive semantics (`req-shared = 2 + 5 = 7`).
- **Cross-path dedup harmonized**: `readExistingIdentityKeys`'s rebuilt-keys path, `candidateStableId`, `normalizeCandidateKey` (now normalizes both segments), and `agentBrainRunner.ts`'s `name_company` builder all emit `normalizeCompanyName`-canonical spellings; **Schema v29** re-keys pre-v29 `lead_identities`/`lead_identity_conflicts` rows to the same form, dropping legacy duplicates whose canonical key is already owned. See CONTEXT.md "Dedupe Identity Normalization".
- **`roundRawCandidates` dead field**: retrieveStage now computes the duplicate-collision signal from the last completed round's `state.queryRuns` rejection counters and `previousRoundSummary.rawCandidates`, instead of a field no code wrote. The `stats.roundRawCandidates` fallback was removed.
- **/api JSON 404 handler** mounted after the routers (unmatched `/api` paths no longer fall through to the SPA catch-all with HTTP 200).
- **`apiErrorHandler`** no longer echoes internal messages for 5xx (generic `Internal server error` / `INTERNAL_ERROR`; 4xx messages are preserved).
- **`/leads/bulk` enforces `requireRevisionIfExists`** for existing leads by default (omitting revision on an existing lead yields a per-item conflict); frontend surfaces `conflictCount` in the result and toasts when non-zero; conflict ids are excluded from committed chunks so a partial failure rolls them back too.
- **Untrusted tool text**: the empty-200 SERP error no longer embeds the page body in its message (snippet dropped), and the sticky-Bing bot-challenge counters (single + batch) now classify on structured `reasonCode`/`target_transient && !retryable` rather than regexing message text.
- **Provider queue bound**: `LLM_MAX_QUEUE_WAITERS` (default 250) caps the slot wait queue with a `ProviderQueueFullError`; `LLM_QUEUE_AGING_PROMOTION_MS` (default 30s) promotes long-waiting background waiters into the interactive section so unbounded interactive traffic cannot live-lock them.
- **`coerceParsed`** logs a warning with dropped/total counts when required-key-invalid array items are filtered out (previously silent data loss).
- **`isExhaustedQuotaError`** re-tightened: quota-shaped messages count as exhausted quota only for 429/402/432/433 (the 9.37 widened any-status matching is reverted; 402/432/433 free pass retained).
- **Socket guard extraction**: `server/socketGuard.ts` exports `createSocketErrorGuard`/`handleHttpClientError`/`isClientSocketAbortError`/`attachDisconnectCleanup`; `server.ts` and the SSE stream route import it; `test/serverResilience.test.ts` now exercises these production exports instead of inline re-implementations.
- **Startup robustness**: `getLeadsDb()` resets the `leadsDb` handle and rethrows when DDL/migrations fail (previously a transient failure permanently wedged the process); `closeLeadsDb()` resets `leadsInitializedCached`.
- **`stats.roundRawCandidates` / threshold constants**: shared `server/leadSearch/pipelineThresholds.ts` (`DUPLICATE_DAMPEN_RATE` 0.2, `DUPLICATE_PAGE2_RATE` 0.3, `STALL_DUPLICATE_RATE` 0.4, `PLAN_NOVELTY_RATE` 0.2) with a documented ladder; `stallLadder` re-exports `STALL_DUPLICATE_RATE_THRESHOLD`.
- **Stale schema-version assertions fixed**: `engineRemediationWiring`/`schemaV26` now expect v29; `identityKeysHarmonization` expectations updated to canonical (suffix-stripped) spellings.
- **Maintenance**: typecheck clean; targeted test bundles for the twelve suites most relevant to these changes all pass (85 tests: identityKeysHarmonization 5, schemaV26 4, ftsIntegrity 4, engineRemediationWiring 8, leadPersistence 18, patchRevision 9, routeAuditFixes 17, serverResilience 5, leadIdentityMigration 1, engineAuditFixes 5, leadDedupe 6, leadMutationContracts 3); migration v29 verified re-keying a seeded pre-v29 database. Broader suite remains tsx-only and unattested (see section 7). Docs/ADR-0021 updated: current schema **v29**, `LATEST_SCHEMA_VERSION = 29`.

### 9.39 Langfuse v4 OpenTelemetry Ingestion Migration (ADR-0022) - (2026-11-18)

Comprehensive migration of LLM execution telemetry to the Langfuse v4 native OpenTelemetry (OTLP/HTTP) trace ingestion specification, resolving the November 16, 2026 sunset of legacy v3 batch ingestion (HTTP 410 `LANGFUSE_V3_API_REMOVED`):

- **OTLP Ingestion Endpoint & Header Protocol**:
  - Migrated ingestion endpoint from legacy `POST /api/public/ingestion` to `POST /api/public/otel/v1/traces` in `server/services/langfuse.ts`.
  - Added required protocol header `x-langfuse-ingestion-version: 4` and edge gateway correlation header `x-langfuse-session-id` alongside HTTP Basic authentication (`Authorization: Basic <base64>`).
  - Retained 5-second timeout guard via `AbortSignal.timeout(5_000)` ensuring telemetry egress never stalls active engine mining or search loops.
- **OpenTelemetry Payload Engine (`buildLangfuseOtelPayload`)**:
  - Implemented `buildLangfuseOtelPayload` producing standard OpenTelemetry `ExportTraceServiceRequest` JSON envelopes.
  - Resource attributes: `service.name: "apex-crm"`, `service.version: "2.0.0"`.
  - Instrumentation scope: `scopeSpans[0].scope` (`name: "apex-crm.langfuse"`, `version: "4.0.0"`).
  - Derived deterministic 32-character lowercase hexadecimal trace IDs (`/^[0-9a-f]{32}$/`) from `payload.sessionId` via MD5 hashing (`crypto.createHash("md5").update(payload.sessionId).digest("hex")`), guaranteeing multi-round mining sessions correlate to a single unified trace tree in Langfuse UI.
  - Generated unique 16-character hexadecimal span IDs (`/^[0-9a-f]{16}$/`) via `crypto.randomBytes(8).toString("hex")`.
  - Computed Unix nanosecond timestamps (`startTimeUnixNano`, `endTimeUnixNano`) with JavaScript `BigInt` arithmetic, maintaining strict sub-millisecond precision and monotonic ordering (`endTimeUnixNano >= startTimeUnixNano`).
- **GenAI Semantic Conventions & Langfuse Namespaces**:
  - Mapped provider and model metadata to OpenTelemetry GenAI semantic conventions (`gen_ai.system`, `gen_ai.request.model`).
  - Standardized token accounting to `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, and `gen_ai.usage.total_tokens` with non-negative integer bounds.
  - Injected Langfuse observation attributes (`langfuse.trace.name`, `langfuse.session.id`, `langfuse.observation.type: "generation"`, `langfuse.observation.level`, `langfuse.observation.status_message`, `langfuse.observation.input`, `langfuse.observation.output`, `langfuse.trace.tags`).
  - Dynamically serialized execution metadata (`round`, `stage`, `latencyMs`) into typed OTLP attributes (`stringValue`, `intValue`, `boolValue`).
  - Mapped status codes to OpenTelemetry standards (`1` for `STATUS_CODE_OK`, `2` for `STATUS_CODE_ERROR`).
- **Resilient Failover & Non-Blocking Safety**:
  - Handled HTTP 410 sunset responses with single warning logging, avoiding retry loops.
  - Supported transparent fallback to legacy v3 endpoint when encountering HTTP 404 from older self-hosted Langfuse installations.
  - Retained non-blocking asynchronous dispatch (`void sendDirectLangfuseTrace(...)`) in `server/services/llm.ts`, ensuring telemetry exceptions never interrupt prospect discovery.
- **Test Harness Coverage**:
  - Added comprehensive test suite in `test/langfuseUpgrade.test.ts` covering host resolution, OTLP schema structure, trace/span ID hexadecimal formats, BigInt nanosecond ordering, GenAI attribute mappings, status codes, fetch header propagation, and network failure shielding.

### 9.40 Model-Aware Cost & Token Accounting, Schema v30 (2026-11-18; active model pricing added 2026-11-25)

- **Model-aware cost rates (`telemetry.ts`)**: `estimateLLMCostUsd` accepts the resolved model and consults `DEFAULT_MODEL_COST_PER_1M` (with active entries for `gemini-4-hydrogen-sonar` at `$0` local OmniRoute, `devstral-2512`, and `qwen/qwen3.8-27b`, plus legacy replay entries) before the legacy `DEFAULT_PROVIDER_COST_PER_1M` table (env overrides `LLM_OBSERVABILITY_INPUT_COST_PER_1M`/`LLM_OBSERVABILITY_OUTPUT_COST_PER_1M` still win), so Gemini, GPT and Groq models are priced at their own rates; `summarizeLLM` forwards the model.
- **Reasoning/cached token propagation (`llm.ts`, `telemetry.ts`)**: `LLMUsage` and `LLMProviderAttempt.tokens` carry optional `reasoningTokens`/`cachedTokens` extracted from stream and non-stream usage details; `MiningTelemetryRecorder` aggregates them into `llm_stage_logs`.
- **Search-credit rollup (`telemetry.ts`)**: `CostSummary` adds `searchCredits` (Tavily/Bright Data call counts) and `searchCostUsd`; `estimatedUsd` and `costPerAcceptedLead` now include search spend. `LlmStageLogEntry` gains the matching cost/token fields.
- **Schema v30 (`server/db.ts`)**: `LATEST_SCHEMA_VERSION = 30`; migration 30 adds `cost_usd`, `reasoning_tokens`, `cached_tokens`, and `prompt_version` to `llm_stage_logs`, and `queue_wait_ms` is promoted into the baseline DDL.

### 9.41 Comprehensive Pipeline Telemetry & End-to-End Observability (2026-11-19)

- **Illuminating Dark Stages & Candidate Drops**:
  - `fuseStage.ts`: destructures `recordTrace`, emits `stage_start` and `stage_complete` with observation lane metrics (`personObservations`, `signalObservations`, `accountObservations`), and records structured `candidate_dropped` events for `missing_linkedin_url`, `crm_duplicate`, `seen_session_key`, and `candidate_budget_truncation`.
  - `extractStage.ts`: emits `deterministic_profile_extract` trace events for Pro dataset and deterministic SERP profile extractions, plus pre-filter candidate drop events.
  - `verifyStage.ts`: emits `stage_start`/`stage_complete` and candidate drop events for `missing_identity_anchor`, `missing_company_entity`, `crm_duplicate`, `not_decision_maker`, and `score_below_minimum`.
  - `judgeStage.ts`: emits `stage_start`/`stage_complete` across incremental judging batches and records candidate drops for `prejudge_role_triage`, `attribution_contradiction`, `primary_admission_withheld`, and `target_cushion_batch_cut`.
  - `selectStage.ts`: emits `stage_start`/`stage_complete` and records candidate drops for `per_company_cap_exceeded` and `pareto_skyline_cut`.
- **Search Latency & Provider Event Streaming**:
  - `retrieveStage.ts`: computes per-query average latency (`Math.round(batchDurationMs / chunk.length)`) for 5-query Bright Data batches instead of inflating each item with total chunk duration; threads `lane` and `family` metadata onto queries.
  - `keyRotator.ts`: adds `ApiKeyPool.setOnPoolStateChange` emitting `key_rotated`, `key_cooldown`, `pool_exhausted`, and `key_recovered`.
  - `brightdata.ts`: adds state transition listener emitting `provider_rate_limited`, `empty_serp_self_heal_retry`, `sticky_bing_activated`, and `sticky_bing_expired`.
- **SSE Stream Resilience & Round-Boundary Checkpointing**:
  - `sessionStreamHub.ts`: introduces monotonic sequence numbers (`seq: number`), per-subscriber cursor tracking (`lastLogTotal`, `lastTraceSeq`), and extends missingTicks idle threshold to 30s (120 ticks).
  - `discoveryEngine.ts`: at each round boundary in `runRound`, writes incremental SQLite checkpoints to `mining_sessions` (`stats_json` and `trace_summary_json`) and `search_logs`; replaces destructive 2MB cutoff with windowed trace retention.
  - `traceStore.ts`: fixes initial snapshot wipeout bug by setting `isInitialSnapshot = false` unconditionally after processing initial frame.
- **Frontend Observability & Funnel Inspector**:
  - `PipelineFunnelInspector.tsx`: visual 6-stage conversion funnel (`Retrieval -> Fusion -> Extraction -> Verification -> Finalist Judge -> Selection`) with drop count badges and interactive candidate inspection dialog.
  - `TraceTerminal.tsx`: searchable and filterable timeline replacing 6-event limit with stage, status, and provider pills, plus an expandable `Sheet` event detail drawer with prompt version, token accounting, provider attempts, and JSON copying.

### 9.42 Codebase Health Audit & Remediation (2026-11-25)

- **CRLF source-guard fix (`test/verifiedBugfixes.test.ts`)**: Replaced `.split('\n')` with `.split(/\r?\n/)` so trailing `\r` on Windows checkouts no longer leaks `//` comments past line-comment stripping.
- **Dead Atria wiring cleanup (`server/services/llm.ts`)**: Removed `"atria"` from `LLMProvider["id"]` and dropped the unused `_isAtria` parameter from `fetchWithRetry` and its `sendChatCompletion` call site, while retaining the deprecated Atria stub functions and `getProviderConcurrencyLimit("atria") === 0` compatibility return pinned by `byesuProvider.test.ts` and `compactJudgeGrounding.test.ts`.
- **Dead config removal & `.env.example` sync (`.env`, `.env.example`)**: Removed unused `BRIGHTDATA_POLLING_TIMEOUT` and retired `TOKEN_HARBOR_*` keys from `.env`; documented `BRIGHTDATA_MIN_PROFILE_TIMEOUT_MS`, `LLM_STALL_TIMEOUT_MS`, `LLM_STALL_INACTIVITY_MS`, `LLM_READ_TIMEOUT_MS`, `LLM_STREAMING`, and `PLANNER_PRIMARY_TIMEOUT_MS` in `.env.example`.
- **Defensive `JSON.parse` hardening (`server/db.ts`, `src/components/OutreachStudio.tsx`)**: Added `try/catch` guards around `canonicalRow.payload` parsing in `upsertLeadInExistingTransaction` and `localStorage` draft parsing in `readLocalDrafts()`.
- **Telemetry rates & UI dedup (`server/leadSearch/telemetry.ts`, `src/components/ScrapeWorkspace.tsx`)**: Added active primary/failsafe model entries (`gemini-4-hydrogen-sonar`, `devstral-2512`, `qwen/qwen3.8-27b`) to `DEFAULT_MODEL_COST_PER_1M`, and extracted `clampAndUpdate` in `ScrapeWorkspace.tsx` to share blur integer clamp logic.
- **Doc sync (`docs/CODEBASE_INDEX.md`, `README.md`, `CONTEXT.md`)**: Reworded stale references to deleted test suites (`llmBoundedConcurrency.test.ts`, `rollingPool.test.ts`) as historical prose and refreshed active test/LOC metrics.

### 9.43 Agent Brain Generalization, Streaming & Grounded-Write Alignment (2026-11-26)

- **Contract-driven general query & option wiring (`server/leadSearch/agentBrainRunner.ts`)**: Added `buildAgentBrainSearchPlan` reusing `buildDeterministicProspectContract`, `resolveGeo`, and `DEFAULT_DECISION_MAKER_ROLES`. Non-B2B prompts no longer fall back to hardcoded `"AI agency" "United States" "hiring"` queries or reject non-US/non-agency verticals, while `decisionMakerRoles`, `keywords`, and `geographicHubs` options are honored across both modes.
- **ADR-0015 quote-grounded persistence & Bright Data dedup ordering (`agentBrainRunner.ts`)**: Attached structured `qualification` payloads grounded in verbatim snippet/profile quotes when present (`TIER 1: PRIORITY`), downgrading unquoted leads to `TIER 3: WATCH` so grounded leads retain priority without `[ungrounded-write]` markers. Deferred SQLite `name_company:` dedup until after Bright Data Pro resolves real companies, inspected `writeResults` before recording `lead_activities`, and scoped SQLite/FTS/identity verification queries to `persistedIds` instead of global `id LIKE 'lead_agent_%'` counts.
- **Live SSE logs, option forwarding & CLI hardening (`server/routes/api.ts`, `discoveryEngine.ts`, `scripts/agent-brain.ts`)**: Wired `onProgress` to `discoveryEngine.addLog`, added `discoveryEngine.finalizeExternalSession` so Agent Brain sessions free `getActiveCount()` cleanly upon completion/error/cancellation, forwarded `stage`/`enableBrightDataPro`/`geographicHubs`/`decisionMakerRoles`/`keywords` from `POST /find-leads`, guarded `JSON.parse(l.payload)` in `scripts/agent-brain.ts`, fixed accurate target-percentage logging, and ensured idle MCP client + SQLite shutdown (`closeBrightDataClient`, `closeLeadsDb`) on CLI exit.
- **Live-run precision, batch Bright Data & `search_logs` casing fix (2026-11-27, `agentBrainRunner.ts`, `brightdata.ts`)**: Fixed snake_case vs camelCase mismatch in `insertSearchLog` calls so `raw_results_count`, `leads_found`, and `AgentBrain` `detailed_logs` persist cleanly; added `brightDataGetPersonProfilesBatch` (chunk size 5, `limit_per_input: 10`) eliminating per-URL scraping latency; tightened UK vs `Birmingham, Alabama` geo disambiguation, rejected `"Product/Project/Brand Owner"` IC titles in snippet + post-BrightData checks, prioritized brief-token-aligned vertical queries ahead of generic synonyms, added flexible AI+org vertical matching and `profile.country_code` validation, and moved snippet qualification into the retrieval wave loop so early-stop waits for `candidatePool.length >= preEnrichCap`.
- **Verification**: Added `test/agentBrainRunner.test.ts` (5 tests); `tsc --noEmit` (0 errors) and 82/82 tests across `agentBrainRunner`, `auditFixesBatch2`, `brightDataUpgrade`, `groundedWriteInvariant`, and `encodingHygiene` passed; live verification (`session-agent-28baa333-f2aa-4468-b7a3-341ac40ba069`) persisted `25 / 25` UK AI agency leads (`exit 0`).

### 9.44 Bright Data MCP v4.10.0 Upgrade & Cash-Billing Containment (ADR-0023) - (2026-12-01)

Upgraded `@brightdata/mcp` from `4.6.0` to `4.10.0` and closed the only lane that could bill real dollars:

- **Billing audit & root cause**: The account is pay-as-you-go with no payment method. November 2026 spend was $4.67 ($3.17 credits + **$1.50 cash**), and every cash cent came from the Marketplace Dataset API. Instrumentation showed the lane touched 189/6,869 raw candidates (2.8%), 118/2,551 leads (4.6%), and 16/44 runs, with dataset-sourced leads averaging 69.2 versus 81.4 elsewhere, so it was a costly tail rather than a core path.
- **Credit-covered allowlist (`server/services/brightdata.ts`)**: `BRIGHTDATA_PRO_SUPPORTED_TOOLS` reduced from 30 to exactly 10 (`search_engine`, `search_engine_batch`, `web_fetch`, `scrape_batch`, `search_scrapers`, `get_scraper_details`, `run_scraper`, `get_scraper_progress`, `get_scraper_results`, `session_stats`). `brightDataToolAllowlist()` appends `search_dataset`/`list_dataset_fields` only on explicit opt-in, and `connectLocalClient` always passes a non-empty `TOOLS` value (4.10.0 treats non-empty `TOOLS` as an allowlist and empty as "expose all 30").
- **Cash-lane kill switch**: Added `BRIGHTDATA_DATASET_ENABLED` and `isBrightDataDatasetEnabled()`. `brightDataSearchDataset` returns `null` before opening a client, so retrieval, enrichment dossiers, and the agent tool cannot reach the Marketplace Dataset API by any route. `retrieveStage.ts` (`hasDatasetCapability`, `executeBrightDataDatasetLane`) and `enrichStage.ts` (`lookupPersonDatasetDossier`, Tier 2, parked candidates) short-circuit earlier as advisory checks.
- **Pro flag decoupled from billing**: `BRIGHTDATA_PLAN="pro"` is retained for credit-covered `run_scraper` LinkedIn enrichment but no longer implies dataset access. `.env` and `.env.example` pin `BRIGHTDATA_DATASET_ENABLED="false"`.
- **4.10.0 schema alignment**: `scrape_as_markdown` replaced by `web_fetch` across the service, free-tier capabilities, tests, README, and `.env.example` (4.10.0 still resolves the alias, but advertises `web_fetch`). `final_url` is no longer read. `web_fetch` and `scrape_batch` cut at 40,000 characters, so both callers now follow `next: { snapshot_id, start }` for up to 5 free parts bounded by `BRIGHTDATA_WEB_FETCH_MAX_CHARS` (default 200,000); `scrape_batch` shares its 40,000-character budget via `fair_shares`, so continuations are handled per item.
- **Capability surface hardening**: `getBrightDataCapabilities()` intersects `listTools()` discovery with the allowlist, so a tool removed from the allowlist can never reappear; `unavailableTools` is only reported when discovery returned a non-empty set.
- **Agent surface reduction**: Removed `brightdata_browser` from `APEX_HARNESS_TOOLS` and the harness instructions in `scripts/apex-mcp.ts` (unused, 5 credits/MB; service wrappers retained for existing tests), and deleted the `dataset_query` action from `brightdata_scrapers` instead of gating it.
- **Schema audit against live `listTools()`**: Removed the unsupported `yandex` engine from `brightdata_search`, `BrightDataSearchOptions`, and `sourceEngine` (4.10.0 is `z.enum(["bing","google"])`), with unknown `BRIGHTDATA_DEFAULT_SEARCH_ENGINE` values falling back to Google; let Google keep `hour`/`month` while Bing still clamps them to `day`; chunked 10-query agent batch requests into two 5-query `search_engine_batch` calls instead of silently dropping queries 6-10; and declared the `method`/`limit` properties that `brightdata_scrapers` already read. Confirmed `collect_by_url` is the published method for both LinkedIn datasets, and that `run_scraper`, `get_scraper_details`, `scrape_batch`, `web_fetch`, and `search_dataset` argument shapes already match 4.10.0.
- **Boot guardrail**: `validateEngineConfig()` now emits a warning when `BRIGHTDATA_DATASET_ENABLED="true"`, so a cash-billing opt-in is visible at startup.
- **Hosted transport correction**: Probing `mcp.brightdata.com/mcp` showed that the hosted endpoint splits `tools` on literal commas (`tools=search_engine,scrape_batch` returns both) but not on `%2C`, which is what `URLSearchParams` produces. `connectHostedClient` therefore builds a raw query string with literal commas and sends the same effective allowlist as the local transport; the in-code dataset guard remains as a backstop.
- **Verification**: `tsc --noEmit` reports 0 errors. Live local 4.10.0 `listTools()` with the allowlist returns exactly the 10 tools, the `scrape_as_markdown` alias resolves to `web_fetch`, an empty `TOOLS` exposes all 30, and live hosted discovery with the same literal-comma selector also returns exactly the 10 tools. New `test/brightdataCostGuard.test.ts` (7 tests) asserts zero `connect`/`callTool` calls when the dataset lane is disabled, restored behaviour on opt-in, the 10-tool allowlist, override narrowing, literal-comma hosted selectors, and cut-page continuation for both `web_fetch` and `scrape_batch`; `brightDataUpgrade` (61) + `brightdataProTransport` (1), `throughputUpgrade` (7), and `withheldCandidates` (11) pass after opting their dataset-specific cases into the new flag.

### 9.45 Full-Stack Bug Audit Remediation, Schema v31 (2026-12-09)

A whole-codebase audit (typecheck plus parallel read-only reviews of `server/db.ts` + routes, `server/services`, `server/leadSearch`, `src/`, and config/docs/tests) found and fixed one build blocker and a set of correctness defects. `tsc --noEmit` is clean and `npm test` reports **1,504 pass / 0 fail** across 213 suites.

- **Build blocker (`server/leadSearch/sessionHelpers.ts`)**: `normalizeDedupeValue` was both imported from `src/utils/leadDedupe.js` and declared locally, so `tsc --noEmit` failed with TS2440 and `npm run build` (prebuild -> typecheck) could not succeed. The local declaration also normalized more weakly than the writer in `extractStage`, so evidence lookups missed. Removed; the shared helper is now the only implementation.
- **Schema v31 (`server/db.ts`)**: `LATEST_SCHEMA_VERSION = 31`. Migration 31 recreates `leads_ai` / `leads_ad` / `leads_au` with the v21 guarded sweep (`AND NOT EXISTS (SELECT 1 FROM leads_fts_map WHERE id = old.id)`); migration 22 had recreated them unguarded, which restored the O(N) `leads_fts` scan on every lead DELETE / FTS-relevant UPDATE (`id` is UNINDEXED). `extractPromotedLeadColumns` now defaults `stage` to `SCRAPED` instead of the invalid `NEW`, and the per-session stage-log read is capped at 2,000 rows with a `truncated` flag.
- **Lead-write integrity (`server/routes/api.ts`, `server/db.ts`)**: `POST /leads/bulk` now honours `requireExisting`, so a lead deleted elsewhere returns 409 `LEAD_NO_LONGER_EXISTS` instead of being silently re-created; `PATCH /leads/:id` writes `review_status_change` and `note` activities; `GET /api/leads` exposes a delete counter so delta hydration can detect deletions; `GET /api/search-logs` reports `existingCrmLeadsSkipped`; CSV export emits a UTF-8 BOM.
- **LLM provider health (`server/services/llm.ts`)**: the half-open probe reservation is released when an attempt ends for any reason (abort and stall paths previously left it set, wedging the provider for the process lifetime); the starvation guard now waits out a pending rate-limit backoff instead of clearing it; the `response_format` blacklist requires a message that actually names JSON mode and expires after 30 minutes.
- **Session resume (`server/leadSearch/discoveryEngine.ts`, `agentHarness.ts`, `agentToolRegistry.ts`, `server/routes/api.ts`)**: `post_finalist_judge` checkpoints resume at selection/persistence instead of re-running the paid collection loop; checkpoint candidate caps follow the session ceiling instead of a fixed 240; planner history (`seenQueryTexts`, `generatedQueries`) is restored on resume; agent-harness checkpoints resume through the harness runner instead of throwing in the discovery path.
- **Pipeline correctness**: `judgeStage` compares `queryAlignment` against the real `contradicts` value, `selectStage` reads the flat `verbatimEvidenceQuote`, and the opt-in safety net (`ENABLE_UNVERIFIED_SAFETY_NET_PROMOTION`, default off) now has a call site.
- **Bright Data (`server/services/brightdata.ts`)**: a default state-event listener replaces the never-registered one, empty-body recovery forwards the abort signal, profile polling shares one deadline and is cancellable, and a 429 now marks the active token as rate-limited.
- **Frontend**: the trace stage filter is derived from the `MiningPhase` union, CSV firmographic columns read `profile.companyAttribution`, the Bright Data call counter reads `searchAttempted`, `sanitizeLeads` preserves unknown `contactDetails` keys, and the client duplicate decision mirrors the server identity rule (including the B23 exemption).
- **Tooling/docs**: `tsconfig.json` gained an explicit `include`/`exclude` (277 generated `dist/` files left the typecheck program), duplicate `test:all` / `lint` aliases were removed, `npm test` now includes `test/queryIntelligence.eval.ts`, `AGENTS.md` permits the repository's own `tsx`-backed test scripts, `HOST` and the Bright Data prefix conventions are documented, and `.tmp-asm-patch/` is gitignored.

### 9.46 Session Efficiency Optimization Passes 1 & 2 (2026-12-24)

Two empirically driven optimization passes grounded in 293 `mining_sessions`, 3,266 `llm_stage_logs`, and live benchmark session `13b9e069` (which cut wall time **2.60x** from `52.0m` to `20.0m`, LLM time **3.23x** from `122.7m` to `38.0m`, and LLM errors from `38/151` to **`0/125`** on `gemini-4-hydrogen-sonar`):

- **Pass 1 (`a13cc2c`, 19 files)**: fixed `companyDomainLookup` camelCase Tavily params + `includeRawContent: false` across domain/post/Phase-4/rewrite Tavily calls; honored `ENRICH_SHORTFALL_LEADS=false` while preserving `shouldRunIntentEnrichment`; fixed `requirement_fail_digest` 2.7-6x inflation in `selectStage`; added `post_finalist_judge`/`agent_harness` to `TASK_REASONING_EFFORT` (`medium`); trimmed `stageFloor` (`strategist: 0`, `contract: 12,288 -> 6,144`, `judge: 20,000` default / env override); removed stray dead expression in `llm.ts`; fixed `llm_completion_cache` key to include reasoning effort; hoisted `agencyGuidance`/`tasteDemonstrations` above `Candidates:` in `finalistJudge`; fixed `judgeStage` overriding `COMPANY_ATTRIBUTION_BATCH_SIZE`; fixed `prospect_contract_cache` hashing before `crmDomains` mutation + policy/TTL check on `getRecentProspectContractByBrief`; unified replenishment cache keys via `buildRetrievalCacheKey`; replaced `earlyProcessedKeys.clear()` with per-wave `WeakMap`; fixed `liveRollingPool` `shouldStop` drain counter; added empty-body retry in `brightDataSearchBatch`; hardened `scanBriefGeoEntities`, `sizeMatch`, plural `queryUnderstanding` hints, earliest-country multi-country anchoring, `titleTriage` subordinate/medical-`MD` guards, `verification.ts` weak-IC snippet protection, `domainBlocklists` email providers, and `agentHarness`/`agentToolRegistry` compaction, checkpoint throttling, 60s dedupe cache, and parallel 5-query chunks.
- **Pass 2 (session `13b9e069` follow-up, 6 files)**: added `LLM_JUDGE_REASONING_EFFORT` (`medium` in `.env`) and `LLM_JUDGE_MIN_OUTPUT_FLOOR` (`10000` in `.env`) with cache-key inclusion and `contract` floor trimmed to `6,144`; fixed `planStage` `signal`-lane reallocation to check `searchSpec.mode === "person_first"` in addition to `requiresPerson`, added `dedupeRepeatedQueryPhrases`, and expanded `NON_COMPANY_FLYWHEEL_REGEX` + concatenated lowercase handle filter; coalesced `onQuerySettled` -> `earlyExtractPool` waves (`LEAD_EXTRACTION_COALESCE_TARGET=6`, `LEAD_EXTRACTION_COALESCE_MS=600`) while keeping the `createLiveRollingPool<any[], void>` signature; bumped `companyAttribution` shared source text budget `9,600 -> 12,000` chars (`2,000` chars/co at batch size 6); added explicit manager/specialist IC titles to `COMMON_IC_ROLE_PATTERNS`; added `sanitizeAndCollapseNearDuplicates` in `selectStage` for self-name-as-company cleanup and same-company truncated-surname deduplication.
- **Verification**: Pass 1 verified `1,500/1,504` full `npm test` + all 4 pinned-contract/ASCII fixes green (`brightdata-upgrade 61/61`, `enrichment 33/33`, `glyphs 1/1`); Pass 2 verified `typecheck` + `178/178` targeted tests (`eval 13`, `llm 55`, `hard-terms 57`, `scout 17`, `replay 2`, `enrichment 33`, `glyphs 1`) + helper assertions green.

### 9.47 Account-First Entity Graph, Typed `IcpSpec` & Zero-Thinking Fact-Card Ingest, Schema v32 (2026-12-27)

Added the additive, default-OFF Account-First architecture designed to invert stateless person-first prose discovery into a durable domain-keyed entity graph (`accounts -> account_facts -> leads.account_id`) queried by typed `IcpSpec` predicates and brief-relative `match_scores`:

- **Schema v32 (`server/db.ts`)**: `LATEST_SCHEMA_VERSION = 32`. Adds `accounts`, `account_facts`, `icp_specs`, `match_scores`, nullable `leads.account_id`, covering indexes, and typed CRUD helpers. *(Note 2026-12-30 Option B: `accountFirstEngine.ts`, `shadowEvaluator.ts`, and `factCardExtractor.ts` were subsequently removed; `backfill.ts` remains as an offline migration helper, and `hybridCoordinator.ts` handles post-persist entity-cache sync only.)* `transferLeadIdentities` migrates `match_scores` and preserves `account_id` on duplicate merges; `pruneExpiredKnowledgeGraph` prunes expired `account_facts` and unlinked expired provisional `accounts`; `linkLeadAccountId` bumps `dbMutationCounter`.
- **6 new modules (`server/leadSearch/accountGraph/`)**: `accountKey.ts` (root-domain/canonical-name keying + city/directory/platform blocklist incl. `openai.com`, `n8n.io`, `revenuebase`, `Dublin`), `backfill.ts` (idempotent legacy migration; dry-run on copied live DB linked `5,524 / 5,986` = **`92.3%`** leads vs `32.5%` exact-name match, created `9,471` accounts and `12,046` facts, preserved all CRM workflows, vacuumed `318.0 -> 117.0 MB`), `icpSpec.ts` (1-call compiler + `0ms` predicate evaluator with discriminative `0-10` scores), `factCardExtractor.ts` (zero-thinking `disableThinking: true`, `maxTokens <= 600` Company/Person Fact Cards + quote verification + escalation referee), `shadowEvaluator.ts` (non-invasive agreement/escalation telemetry), and `accountFirstEngine.ts` (SQL-first Phase A -> People-inside-winning-accounts Phase B, canonical `mapCandidateToPersistedLead` + ADR-0015 grounded `qualification.requirements[].evidenceQuote`).
- **Gateway, engine & API integration**: `llm.ts` adds optional `disableThinking?: boolean` / `reasoningEffort: "none"` (bypassing `stageFloor`/`reasoningAllowance`, setting `X-OmniRoute-Strip-Reasoning: true`, and isolating `llm_completion_cache` under `"none"`); `featureFlags.ts` adds default-OFF `ACCOUNT_GRAPH_SHADOW_ENABLED` and `ACCOUNT_FIRST_ENGINE_ENABLED`; `discoveryEngine.ts` wires flag-gated dispatch (full `search_logs`/`mining_sessions`/`persistStage` parity) + non-fatal post-judge shadow hook; `server/routes/api.ts` adds `GET /api/accounts`, `GET /api/accounts/:accountId` (HTTP `400` on malformed URI), `GET /api/icp-specs`, and `GET /api/icp-specs/:icpId/matches` with safe bounded `limit` parsing.
- **Verification**: 4 new test files (`accountGraphSchema`, `icpSpecEvaluator`, `factCardExtractor`, `accountFirstEngine`); schema version pins updated `31 -> 32` in `schemaV26.test.ts` and `engineRemediationWiring.test.ts`. `npm run typecheck`, `npm run test:glyphs`, and full `npm test` (**`1,514 pass / 0 fail`** across **213 suites**) all green.

### 9.48 Default-ON Hybrid Cascade, Expanded Live Backfill & Harmony Audit (2026-12-27)

Promoted Account-First to run ON by default in a two-phase Hybrid Cascade with the Classic pipeline, hydrated the live Schema v32 database from all historical sessions and prospects, and resolved cross-module harmony mismatches:

- **Default-ON Hybrid Cascade *(Superseded 2026-12-30 by Option B)***: Originally promoted `ACCOUNT_FIRST_ENGINE_ENABLED` and `ACCOUNT_HYBRID_FALLBACK_ENABLED` (`seed_classic` / `standalone`). As of **2026-12-30 Option B**, standalone `account_first` and `seed_classic` query-seeding paths are removed; Classic executes all discovery and syncs verified winners post-persist into `accounts`, `account_facts`, `leads.account_id`, and `match_scores` via `syncClassicLeadsIntoAccountGraph` (entity/dedupe cache only). `backfill.ts` remains as an offline migration helper.
- **Expanded live backfill (`backfill.ts`) & hydrated DB**: Ingests `company_profiles`, `company_attribution_verdicts`, clean recurring `discovered_companies` (fixed concatenated `normalized_name` false-blocks, `signal_count >= 2` for net-new provisional rows), lead `companyAttribution`/`techStackHints`/`careerSignals`, inferred canonical `hq_country`, historical `mining_sessions`/`search_logs` prompts (`icp_specs`), and checkpoint/recent `match_scores`. Live `.apex-data/apex-crm.sqlite` migrated cleanly `v31 -> v32` (`PRAGMA integrity_check: ok`): `9,817` accounts (`6,092` verified, `3,993` with `hq_country`), `15,911` facts, `5,527 / 5,986` (`92.3%`) linked leads, `185` compiled `icp_specs`, `13,315` warm `match_scores`; all CRM workflow fields unchanged.
- **Cross-module harmony fixes (`accountKey.ts`, `icpSpec.ts`, `db.ts`, `hybridCoordinator.ts`, `backfill.ts`)**: Centralized `normalizeBusinessModelLabel`, `normalizeGeoCountry`, `inferCountryFromLocationOrLinkedIn` (handling US cities/states incl. New Jersey/Jersey City and ISO LinkedIn subdomains), and `KNOWN_TOOL_KEYS` in `accountKey.ts`; fixed `countryMatches` false hard-fails on non-6 countries (`IE`, `FR`, `NZ`, etc.); expanded US/UK aliases in `queryAccountsForIcp`; updated `syncClassicLeadsIntoAccountGraph` to normalize `client_services_agency` -> `b2b_services`, handle both array- and object-shaped `companyIntentEvidence.buyingSignals`, and sync `techStackHints`/`careerSignals`/`hqCountry`.
- **Verification**: Added `test/hybridEngine.test.ts` (6 tests covering flags, dedupe/merge, lazy seed, non-downgrading sync, `excludeList`, and harmony fixes). `npm run typecheck`, `npm run test:glyphs`, and full `npm test` (**`1,520 pass / 0 fail`** across **213 suites**) all green.

### 9.49 Primary Model Switch to OmniRoute `gemini-helium-medium` (2026-12-28)

After updating local OmniRoute (`http://localhost:20128/v1`, `373` models), `gemini-4-hydrogen-sonar` was removed from `/v1/models` and returned HTTP `404 Not Found`. Verified live probes against `antigravity/gemini-helium-*` and bare `gemini-helium-medium` (`3.57s` normal, `5.10s` `reasoning_effort: "none"` + `json_object` with `X-OmniRoute-Strip-Reasoning: true`), then promoted `gemini-helium-medium` as Tier 1 primary:

- **`server/services/llm.ts`**: Updated `DEFAULT_OMNIROUTE_MODEL` to `"gemini-helium-medium"`, extended `sanitizeModelName` to alias removed `"gemini-4-hydrogen-sonar"` -> `DEFAULT_OMNIROUTE_MODEL`, and added `gemini-helium(?:-[a-z0-9-]+)?` to `REASONING_MODEL_REGEX`.
- **`server/leadSearch/telemetry.ts`**: Added `$0.00` local OmniRoute entries for `gemini-helium-medium`, `gemini-helium-high`, and `gemini-helium-low` in `DEFAULT_MODEL_COST_PER_1M`, retaining `gemini-4-hydrogen-sonar` for historical replay.
- **`.env` & `.env.example`**: Switched `OPENAI_MODEL="gemini-helium-medium"`.
- **Tests & Docs**: Updated `byesuProvider.test.ts`, `llmFallback.test.ts`, `llmRetryUsageAccumulation.test.ts`, `stallDetectionAndRetry.test.ts`, `CONTEXT.md`, `README.md`, `docs/CODEBASE_INDEX.md`, and dated amendment notes in ADRs `0016`, `0017`, and `0019`.

### 9.50 Session `d7253676` Fixes, LinkedIn `404` Hardening, Live DB Quarantine & Round-1 Seed Slots (2026-12-28)

Deep swarm-audited remediation of session `d7253676-ce96-416a-8e0a-e23ca2bf5685` (`423.0s`, `20/20`, `50/50` LLM success on `gemini-4-helium`), LinkedIn `404` URLs, live graph hygiene, and Phase 4+5 latency:

- **Grounding & Provenance (`factCardExtractor.ts`, `companyAttribution.ts`, `accountKey.ts`, `hybridCoordinator.ts`, `backfill.ts`)**: Fixed all 3 `verifyEvidencePassage(...).valid` checks in `factCardExtractor.ts` (previously truthy object bypassing ADR-0015 verification); added `domainProvenance` (`guessed` emits `companyDomain: ""` and `guess:` internal key; `sanitizeDomainGuess()` kept exported & unchanged), `hqCountry`, and `sizeBand` to `companyAttribution.ts`; added `isLikelyFakeSynthesizedDomain`, `normalizeSizeBand`, and precedence-ordered `resolveAccountHqCountry` (ccTLD > legal/name marker > attribution HQ > strict lead majority vote) in `accountKey.ts`; fixed duplicate `const quote` and wired `sizeBand` + majority-vote `hq_country` in `backfill.ts`.
- **Contract, Roles, Quality & Two-Tier Locations (`prospectContract.ts`, `titleResolution.ts`, `titleTriage.ts`, `profileQuality.ts`, `finalistJudge.ts`, `judgeStage.ts`, `locationResolution.ts`, `leadMapping.ts`)**: Preserved `"AI automation agencies"` while rejecting `"VP of AI governance at enterprises"` (fixed `ORG_NOUN_RE` guard + `\b` word boundary on `for`); replaced slogan titles and blocked cross-company quote stitching in `titleResolution.ts` + `finalistJudge.ts` prompt; added `software developer`/`product engineer` IC patterns and ambiguous `advisor`/`adviser` (`conf: 4`) in `titleTriage.ts`; added course communities (`The Real World`, `Hustler's University`, `skool.com`) to `NON_SERVICES_AGENCY_REGEX`; tightened `judgeStage.ts` `primaryAdmission` for contradicting fresh `unverified` attributions; added `locationResolution.ts` (Tier 1 `inferred_from_qualification` + Tier 2 `company_site`).
- **LinkedIn URLs, Phase 4+5 Speed, Signal Rewrite & Telemetry (`linkedinEvidence.ts`, `linkedinLiveness.ts`, `extractStage.ts`, `verifyStage.ts`, `persistStage.ts`, `LeadTable.tsx`, `LeadDrawer.tsx`, `brightdata.ts`, `selectStage.ts`, `linkedinPostIntent.ts`, `planStage.ts`, `retrieveStage.ts`, `strategist.ts`, `adaptiveScheduler.ts`, `telemetry.ts`, `discoveryEngine.ts`, `configValidation.ts`, `.env.example`)**: Added `toCanonicalLinkedInProfileUrl` (`https://www.linkedin.com/in/<slug>`, blocking `/pulse/`; leaves `normalizeLinkedInUrl` untouched) + safe pre-persist `HEAD`/`GET` liveness probe (`LINKEDIN_LIVENESS_CHECK_ENABLED`, default ON; flags only explicit `404`/`410`/redirect-to-`/404`, treats `403`/`999`/`429`/timeout as `"unknown"`) + UI dead-link fallback/badge (`text-xs` per `uiContracts.test.ts`); treated Google 20s timeouts as Bing-fallback challenges + added `PHASE4_TIMEOUT_MS`/`PHASE5_TIMEOUT_MS` (`45s`) caps, `10s` per-call cap, and 2-challenge circuit breaker + threw `empty_body_transient` on empty batch bodies; rewrote reallocated signal queries to person queries in `planStage.ts` and added opt-in `excludeNonProfilePaths` (`-inurl:posts -inurl:jobs -inurl:company`); logged `execReplenishQuery`; added `"gemini-4-helium": { input: 0, output: 0 }` + prefix guard in `telemetry.ts`; wrapped `trackableBrightDataSearch(Batch)` in `try/catch` with `searchEmptyResults` and persisted `stats.accountGraphSync` unconditionally on `seed_classic`/Classic runs; added `configValidation.ts` warning for display-only credit caps and synced `.env.example` (`LEAD_PARK_WITHHELD=true`, `LEAD_ADAPTIVE_CENTROID_ENABLED=false`, `ACCOUNT_FIRST_ENGINE_MODE="seed_classic"`).
- **Reversible Live DB Repair & Round-1 Seed Slots *(seed slots removed 2026-12-30 in Option B)***: Created WAL-safe backup `.apex-data/backups/apex-crm-pre-step4-2026-12-28T08-08-37-152Z.sqlite` (`124.6 MB`) and `accounts_domain_quarantine_backup` (`1,208` rows: `300` Tier-A + `908` Tier-B); deleted `1,204` matching guessed `company_profiles`; preserved `intercom.com`, `growthvantagesolutions.com`, `humanintheloopservices.com`, `alexacom.com`, `procom.com`, `pahcom.com`, `integricom.com`, `societymarcom.com`; demoted `dom:therealworld.com` to `provisional`/`other`; updated `hq_country` on `253` accounts (`3,998 -> 4,218`, fixing `sayeefdigitaluk.com -> UK` and `asiapacificdistributorspty.com -> Australia`) and `size_band` (`0 -> 3`); zero rows deleted from `accounts` (`9,836`), `leads` (`6,007`, `5,548` linked), `account_facts` (`15,957`), or `match_scores` (`13,336`), `PRAGMA integrity_check: ok`. The Round-1+ Account Graph `seed_account_guard` slots added in this commit were removed in Option B (2026-12-30) after telemetry showed `0.097 ret/unit` (`3/57` finalists across 16 runs).
- **Verification**: Added `test/sessionD7253676AndLinkedInFixes.test.ts`; `npm run typecheck`, `npm run test:glyphs`, and full `npm test` (**1,534 pass / 0 fail** across 213 suites).

### 9.51 Option B: Unified Classic Pipeline + Post-Persist Entity Cache (2026-12-30)

After auditing 300 `mining_sessions` (`hybrid_seeded` returned 0 SQL hits, cost 3.19 vs 2.07 credits/lead, `d623a9c3` filled 54% vs Classic 70.9%, and `seed:exact_co` yielded 3/57 finalists at 0.097 ret/unit; wall-time speedup was driven by switching to `gemini-4-helium`), simplified back to a single Classic discovery pipeline with the Schema v32 Account Graph kept solely as a post-persist entity/dedupe cache:

- **Removed**: `accountFirstEngine.ts`, `shadowEvaluator.ts`, `factCardExtractor.ts` (`classifyTitleToSeniority` moved to `accountKey.ts`); `seed_classic` / `standalone` hybrid dispatch and `seed_account_guard` slots; `ACCOUNT_FIRST_ENGINE_ENABLED`, `ACCOUNT_HYBRID_FALLBACK_ENABLED`, `ACCOUNT_FIRST_ENGINE_MODE`, and `ACCOUNT_GRAPH_SHADOW_ENABLED` runtime gates. `backfill.ts` retained as an offline helper.
- **Query & Telemetry Parity (`searchSpec.ts`, `prospectContract.ts`, `strategist.ts`, `telemetry.ts`)**: Metro-rotated fallback queries on country-scoped briefs (preserving single-city verbatim and `open_global` zero-invention); `lane: "person"` kept for all 4 slots on `person_first` briefs; added `-inurl:pulse` to opt-in `excludeNonProfilePaths` (default `toLinkedInSearchQuery` unchanged; live 3-credit Tavily probe showed `-inurl:` yielded 0/30 `/in/` vs 5/30 baseline, so `retrieveStage.ts` was left untouched); added `llmEstimatedUsd` and `costBasis: "search_only" | "llm_and_search"` on `CostSummary` while keeping OmniRoute local models honestly priced at `$0`.
- **Docs**: Updated `.env.example`, `README.md`, and `docs/CODEBASE_INDEX.md`.

## 10. Recommended next actions

Updated 2026-11-26.


1. ~~**Industry-Agnostic Engine generalization.**~~ Done - open industry clusters, universal ISO geo, dynamic role extraction, brief-gated authority.
2. ~~**Candidate & Company Attribution Persistence.**~~ Done - Schema v26 `candidate_verdicts`, `company_profiles`, `company_attribution_verdicts`.
3. ~~**Provider-Affinity Dual Concurrency & Atria Reasoning Timeouts.**~~ Superseded by Byesu Primary (GPT-6.1) Architecture (9.24).
4. ~~**Merge to main and branch cleanup.**~~ Done - fast-forward merged to `main`, pushed to `origin/main`, secondary branch deleted.
5. ~~**Engine Audit Remediation (Packages 1-3)**~~ Done - all 17 audit findings resolved, 1,353 tests passing across 201 suites with 0 failures.
6. ~~**Refresh the README test badge**~~ - Done, badge simplified to `Lead_Engine-Passing-10B981` without stale hardcoded counts.
7. ~~**Watch the primary admission gate's precision/recall trade**~~ - Addressed by ADR-0017: `evaluatePrimaryAdmission` now includes enterprise admission protection via `isAgencyContract(contract)` to prevent false-positive withholding on corporate briefs.
8. ~~**Make the `<= 1.0` source guard EOL-agnostic (9.14)**~~ - Done (2026-11-25): updated `test/verifiedBugfixes.test.ts` to split lines with `/\r?\n/` (Section 9.14 / 9.42).
9. ~~**Decide the fate of the uncommitted Agent Brain path (9.22)**~~ - Done (2026-10-16): committed at `10c384b`, ASCII-cleaned, identity keys routed through `canonicalLinkedInIdentity`, and its heuristically-positive writes are demoted by the ADR-0015 grounded-write gate.
10. ~~**Re-sync README schema claims to v27 (9.23)**~~ - Done. Concurrency defaults aligned across `.env` and `.env.example` (`BYESU_CONCURRENT_SLOTS="8"`).
11. ~~**Re-pin this index when HEAD moves.**~~ Done - counts and architecture summary refreshed against the 2026-11-18 working tree (Schema v30); supersedes the earlier 2026-11-04 pin.
12. ~~**Re-run the full suite and record a real pass/fail total**~~ Done (2026-11-04): **1,385 pass / 0 fail**, exit 0 across 208 suites. The 2 failures identified on HEAD `f45170e` are remediated in `9.35`.
13. **Keep the `company_type` primary-phrase ordering pinned by test** - `9.31` fixed three extraction paths that could take slot 0 before the real vertical. `symbioticEntityParsing` and `freeTierYieldAndExclusions` cover two of them; the platform-status rejection (`LinkedIn active`) has no dedicated test yet.
14. ~~**Decide the fate of `STORAGE_ENCRYPTION_KEY`**~~ - Done (2026-11-04): deleted key from `.env.example` and `.env`; documented plaintext SQLite at-rest storage secured via loopback binding and OS file permissions (Option A). (See `9.35`.)
