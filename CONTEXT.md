# Apex CRM Domain Glossary

This document defines the core domain language used throughout the Apex CRM codebase.

---

### Discovery Session
A bounded execution run that locates, evaluates, enriches, and qualifies prospects matching a user's natural language prospecting brief.

### Prospect Contract
A deterministic or LLM-compiled specification derived from a prospecting brief. It defines strict hard requirements, soft signals, modality types, acceptable terms, and the decomposition mode.

### Identity Plane (Stream A)
The discovery dimension focused exclusively on persona and firmographic coordinates: job titles/roles, company types/names, and geographic locations. Used to generate high-recall LinkedIn profile queries.

### Intent Plane (Stream B)
The research dimension focused on real-world buying signals, hiring triggers, active tooling usage, and operational pain points on the open web, company websites, and LinkedIn post activity.

### Candidate Lead
An unverified or raw public profile observation discovered from web retrieval before formal evaluation.

### Qualified Prospect
A candidate that has satisfied all required contract criteria and decision-maker checks, backed by cited proof snippets.

### Finalist Judge
A multi-tier evaluation system that verifies candidate evidence against contract requirements using fast-path exact checks or bounded LLM judging.

### Pareto Frontier (Skyline)
A non-dominated subset of candidate leads that excel across multi-objective dimensions (authority, fit, intent, and evidence quality), reserved to prevent dilution by single-metric scoring.

### Reverse Flywheel
The feedback loop where open-web signal searches discover active hiring/tooling accounts, and dynamically generate targeted executive profile queries for decision-makers at those specific accounts.

### Domain-Clustered Multi-Armed Bandit (MAB)
A contextual Thompson-sampling and UCB scheduler that ranks and throttles query plan arms (`family|lane|provider`) partitioned by business domain cluster (e.g. `b2b_agency`, `b2b_saas`, `executive_coaching`) with exponential moving average time decay ($\lambda = 0.95$), binary outcome rate boosting (`lead_outcomes`), and explicit penalties for hard-failed candidates.

### Dynamic Semantic Query Expansion
A non-colliding fallback query planner that synthesizes multi-attribute candidate search queries using domain synonyms, tooling keywords, and pain signals from the prospect contract rather than rigid Cartesian permutation loops.

### Career Trajectory Discounted Cumulative Relevance (DCR)
An exponential recency decay and domain authority scoring model that evaluates past and current leadership roles across modern executive titles (Founders, C-Suite, Fractional CXOs, Practice Leads, RevOps/GTM Heads, and Principal Consultants).

### Site Probe Buying Signal Extraction
A multi-tier extraction engine that inspects target company root websites and deep subpaths (`/about`, `/team`, `/pricing`, `/case-studies`, `/careers`) to extract high-fidelity commercial signals (pricing models, customer case studies, tech stack badges, and active hiring roles).

### Global Corporate Entity Resolution
An alias-matching and normalization system that strips global corporate entity forms (`S.R.L.`, `S.A.S.`, `S.L.`, `AG`, `Pte Ltd`, `Sdn Bhd`, `Sp. z o.o.`, `ApS`, `Pty Ltd`) and regional branch designations (`EMEA`, `APAC`, `Global`, `Holdings`) to prevent company profile duplicates.

### Lean Adaptive Collection Capacity
A dynamic candidate sizing policy that sets search pool targets proportional to requested output limits (1.15x-1.25x cushion) with dynamic batch scaling (15-40 leads/round). Round budgets are derived by target size (default cap of 3 rounds for targets up to 30, 4 up to 50, 6 above), bounded by a hard ceiling of `MAX_COLLECTION_ROUNDS = 24`, and overridden by `LEAD_SEARCH_MAX_ROUNDS` when that is set (6 in the shipped configuration). Dynamic recovery extension (`discoveryEngine.ts`) can push round budgets up to `min(10, collectionCapacity.maxRounds + 2)` (or `LEAD_SEARCH_MAX_ROUNDS_EXTENDED_CEILING`) when late rounds actively produce candidates but effective qualified leads remain below the target cushion.

### Decoupled Early Shortlist Termination
A high-selectivity discovery exit check that terminates search rounds immediately when verified candidate volume satisfies target limits, decoupled from literal keyword substring heuristics.

### Two-Tier Intent & Site Enrichment
Phase 4 company website intent and Phase 5 LinkedIn post intent probing run inside `selectStage.ts` on the top candidate pool ($\lceil \text{targetLimit} \times 1.5 \rceil$ by effective score) so all 4 Pareto dimensions (role fit, company match, seniority authority, intent signal) are fully informed during selection. Full company site probing (`enrichStage.ts`) runs on the shortlisted candidate pool ahead of finalist judging in the `StageName` order, with normalized bare-host caching, extracting verified business context and commercial signals without duplicate external calls.

### Deterministic Pre-Filter Gate (Stage 2.5)
A zero-latency, non-LLM filtration boundary positioned immediately after SERP retrieval and observation fusion. It drops known CRM duplicates (via SQLite identity keys in 0ms), filters out non-LinkedIn items when individual profiles are required, strips HTML boilerplate and cookie banners from snippets, and safely bypasses the extraction LLM when zero viable items remain.

### Upstream CRM Negative Feedback & Metro Saturation Avoidance
A closed-loop query optimization mechanism that extracts existing company domains from the CRM database and injects them directly into Tavily's `exclude_domains` parameter. It also monitors metropolitan saturation ($\ge 15$ leads in CRM, including JSON-extracted `profile.location` and `profile.city` fields) and seeds cross-session `discovered_companies` to steer query generation toward unmined secondary tech clusters while equipping the LLM strategist with negative search operators (`-"Known Agency"`).

### Consolidated Site Probing
Target company website inspection is consolidated in `enrichStage` (ahead of finalist judging in the `StageName` order) with normalized bare-host caching. In ~250ms per company, it fetches root page meta description or title to inject verified business context and commercial signals into candidate profiles without duplicate network calls.

### Deterministic Role Triage
An instant 0ms pre-judge classification that identifies and discards individual contributors (`intern`, `staff engineer`, `ml engineer`, `data scientist`, `recruiter`, `account executive`) from finalist judging when the contract strictly demands executive, founder, or partner-level decision makers. Title acronyms (`MD`, `VP`, `CTO`, `CRO`) are expanded to canonical forms before matching so abbreviated executive titles are not mis-triaged.

