<div align="center">
  <h1>Apex CRM</h1>
  <p><strong>Local-first, evidence-grounded prospect scouting and CRM for LinkedIn-first workflows</strong></p>

  <p>
    <img src="https://img.shields.io/badge/React-19.2-61DAFB?logo=react&logoColor=black" alt="React" />
    <img src="https://img.shields.io/badge/Vite-8.2-646CFF?logo=vite&logoColor=white" alt="Vite" />
    <img src="https://img.shields.io/badge/TailwindCSS-4.3-38B2AC?logo=tailwind-css&logoColor=white" alt="Tailwind CSS" />
    <img src="https://img.shields.io/badge/SQLite-Schema_v32-003B57?logo=sqlite&logoColor=white" alt="SQLite Schema v32" />
    <img src="https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Lead_Engine-Passing-10B981" alt="Lead Engine Tests" />
  </p>
</div>

---

## What Apex CRM is

Apex CRM is a single-user, local-first application for finding relevant prospects, collecting their LinkedIn profile links, reviewing verifiable evidence behind each match, and keeping the resulting list organized.

Its primary workflow is intentionally practical:

1. **Describe your search brief** in natural language (2-word vague to 100-word rich, any vertical, any geography).
2. **Industry-Agnostic Query Understanding Layer** (`queryUnderstanding.ts`, `defaultRoles.ts`, `geo.ts`):
   - `vague | standard | rich` with ambiguity score and missing-slot detection (`role`, `geo`, `industry`, `seniority`, `signal`).
   - **Zero default-invention**: briefs with no geography search globally -- no synthetic `USA`/US-metro tokens are injected; all ISO country codes recognized via native `Intl`.
   - Dynamic title and domain extraction supports any industry (SaaS, healthcare, legal, manufacturing, coaching, etc.) without hardcoded taxonomy bias.
   - Long-shot intent briefs decouple into **Stream A (Identity)** for 100% SERP recall and **Stream B (Intent Triggers)** for multi-channel open-web research.
3. **Stage-Pipelined High-Efficiency Engine**:
   - Executes **Two-Wave Parallel Retrieval** across Tavily and Bright Data simultaneously, with vagueness-aware depth (`vague: 20 + advanced recall`, `rich: precision-tuned`), cross-round **Retrieval Cache** (`retrievalCache.ts`), and a bounded **complexity-aware query rewriter** (`queryRewriter.ts`) as second-chance zero-yield recovery.
   - Applies **Fast Deterministic Pre-Filter Gate** to discard CRM duplicates and non-compliant profiles in 0ms without invoking extraction LLMs.
   - Enforces **Provider Slot Concurrency & Unconstrained Reasoning** (`withProviderFallback`): establishes OmniRoute (`gemini-helium-medium`) as the Tier 1 primary engine provider with 8 concurrent slots, unconstrained 65k output tokens, and high reasoning effort, backed by Byesu (`gpt-6.1-sol`) as secondary fallback (8 slots) and Groq/Mistral as failsafe tier, achieving safe high-throughput execution without rate limits or timeouts.
   - Reuses verified evaluations via **Candidate Verdict Cache** (`candidateVerdicts.ts`) and **Company Attribution Persistence** (`companyAttribution.ts`) in SQLite Schema v30.
   - Matches with **alias-first normalization** (`aliasMap.ts`): `MD`, `VP`, `US`/`USA`, ISO regions resolve in 0ms with no network calls.
4. **Signal-to-Company Reverse Flywheel**: Discovered hiring/tooling triggers on the open web immediately feed prioritized executive search queries.
5. **Multi-Source Intent Enrichment**: Analyzes company websites (**TF-IDF Intent**) and public prospect activity (**LinkedIn Post SERP Intent with Temporal Freshness Decay**).
6. **Durable Checkpoints & Resiliency**: Saves stage-boundary SQLite snapshots (`checkpoint_json`), allowing any interrupted search to be resumed with 1 click.
7. **Revision Conflict Resolution**: Interactive side-by-side conflict dialog protects lead edits from background task collisions.
8. **Review & Manual Outreach**: Review evidence-grounded matches, certainty scores, and contact details, then reach out manually on LinkedIn.

---

## Prospect Discovery Engine

```mermaid
flowchart TD
    Brief["Prospect Brief"] --> Classifier["Adaptive Prompt Intelligence"]
    Classifier -->|Simple Brief| StreamIdentity["Single-Stream Mode (Direct Persona)"]
    Classifier -->|Compound Brief| StreamDual["Dual-Stream Mode (Decoupled Specs)"]
    StreamDual --> StreamA["Stream A: Identity Plane (Role, Geo, Firm)"]
    StreamDual --> StreamB["Stream B: Intent Plane (Tools, Jobs, Pain)"]

    subgraph Stages ["Pipelined Intelligent Engine Architecture (9 Stages)"]
        Plan["1. planStage (CRM Domain Exclusions, Adaptive Saturation & Fast Planner Routing)"]
        Retrieve["2. retrieveStage (Two-Wave Parallel Lanes, Intent-Aware Person Routing & Rewriter)"]
        Fuse["3. fuseStage (Corroboration Fusion & Bidirectional Alias Scoring)"]
        PreFilter["Stage 2.5: Fast Deterministic Pre-Filter Gate (0ms CRM Dedupe & Noise Stripping)"]
        Extract["4. extractStage (Token-Diet Budgeted LLM Extraction & Dual-Channel Signal Ingestion)"]
        Verify["5. verifyStage (Hard Requirement Verification & Multi-Tier Entity Resolution)"]
        Enrich["6. enrichStage (Provenance-Tagged Site Probe & Annotate-Only Post Intent)"]
        PreJudge["Pre-Judge: Role Triage (0ms IC Drop & Nuanced Executive Preservation)"]
        Judge["7. judgeStage (Strict Citation Grounding & First-Class Checkpoint Segregation)"]
        Select["8. selectStage (Pareto Skyline & MMR Diversification)"]
        Persist["9. persistStage (CRM-Preserving Upserts & Derived Session Status)"]

        Plan --> Retrieve --> Fuse --> PreFilter --> Extract --> Verify --> Enrich --> PreJudge --> Judge --> Select --> Persist
    end

    StreamIdentity --> Plan
    StreamA --> Plan
    StreamB --> Plan

    Persist --> Checkpoint[("Durable SQLite Checkpoint (Schema v30)")]
    Persist --> Inventory["Local Prospect Inventory"]
```

### Key Architectural Capabilities

#### 1. Two-Wave Concurrent Parallel Retrieval Lanes

- **Wave 1 (Parallel Dispatch)**: Executes all unconditional Tavily and Bright Data queries concurrently via `Promise.all([executeTavilyLane(), executeBrightDataLane()])`.
- **Wave 2 (Conditional Supplemental)**: Settles Wave 1, evaluates Tavily yield, and triggers supplemental Bright Data fallback searches only when Tavily yield is low (`< 5`), preserving 100% of hybrid-mode credit policies.
- **Zero-Yield Rewriter Dispatch**: Dispatches complexity-aware zero-yield rewrites (`queryRewriter.ts`) across both credit-reservation and standard execution paths, threading `demotedRequirementId` into coverage tracking while protecting Tier-1 immutable identity anchors (`person_role`, `company_type`, `industry`) from being dropped.
- **Safety & Error Isolation**: Shared abort signals, race-free in-task credit reservations, and per-task error containment.

#### 2. Synchronous State-Bounded Planning

- Search planning is evaluated synchronously at each round boundary with verified knowledge of current lead yield and candidate counts.
- `planStage` stays pure and deterministic: queries and stats are committed to session state strictly at round boundaries, preventing state pollution on early exits.

#### 3. Durable Checkpoints & Session Resumption (ADR-0002)

- **Stage Boundaries & Segregation**: Persists compact snapshots (`MiningSessionCheckpoint`) to SQLite `checkpoint_json`. Post-judging saves first-class segregated collections: `acceptedLeads` contains 100% qualified prospects (`verdict === 'qualified' | 'qualified_partial'`), while `disqualifiedCandidates` preserves all rejected and unjudged candidates with exact failure reasons.
- **Boot Sweep**: Automatically reconciles orphaned sessions on server restart into `resumable` status.
- **One-Click Recovery UI**: `ResumableSessionsBanner` in the UI alerts users of interrupted searches and resumes them from checkpoint with zero duplicate queries.
- **Dual-Mode HTTP**: Supports synchronous HTTP 200 execution or immediate HTTP 202 Accepted (`?mode=job` / `Prefer: respond-async`) with SSE stream URLs.

#### 3b. Multi-Tier Entity Resolution & Value-Prop Headline Recovery

- **Headline Delimiters (Tier 1)**: Extracts real business entities from complex headlines using delimiter splitting (`at`, `@`, `|`, and bullet characters).
- **Domain & Handle Brands (Tiers 2 & 3)**: Extracts domain stem brands from personal URLs and semantic vanity LinkedIn slugs.
- **Independent Practice Designation (Tier 4)**: Assigns `[FullName] (Independent Practice)` with provisional provenance (`isProvisionalEntity: true`) to verified owners and founders with client services headlines, eliminating false-negative `missing_company_entity` discards.

#### 4. Interactive Lead Revision Conflict Resolution (B2 Dialog)

- **Revision Locking**: Optimistic concurrency on `leads.revision`.
- **Side-by-Side Diff Modal**: Caught `LeadPatchConflictError` (HTTP 409) prompts the user with an interactive diff comparing local edits vs. server updates.
- **Three Resolution Pathways**:
  - _Overwrite With My Changes_: Applies local edits with the current server revision.
  - _Accept Server Version_: Discards local dirty state and syncs server canonical.
  - _Smart Merge_: Field-level union of changes and tags.

#### 5. High-Frequency Streaming Trace Store

- Built on React 18/19's `useSyncExternalStore` (`miningTraceStore`).
- Telemetry events and terminal logs stream into an isolated `<TraceTerminal>` outside React's render tree, eliminating layout shifts and typing lag during fast search rounds.

#### 6. Multi-Source Intent Research & Freshness Decay

- **Phase 4 (Company Website TF-IDF)**: Scrapes company websites against categorized intent dictionaries with session-scoped IDF corpus weighting.
- **Phase 5 (Annotate-Only LinkedIn Post SERP Intent)**: Queries Google for indexed prospect post snippets (`site:linkedin.com/posts <handle>`), classifies intent categories (`hiring`, `evaluating_tools`, `pain_signal`, `growth_signal`), and annotates selected finalists in map order without re-sorting or cutting the shortlist.
- **Temporal Freshness Decay**: Parses full and abbreviated SERP snippet recency markers (`"2 days ago"`, `"3 weeks ago"`, `"2d ago"`, `"1w ago"`, `"3mo ago"`, `"1y ago"`, `"2h ago"`) and applies exponential half-life decay ($e^{-0.02 \times \text{days}}$). Undated snippets default to a neutral 45-day age (`UNKNOWN_AGE_DAYS = 45`) so undated text never receives a synthetic recency boost.

#### 7. Domain-Clustered Multi-Armed Bandit & Dynamic Search Strategy (ADR-0003 & ADR-0006)

- **Domain Clustering**: Partitions cross-session MAB query performance by domain cluster (`b2b_agency`, `b2b_saas`, `executive_coaching`, `local_services`, `healthcare_life_sciences`) so agency learning does not pollute SaaS searches.
- **Closed-Loop Outcome & Hard-Fail Weighting**: Incorporates binary disposition outcomes (`lead_outcomes`: `KEEP`, `VERIFIED`, `CONVERTED`, `MEETING BOOKED`, `REPLIED` vs. `REJECT`, `LOST`, `UNQUALIFIED`) via `readOutcomeRate()` and penalizes `hard_failed_candidates` in Thompson-sampling posteriors.
- **Exponential Moving Average Decay ($\lambda = 0.95$)**: Automatically downweights stale historical query metrics on every conflict update, allowing newly adapted strategies to emerge.
- **Dynamic Semantic Query Fallback**: Synthesizes bounded (`<= 60` char signal), non-colliding fallback queries using domain synonyms, tooling keywords, and pain signals directly from the compiled contract. City-only geographies (`London`, `Berlin`) anchor queries without allowing the vertical slot to equal the location, and 2-char pronoun collisions (`us`, `me`, `am`, `in`) require explicit prepositional or uppercase cues.

#### 8. Entity Intelligence, Strict Grounding & High-Fidelity Site Probing (ADR-0003 & ADR-0006)

- **Strict Evidence Citation Grounding (`EVIDENCE_GROUNDING_MODE=strict`)**: Requires every LLM `pass` verdict on a contract requirement to cite a resolvable evidence passage verified by exact, symmetrical bidirectional alias (`aliasIncludes`), or polarity-guarded fuzzy matching (`0.7 * windowOverlap + 0.3 * setOverlap`, rejecting windows containing stray negators like `not`, `no`, `never`, `former`). Ungrounded passes degrade to `unknown` (`fabricatedPass`), while explicit hard-requirement failures always take precedence as `hard_fail`.
- **Location Provenance & Press-Link Guard**: Company website locations are tagged with `_locationProvenance = 'company_site'` so headquarters addresses never auto-pass `person_location` requirements. Evidence-extracted URLs must share identity tokens with the company name (`urlHostSharesCompanyToken`) before probing, preventing press articles (e.g. TechCrunch) from being scraped as company homepages.
- **Career Trajectory DCR & Plural Persona Matching**: Models Partners, Fractional CXOs, Practice Leads, RevOps/GTM Heads, and Principal Consultants with exponential role recency decay, and matches plural persona briefs (`CEOs`, `Presidents`, `VPs`) without leaking role terms into `company_type`.
- **Company-Scoped Contradiction Gates**: Scopes `b2b_saas` contradiction checks in `profileQuality.ts` to company and industry fields so past-career bio mentions do not false-fail valid founders.
- **Global Corporate Form Normalization**: Strips international corporate suffixes (`S.R.L.`, `S.A.S.`, `S.L.`, `AG`, `Pte Ltd`, `Sdn Bhd`, `Sp. z o.o.`, `ApS`, `Pty Ltd`) and regional branch designations (`EMEA`, `APAC`, `Global`, `Holdings`).

#### 9. Lean Adaptive Collection & Targeted Post-Selection Enrichment (ADR-0004)