### OmniRoute Primary Routing & Queue Policy (ADR-0016, supersedes ADR-0014, amended by ADR-0017, ADR-0018 and ADR-0019)
The core routing and concurrency invariant governing all LLM interactions in the discovery engine (`server/services/llm.ts`). OmniRoute proxying `gemini-helium-medium` is the Tier 1 primary LLM provider across all stages (contract, extraction, judge, post-intent, copilot) up to `OPENAI_CONCURRENT_SLOTS` concurrent requests (8 by default, achieving full parity with Byesu). Legacy `gemini-4-hydrogen-sonar` (HTTP 404 after OmniRoute update on 2026-12-28) and deprecated Gemini 3.8 tags alias to `gemini-helium-medium` in `sanitizeModelName`. Byesu (`gpt-6.1-sol`) operates as the Tier 2 secondary fallback provider (`BYESU_CONCURRENT_SLOTS=8`). Failsafe providers (Groq and OpenRouter/Mistral) form Tier 3, invoked only when both primary and secondary providers are genuinely marked OUT (fatal authentication failure 401, exhausted quota HTTP 429, or consecutive fatal circuit-breaker trips). Workloads multiplex via high-concurrency distributed micro-batching across all 8 slots (`LEAD_EXTRACTION_CHUNK_CHARS=8000`, `LEAD_EXTRACTION_MAX_BLOCKS_PER_CHUNK=3`, `LEAD_EXTRACTION_COALESCE_TARGET=6`, `LEAD_EXTRACTION_COALESCE_MS=600`, `FINALIST_JUDGE_MICRO_BATCH_SIZE=3` in calibrated `.env` / code default `1` when unset, `COMPANY_ATTRIBUTION_BATCH_SIZE=6`, `LEAD_EXTRACTION_CONCURRENCY=8`, `FINALIST_JUDGE_CONCURRENCY=8`, and attribution concurrency up to 8). Stage reasoning effort is calibrated (`high` default on judge, env-overridable via `LLM_JUDGE_REASONING_EFFORT=medium`; `medium` on `contract`, `post_finalist_judge`, and `agent_harness`; `low` on `strategist`, `extraction`, `company_attribution`, `intent_signals`, `post_intent`, and `enrich`). Dynamic `stageFloor` values are `judge: 20,000` (overridable via `LLM_JUDGE_MIN_OUTPUT_FLOOR=10000`), `contract: 6,144`, and `strategist: 0` (preventing empty headroom timeout inflation). Provider rate limits track `reset_seconds` and `model_cooldown` via `providerRateLimitBackoffUntil` to pause dispatch during cooldown windows and prevent cascading 429 loops. Slot utilization is observable via `/api/llm-health` (`activeSlots`/`slotLimit`) and per-stage queue sums in the round critical-path telemetry.

### Query Understanding Layer (`queryUnderstanding.ts`)
A deterministic complexity classifier that labels each brief `vague | standard | rich` with an ambiguity score and missing-slot list (`role`, `geo`, `industry`, `seniority`, `signal`). It drives vagueness-aware retrieval depth, task sizing, and the interactive (`needs_clarification`) vs headless (expander fallback) clarification gate. Long briefs are salience-compressed before prompt injection instead of mid-phrase truncation.

### Zero Default-Invention Rule (`resolveGeo`)
When a brief specifies no geography, the engine returns `geo=open_global` with no `countryAnchor` and no metro hubs. Two-character ISO country codes colliding with English pronouns or prepositions (`us`, `me`, `am`, `in`, `is`, `at`, etc.) require explicit prepositional context, uppercase casing, or metro cues before anchoring geography. City-only geographies (`London`, `Berlin`) resolve to their parent country and metro anchor without allowing the vertical slot to equal the location.

### Alias-First Matching (`aliasMap.ts`)
A zero-network, synchronous normalization map (roles, ISO geographies/regions, company types, tools) used in hot loops (`fuseStage`, `evidenceSelection`, `finalistJudge`) and contract grounding (`sourceAppearsInBrief`). `aliasIncludes` performs symmetrical bidirectional token and phrase normalization (`MD` <-> `managing director`, `US` <-> `united states`, `CEO` <-> `chief executive officer`, `UK` <-> `united kingdom`) with 0ms latency, while contract role matchers accept plural persona forms (`CEOs`, `Presidents`, `VPs`) without leaking roles into `company_type`.

### Complexity-Aware Query Rewriter (`queryRewriter.ts`)
A bounded (max 3) zero-yield recovery policy that replaces single-retry ablation as the second chance: `vague` and `standard` briefs broaden by dropping low-signal tokens while skipping Tier-1 immutable identity anchors (`person_role`, `company_type`, `industry`), and `rich` briefs relax the lowest-salience covered non-Tier-1 hard requirement (preferring `person_location` before `company_type`). Rewritten queries dispatch on both credit-reservation and standard execution paths, threading `demotedRequirementId` into coverage tracking.

### Quantized Semantic Centroids (MAB)
The domain-clustered MAB pools Thompson-sampling priors by 24 persistent deterministic buckets (`centroid_<cluster>_<00-23>`, FNV-1a over the normalized brief) instead of raw embedding vectors, so repeated brief shapes converge instead of permanent cold-start. `contract_guard` tasks are treated as non-optional correctness constraints: only non-guard tasks are trimmed by the `maxTasks+2` cap, ensuring 100% hard-requirement coverage survives pruning.

### Contract-Aware Ranking (`rankLeadForFinalSelection`)
Final selection scoring takes the contract into account: hard-requirement coverage dominates with a `1.2x` spread and soft-signal coverage actively boosts (`0.4x`), replacing the previous hard-only rank where soft nuance was invisible.

### LLM Completion Cache (`llm_completion_cache`)
A durable, prompt-hash-keyed cache in front of the LLM gateway (`server/services/llm.ts`). Repeat completions (strategist rounds, identical extraction chunks) are served from SQLite instead of the provider, with per-entry `expires_at` TTL and periodic `purgeLlmCacheExpired` sweeps. It targets the dominant share of session wall clock previously lost to repeated LLM latency.

### Gated Company Attribution (`companyAttribution.ts`)
A bounded LLM attribution step that verifies a discovered company actually fits the brief before prospects are attributed to it. It classifies the company's business model (`client_services_agency`, `software_saas`, `e_commerce`, ...), checks query alignment (`matches_brief | adjacent | contradicts`), and emits `verified_fit | unverified | disqualifying_contradiction` verdicts grounded in a verbatim evidence quote. Business-model contradictions gate candidates out before judge tokens are spent.

### Deterministic Profile Quality Gates (`profileQuality.ts`)
Zero-LLM quality gates shared by dataset-dossier and SERP candidates: social-proof parsing (followers/connections/influencer), company-page and ghost-profile detection, and wrong-vertical agency detection. Single source of truth for `checkStrictContradiction` in the Finalist Judge (with `b2b_saas` contradictions scoped to company and industry fields so past-career bio mentions do not false-fail) so both candidate origins face identical gates at zero token cost.

### Strict Evidence Citation Grounding (`EVIDENCE_GROUNDING_MODE`)
The verification rule governing finalist judging (`strict` by default). Every LLM `pass` verdict on a contract requirement must cite a resolvable evidence passage whose quote matches via exact, alias-normalized, or polarity-guarded fuzzy matching (`0.7 * windowOverlap + 0.3 * setOverlap`, rejecting windows with stray negators such as `not`, `no`, `never`, `former`, `ex-`). Passes without grounded citations degrade to `unknown` (`fabricatedPass`), while explicit hard-requirement failures (`identityFails > 0 || contextFails > 0`) always take precedence as `hard_fail`.

### Location Provenance Separation (`_locationProvenance`)
The provenance boundary distinguishing a prospect's personal location from a company headquarters address scraped during website probing (`_locationProvenance = 'company_site'`). Company-derived locations are provided to the semantic judge as context but are excluded from `hasStrictStructuredMatch` for `person_location` hard requirements. Evidence-extracted URLs (`evidence_url`) must share a meaningful token with the company name before site probing to prevent press domains (e.g. TechCrunch) from being scraped as company sites.

### Annotate-Only Post-Intent Enrichment
The execution model for Phase 5 LinkedIn post SERP research (`linkedinPostIntent.ts`): enrichment annotates selected finalists in map order without re-sorting or cutting the finalist list. Snippet recency parsing supports both full and abbreviated markers (`2d ago`, `1w ago`, `3mo ago`, `1y ago`, `2h ago`), and undated snippets default to a neutral 45-day age (`UNKNOWN_AGE_DAYS = 45`) so undated text never receives a synthetic recency boost.

### CRM Workflow Field Preservation
The persistence rule in `upsertLeadInExistingTransaction` (`server/db.ts`) that protects human-managed CRM state (`stage`, `reviewStatus`, `nextAction`, `notes`) during engine re-persistence. When a discovery session re-encounters an existing lead, objective profile and score fields are refreshed while human workflow fields remain untouched unless `forceOverwrite: true` is explicitly supplied.

### Binary Outcome Feedback (`lead_outcomes`)
The closed-loop disposition table (schema v23/v24 with `scope_key` attribution) recording `positive` (`KEEP`, `VERIFIED`, `CONVERTED`, `CLOSED_WON`, `MEETING BOOKED`, `REPLIED`) and `negative` (`REJECT`, `REJECTED`, `LOST`, `UNQUALIFIED`) transitions. Outcome events update both the global outcome rate boost in `scoreAdaptiveArm` and cluster-scoped `query_performance` counters via top-level `discoveryFamily` and `discoveryLane` attribution.

### Provider Slot Concurrency (ADR-0014, superseded as primary by ADR-0016)
The provider concurrency model implemented in `withProviderFallback` (`server/services/llm.ts`). It enforces independent request concurrency limits per provider (`OPENAI_CONCURRENT_SLOTS=8` for the OmniRoute primary, `BYESU_CONCURRENT_SLOTS=8` for the Byesu secondary). While a provider has free slots, calls dispatch to it up to its full slot count; when its slots are saturated, calls queue cleanly in the in-memory provider slot queue rather than overflowing to failsafes. Groq and OpenRouter/Mistral serve only when both primary and secondary are marked OUT - this strict failsafe gating policy prevents customer prospect data from leaking to external fallback models on simple busy states or parse errors. OmniRoute (`gemini-helium-medium`) is the Tier 1 primary; Byesu (`gpt-6.1-sol`) is Tier 2.

### Dynamic Timeout Scaling & Cloudflare Safety Ceiling (ADR-0014, amended by ADR-0016, ADR-0017, ADR-0018, ADR-0019)
The dynamic timeout calculation (`computeByesuDynamicTimeoutMs`, retained name) applied to both the OmniRoute primary and Byesu secondary. It enforces a 75,000ms minimum floor and a 115,000ms hard ceiling (`CLOUDFLARE_MAX_TIMEOUT_MS`) on Cloudflare-bounded endpoints, scaling dynamically with estimated input tokens and requested output token budget. Per ADR-0016 the ceiling is decoupled for non-Byesu targets (OmniRoute), and per ADR-0019 single-candidate finalist judging scales to a 180s-210s dynamic base respecting caller `requestedTimeoutMs` without artificial 120s or 180s clamping. This prevents deep reasoning on dense Tier 3 candidate profiles from timing out while strictly guaranteeing Cloudflare targets never trigger edge 524 gateway timeouts.

### Cross-Provider Judge Retry Escalation (ADR-0019)
The adaptive retry routing architecture in `judgeStage.ts` and `plannerRouting.ts` (`resolveJudgeRetryProviderOrder`). When an initial single-candidate judge evaluation on OmniRoute times out or encounters a transient error, the retry immediately escalates across providers with `tierProviderOrder: ["byesu", "primary", "openrouter", "groq"]`. Byesu (`gpt-6.1-sol`) executes the retry with diverse upstream infrastructure, rescuing candidates in ~30-50s without repetitive timeouts or unwarranted downgrades to unverified status.

### Nuance-Preserving Evidence Assembly (ADR-0018)
The multi-anchor contextual windowing engine in `finalistJudge.ts` (`extractNuancedEvidenceWindows`). Raw profile scans are expanded to 24,000 characters without premature pre-truncation. Rather than naively slicing around a single match or stripping profile categories (recommendations, certifications, awards, education), it generates merged $\pm 350$-character contextual windows around all distinct contract terms across the entire profile, preserving subtle signals (e.g. specific tool workflows or cost sensitivity mentioned in client recommendations) with zero data loss.

### Industry-Agnostic Engine
The generalized discovery architecture (`prospectContract.ts`, `defaultRoles.ts`, `geo.ts`, `scoring.ts`, `adaptiveScheduler.ts`) that removes hardcoded client-services/agency/SaaS constraints. Roles, seniority levels, and business domains are extracted dynamically for any vertical (e.g. healthcare, legal, manufacturing, biotechnology). Agency-specific qualification rules and executive authority scoring apply only when explicitly requested in the user's brief.

### Universal ISO Country Resolution (`geo.ts`)
The standardized geographic coordinate system utilizing ECMAScript's native `Intl.DisplayNames`. It automatically recognizes and normalizes all 249 ISO 3166-1 alpha-2 countries and regions while guarding against English two-letter pronoun collisions (`us`, `in`, `me`, `am`, `at`), ensuring global brief coverage without synthetic US anchor invention.

### Candidate Verdict Cache (`candidate_verdicts`)
The persistent SQLite Schema v30 cache storing LLM pass and hard-fail evaluations indexed by canonical LinkedIn identity key (`identity_key`), requirement hash (`requirement_hash`), and evidence hash (`evidence_hash`). When a prospect candidate is re-encountered in subsequent rounds with identical qualification evidence, previous judge determinations are reused in 0ms without re-invoking the judge LLM.