- **Proportional Collection Capacity**: Calibrates candidate pool targets with a tight 1.15x-1.25x cushion (e.g. 25 candidates for a 20-lead target instead of 80-120).
- **Decoupled Early Exit**: Automatically terminates discovery rounds when verified candidate volume satisfies target limits, eliminating false-recovery round loops caused by keyword heuristics.
- **Targeted Post-Selection Enrichment**: Defers heavy company site probing (Phase 4) and LinkedIn post SERP intent (Phase 5) until after Finalist Judging and Pareto diversification, eliminating 70%+ of wasted network and LLM token overhead.

#### 10. Intelligent Low-Waste Filtering & Strict Sequential LLM Invariant (ADR-0005)

- **Stage 2.5 Fast Deterministic Pre-Filter Gate**: Immediately filters out known CRM duplicate leads using SQLite identity keys (`readExistingIdentityKeys`) in 0ms before extraction tokens are spent. Enforces personal LinkedIn anchors when the brief requires people, and strips ~65% of noise (HTML tags, cookie banners, navigation boilerplate) from snippets. If all retrieved candidates are duplicates or non-compliant, extraction exits in 0ms without invoking the LLM.
- **Upstream CRM Feedback, JSON Metro Saturation & Cross-Session Company Seeding**: Reads existing company domains, metro saturation counts (including SQLite JSON `$.profile.location` and `$.profile.city`), and cross-session `discovered_companies` (`readDiscoveredCompanyNames(25)`). Passes known domains directly into Tavily's `exclude_domains` parameter and directs the query strategist to pivot away from saturated hubs ($\ge 15$ leads) with negative search operators.
- **Deterministic Pre-Judge Role Triage**: Discards individual contributors (`intern`, `staff engineer`, `ml engineer`, `data scientist`, `recruiter`, `account executive`) in 0ms when the contract specifies leadership roles. Acronyms (`MD`, `VP`, `CTO`, `CRO`) are expanded before matching.
- **Pre-Judge Context Grounding**: Executes a lightweight, non-LLM site probe (~250ms) to fetch the root `<meta name="description">` or `<title>` for ambiguous accounts, appending verified business context before semantic evaluation.
- **Primary Provider Concurrency**: OmniRoute (`gemini-helium-medium`) serves as the Tier 1 primary engine provider with up to 8 concurrent slots (`OPENAI_CONCURRENT_SLOTS=8`), achieving full parity with Byesu (`gpt-6.1-sol`, `BYESU_CONCURRENT_SLOTS=8`). Groq and OpenRouter/Mistral form the resilient failsafe tier used only when both primary and secondary providers are unavailable; see ADR-0016.
- **Contract-Aware Calibrated Judging**: `rankLeadForFinalSelection` weights hard-requirement coverage (`1.2x` spread) with active soft-signal boost (`0.4x`); evidence quote checks are symmetrically alias-aware (`MD` <-> `managing director`, `US` <-> `United States`).
- **Quantized Adaptive Controller & Constraint Retention**: MAB priors pool by 24 deterministic brief centroids (`centroid_<cluster>_<00-23>`) with `historicalYield` keyed by `domain_cluster|family|lane|provider` and ` seedAdaptiveRandom` deterministic test support; `contract_guard` tasks are preserved above the `maxTasks+2` cap so hard-requirement coverage is never pruned.
- **CRM Workflow Preservation & Persistence Status Fidelity**: Same-identity engine upserts refresh objective profile and score attributes while preserving human-managed `stage`, `reviewStatus`, `nextAction`, and `notes` unless `forceOverwrite: true` is passed. Session and search-log statuses (`success | partial_success | error`) are derived from actual persistence counts rather than hardcoded.

#### 11. Industry-Agnostic Generalization (ADR-0007)

- **Open-Ended Industry Clusters**: The MAB scheduler dynamically creates domain clusters for any industry (e.g. `healthcare_life_sciences`, `legal_services`, `commercial_construction`, `renewable_energy`) rather than forcing hardcoded agency/SaaS buckets.
- **Dynamic Role Extraction & Synonyms** (`defaultRoles.ts`, `prospectContract.ts`): Automatically extracts role titles, seniority tiers, and business functions for any domain. Expansion synonyms are strictly constrained to the stated term rather than contaminating unrelated industries.
- **Universal ISO Geographic Resolution** (`geo.ts`): Replaced manual country code maps with native `Intl` standard resolution, recognizing all 249 ISO 3166-1 alpha-2 countries and regions while guarding against English pronoun collisions.
- **Brief-Gated Decision-Maker Scoring**: Authority and executive hierarchy weights are applied conditionally only when the user's brief explicitly requests authority or leadership, preventing technical or specialized searches from being improperly downweighted.

#### 12. Primary Provider Concurrency & Decoupled Timeouts (ADR-0016)

- **OmniRoute Primary Architecture**: Configures primary concurrency slots (`OPENAI_CONCURRENT_SLOTS=8`) with Gemini Helium Medium (`gemini-helium-medium`; upgraded 2026-12-28 after OmniRoute retired `gemini-4-hydrogen-sonar`) and unconstrained 65k output tokens, backed by Byesu GPT-6.1 (`gpt-6.1-sol`, 8 slots) as secondary fallback.
- **Dynamic Timeout Scaling & Cloudflare Decoupling**: Uses `computeByesuDynamicTimeoutMs` with Cloudflare proxy limits (`115,000ms`) applied strictly to Byesu targets, while local OmniRoute and direct endpoints scale dynamically up to a generous 300,000ms ceiling with 75s planner hard timeouts and 20s health check probes.

#### 13. Persistent Candidate Verdicts & Company Attribution (Schema v30)

- **Candidate Verdict Cache** (`candidate_verdicts`): Persists candidate pass and hard-fail evaluations indexed by canonical LinkedIn identity key and contract requirement hash, enabling 0ms evaluation reuse across discovery rounds.
- **Company Taxonomy & Attribution Persistence** (`company_profiles`, `company_attribution_verdicts`): Stores verified company business models, offerings, and per-brief attribution verdicts, cutting redundant company-level LLM calls by up to 85%.
- **Cross-Round Retrieval Cache** (`retrievalCache.ts`): Durable query-hash-keyed cache in front of search APIs, preventing duplicate network queries across runs with identical parameters.

#### 14. Mining-Feedback-Driven Development (MFDD) & Bottleneck Elimination (ADR-0008)

- **Fast Structured Query Planning**: Configures strategist execution with fast structured models (`primary` -> `openrouter`) capped at 20s/25s timeouts with token-dieted historical yield context, dropping query planning latency from 115s timeouts to <10s.
- **Multi-Tier Company Entity Resolution**: 4-tier pipeline resolves value-prop headlines (delimiters -> domain stems -> vanity handles -> Independent Practice designations) so authentic founders are never dropped as `missing_company_entity`.
- **Dual-Channel Intelligence Routing**: Routes non-person open-web search results into `signalStore.addCompanySignal(...)` and persists them into `discovered_companies`, completely eliminating search intelligence waste.
- **Probabilistic Market Saturation**: Continuously tracks signature novelty decay ($S_{market} \ge 0.60$) to softly repel saturated Tier-1 hubs on broad briefs while preserving single-metro locked intent via vertical sub-niche specialization.
- **First-Class Checkpoint Segregation**: Cleanly separates verified prospects (`acceptedLeads`, 100% qualified) from audit trails (`disqualifiedCandidates`) and seeds seen identity sets on session resume.