### Company Profile & Attribution Persistence (`company_profiles`, `company_attribution_verdicts`)
The persistent company taxonomy tables in SQLite Schema v30. `company_profiles` stores verified business models, industry classifications, offerings, and verified evidence quotes for scraped company domains. `company_attribution_verdicts` stores per-brief qualification verdicts, eliminating duplicate LLM company-fit evaluations across multiple candidates from the same organization.

### Cross-Round Retrieval Cache (`retrievalCache.ts`)
A query-hash-keyed cache layer built on the `enrichment_cache` table (`getSearchCacheEntry` / `upsertSearchCacheEntry` in `server/db.ts`, keyed `serp:<normalized-query>` with a fixed SERP fingerprint) with configurable TTL (`LEAD_RETRIEVAL_CACHE_TTL_DAYS`, default 3 days). Identical search queries (e.g. initial persona or location searches) are retrieved in 0ms from SQLite rather than consuming external search provider credits or network latency.

### Multi-Tier Company Entity Resolution (`verifyStage.ts`)
A 4-tier resolution engine that prevents `missing_company_entity` rejections for verified business owners and partners who write value-proposition headlines (e.g. "Founder & CEO | Helping B2B companies scale with AI"). Tier 1 parses explicit headline delimiters (`at`, `@`, `|`, `-`); Tier 2 extracts website domain stems from verified personal links; Tier 3 parses semantic brand names from vanity LinkedIn URLs; and Tier 4 applies an **Independent Practice Designation** for verified owners offering client services.

### Independent Practice Designation (`isProvisionalEntity`)
A provisional entity attribution (`[FullName] (Independent Practice)`) assigned to verified decision makers (owners, founders, managing partners) whose headlines confirm client services/advisory/solutions when no explicit corporate brand can be extracted. Prevents false-negative discards at the verification gate while queuing the prospect for downstream domain discovery.

### Probabilistic Market Saturation & Soft Repulsion (`querySignature.ts`, `planStage.ts`)
A continuous saturation index ($S_{market} \ge 0.60$) based on duplicate rates recorded in SQLite per query signature and geography. For geographically flexible briefs (e.g. "in USA, Canada"), the strategist applies soft repulsion to saturated Tier-1 metros and boosts unvisited secondary hubs. For locked single-metro briefs (e.g. "in Toronto only"), it preserves the target city and pivots dynamically into vertical sub-niche specialization (e.g. "healthcare AI", "legal automation firm") to break the duplicate wall without violating user intent.

### First-Class Checkpoint Segregation (`discoveryEngine.ts`, `server/db.ts`)
The post-judging checkpoint architecture that cleanly segregates verified results: `acceptedLeads` strictly holds 100% qualified prospects (`verdict === 'qualified' | 'qualified_partial'`), while `disqualifiedCandidates` captures deterministic pre-triage drops, LLM hard fails, and unjudged candidates with exact failure reasons and scores. This ensures CRM views display clean leads while session audit tools retain full funnel visibility.

### Dual-Channel Company Signal Ingestion (`extractStage.ts`)
An ingestion pathway that routes non-person search results containing rich organizational intelligence directly into `signalStore.addCompanySignal(...)` instead of discarding them. Discovered companies and client contexts are preserved in the cross-session knowledge graph to fuel downstream account-level discovery and reverse flywheels.

### Mining-Feedback-Driven Development (MFDD) (ADR-0008)
The empirical engineering methodology where pipeline architecture, pre-filter gates, and LLM model routing are derived directly from live discovery session telemetry, rejection reason distributions, and real candidate payloads rather than theoretical assumptions or isolated mocks. Demonstrated by the elimination of headline company entity drops via multi-tier resolution and the 12x reduction in query planning latency.

### Non-Destructive Server Duplicate Consolidation
The CRM lead deduplication mechanism (`handleServerMergeLead` via `/api/leads/:winnerId/merge/:duplicateId`) that combines winner and duplicate records into a single canonical entry. Merges tags, appends notes, migrates activity audit trails and outreach drafts, and archives or resolves duplicate identity records in SQLite without discarding historical CRM data.

### Numeric Env Clamping (`clampEnvInt`, `clampEnvFloat`)
The rule for reading a numeric environment variable in the engine (`server/leadSearch/sessionHelpers.ts`). A finite value always clamps to the nearest bound, so a below-minimum setting lands on `min` and an above-maximum setting lands on `max`. Only an unset or non-numeric value falls back to the hardcoded default. Before 2026-10-29 a below-minimum value silently fell back instead of clamping, which meant an operator could set a floor of 0 with a negative number and quietly get the default instead.
### Company Type Primary Phrase Selection (`prospectContract.ts`)
The rule that decides which phrase becomes the `company_type` requirement `sourcePhrase`. The primary is `extractedCompanyTypes[0]`, so candidate ordering is the contract: the `[Role] of <verticals>` capture (`openCompanyMatch`) is emitted first, then the comma/conjunction segment loop. Three guards keep non-verticals out of slot 0 - a Pattern-B prefix capture containing a role word or ending in a dangling conjunction is rejected (`"Founder or"`), platform status phrases are rejected (`"LinkedIn active"`, `"Twitter presence"`), and a segment that ends in a known metro has its location tail stripped so the vertical survives (`"consultancies in Manchester"` -> `consultancies`).
### Multi-Preset CSV Export (`csvExport.ts`, `ExportModal.tsx`)
The prospect export surface. `src/utils/csvExport.ts` defines four declarative presets - `outreach` (contact + icebreaker fields), `crm` (stage, review status, next action, notes), `diagnostic` (scores, verdicts, rejection reasons), and `legacy` (the original flat column set) - as `ExportColumnDef` tables, plus CSV/TSV serializers and a `sanitizeFormulaInjection` guard that neutralizes leading `=`, `+`, `-`, and `@` cells. Derived-field extractors (`extractCleanDomain`, `extractSeniorityLevel`, `extractIcebreakerQuote`, `getLeadPriorityTier`, `extractHiringOrSourceUrl`, `extractIntentCategoryLabel`, `extractDecisionMakerLabel`, `splitFullName`) compute export-only columns without mutating stored leads. The same module backs both the client modal and `GET /api/leads/export`, so browser and API exports are byte-identical for a given preset and filter set.
### Lead Activity Audit Timeline
The append-only chronological activity log (`lead_activities` table and `GET /api/leads/:id/activities`) recording life-cycle events including lead creation, discovery session ingestion, manual edits, stage movements, deduplication merges, and outreach generation. Surfaced in the Lead Drawer with relative timestamps and event-specific metadata.

### Persistent Job Tab Lifecycle (`mountedJobTabs`)
The client-side tab mounting strategy in `App.tsx` that maintains long-running or stateful workspaces (e.g. `outreach`, `workspace`, `inventory`) mounted in the DOM using CSS visibility (`hidden={activeTab !== tab}`) rather than unmounting them on tab switches. Protects in-flight LLM generations, drafted copy, and unsaved form modifications from being aborted or lost when navigating between CRM views.

### Primary Concurrency & Micro-Batching (ADR-0009, ADR-0014, ADR-0016, ADR-0017)
The discovery mining latency optimization across extraction (`extractStage.ts`) and evaluation (`judgeStage.ts`). Based on empirical analysis of LLM calls demonstrating ~36.9 tokens/sec sequential generation and $R^2 = 0.94$ token-to-latency scaling:
1. **Primary Concurrency**: Concurrent provider slots with in-memory request pooling and queue backpressure. Primary concurrency is powered by OmniRoute (`gemini-helium-medium`) across 8 parallel slots: `OPENAI_CONCURRENT_SLOTS=8`, `LEAD_EXTRACTION_CONCURRENCY=8`, `FINALIST_JUDGE_CONCURRENCY=8`, with Byesu (`gpt-6.1-sol`, `BYESU_CONCURRENT_SLOTS=8`) as the Tier 2 secondary fallback provider.
2. **Micro-Batching & Coalescing**: Micro-chunks extraction blocks to <= 3 profiles (`LEAD_EXTRACTION_MAX_BLOCKS_PER_CHUNK=3`, `LEAD_EXTRACTION_CHUNK_CHARS=8000`) with coalesced early-wave buffering (`LEAD_EXTRACTION_COALESCE_TARGET=6`, `LEAD_EXTRACTION_COALESCE_MS=600`), company attribution at `COMPANY_ATTRIBUTION_BATCH_SIZE=6` (`12,000`-char shared budget -> `2,000` chars/company), and finalist judging calibrated to `FINALIST_JUDGE_MICRO_BATCH_SIZE=3` (`LLM_JUDGE_REASONING_EFFORT=medium`, `LLM_JUDGE_MIN_OUTPUT_FLOOR=10000` in `.env`, preserving code defaults when unset).
3. **Guardrails**: Integrated configuration validation (`configValidation.ts`) checking concurrency and micro-batch bounds at server startup.



### Dev-Server HMR Reload Containment (ADR-0010)
The development-mode guarantee that unprompted full-page reloads cannot detach an active discovery session. Vite's browser client calls location.reload() unconditionally on HMR websocket drops and on full-reload broadcasts for non-graph watched files, and the inline hmr: { server } in server.ts overrides vite.config.ts (which made DISABLE_HMR inert). The containment strategy: (1) server.ts gates both ws and hmr on DISABLE_HMR so the kill switch is real; (2) vite.config.ts watch.ignored covers runtime writes (**/*.sqlite*, **/*.log, **/*.tmp, **/*.bak, **/scratch/**) since Vite force-reloads when a changed watched file maps to zero modules; (3) HMR socket upgrades/closes are logged on the shared listener; and (4) any residual forced reload is made lossless - ScrapeWorkspace.tsx marks the running session id in sessionStorage (apex-active-mining-session-id) and App.tsx force-mounts the workspace (plus persisted apex-mounted-job-tabs) so the existing mount effect re-attaches to the live server-side session. Guards live in test/hmrReloadGuard.test.ts; client-side vite:beforeFullReload listeners are provably ineffective (Vite discards listener return values).

### Streaming Enrichment-Judge Seam (ADR-0012)
The round-pipeline overlap that removes the enrichment phase barrier from the critical path. EnrichStage fires an onTargetsReady(leads) hook at each enrichment completion point (unselected targets upfront, pro-waterfall per target, batch scrape per batch, retry per target, unenriched remainder); discoveryEngine submits those leads to a live rolling pool (liveRollingPool.ts, one group at a time, each group parallelized at judge concurrency) that runs evaluateIncrementalJudgeBatches per group while the remaining enrichment continues. The seam is quality-preserving because the judge prompt never contains site-probe signals (evidenceSelection reads only evidence blocks and snippets) and the primary admission gate reads judge verdicts and company attribution, so pre-probe verdicts are identical to post-probe ones; a drain-time survivedEnrichment re-check prevents committing leads that enrichment later rejected. The on/off gate (LEAD_PIPELINE_STREAMING_JUDGE) was graduated and hard-deleted on 2026-10-17; streaming is now unconditional and only the readiness tunables (LEAD_STREAMING_JUDGE_BATCH_TARGET, LEAD_STREAMING_JUDGE_FLUSH_MS) remain.

### Evidence Signature Hash & Market-Slice Caches (ADR-0012)
The cross-session cache leverage layer. computeEvidenceHash (candidateVerdicts.ts) hashes evidence ids plus normalized lengths rather than full text, so a re-scraped profile's re-worded evidence block reuses the prior candidate_verdicts row instead of re-judging. buildRetrievalSignatureKey (retrievalCache.ts) keys SERP results at the market-slice grain (role class, org class, geo anchor, top topic tokens) alongside the exact-query key, so near-duplicate queries across rounds and sessions share results. The in-memory planCache.ts (LRU, 64 entries, 6h TTL) skips the strategist LLM call when the domain cluster, search spec, target, task sizing, metro-saturation, signal companies, known entities, prior query count, and missing-requirement state all match a previously generated plan - gated to non-speculative, non-recovery, post-first, non-stall rounds, with the existing dedupe/signature-exhaustion filters still applied downstream.

### CRM Saturation Response & Reverse-Flywheel Injection (ADR-0012)
The saturated-market escape in planStage. The share of the previous round's rejections that were duplicate_existing_lead is computed each round; at 50% or more (and not metro-locked) the task boost rises to 2.0x, the saturated-metro threshold tightens from 20 to 10 CRM leads, a CRM-saturation directive is injected into the strategist prompt, and 1-3 account-lane flywheel queries (buildAccountFlywheelItems) are appended targeting decision-makers at companies discovered with hiring/tooling signals in the signal store, instead of re-mining the same persona surface.

### Adaptive Judge Concurrency & Micro-Batching (ADR-0017)
The judge-stage sizing rule (`judgeStage.ts`): `min(8, max(FINALIST_JUDGE_CONCURRENCY, freePrimarySlots))`, where free slots come from the live provider slot maps. An explicitly configured `FINALIST_JUDGE_MICRO_BATCH_SIZE` is authoritative (calibrated to `3` in `.env` with `LLM_JUDGE_REASONING_EFFORT=medium` and `LLM_JUDGE_MIN_OUTPUT_FLOOR=10000` after session `13b9e069` showed `96.8%` reasoning overhead on `high`).