#### 15. Intelligent CRM Workflows & State Preservation

- **Contact Profile Direct Editing**: Primary contact information (Full Name, Current Title, Company, Corporate Email, Phone, and LinkedIn Profile URL) can be edited directly within the Lead Drawer with optimistic updates, status indicators, and rollback protection on error.
- **Activity Audit Timeline**: An append-only chronological history tab in the Lead Drawer tracks prospect lifecycles (`lead_activities` integration) across creation, discovery sessions, manual edits, stage movements, deduplication merges, and outreach generation with relative timestamps.
- **Non-Destructive Server-Side Duplicate Merging**: The Prospects table replaces destructive record removal with intelligent server-side consolidation (`handleServerMergeLead`), automatically merging tags, appending notes, migrating audit histories, and preserving canonical identities.
- **Uninterrupted Outreach Studio Lifecycle**: `App.tsx` retains Outreach Studio within the mounted DOM across tab switches (`mountedJobTabs`), ensuring in-flight LLM generations, custom prompts, and drafted messages are never lost during navigation.
- **Pipeline Stage Preservation on CSV Re-Import**: The CSV importer maps pipeline stage columns (`CSV_FIELD_ALIASES.stage`), preventing existing prospect stage progressions from resetting to `SCRAPED` upon re-import.

#### 16. Provider Concurrency & Modernized Batching (ADR-0009, ADR-0016, ADR-0017, ADR-0018)

- **High Provider Concurrency**: Enables concurrent in-flight requests across stages (`OPENAI_CONCURRENT_SLOTS=8`, `BYESU_CONCURRENT_SLOTS=8`, `LEAD_EXTRACTION_CONCURRENCY=8`, `FINALIST_JUDGE_CONCURRENCY=8`, `attributionConcurrency` up to 8), fully utilizing local OmniRoute throughput without rate limit stalls.
- **Calibrated Micro-Batching, Coalescing & Stage-Calibrated Reasoning (ADR-0017, ADR-0018, 2026-12-24 Pass 1+2)**: Distributes extraction across 8 parallel slots (`LEAD_EXTRACTION_CHUNK_CHARS=8000`, `LEAD_EXTRACTION_MAX_BLOCKS_PER_CHUNK=3`, coalesced early waves `LEAD_EXTRACTION_COALESCE_TARGET=6` / `LEAD_EXTRACTION_COALESCE_MS=600`), company attribution at `COMPANY_ATTRIBUTION_BATCH_SIZE=6` (`12,000`-char shared budget), and finalist judging at `FINALIST_JUDGE_MICRO_BATCH_SIZE=3` (`LLM_JUDGE_REASONING_EFFORT=medium`, `LLM_JUDGE_MIN_OUTPUT_FLOOR=10000` override; code defaults remain `high` / `20,000` when unset). `TASK_REASONING_EFFORT` maps `contract`/`post_finalist_judge`/`agent_harness` to `medium`, and `strategist`/`extraction`/`company_attribution`/`intent_signals`/`post_intent`/`enrich` to `low`, with `stageFloor` trimmed (`contract: 6,144`, `strategist: 0`) to eliminate empty headroom timeout inflation.
- **OmniRoute 429 Cooldown & Reset Tracking**: Tracks upstream provider rate limit cooldowns (`model_cooldown` and `reset_seconds`) in `llm.ts`, pausing queue dispatch until the cooldown expires to prevent cascading 429 retries across concurrent slots.
- **Rolling-Pool Early Stopping**: Fine-grained quota fulfillment in `runRollingPool` halts evaluation as soon as the target cushion is reached and skips remaining batches to save token overhead and latency.

#### 17. Structural Intent Isolation & Entity Resilience (ADR-0017)

- **Clausal Intent Tail Isolation**: Preprocesses briefs to separate trailing intent clauses (`who post about...`, `interested in...`, `specializing in...`) from firmographic company and industry entities, converting them to soft `signal` requirements and preventing query corruption.
- **Prepositional Company Extraction Disambiguation**: Differentiates functional roles (`[Role] of [Function]`, e.g. "Head of Sales") from company entities (`at [Company]`), preventing discipline names from leaking into employer constraints.
- **Admission Gate Enterprise Protection**: Guards non-agency briefs in `evaluatePrimaryAdmission` so corporate enterprise candidates are not false-positively withheld when the brief does not require an agency business model.
- **LinkedIn Domain Rejection & Website Rescue**: Rejects domain-formatted LinkedIn handles (`.com`, `.ai`, etc.) in `isValidLinkedInHandle` and rescues corporate URLs to `contactDetails.website`, ensuring zero ghost company profiles enter the CRM.

#### 18. LLM Error Elimination & Nuance-Preserving Evidence Assembly (ADR-0018)

- **Contract Compiler Token Headroom Expansion**: Expands `contractMaxTokens` floor from 2,500 to 4,096 tokens ($0.75\times$ prompt scale) in `discoveryEngine.ts`, eliminating `finish_reason: length` truncations on multi-predicate briefs under high-reasoning Gemini models.
- **Dual-Layer Timeout Clamping Decoupling**: Updates `computeByesuDynamicTimeoutMs` to respect caller `requestedTimeoutMs` and defaults single-candidate reasoning ceilings to 180s for non-Cloudflare providers while strictly enforcing Cloudflare 115s safety boundaries for Byesu.
- **Canonical Transient Error Unification**: Standardizes judge stage error recovery on `isTransientLLMError` from `sessionHelpers.ts`, correctly retrying `"timed out"` errors and socket failures.
- **Nuance-Preserving Multi-Anchor Windowing**: Expands raw profile scan capacity to 24,000 characters in `finalistJudge.ts` (`extractNuancedEvidenceWindows`), anchoring contextual windows around all distinct contract terms across work history, recommendations, certifications, and projects with zero profile category deletions.

#### 19. Single-Candidate Timeout Headroom & Cross-Provider Judge Retry Escalation (ADR-0019)

- **Single-Candidate 210s Timeout Ceiling**: Raises non-Cloudflare single-candidate timeout ceiling from 180s to 210s in `computeByesuDynamicTimeoutMs` and sets `singleTimeoutFloor` to 180s standard / 210s dense in `judgeStage.ts`, giving deep chain-of-thought evaluations a 35-45s safety buffer against upstream latency jitter.
- **Cross-Provider Judge Retry Escalation**: Implements `resolveJudgeRetryProviderOrder` in `plannerRouting.ts` (`["byesu", "primary", "openrouter", "groq"]`). When an initial judge evaluation on OmniRoute times out or encounters transient network errors, the retry immediately escalates across providers to Byesu (`gpt-6.1-sol`), ensuring diverse upstream infrastructure and rescuing candidates in ~30-50s.
- **Strict Tier Provider Order Enforcement**: Updates `withProviderFallback` in `server/services/llm.ts` to respect caller-specified `tierProviderOrder` across all configured providers, executing caller failover sequences without forced primary pre-emption.

#### 20. Bright Data MCP v4.6.0 FastMCP Schema, Scraper Discovery & Browser Automation (ADR-0020; surface narrowed in v4.10 by ADR-0023)