### Retrieval-Extraction Streaming Seam (ADR-0013)
The round-pipeline overlap that removes the retrieval barrier from the critical path. `retrieveStage` fires an `onQuerySettled` hook per query as its search completes; `discoveryEngine` fuses that batch immediately and submits it to an early-extraction live pool that runs `executeExtractStage` per wave while the remaining queries still search. The final pass fuses the remainder (early items excluded by object identity so `rawCandidates` stays exact) and extracts only what the early waves did not; `provisionalLeads` is the concatenation of early and final profiles. Wave failures un-mark their items so the final pass retries them. The on/off gate (`LEAD_STREAMING_EXTRACTION`) was graduated and hard-deleted on 2026-10-17; streaming is now unconditional.

### Coalesced Streaming Judge Submissions (ADR-0013)
The readiness-buffering rule for the ADR-0012 judge seam: ready leads are buffered up to `LEAD_STREAMING_JUDGE_BATCH_TARGET` (default 3) or flushed after `LEAD_STREAMING_JUDGE_FLUSH_MS` (default 120ms) so enriched candidates are judged in micro-batches of ~3 rather than one candidate per call, and the pool runs two groups at once (bounded by the 8 primary provider slots: OmniRoute / Byesu). The buffer always flushes before drain. The seam's on/off gates graduated on 2026-10-17.

### Delta Lead Hydration (ADR-0013)
The client hydration model in `LeadContext.tsx`: an id-keyed hydration map plus a server updated_at high-water mark. Rehydrates fetch the leads endpoint with `updatedSince=<mark>` and merge only changed rows, transferring KB instead of the full ~24MB payload set (a ~0.5s main-thread freeze at 2.8k leads); a row-count mismatch falls back to a full refetch. Per-lead derived values (dedupe keys, search text) are cached by lead id and invalidated by `updatedAt|revision`, so unchanged leads cost nothing on rehydration.


### Canonical LinkedIn Identity (`canonicalLinkedInIdentity`)
The centralized identity constructor in `server/services/linkedinEvidence.ts` that normalizes all LinkedIn URLs, vanity handles, and raw usernames into standard lowercase `linkedin:<slug>` wire format. All hand-rolled regex splits and slug extractions across the 11 engine stage and discovery modules route through this pure helper to prevent resume desynchronization or cross-round duplication.

### Grounded Engine-Write Invariant (ADR-0015)
The persistence-level invariant in `server/db.ts` (`hasGroundedQualification`) enforcing that any engine write (`isEngineWrite === true`) must either have a valid `candidate_verdicts` cached verdict or a qualified verdict supported by a non-empty requirement quote. Uncited heuristic writes automatically demote to `reviewStatus: 'UNREVIEWED'`, `nextAction: 'NONE'`, and `tier: 'TIER 3: WATCH'`, with an audit entry written to `lead_activities` (`type: 'ungrounded_write_demotion'`). Non-engine writes (CSV/manual imports) are preserved without demotion.

### Telemetry Prompt Version Stamping
Explicit semver prompt versions (`EXTRACT_PROMPT_VERSION = 'v1.0.0'`, `JUDGE_PROMPT_VERSION = 'v1.0.0'`, `STRATEGIST_PROMPT_VERSION = 'v1.0.0'`) stamped directly into `summarizeLLM`, `MiningTraceEvent`, `metadata.promptVersion`, and `LlmStageLogEntry` without DDL alterations. Enables audit tracking and historical prompt regression analysis.

### Golden Replay Regression Gate (`test/replayGate.test.ts`)
Automated regression harness running sanitized session checkpoints (`test/fixtures/replay/target-met.json`, `test/fixtures/replay/multi-round-stall.json`) through deterministic mock ports. Pins funnel conversion consistency (`rawCandidates >= extractedLeads >= acceptedLeads >= qualifiedLeads >= selectedLeads`), score stability bounds, grounded-write enforcement, constraint ablation on universal failures, and token/cost envelopes.

### Clausal Intent Tail Isolation (`prospectContract.ts`)
The syntactic preprocessing step in deterministic contract compilation that detects conversational or behavioral intent tails (e.g. `who post about...`, `interested in...`, `focused on...`, `specializing in...`, `scaling with...`, `building...`, `using...`) before company or industry entity segmentation. Trailing clauses are excised from firmographic entity names and converted into soft `signal` requirements (`addWithAlternatives('signal', ...)`), preventing contaminated search queries while preserving nuanced ranking context.

### Prepositional Company Disambiguation (`prospectContract.ts`)
The structural grammar parser separating functional leadership roles (`[Role] of [Discipline/Function]`, such as "Head of Sales" or "Director of Engineering") from true employer associations (`at [Company]` or `with [Company]`). Prevents functional discipline nouns from leaking into `company_name` or `company_type` constraints.

### Admission Gate Enterprise Protection (`judgeStage.ts`)
The contract-aware qualification guard in `evaluatePrimaryAdmission` that checks `isAgencyContract(contract)` and contract archetypes before evaluating candidate admission. Corporate enterprise decision-makers targeting non-agency briefs are protected from false-positive withholding when their company model is not an agency, ensuring legitimate enterprise candidates proceed smoothly to selection.

### OmniRoute 429 Cooldown & Reset Tracking (`llm.ts`)
The dynamic rate limit backoff system in `server/services/llm.ts` that tracks provider-level cooldown windows via `providerRateLimitBackoffUntil`. When an upstream provider (such as OmniRoute or OpenAI) returns HTTP 429 with `reset_seconds`, `retry-after`, or a `model_cooldown` error payload, provider queue dispatch is paused until the cooldown expires, eliminating cascading 429 loops and rapid slot starvation across concurrent workers.

### LinkedIn Domain Rejection & Website Rescue (`leadDedupe.ts`, `extractStage.ts`)
The candidate identity sanitation boundary that rejects LinkedIn handles containing top-level domain extensions (`.com`, `.ai`, `.org`, `.io`, etc.) in `isValidLinkedInHandle`. When an extracted profile URL represents an organizational domain rather than a personal profile, `extractStage.ts` discards the corporate handle and rescues the URL into `contactDetails.website`, preventing ghost company records from entering the CRM as individuals.

### SQLite Storage Security
Provider credentials and search checkpoints are stored in local SQLite (`.apex-data/apex-crm.sqlite`) without transparent application-layer encryption. Security relies on local loopback binding (`127.0.0.1`), strict OS file system permissions on the data directory, and excluding the database and `.env` from source control.

### Batch SERP Retrieval (`brightDataSearchBatch`)
The 5-query parallel retrieval mechanism in `server/services/brightdata.ts` that dispatches chunks of up to 5 `search_schema` objects via FastMCP `search_engine_batch`. Integrates atomic credit accounting, native Page 2 pagination (`page: 1`), and ADR-0013 `onQuerySettled` streaming callbacks to slash Stage 2 retrieval latency by 60-75% while preserving sticky Bing bot-challenge fallback.

### Cryptographic Nonce Envelope Unwrapping
The security sanitization boundary in `server/services/brightdata.ts` (`unwrapBrightDataUntrustedContent`) that uses a cryptographic backreference regex (`=====UNTRUSTED_<nonce>_BEGIN=====\n...\n=====UNTRUSTED_<nonce>_END=====`) to strip safety nonces from FastMCP tool results before JSON parsing, eliminating deserialization syntax errors across the credit-covered MCP tool surface (10 tools under v4.10 / ADR-0023).

### Zero-Cost Schema.org Extraction (`siteProbe.ts`)
The non-LLM structured data extractor in `server/leadSearch/siteProbe.ts` (`extractSchemaOrgSignals`) that parses `<script type="application/ld+json">` payloads from HTML already retrieved during company site probing. Extracts verified `legalName`, `founders`, `headcount`, `location`, and social URLs without marginal API or token expense, appending them to candidate evidence while preserving `lead.evidence` object integrity.

### LLM Mid-Body Read Timeout Guard (`withBodyTimeout`)
The read-concurrency safety invariant in `server/services/llm.ts`. While standard fetch timeouts protect until initial HTTP response headers resolve, unchunked and streamed response body reads (`res.text()` and `res.json()`) can stall indefinitely if an upstream provider hangs mid-stream. `withBodyTimeout` races the body read promise against an explicit timeout timer and signal listener, throwing an `LLMStallError` and ensuring provider concurrency slots are released in the `finally` block of `runOn` without slot starvation.

### Empty-200 SERP Self-Healing (`isEmptyBodySerpTransientError`)
The automated retry classifier in `server/services/brightdata.ts`. When Bright Data's SERP proxy answers HTTP 200 with an empty body or unparseable JSON without a challenge snippet, the error is classified as `empty_body_transient`. `executeBrightDataSearchWithEmptyBodyRecovery` recognizes this transient condition and automatically executes a single retry after a short pause, transparently self-healing momentary provider hiccups.

### Terminal JSON Error Boundary
The server-wide error handling boundary mounted on `/api` and `/api/v1` in `server.ts`. An arity-4 middleware `(err, req, res, next)` intercepts unhandled exceptions thrown by `/api` routes and returns structured JSON `{ apiVersion: 1, error: ... }` with appropriate HTTP status codes instead of Express's default HTML error pages. Unmatched `/api` paths get a JSON `404 { apiVersion: 1, error: "Not found." }` (mounted after the routers, before the SPA catch-all), and 5xx responses return a generic `Internal server error`/`INTERNAL_ERROR` (internal messages are not echoed to clients).

### SQLite Migrations 28-30 & Compound Covering Index
The transactional schema migrations in `server/db.ts`. Migration 28 safely encapsulates legacy MCP column backfills and creates a compound covering index `idx_leads_stage_created` on `leads(stage, created_at DESC, updated_at DESC)` (the always-run boot DDL was updated to match, and Migration 28 drops/recreates the index for databases created before v28). Migration 29 re-keys pre-v29 `name_company:` identity rows (and `lead_identity_conflicts`) to the canonical `normalizeCompanyName` spelling used by the identity-key writers, dropping legacy rows whose canonical key is already owned by another identity row. Migration 30 adds `cost_usd`, `reasoning_tokens`, `cached_tokens`, and `prompt_version` to `llm_stage_logs` (with `queue_wait_ms` folded into the baseline DDL) for per-stage cost and token accounting. This provides sorted pagination for stage-filtered CRM queries, repaired cross-path dedup symmetry, and model-aware telemetry.

### Dedupe Identity Normalization (harmonized across all key producers)
The alignment of `name_company:` identity keys across the stack (`db.ts` writers and readers, `fuseStage.ts`, `discoveryEngine.ts` (`candidateStableId`, `normalizeCandidateKey`), `agentBrainRunner.ts`, `src/utils/leadDedupe.ts`). All producers emit `normalizeCompanyName`-normalized company segments (legal/regional suffixes stripped), and Migration 29 re-keys pre-v29 `lead_identities` rows and conflict rows to the same canonical spelling (legacy rows whose canonical key is already owned are dropped). `readExistingIdentityKeys` re-derives `leads`-column keys with the same normalization, so CRM-duplicate detection agrees with the writer path across historical and current rows.

### NaN-Safe Numeric Parsing & Bounded Environment Clamps
The defensive numeric parsing standard across `discoveryEngine.ts`, `sessionHelpers.ts`, `scoring.ts`, and all stage modules. Replaces unguarded `Math.max(Number(...))` and `parseInt` expressions with `boundedNumber` and `clampEnvInt`. Non-numeric or invalid environment inputs (e.g. `NaN`, `null`, `undefined`) gracefully fall back to safe architectural defaults instead of zeroing out candidate scoring or aborting slices.

### Conflict Resolution Settle Invariant
The frontend optimistic concurrency guarantee in `src/context/LeadContext.tsx`. When a lead update encounters an HTTP 409 revision conflict, an interactive diff dialog opens. If the user dismisses the dialog via Escape key, close button, or backdrop click, the pending resolution promise automatically resolves with the current server lead state (`keep_server` / rollback). This permanently unblocks the lead's serial mutation queue, ensuring leads are never left uneditable or undeletable after an uncommitted conflict modal.

### Partial Bulk Chunk Preservation
The fault-tolerant bulk write protocol in `src/context/LeadContext.tsx`. During chunked batch operations (`handleBulkLeadsAdded`, `handleUpdateLeadsStage`, `handleDeleteLeads`), earlier chunks that successfully committed to the SQLite database are preserved in local React state even if a later chunk fails; only chunks that did not commit are rolled back. The client does not trigger an automatic server rehydration on partial failure - divergence is corrected by the next rehydrate (focus/interval delta sync or full-store refresh), not inline. Revision-guard conflicts (`requireRevisionIfExists`) are surfaced as an info toast with the conflict count and conflicted ids are excluded from committed chunks, so they roll back consistently with failed chunks instead of lingering as phantom successes.

### Bulk Revision Enforcement (`requireRevisionIfExists`)
The optimistic-concurrency guard in `server/db.ts` (`upsertLeadInExistingTransaction`) that mirrors PATCH `/leads/:id`: an update to an existing row without an integer `revision` is rejected as a per-item conflict (`LeadRevisionConflictError`) rather than silently overwriting server state. Enforced for bulk writes by default (`POST /leads/bulk` passes `requireRevisionIfExists: true`); bypassed only by an explicit `forceOverwrite: true`, which retains its original meaning (bypassing CRM workflow-field preservation, G15) and no longer disables revision checks anywhere. Engine writes (`isEngineWrite: true`) keep their semantics unchanged.