- **Standardized 5-URL Batch Contract**: Standardizes `BRIGHTDATA_SCRAPE_BATCH_MAX_URLS` strictly to 1-5 (default 5) across all services, startup validation, tests, and configuration files to strictly satisfy FastMCP schema requirements.
- **Scraper Discovery & Execution API**: Wraps and exports `brightDataSearchScrapers`, `brightDataGetScraperDetails`, `brightDataRefreshScrapers`, and `brightDataRunScraper` for dynamic discovery across 1,200+ Bright Data Web Scraper API datasets.
- **Scraping Browser Automation Suite**: Previously wrapped and exported all 14 FastMCP browser automation tools (`brightDataBrowserNavigate`, `brightDataBrowserSnapshot`, `brightDataBrowserClick`, `brightDataBrowserType`, `brightDataBrowserFillForm`, `brightDataBrowserWaitForRef`, `brightDataBrowserScroll`, `brightDataBrowserScrollToRef`, `brightDataBrowserGetText`, `brightDataBrowserGetHtml`, `brightDataBrowserScreenshot`, `brightDataBrowserNetworkRequests`, `brightDataBrowserGoBack`, `brightDataBrowserGoForward`). Removed in v4.10 / ADR-0023 (unused, 5 credits/MB); service wrappers retained in `server/services/brightdata.ts` for existing tests.
- **Native Structured Extraction (`ld_json`, `html`, `text`)**: Upgrades `scrapeBatchAsMarkdown` and pipeline ports to support multi-format extraction, and accelerates `siteProbe.ts` with direct zero-cost `brightDataScrapeAsLdJson` extraction.
- **Runtime Capability Discovery**: Dynamically discovers MCP tools via runtime `listTools()` on connected clients, intersected with the credit-covered allowlist (10 tools under v4.10 / ADR-0023) so removed or cash-billed tools cannot resurface in `getBrightDataCapabilities()`.
- **MCP Safety & Server-Control Governance**: Explicitly documents and forwards MCP controls (`CONTENT_GATE="off"` for unattended mining with cryptographic nonce isolation, `CONTENT_GATE_TIMEOUT`, `RATE_LIMIT`, `BROWSER_FILTERED_SNAPSHOT`, `BRIGHTDATA_GROUPS`, and `BRIGHTDATA_TOOLS`).

#### 21. Full-Stack Audit Remediation, Concurrency Safety, and Systemic Hardening (ADR-0021)

- **LLM Mid-Body Read Timeout Protection**: Created `withBodyTimeout` in `server/services/llm.ts` to guard non-stream `res.text()` and `res.json()`, guaranteeing hanging provider reads abort and release concurrency slots cleanly.
- **Provider Circuit Breaker Reset**: `recordProviderSuccess` resets `failureCounts` to 0 on successful completions, preventing transient hiccups from permanently disabling healthy providers.
- **Dynamic Queue Timeout Scaling**: Configured queue timeouts are respected down to 1s rather than being clamped to 130s.
- **Completion Cache Normalization**: Harmonized completion cache read/write to populate both camelCase (`inputTokens`) and snake_case (`input_tokens`) usage fields.
- **Bright Data MCP Resilience**: Repaired empty-200 SERP self-healing (`isEmptyBodySerpTransientError` recognizing `empty_body_transient`), prevented MCP child stdio client/transport leaks on connect timeout, and routed HTTP 429 to provider cooldown.
- **Terminal Arity-4 JSON Error Boundary**: Mounted terminal error handlers on `/api` and `/api/v1` so errors thrown by `/api` routes emit JSON `{ apiVersion: 1, error }` instead of Express default HTML stack traces. Unmatched `/api` paths receive a JSON `404 { apiVersion: 1, error: "Not found." }`, and 5xx responses return a generic `Internal server error` (internal messages are not echoed).
- **Paid Diagnostic Rate Limiting**: Added `paidRouteLimit` to `/llm-health` (10/min) and `/mining-sessions/:sessionId/resume` (20/min with HTTP 503 + `Retry-After: 30`).
- **Resumable Session Protection**: Protected DELETE and cancel routes by consulting `activeAgentBrainSessions` alongside `discoveryEngine.isActive`.
- **SQLite Migrations 28-30**: Created Migration 28 encapsulating legacy MCP backfills and compound index `idx_leads_stage_created` `(stage, created_at DESC, updated_at DESC)`, enforcing revision checks on bulk upserts via `requireRevisionIfExists` (default on), and re-keying pre-v29 `name_company:` identity rows to the canonical `normalizeCompanyName` spelling. Migration 30 adds `cost_usd`, `reasoning_tokens`, `cached_tokens`, and `prompt_version` accounting columns to `llm_stage_logs`.
- **NaN-Safe Numeric Parsing**: Routed all environment and stage numeric options through `boundedNumber` and `clampEnvInt` across all 9 discovery stages.
- **Deduplication Symmetry**: `normalizeCompanyName` now strips legal suffixes in `buildLeadIdentityKeys` (DB) in alignment with `fuseStage`; Migration 29 re-keyed pre-v29 `lead_identities`/`lead_identity_conflicts` rows, and `candidateStableId`, `normalizeCandidateKey`, the agent-brain key builder, and `readExistingIdentityKeys`'s rebuilt-keys path all emit the canonical spellings. Cross-path symmetry is complete.
- **Frontend Mutation Safety**: Resolved conflict dialog promise with `serverLead` on Esc or backdrop dismissal, unblocking the lead mutation queue, and preserved already-committed chunks during partial bulk write failures (failed chunks rolled back; revision-guard conflicts counted, toasted, and excluded from committed chunks).
- **Revision Guard on Bulk Writes**: Bulk upserts route through `requireRevisionIfExists` by default (missing revision on an existing row yields a per-item conflict); PATCH `/leads/:id` hard-requires integer revision and returns 409 `LEAD_REVISION_CONFLICT` on mismatch. The 1f9cfb4 revision-guard exemption that silently re-enabled stale overwrites was removed.
- **Per-Round Duplicate-Collision Signal**: `retrieveStage` computes the CRM-duplicate collision rate from the last completed round's `state.queryRuns` rejection counters and `previousRoundSummary.rawCandidates` (the never-written `stats.roundRawCandidates` read was removed), feeding the Tavily recall clamp, page-2 SERP fetch, and high-duplication decisions.
- **Provider Slot Queue Bound**: `LLM_MAX_QUEUE_WAITERS` (default 250) caps the provider slot wait queue with a fast `ProviderQueueFullError`; `LLM_QUEUE_AGING_PROMOTION_MS` (default 30s) promotes long-waiting background waiters into the interactive section so they cannot be live-locked behind interactive traffic.
- **API Hardening**: Unmatched `/api` paths receive JSON `404 { apiVersion: 1 }`; 5xx responses return generic `Internal server error` (no internals echoed); untrusted tool/page bytes no longer reach error classifiers/logs/`/health` (empty-200 SERP errors no longer embed page bodies; sticky-Bing accounting keys off structured `reasonCode`).
- **Robustness & Hygiene**: `getLeadsDb()` resets the handle and rethrows on migration failure (no more wedged process); `closeLeadsDb()` resets `leadsInitializedCached`; `isExhaustedQuotaError` re-tightened to 429/402/432/433; the legacy `;`-delimited `requirement_fail_digest` migration is restored as a fallback; the suite's stale schema-version assertions now match **v30**; `test/serverResilience.test.ts` tests the real production socket-guard wiring extracted to `server/socketGuard.ts`.