### Provider Queue Bound & Aging Promotion (`LLM_MAX_QUEUE_WAITERS`, `LLM_QUEUE_AGING_PROMOTION_MS`)
The bounded block in `server/services/llm.ts` that replaces the unbounded provider slot wait-queue. `waitForProviderSlot` rejects new waiters with `ProviderQueueFullError` when the configured bound is reached (default 250; `LLM_MAX_QUEUE_WAITERS`), so an unbounded backlog of mining retries can never live-lock provider capacity silently. `pumpProviderSlotWaitQueue` additionally promotes any waiter that has been queued longer than the anti-starvation window (default 30s; `0` disables; `LLM_QUEUE_AGING_PROMOTION_MS`) into the interactive section, so an unbounded stream of interactive traffic cannot indefinitely starve background waiters.

### Socket Error Guard & SSE Disconnect Cleanup (`server/socketGuard.ts`)
The extracted client-disconnect hygiene module shared by `server.ts` and the mining-sessions SSE stream route in `server/routes/api.ts`. It exports `isClientSocketAbortError` (ECONNRESET/EPIPE/premature-close classifier), `createSocketErrorGuard()` (HTTP middleware that suppresses benign disconnect noise with a per-socket WeakSet de-dupe), `handleHttpClientError` (destroy reset sockets silently, plain 400 otherwise), and `attachDisconnectCleanup` (registers request/response error supressors plus idempotent `doUnsubscribe` teardown that strips socket error listeners and `drain`/`close` handlers). The module exists so the test suite exercises the production wiring (`test/serverResilience.test.ts`) instead of an inline reimplementation.

### Duplicate-Collision Threshold Ladder (`server/leadSearch/pipelineThresholds.ts`)
The single source of truth for the CRM-duplicate collision rates used to throttle recall in `retrieveStage` (Tavily clamp at 0.2, page-2 SERP fetch at 0.3), stall detection in `stallLadder` (0.4, exported as `STALL_DUPLICATE_RATE_THRESHOLD`), and `planStage` novelty compaction (0.2). Previously these were magic literals; the ladder is intentionally asymmetric and each rung is tied to a different decision.

### Model-Aware Cost & Token Accounting (`telemetry.ts`, `server/services/llm.ts`, Schema v30)
`estimateLLMCostUsd` prefers `DEFAULT_MODEL_COST_PER_1M` (covering active `gemini-helium-medium`/`high`/`low` at `$0` local OmniRoute, `devstral-2512`, and `qwen/qwen3.8-27b` alongside legacy replay entries including `gemini-4-hydrogen-sonar`) over the legacy provider-level rate table (environment overrides still win). Streaming and non-streaming usage details carry `reasoningTokens`/`cachedTokens` through `LLMUsage` and `LLMProviderAttempt` into the Schema v30 `llm_stage_logs` columns (`cost_usd`, `reasoning_tokens`, `cached_tokens`, `prompt_version`). `CostSummary` additionally reports `searchCredits` (Tavily/Bright Data call counts) and `searchCostUsd`, folding search spend into `estimatedUsd` and `costPerAcceptedLead`.

### Account-First Entity Graph & Hybrid Cascade (`server/leadSearch/accountGraph/`, Schema v32, default ON)
The account-first architecture in `server/leadSearch/accountGraph/` (`accountKey.ts`, `backfill.ts`, `icpSpec.ts`, `factCardExtractor.ts`, `shadowEvaluator.ts`, `accountFirstEngine.ts`, `hybridCoordinator.ts`) runs **ON by default** via the unified `seed_classic` mode (`ACCOUNT_FIRST_ENGINE_MODE="seed_classic"`, `ACCOUNT_FIRST_ENGINE_ENABLED=true`, `ACCOUNT_HYBRID_FALLBACK_ENABLED=true`; `standalone` is frozen as deprecated opt-in). Schema v32 adds `accounts`, `account_facts`, `icp_specs`, `match_scores`, and nullable `leads.account_id`. In `seed_classic`, verified graph accounts reserve up to 2 Round-1+ `seed_account_guard` slots in `planStage.ts` (distinct from noisy scraped `discovered_companies`, which remain gated to `crmSaturationDominates || round >= 2`), and Classic winners sync back into the graph with strict grounding (`verifyEvidencePassage(...).valid`), `domainProvenance` gating (`companyDomain: ""` when guessed), `normalizeSizeBand`, and precedence-ranked `resolveAccountHqCountry` (ccTLD > legal/name marker > attribution HQ > strict lead majority vote). Live DB was reversibly repaired on 2026-12-28 (`accounts_domain_quarantine_backup`: `300` Tier-A + `908` Tier-B unbacked synthesized domains quarantined, `1,204` matching `company_profiles` removed, `0` rows deleted from `accounts`/`leads`/`account_facts`/`match_scores`, `hq_country` populated/corrected on `253` accounts -> `4,218` total, `PRAGMA integrity_check: ok`).

### Canonical LinkedIn Profile URLs & Safe Liveness Check (`linkedinEvidence.ts`, `linkedinLiveness.ts`)
`normalizeLinkedInUrl()` remains unchanged for pinned dedupe compatibility, while persistence write sites (`extractStage.ts`, `verifyStage.ts`) call `toCanonicalLinkedInProfileUrl()`, which strictly requires `/in/<slug>` (blocking `/pulse/` article slugs and bare strings) and emits `https://www.linkedin.com/in/<slug>`. Before persisting the final `<=20` leads, `annotateLeadsLinkedInLiveness()` runs a plain HTTP `HEAD`/`GET` probe (`redirect: "manual"`, 3s timeout, **no** cookies/stealth/CAPTCHA bypass; default ON, opt-out via `LINKEDIN_LIVENESS_CHECK_ENABLED=false`) marking `contactDetails.linkedinUrlStatus = "dead"` only on explicit `404`/`410`/redirect-to-`/404` while keeping `403`/`999`/`429`/timeout as `"unknown"`. Dead links fall back to LinkedIn People Search in `LeadTable.tsx` and show a `"Link may be dead (404)"` badge in `LeadDrawer.tsx`.

### Two-Tier Location Resolution (`locationResolution.ts`)
Recovers empty lead locations without violating ADR `_locationProvenance = 'company_site'` isolation: Tier 1 (`inferred_from_qualification`) parses clean city/country from passing non-`e_company_attr` `person_location` quotes (rejecting service-area phrasing); Tier 2 (`company_site`) falls back only to quote-verified structured `companyAttribution.hqCountry`.