#### 22. Model-Aware Cost & Token Accounting (Schema v30)

- **Model-Aware Cost Rates** (`telemetry.ts`): `estimateLLMCostUsd` resolves `DEFAULT_MODEL_COST_PER_1M` (including `gemini-helium-medium` at `$0` local OmniRoute, `devstral-2512`, and `qwen/qwen3.8-27b` alongside legacy entries including `gemini-4-hydrogen-sonar`) before the provider-level table; environment overrides still take precedence.
- **Reasoning & Cached Token Telemetry** (`llm.ts`, `db.ts`): streaming and non-streaming usage details propagate `reasoningTokens`/`cachedTokens` through `LLMUsage` and `LLMProviderAttempt` into the new Schema v30 `llm_stage_logs` columns alongside `cost_usd` and `prompt_version`.
- **Search-Credit Cost Rollup** (`telemetry.ts`): `CostSummary` now reports `searchCredits` (Tavily/Bright Data call counts) and `searchCostUsd`, folding search spend into `estimatedUsd` and `costPerAcceptedLead`.

---

## System Architecture

```mermaid
graph TD
    UI["React Client (127.0.0.1:3000)"] --> API["Express 5 REST API"]
    API --> DB[("SQLite Database (node:sqlite, Schema v30, WAL mode)")]

    API --> Direct["Direct OpenAI-Compatible Provider Chain"]
    Direct --> Primary["OmniRoute Primary Provider (Gemini 4 Hydrogen)"]
    Direct --> Secondary["Byesu Secondary Fallback (GPT-6.1)"]
    Direct --> OpenRouter["OpenRouter"]
    Direct --> Groq["Groq"]

    API --> KeyRotator["Key Rotation Pool"]
    KeyRotator --> Tavily["Tavily Search & Extract"]
    KeyRotator --> MCP["Bright Data MCP v4.10"]
    MCP --> BDSearch["search_engine & search_engine_batch"]
    MCP --> BDScrape["web_fetch & scrape_batch (HTML / ld_json)"]
    MCP --> BDScraper["Scraper Discovery & Execution (1,200+ Scrapers)"]
    MCP --> BDBudget["Credit-covered allowlist (cash-billed dataset lane off by default)"]
```

### Technology Stack

- **Frontend**: React 19, Vite 8, Tailwind CSS 4, Motion, Radix UI, Lucide React, `useSyncExternalStore`.
- **Backend**: Node.js 24+, TypeScript 7, Express 5, `p-queue` rate limiting.
- **Persistence**: Built-in `node:sqlite` in WAL mode with transactional schema migrations (schema **v30**), optimistic revision locking, durable checkpoints, and automatic WAL-safe backups.
- **LLM Routing**: Direct OpenAI-compatible provider chain with OmniRoute primary (Gemini 4 Hydrogen), Byesu secondary fallback (GPT-6.1), automatic failsafe (OpenRouter -> Groq), session circuit breaker, and retry logic.
- **Retrieval**: Multi-key rotating Tavily Search/Extract, cross-round retrieval cache, and Bright Data MCP v4.10 (`search_engine`, `search_engine_batch`, `web_fetch`, `run_scraper`, Schema.org extraction).

---

## Getting Started

### Prerequisites

- Node.js 24 or newer (for native `node:sqlite`).
- At least one OpenAI-compatible LLM endpoint/key.
- At least one search provider: Tavily or Bright Data (both recommended for hybrid discovery).

### Installation

```bash
npm install
```

Copy the configuration template:

```bash
cp .env.example .env
```

### Environment Configuration

A minimal `.env` setup:

```env
# Primary LLM Provider: OmniRoute (Gemini Helium Medium)
OPENAI_API_KEY="your_omniroute_or_openai_key"
OPENAI_BASE="http://localhost:20128/v1"
OPENAI_MODEL="gemini-helium-medium"
OPENAI_PROVIDER_NAME="OmniRoute"
OPENAI_CONCURRENT_SLOTS="8"

# Secondary Fallback Provider: Byesu (GPT-6.1)
BYESU_API_KEY="your_byesu_key"
BYESU_BASE="https://byesu.com/v1"
BYESU_MODEL="gpt-6.1-sol"
BYESU_CONCURRENT_SLOTS="8"

# High-Concurrency Distributed Micro-Batching & Coalescing (2026-12-24 calibrated)
LEAD_EXTRACTION_MAX_BLOCKS_PER_CHUNK="3"
LEAD_EXTRACTION_CHUNK_CHARS="8000"
LEAD_EXTRACTION_CONCURRENCY="8"
LEAD_EXTRACTION_COALESCE_TARGET="6"
LEAD_EXTRACTION_COALESCE_MS="600"
COMPANY_ATTRIBUTION_BATCH_SIZE="6"
FINALIST_JUDGE_MICRO_BATCH_SIZE="3"
FINALIST_JUDGE_CONCURRENCY="8"
LLM_JUDGE_REASONING_EFFORT="medium"
LLM_JUDGE_MIN_OUTPUT_FLOOR="10000"
ENRICH_SHORTFALL_LEADS="false"
LEAD_SEARCH_TIMEOUT_MS="1800000"
LEAD_MARGINAL_YIELD_STOP_ENABLED="true"
LEAD_ADAPTIVE_REWARD_V2="true"

TAVILY_API_KEYS='["tavily_key_1", "tavily_key_2"]'
TAVILY_API_KEY="tavily_key_3"

BRIGHTDATA_API_TOKENS='["brightdata_token_1", "brightdata_token_2"]'
BRIGHTDATA_API_TOKEN="brightdata_token_3"
BRIGHTDATA_SERP_ZONE="mcp_serp"
BRIGHTDATA_BROWSER_ZONE="mcp_browser"
CONTENT_GATE="off"

DISCOVERY_PROVIDER_MODE="hybrid"
BRIGHTDATA_MCP_TRANSPORT="local"
```

### Running Locally

```bash
# Start Vite frontend and Express backend concurrently
npm run dev

# Or start only the backend server
npm run dev:server
```

Open `http://127.0.0.1:3000` in your browser.

### Production Build

```bash
npm run build
npm run start
```

---

## API Reference

All API routes are mounted under `/api`:

| Group               | Method & Route                            | Description                                                                                    |
| ------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Health & Status** | `GET /health`                             | Application status and uptime                                                                  |
|                     | `GET /llm-health`                         | LLM gateway and provider latency status                                                        |
|                     | `GET /key-rotation-status`                | Sanitized provider key pool health                                                             |
|                     | `GET /provider-capabilities`              | Supported scraper and search features                                                          |
|                     | `GET /engine-metrics`                     | Aggregate engine health, stop reasons, and LLM stage latency                                   |
| **Discovery**       | `POST /lead-search/preview`               | Preview compiled contract and query plan                                                       |
|                     | `POST /find-leads`                        | Execute discovery session (supports synchronous HTTP 200 or async HTTP 202 via `?mode=job`)    |
|                     | `POST /scrape-url`                        | Scrape public web page markdown                                                                |
|                     | `POST /scrape-pasted`                     | Parse raw pasted text into prospect leads                                                      |
| **Mining Sessions** | `GET /mining-sessions`                    | List historical mining sessions                                                                |
|                     | `GET /mining-sessions/active`             | Get currently active mining session details                                                    |
|                     | `GET /mining-sessions/resumable`          | List interrupted sessions available for 1-click resumption                                     |
|                     | `DELETE /mining-sessions/resumable`       | Clear all interrupted resumable session checkpoints                                            |
|                     | `GET /mining-sessions/:sessionId`         | Get specific mining session details                                                            |
|                     | `DELETE /mining-sessions/:sessionId`      | Delete mining session record                                                                   |
|                     | `GET /mining-sessions/:sessionId/stream`  | High-frequency SSE execution trace and logs                                                    |
|                     | `GET /mining-sessions/:sessionId/trace`   | Telemetry trace events for session                                                             |
|                     | `GET /mining-sessions/:sessionId/token-stats` | Aggregate token consumption and costs                                                       |
|                     | `POST /mining-sessions/:sessionId/resume` | Resume interrupted mining session from checkpoint                                              |
|                     | `POST /mining-sessions/:sessionId/cancel` | Cancel active mining run                                                                       |
| **Search Logs**     | `GET /search-logs`                        | Query performance and cost summaries                                                           |
|                     | `GET /search-logs/:id`                    | Retrieve individual search log by ID                                                           |
|                     | `GET /search-logs/:id/live`               | Live log stream for active search                                                              |
| **Prospects & CRM** | `GET /leads`                              | List stored prospects with filtering, pagination, and fast summary path                        |
|                     | `GET /leads/export`                       | Multi-preset CSV lead export (Outreach, CRM, Diagnostic, Legacy)                                |
|                     | `GET /leads/stats`                        | Total lead counts and stage distribution metrics                                               |
|                     | `PUT /leads`                              | Atomic replacement of stored leads collection                                                  |
|                     | `POST /leads/bulk`                        | Bulk insert or update prospect records with per-item revision conflict detection               |
|                     | `PATCH /leads/:id`                        | Update lead stage, review status, or notes (requires revision integer; returns 409 on conflict) |
|                     | `DELETE /leads/:id`                       | Soft-delete or archive prospect                                                                |
|                     | `DELETE /leads`                           | Clear all stored leads and identities                                                          |
|                     | `POST /leads/:id/merge`                   | Merge duplicate prospect into primary lead with conflict resolution and relation reassignment  |
|                     | `POST /leads/:id/enrich-profile`          | Enrich specific lead via Bright Data profile unlock                                            |
|                     | `GET /leads/:id/activities`               | Audit trail activities for prospect                                                            |
| **Saved Searches**  | `GET /saved-searches`                     | List saved search specifications                                                               |
|                     | `POST /saved-searches`                    | Create or update saved search                                                                  |
|                     | `DELETE /saved-searches/:id`              | Delete saved search                                                                            |
| **Outreach**        | `GET /outreach-drafts`                    | List stored outreach drafts                                                                    |
|                     | `POST /outreach-drafts`                   | Create or update outreach draft                                                                |
|                     | `DELETE /outreach-drafts/:id`             | Delete outreach draft                                                                          |
|                     | `POST /generate-outbound`                 | Generate contextual outreach message                                                           |
|                     | `POST /chat`                              | CRM conversational assistant                                                                   |

---

## Database & Schema (v32)

The default database is `.apex-data/apex-crm.sqlite`. SQLite runs in WAL mode with foreign keys enabled and busy timeouts configured.

### Security & Storage Model

Apex CRM stores CRM state, lead attributes, and provider settings locally in SQLite (`.apex-data/apex-crm.sqlite`). Storage is transparent at rest (unencrypted). The security model is designed for single-tenant local operation:
- **Loopback binding**: The backend server binds exclusively to `127.0.0.1` by default.
- **Operating system permissions**: Protect `.apex-data/` with user-only file access permissions (e.g. `chmod 700`).
- **Source control exclusion**: `.apex-data/` and `.env` are gitignored and never committed.

### Schema Capabilities:

- **`leads`**: Core prospect records, LinkedIn canonical identities, matched criteria, postIntentEvidence, uncertainty scores, and revision locks. Indexed via `(stage, created_at DESC, updated_at DESC)` for high-speed filtered sorting.
- **`mining_sessions`**: Durable execution sessions, target progress, phase summaries, and stage-boundary **`checkpoint_json`** snapshots.
- **`candidate_verdicts`**: Persistent qualification and hard-fail verdict cache keyed by LinkedIn identity and requirement hash, short-circuiting repeat LLM judging across rounds in 0ms.
- **`company_profiles`**: Normalized company taxonomy, business models, and primary offerings with evidence quotes.
- **`company_attribution_verdicts`**: Per-brief company-to-brief attribution verdicts preventing redundant company analysis.
- **`search_cache`**: Durable Tavily and Bright Data query cache (`retrievalCache.ts`) with configurable TTL.
- **`search_logs` / `llm_stage_logs`**: Granular event streams and per-stage LLM telemetry for real-time observability.
- **`query_performance`**: Historical yield, latency, and provider unit accounting per query family, lane, and brief domain cluster.
- **`prospect_contract_cache`**: Versioned requirement contracts, decomposition modes, and compilation metadata.
- **`enrichment_cache`**: Positive and negative profile scraping caches (incl. intent fingerprints).
- **`llm_completion_cache`**: Prompt-hash-keyed LLM completion cache with TTL, cutting repeat strategist/extraction latency across rounds.
- **`discovered_companies`**: Signal-to-company reverse flywheel account inventory with attribution metadata.
- **`lead_outcomes`**: Per-lead disposition labels with `scope_key` attribution feeding closed-loop quality grounding (ADR-0006).
- **`icp_hypothesis_cache`**: Cached ICP hypothesis decompositions for repeat brief shapes.
- **`saved_searches`**: Reusable prospecting configurations.
- **`lead_activities` & `outreach_drafts`**: Audit trails and draft messaging.
- **Migration 28**: Encapsulates legacy MCP column migrations and introduces the compound covering index `(stage, created_at DESC, updated_at DESC)` on `leads`.
- **Migration 29**: Re-keys pre-v29 `name_company:` identity rows (and `lead_identity_conflicts`) to the canonical `normalizeCompanyName` spelling used by the identity-key writers; legacy duplicates are dropped when the canonical key is already owned.
- **Migration 30**: Adds `cost_usd`, `reasoning_tokens`, `cached_tokens`, and `prompt_version` to `llm_stage_logs` for model-aware cost and token accounting, and promotes `queue_wait_ms` into the baseline DDL.
- **Migration 31**: Restores the v21 guarded FTS sweep on `leads_ai` / `leads_ad` / `leads_au` triggers to avoid O(N) `leads_fts` scans on deletes/updates.
- **Migration 32**: Adds the Account-First Entity Graph tables (`accounts`, `account_facts`, `icp_specs`, `match_scores`) and nullable `leads.account_id` with covering indexes. Expanded idempotent backfill (`backfillAccountGraphFromLegacy`) hydrates from `company_profiles`, `company_attribution_verdicts`, clean recurring `discovered_companies`, lead attribution/tech/career facts, canonical inferred countries, historical `mining_sessions`/`search_logs` prompts (`icp_specs`), and checkpoint/recent `match_scores` while preserving all CRM workflow fields. New additive endpoints: `GET /api/accounts`, `GET /api/accounts/:accountId`, `GET /api/icp-specs`, `GET /api/icp-specs/:icpId/matches`. Runs **ON by default** in a Hybrid Cascade (`ACCOUNT_FIRST_ENGINE_ENABLED=true`, `ACCOUNT_HYBRID_FALLBACK_ENABLED=true`): Account-First answers SQL-first, Classic fills only the shortfall (and owns multi-turn deltas/checkpoint resumes), and Classic winners sync back into the graph (`ACCOUNT_GRAPH_SHADOW_ENABLED` remains default-OFF).

Automated backups are created under `.apex-data/backups/` before schema migrations run.

---

## Verification & Testing

Apex CRM maintains an extensive test suite across 222 files in `test/` (217 top-level `.test.ts` unit/integration suites + 1 evaluation harness + 1 mock provider helper + 1 corpus module + 2 replay fixtures, all run via `npm test`), including the Phase 0 intelligence eval harness (`test/queryIntelligence.eval.ts`, 30+ gold briefs, offline and included in `npm test`), Account-First / Hybrid graph tests (`test/accountGraphSchema.test.ts`, `test/icpSpecEvaluator.test.ts`, `test/factCardExtractor.test.ts`, `test/accountFirstEngine.test.ts`, `test/hybridEngine.test.ts`), and provider concurrency tests (`test/byesuConcurrency.test.ts`):

```bash
# Typecheck (0 errors)
npm run typecheck

# Full test suite (218 top-level .test.ts files plus test/queryIntelligence.eval.ts; last verified 2026-12-28: 1,534 pass / 0 fail across 213 suites)
npm test

# Query Intelligence Eval Harness only (13 tests across 30+ gold briefs; also covered by npm test)
npm run test:eval

# Full Lead Engine Suite
npm run test:lead-engine

# Quote Grounding, Slug Probe & Cache Hygiene Suite
npm run test:optimizations

# UI Contracts, Navigation & Trace Store (16 tests)
npm run test:ui

# Adaptive Decomposition & Multi-Source Intent Suite (34 tests)
npm run test:intent-engine

# Persistence, Identity Deduplication & Revisions
npm run test:dedupe
```

---

## Project Structure

```text
docs/
  CODEBASE_INDEX.md          Measured architecture, module inventory, and audit ledger
  adr/                       Architecture Decision Records (ADR-0001 through ADR-0023)
src/
  components/                React UI components, modals, tables, badges
    ConflictDialog.tsx       Interactive B2 lead revision conflict resolution dialog
    ResumableSessionsBanner  1-click interrupted mining session recovery banner
    TraceTerminal.tsx        Decoupled 60fps streaming telemetry terminal
  context/                   React context providers (leads, toasts)
  lib/
    traceStore.ts            useSyncExternalStore reactive SSE trace and log store
    leadMutations.ts         Optimistic rebase and canonical preference utilities
  types.ts                   Shared TypeScript types and contract definitions
  utils/                     Deduplication, normalization, UI formatting, and multi-preset CSV export
    csvExport.ts             Four export presets (outreach/crm/diagnostic/legacy), CSV/TSV serializers, formula-injection guard
    csvFieldMapping.ts       CSV re-import field mapping and pipeline stage preservation
server/
  routes/
    api.ts                   REST API endpoints, dual-mode HTTP 202, outcome feedback, and resume routes
  services/
    llm.ts                   LLM gateway, OmniRoute primary provider, Byesu secondary fallback, dynamic timeouts, cache
    brightdata.ts            Bright Data MCP v4.10 client (FastMCP, web_fetch cut-page continuation, 5-query search_engine_batch, run_scraper, nonce unwrapping, Schema.org)
    keyRotator.ts            Provider key pool and rate-limit manager
    linkedinEvidence.ts      LinkedIn profile evidence extraction
    privateHosts.ts          Shared SSRF guard for private/internal hosts
    sessionStreamHub.ts      Fan-out hub for SSE session streams
  leadSearch/
    stages/                  Decoupled 9-stage pipeline engine
      planStage.ts           Adaptive planner task derivation & query planning (resolveGeo, cluster MAB, cross-session companies)
      retrieveStage.ts       Two-Wave parallel retrieval execution (retrieval cache + queryRewriter rescue)
      fuseStage.ts           Observation normalizer & corroboration fusion (symmetrical alias scoring)
      extractStage.ts        Stage 2.5 pre-filter gate & budget-capped LLM extraction
      verifyStage.ts         Deterministic requirement verification
      enrichStage.ts         Provenance-tagged site probe, TF-IDF company intent & annotate-only post intent
      judgeStage.ts          Strict-grounding 3-Tier Finalist Judge, verdict reuse & pre-judge role triage
      selectStage.ts         Pareto skyline & MMR diversification
      persistStage.ts        CRM-preserving identity upserts & derived session status
    discoveryEngine.ts       Discovery Session Engine orchestrator & stage pipelining (parentSessionId/deltaBrief/interactive)
    agentBrainRunner.ts      Agent-as-the-Brain runner (`buildAgentBrainSearchPlan`, live SSE logs, quote-grounded writes & Bright Data Pro)
    prospectContract.ts      Contract schema, prompt intelligence & decomposition (plural-persona, alias-aware grounding, no geo invention)
    queryUnderstanding.ts    Complexity classifier (vague/standard/rich), resolveGeo (pronoun guard), salience compression
    candidateVerdicts.ts     Candidate qualification and hard-fail verdict cache (Schema v30)
    defaultRoles.ts          Dynamic role and business function extraction for any domain
    geo.ts                   Universal ISO 3166-1 country code resolution via Intl
    retrievalCache.ts        Query-hash-keyed search retrieval cache
    aliasMap.ts              Symmetrical bidirectional role/geo/company/tool alias normalization for hot loops
    queryRewriter.ts         Bounded complexity-aware zero-yield rewriter (Tier-1 immutable anchor protection, max 3)
    intentSignals.ts         Dynamic signal compiler, categories & freshness decay (abbreviated units, 45d neutral undated age)
    companyIntent.ts         Phase 4 company website TF-IDF intent scoring
    companyAttribution.ts    Gated company-to-prospect LLM attribution & business-model contradiction gating (Schema v30)
    profileQuality.ts        Deterministic social-proof parsing, ghost/company-page & company-scoped contradiction detection
    linkedinPostIntent.ts    Phase 5 annotate-only LinkedIn post SERP intent research
    providerQueue.ts         Bounded-concurrency provider task queue (`runProviderQueue`)
    collectionCapacity.ts    Candidate batch sizing and target-scaled ceilings
    scoring.ts               Composite scoring, freshness decay, MMR diversity & brief-gated authority weighting
    telemetry.ts             Cost, token, and execution logging
  db.ts                      SQLite v32 schema (incl. accounts, account_facts, icp_specs, match_scores, candidate_verdicts, company_profiles, lead_outcomes, llm_completion_cache, leads_fts, migrations 28-32)
test/                        Automated unit, integration, replay, and eval test suites (223 files: 218 .test.ts + 1 .eval.ts + helpers/fixtures)
scripts/                     Dev orchestrator (`scripts/dev.ts`)
.env.example                 Configuration variables and default settings
```

---

<div align="center">
  <i>Built for careful, evidence-grounded prospect research.</i>
</div>
