import { runProviderQueue } from "../providerQueue.js";
import { reserveProviderUsage, recordProviderUsage } from "../../db.js";
import {
  shouldRunTavilyForTask,
  shouldRunBrightDataForTask,
  type BrightDataSearchMode,
} from "../discoveryRouting.js";
import { toLinkedInSearchQuery, toDatasetFilter } from "../strategist.js";
import {
  classifyBrightDataError,
  executeBrightDataSearchWithRetry,
  getTraceBrightDataStatus,
  isBrightDataPro,
  isBrightDataDatasetEnabled,
  brightDataSearchDataset,
  type BrightDataSearchResult,
  type BrightDataSearchOptions,
} from "../../services/brightdata.js";
import { hasTavilyKey } from "../../services/llm.js";
import { incrementCounter, boundedNumber } from "../sessionHelpers.js";
import type { SessionContext } from "../pipelineTypes.js";
import type { ExecutableQueryPlan } from "./planStage.js";
import type { QueryRunStats } from "../strategist.js";
import { ablateQueryTask, createAblationTracker } from "../constraintAblation.js";
import { classifyQueryComplexity } from "../queryUnderstanding.js";
import { rewriteZeroYieldQuery } from "../queryRewriter.js";
import {
  buildRetrievalCacheKey,
  buildRetrievalSignatureKey,
  readCachedSearch,
  writeCachedSearch,
} from "../retrievalCache.js";
import { canonicalLinkedInIdentity } from "../../services/linkedinEvidence.js";
import { DUPLICATE_DAMPEN_RATE, DUPLICATE_PAGE2_RATE } from "../pipelineThresholds.js";

export type RetrieveStageInput = {
  round: number;
  roundPlans: ExecutableQueryPlan[];
  queryRuns: QueryRunStats[];
  discoveryProviderMode: any;
  brightDataSearchMode: BrightDataSearchMode | string;
  brightDataReady: boolean;
  brightDataProviderDisabled: boolean;
  brightDataTransportRetryAfter: number;
  brightDataSearchRetryMax: number;
  brightDataSearchRetryBaseDelayMs: number;
  tavilyCapabilities: any;
  brightDataCapabilities: any;
  stats: any;
  /**
   * Streaming seam (ADR-0013): invoked as each query's search settles so the caller can
   * fuse and start extracting that query's results while the remaining searches run.
   * Failures in the hook must not fail the search.
   */
  onQuerySettled?: (batch: {
    items: any[];
    plans: ExecutableQueryPlan[];
    queryRuns: QueryRunStats[];
  }) => Promise<void> | void;
};

export type RetrieveStageOutput = {
  roundItems: { item: any; resultIndex: number }[];
  usingBrightDataSearch: boolean;
  brightDataProviderDisabled: boolean;
  brightDataTransportRetryAfter: number;
};

export async function executeRetrieveStage(
  ctx: SessionContext,
  input: RetrieveStageInput,
): Promise<RetrieveStageOutput> {
  const {
    round,
    roundPlans,
    queryRuns,
    discoveryProviderMode,
    brightDataSearchMode,
    brightDataReady,
    brightDataSearchRetryMax,
    brightDataSearchRetryBaseDelayMs,
    tavilyCapabilities,
    brightDataCapabilities,
    stats: rawStats,
    onQuerySettled,
  } = input;

  const stats = rawStats || ({} as any);
  let brightDataProviderDisabled = input.brightDataProviderDisabled;
  let brightDataTransportRetryAfter = input.brightDataTransportRetryAfter;
  const { config, state, ports, logEvent, recordTrace } = ctx;
  const { freeTierBudget } = state;
  const { creditReservationEnabled } = config;
  const isTavilyConfigured = Boolean(ports?.tavilySearch) || Boolean(tavilyCapabilities?.configured) || hasTavilyKey();

  const tavilyResultsByIndex = new Map<
    number,
    { text: string; sources: any[]; items: any[] }
  >();
  const roundItems: { item: any; resultIndex: number }[] = [];
  let usingBrightDataSearch = false;
  const ablationTracker = createAblationTracker(2);

  // Per-round collision signal: the last COMPLETED round is the relevant basis for
  // this round's recall clamp. Session-cumulative counters dilute monotonically
  // toward 0, so slope the decision instead of re-using a session average.
  let lastRound = -1;
  const lastRoundRejections: Record<string, number> = {};
  for (const run of state.queryRuns || []) {
    const r = Number(run?.round || 0);
    if (!Number.isFinite(r) || r < 1) continue;
    if (r > lastRound) {
      lastRound = r;
      for (const key of Object.keys(lastRoundRejections))
        delete lastRoundRejections[key];
      for (const [reason, count] of Object.entries(run.rejectionReasons || {}))
        lastRoundRejections[reason] = Number(count || 0);
    } else if (r === lastRound) {
      for (const [reason, count] of Object.entries(run.rejectionReasons || {}))
        lastRoundRejections[reason] =
          (lastRoundRejections[reason] || 0) + Number(count || 0);
    }
  }
  const lastRoundDupCount =
    (lastRoundRejections.duplicate_existing_lead || 0) +
    (lastRoundRejections.duplicate_person || 0);
  const lastRoundRawCandidates = Number((state as any)?.previousRoundSummary?.rawCandidates);
  const duplicateCollisionRate =
    lastRound >= 1 && Number.isFinite(lastRoundRawCandidates) && lastRoundRawCandidates > 0
      ? lastRoundDupCount / lastRoundRawCandidates
      : 0;
  const isHighDuplication =
    duplicateCollisionRate >= DUPLICATE_DAMPEN_RATE || lastRoundDupCount >= 3;
  // Complexity-aware recall policy: vague needs recall (20), rich needs precision (10).
  const briefTier = (() => {
    try {
      return classifyQueryComplexity((config as any)?.contract?.brief || '').tier;
    } catch {
      return 'standard' as const;
    }
  })();
  const baseMaxResults = boundedNumber(process.env.TAVILY_MAX_RESULTS, 12, 1, 20);
  const dynamicTavilyMaxResults =
    briefTier === 'vague' ? 20
      : briefTier === 'rich' ? Math.min(baseMaxResults, 12)
        : (isHighDuplication ? 20 : (round > 1 ? Math.min(baseMaxResults + 2, 14) : baseMaxResults));

  const executeTavilyLane = async (
    plans: { plan: (typeof roundPlans)[0]; index: number }[],
  ) => {
    if (plans.length === 0) return;

    recordTrace({
      phase: "search",
      operation: "tavily_round_search",
      status: "started",
      provider: "tavily",
      round,
      counts: { queries: plans.length, plannedQueries: roundPlans.length },
      tavily: {
        searchDepth: "task-specific",
        maxResults: dynamicTavilyMaxResults,
        includeDomains: Array.from(
          new Set(
            plans.flatMap(({ plan }) => plan.item.tavily.includeDomains || []),
          ),
        ),
      },
      metadata: { discoveryProviderMode, dynamicMaxResults: dynamicTavilyMaxResults, isHighDuplication },
    });
    logEvent(
      `Round ${round}: executing ${plans.length}/${roundPlans.length} Tavily queries (mode=${discoveryProviderMode}, maxResults=${dynamicTavilyMaxResults}).`,
    );

    await runProviderQueue(
      plans.map(({ plan, index }) => ({
        id: `${config.sessionId}:tavily:r${round}:q${index + 1}`,
        priority: 1_000 - plan.item.priority,
        run: async (signal?: AbortSignal) => {
          const searchStarted = Date.now();
          try {
            const tavilyOptions = plan.item.tavily;
            const cacheKey = buildRetrievalCacheKey("tavily", plan.executableQuery, {
              ...tavilyOptions,
              maxResults: dynamicTavilyMaxResults,
            });
            let cachedResult = readCachedSearch(cacheKey);
            let signatureCacheHit = false;
            if (!cachedResult) {
              // Coarse-grain fallback: same market slice (role/org/geo/topics), slightly
              // different query string (re-mined briefs, metro variation).
              const signatureKey = buildRetrievalSignatureKey(
                "tavily",
                plan.executableQuery,
                { ...tavilyOptions, contract: config.contract, maxResults: dynamicTavilyMaxResults },
              );
              cachedResult = readCachedSearch(signatureKey);
              signatureCacheHit = Boolean(cachedResult);
            }
            if (cachedResult) {
              // P13: Filter out URLs/slugs matching existing CRM leads when replaying cached search results
              const filteredItems = (cachedResult.items || []).filter((it: any) => {
                const url = it.url || "";
                const linkedinKey = canonicalLinkedInIdentity(url);
                if (linkedinKey) {
                  const username = linkedinKey.slice("linkedin:".length);
                  if (state.existingKeys.has(linkedinKey) || state.existingKeys.has(username)) {
                    return false;
                  }
                }
                return true;
              });
              const resultToUse = { ...cachedResult, items: filteredItems };
              stats.retrievalCacheHits = (stats.retrievalCacheHits || 0) + 1;
              if (signatureCacheHit) {
                stats.retrievalSignatureHits = (stats.retrievalSignatureHits || 0) + 1;
              }
              logEvent(
                `Round ${round}: Tavily ${signatureCacheHit ? "signature" : "exact"} cache hit for "${plan.executableQuery}" (${filteredItems.length} un-seen / ${cachedResult.items.length} total results, 0 credits).`,
              );
              recordTrace({
                phase: "search",
                operation: "tavily_search",
                status: "success",
                provider: "tavily",
                round,
                query: plan.executableQuery,
                latencyMs: Date.now() - searchStarted,
                counts: { rawCandidates: filteredItems.length },
                metadata: {
                  cacheHit: true,
                  signatureHit: signatureCacheHit,
                  savedLatencyMs: 1200,
                  savedCredits: 1,
                  lane: plan.item.lane,
                  family: plan.item.family,
                },
              });
              tavilyResultsByIndex.set(index, resultToUse);
              return;
            }
            const estimatedCredits =
              tavilyOptions.searchDepth === "advanced" ? 2 : 1;
            if (
              !freeTierBudget.reserveTavilySearch(tavilyOptions.searchDepth)
            ) {
              logEvent(
                `Round ${round}: skipped Tavily task after local session reservation (PROVIDER_CREDIT_RESERVATION=true).`,
              );
              recordTrace({
                phase: "search",
                operation: "tavily_search",
                status: "skipped",
                provider: "tavily",
                round,
                query: plan.executableQuery,
                counts: { rawCandidates: 0 },
                metadata: {
                  reason: "credit_reservation_exhausted",
                  lane: plan.item.lane,
                  family: plan.item.family,
                },
              });
              tavilyResultsByIndex.set(index, {
                text: "",
                sources: [],
                items: [],
              });
              return;
            }
            if (creditReservationEnabled) {
              const monthlyReservation = reserveProviderUsage(
                "tavily",
                estimatedCredits,
                tavilyCapabilities.monthlyLimit,
              );
              if (!monthlyReservation.allowed) {
                logEvent(
                  `Round ${round}: skipped Tavily task after local monthly reservation (PROVIDER_CREDIT_RESERVATION=true).`,
                );
                tavilyResultsByIndex.set(index, {
                  text: "",
                  sources: [],
                  items: [],
                });
                return;
              }
            } else {
              recordProviderUsage("tavily", estimatedCredits);
            }
            queryRuns[index].providerUnits += estimatedCredits;
            const isPersonLane = !plan.item.lane || plan.item.lane === "person";
            const rawContentEnabled =
              process.env.TAVILY_RAW_CONTENT_PERSON_LANE === "true" && isPersonLane;
            const includeRawContent = !isPersonLane || rawContentEnabled;
            const res = await ports.tavilySearch(plan.executableQuery, {
              ...tavilyOptions,
              maxResults: dynamicTavilyMaxResults,
              includeRawContent,
              signal: signal || state.abortController.signal,
            });
            let resultsCount = res.items?.length || 0;

            // Hierarchical Algorithmic Constraint Ablation:
            // If the query hit a zero-SERP cliff (resultsCount <= 1), dynamically relax the lowest-priority
            // constraint term (Tier 4 first, then 3, then 2, never Tier 1 identity anchor).
            if (
              resultsCount <= 1 &&
              config.contract &&
              ablationTracker.attemptsCount < ablationTracker.maxAblatedPerRound &&
              !ablationTracker.ablatedTasks.has(plan.executableQuery) &&
              plan.item.lane !== "signal"
            ) {
              const ablated = ablateQueryTask(
                plan.executableQuery,
                config.contract,
                plan.item.coveredRequirementIds,
              );
              if (ablated) {
                ablationTracker.attemptsCount++;
                ablationTracker.ablatedTasks.add(plan.executableQuery);
                logEvent(
                  `[Constraint Ablation] Round ${round}: Query "${plan.executableQuery}" yielded ${resultsCount} result(s). Relaxed to "${ablated.ablatedQuery}" (deferred Tier ${ablated.tier} [${ablated.ablatedRequirementId}]: "${ablated.ablatedTerm}").`,
                );
                recordTrace({
                  phase: "search",
                  operation: "constraint_ablation_relaxation",
                  status: "started",
                  provider: "tavily",
                  round,
                  query: ablated.ablatedQuery,
                  metadata: {
                    originalQuery: plan.executableQuery,
                    ablatedRequirementId: ablated.ablatedRequirementId,
                    ablatedTerm: ablated.ablatedTerm,
                    tier: ablated.tier,
                  },
                });

                try {
                  if (creditReservationEnabled) {
                    const monthlyReservation = reserveProviderUsage(
                      "tavily",
                      1,
                      tavilyCapabilities?.monthlyLimit,
                    );
                    if (!monthlyReservation.allowed) {
                      logEvent(
                        `Round ${round}: skipped ablated Tavily task after local monthly reservation.`,
                      );
                      return;
                    }
                  } else {
                    recordProviderUsage("tavily", 1);
                  }
                  queryRuns[index].providerUnits += 1;
                  const ablatedRes = await ports.tavilySearch(ablated.ablatedQuery, {
                    ...tavilyOptions,
                    includeRawContent,
                    signal: signal || state.abortController.signal,
                  });
                  const ablatedCount = ablatedRes.items?.length || 0;
                  if (ablatedCount > 0) {
                    stats.ablationRescues = (stats.ablationRescues || 0) + ablatedCount;
                    for (const it of ablatedRes.items) {
                      it.ablatedRequirementId = ablated.ablatedRequirementId;
                      it.ablatedTerm = ablated.ablatedTerm;
                    }
                    const existingUrls = new Set((res.items || []).map((it: any) => it.url));
                    const newItems = ablatedRes.items.filter((it: any) => !existingUrls.has(it.url));
                    res.items = [...(res.items || []), ...newItems];
                    resultsCount = res.items.length;
                    if (ablatedRes.text) {
                      res.text = (res.text ? res.text + "\n\n" : "") + ablatedRes.text;
                    }
                    if (ablatedRes.sources) {
                      res.sources = [...(res.sources || []), ...ablatedRes.sources];
                    }
                    logEvent(
                      `[Constraint Ablation] Rescued ${newItems.length} candidate(s) via ablated query "${ablated.ablatedQuery}".`,
                    );
                  }
                } catch (ablationErr: any) {
                  logEvent(
                    `[Constraint Ablation] Ablated query attempt failed: ${ablationErr.message}`,
                  );
                }
              }
            }

            // Phase 2 rewriter: second-chance complexity-aware rewrite when still zero-yield.
            // Bounded to 1 attempt per query (ablation max 2 + rewrite 1 = 3 total).
            if (
              resultsCount <= 1 &&
              config.contract &&
              !ablationTracker.ablatedTasks.has(`${plan.executableQuery}:rewrite`) &&
              plan.item.lane !== 'signal'
            ) {
              try {
                const rewritten = rewriteZeroYieldQuery(plan.executableQuery, config.contract, 1);
                if (rewritten.strategy !== 'none' && rewritten.query && rewritten.query !== plan.executableQuery) {
                  ablationTracker.ablatedTasks.add(`${plan.executableQuery}:rewrite`);
                  // G7: dispatch the rewrite on BOTH paths. Previously the
                  // non-reservation path (shipped default) silently dropped it.
                  const runRewriteSearch = async () => {
                    if (!creditReservationEnabled) recordProviderUsage('tavily', 1);
                    queryRuns[index].providerUnits += 1;
                    const rwRes = await ports.tavilySearch(rewritten.query, {
                      ...tavilyOptions,
                      includeRawContent,
                      signal: signal || state.abortController.signal,
                    });
                    const rwCount = rwRes.items?.length || 0;
                    if (rwCount > 0) {
                      // G7: thread the demoted requirement into coverage tracking.
                      if (rewritten.demotedRequirementId) {
                        for (const it of rwRes.items) {
                          (it as any).ablatedRequirementId = rewritten.demotedRequirementId;
                          (it as any).ablatedTerm = rewritten.droppedTerm;
                        }
                      }
                      const existingUrls = new Set((res.items || []).map((it: any) => it.url));
                      const newItems = rwRes.items.filter((it: any) => !existingUrls.has(it.url));
                      res.items = [...(res.items || []), ...newItems];
                      resultsCount = res.items.length;
                      if (rwRes.text) res.text = (res.text ? res.text + '\n\n' : '') + rwRes.text;
                      if (rwRes.sources) res.sources = [...(res.sources || []), ...rwRes.sources];
                      stats.ablationRescues = (stats.ablationRescues || 0) + newItems.length;
                      logEvent(`[QueryRewriter] Rescued ${newItems.length} via ${rewritten.strategy} rewrite "${rewritten.query}".`);
                      recordTrace({
                        phase: 'search',
                        operation: 'query_rewrite_rescue',
                        status: newItems.length > 0 ? 'success' : 'info',
                        provider: 'tavily',
                        round,
                        query: rewritten.query,
                        counts: { newCandidates: newItems.length },
                        metadata: {
                          originalQuery: plan.executableQuery,
                          rewrittenQuery: rewritten.query,
                          demotedRequirementId: rewritten.demotedRequirementId,
                          droppedTerm: rewritten.droppedTerm,
                          strategy: rewritten.strategy,
                          rescuedCount: newItems.length,
                          lane: plan.item.lane,
                          family: plan.item.family,
                        },
                      });
                    }
                  };
                  if (creditReservationEnabled) {
                    const r = reserveProviderUsage('tavily', 1, tavilyCapabilities?.monthlyLimit);
                    if (!r.allowed) {
                      logEvent(`Round ${round}: skipped rewritten Tavily task after reservation.`);
                    } else {
                      await runRewriteSearch();
                    }
                  } else {
                    await runRewriteSearch();
                  }
                }
              } catch (rwErr: any) {
                logEvent(`[QueryRewriter] Rewrite attempt failed: ${rwErr.message}`);
              }
            }

            recordTrace({
              phase: "search",
              operation: "tavily_search",
              status: "success",
              provider: "tavily",
              round,
              query: plan.executableQuery,
              latencyMs: Date.now() - searchStarted,
              counts: { rawCandidates: resultsCount },
              tavily: {
                searchDepth: tavilyOptions.searchDepth,
                maxResults: dynamicTavilyMaxResults,
                includeDomains: tavilyOptions.includeDomains,
              },
              metadata: {
                cacheHit: false,
                lane: plan.item.lane,
                family: plan.item.family,
              },
            });
            state.debugLogs.push({
              timestamp: new Date().toISOString(),
              type: "tavily_search",
              query: plan.executableQuery,
              resultsCount,
              results: res.items?.map((item: any) => ({
                title: item.title,
                url: item.url,
                snippet: item.content || item.raw_content,
              })),
            });
            writeCachedSearch(cacheKey, res);
            // Also publish under the market-slice signature key so near-duplicate
            // queries in later rounds/sessions can reuse these results.
            const signatureKey = buildRetrievalSignatureKey(
              "tavily",
              plan.executableQuery,
              { ...tavilyOptions, contract: config.contract, maxResults: dynamicTavilyMaxResults },
            );
            if (signatureKey !== cacheKey) writeCachedSearch(signatureKey, res);
            tavilyResultsByIndex.set(index, res);
          } catch (e: any) {
            recordTrace({
              phase: "search",
              operation: "tavily_search",
              status: "error",
              provider: "tavily",
              round,
              query: plan.executableQuery,
              latencyMs: Date.now() - searchStarted,
              error: { message: e.message || String(e) },
            });
            logEvent(
              `WARN: Tavily Search failed for query "${plan.executableQuery}": ${e.message}`,
            );
            state.debugLogs.push({
              timestamp: new Date().toISOString(),
              type: "tavily_error",
              query: plan.executableQuery,
              error: e.message,
            });
            tavilyResultsByIndex.set(index, {
              text: "",
              sources: [],
              items: [],
            });
          } finally {
            if (queryRuns[index]) {
              queryRuns[index].searchLatencyMs += Date.now() - searchStarted;
            }
            // Streaming seam: hand this query's results to the caller before the
            // remaining searches settle. A hook failure degrades to the normal path.
            try {
              await onQuerySettled?.({
                items: tavilyResultsByIndex.get(index)?.items || [],
                plans: [plan],
                queryRuns: [queryRuns[index]],
              });
            } catch (hookErr: any) {
              logEvent(
                `WARN: streaming extraction hook failed for "${plan.executableQuery}": ${hookErr?.message || hookErr}`,
              );
            }
          }
        },
      })),
      {
        concurrency: boundedNumber(process.env.TAVILY_SEARCH_CONCURRENCY, 3, 1, 10),
        intervalCap: boundedNumber(process.env.TAVILY_SEARCH_INTERVAL_CAP, 0, 0, 100),
        intervalMs: boundedNumber(process.env.TAVILY_SEARCH_INTERVAL_MS, 1_000, 100, 10_000),
        signal: state.abortController.signal,
      },
    );
  };

  const executeBrightDataLane = async (
    plans: { plan: (typeof roundPlans)[0]; index: number }[],
    waveLabel: string,
  ) => {
    if (plans.length === 0) return;

    usingBrightDataSearch = true;
    stats.sourceProvider =
      stats.sourceProvider === "tavily" && roundItems.length === 0
        ? "brightdata_search"
        : "mixed";
    logEvent(
      `Round ${round}: executing ${plans.length} Bright Data searches (${waveLabel}, mode: ${brightDataSearchMode}).`,
    );

    let bdResults: Array<{ index: number; results: any[]; fallbackProvider?: string }>;

    if (ports.brightDataSearchBatch) {
      const chunks: (typeof plans)[] = [];
      for (let i = 0; i < plans.length; i += 5) {
        chunks.push(plans.slice(i, i + 5));
      }

      const shouldFetchPage2 = duplicateCollisionRate > DUPLICATE_PAGE2_RATE;
      const bdSearchOptions: BrightDataSearchOptions = {
        page: shouldFetchPage2 ? 1 : 0,
        signal: state.abortController.signal,
      };

      const bdBatchResults = await runProviderQueue(
        chunks.map((chunk, chunkIdx) => ({
          id: `${config.sessionId}:brightdata:r${round}:chunk${chunkIdx + 1}`,
          priority: 1_000 - Math.min(...chunk.map((c) => c.plan.item.priority)),
          run: async () => {
            const chunkStarted = Date.now();
            if (
              brightDataProviderDisabled ||
              (brightDataTransportRetryAfter &&
                Date.now() < brightDataTransportRetryAfter)
            ) {
              state.brightDataStats.skipped += chunk.length;
              const skipReason = brightDataProviderDisabled
                ? "provider_disabled"
                : "transport_cooldown";
              logEvent(
                `Round ${round}: skipped Bright Data search chunk due to ${skipReason}.`,
              );
              for (const { plan } of chunk) {
                recordTrace({
                  phase: "search",
                  operation: "brightdata_search",
                  status: "skipped",
                  provider: "brightdata",
                  round,
                  query: plan.executableQuery,
                  latencyMs: 0,
                  counts: { rawCandidates: 0 },
                  brightData: getTraceBrightDataStatus(),
                  metadata: {
                    batch: true,
                    skipReason,
                    cooldownRemainingMs: Math.max(
                      0,
                      (brightDataTransportRetryAfter || 0) - Date.now(),
                    ),
                  },
                });
              }
              return chunk.map(({ index }) => ({ index, results: [] as any[], fallbackProvider: undefined }));
            }

            if (!freeTierBudget.reserveBrightDataSearch(chunk.length)) {
              state.brightDataStats.skipped += chunk.length;
              logEvent(
                `Round ${round}: skipped Bright Data batch search after local session reservation.`,
              );
              for (const { plan } of chunk) {
                recordTrace({
                  phase: "search",
                  operation: "brightdata_search",
                  status: "skipped",
                  provider: "brightdata",
                  round,
                  query: plan.executableQuery,
                  latencyMs: 0,
                  counts: { rawCandidates: 0 },
                  brightData: getTraceBrightDataStatus(),
                  metadata: {
                    batch: true,
                    skipReason: "session_credit_reservation",
                  },
                });
              }
              return chunk.map(({ index }) => ({ index, results: [] as any[], fallbackProvider: undefined }));
            }

            if (creditReservationEnabled) {
              const monthlyReservation = reserveProviderUsage(
                "brightdata",
                chunk.length,
                brightDataCapabilities.monthlyLimit,
              );
              if (!monthlyReservation.allowed) {
                state.brightDataStats.skipped += chunk.length;
                logEvent(
                  `Round ${round}: skipped Bright Data batch search after local monthly reservation.`,
                );
                for (const { plan } of chunk) {
                  recordTrace({
                    phase: "search",
                    operation: "brightdata_search",
                    status: "skipped",
                    provider: "brightdata",
                    round,
                    query: plan.executableQuery,
                    latencyMs: 0,
                    counts: { rawCandidates: 0 },
                    brightData: getTraceBrightDataStatus(),
                    metadata: {
                      batch: true,
                      skipReason: "monthly_credit_reservation",
                    },
                  });
                }
                return chunk.map(({ index }) => ({ index, results: [] as any[], fallbackProvider: undefined }));
              }
            } else {
              recordProviderUsage("brightdata", chunk.length);
            }

            for (const { index } of chunk) {
              queryRuns[index].providerUnits += 1;
            }

            const chunkQueries = chunk.map(
              ({ plan }) =>
                toLinkedInSearchQuery({ ...plan.item, excludeNonProfilePaths: plan.item.lane === "person" || !plan.item.lane }) ||
                plan.executableQuery,
            );

            try {
              const batchMap = await ports.brightDataSearchBatch!(
                chunkQueries,
                bdSearchOptions,
                `round_${round}`,
              );

              const batchDurationMs = Date.now() - chunkStarted;
              const perQueryLatencyMs = Math.max(1, Math.round(batchDurationMs / chunk.length));

              const chunkResults = await Promise.all(
                chunk.map(async ({ plan, index }, qIdx) => {
                  const qKey = chunkQueries[qIdx];
                  const items = batchMap.get(qKey) || [];
                  const isBing = items.some((r) => r.sourceEngine === "bing");

                  recordTrace({
                    phase: "search",
                    operation: "brightdata_search",
                    status: "success",
                    provider: "brightdata",
                    round,
                    query: plan.executableQuery,
                    latencyMs: perQueryLatencyMs,
                    counts: { rawCandidates: items.length },
                    brightData: getTraceBrightDataStatus(),
                    metadata: {
                      batch: true,
                      engine: isBing ? "bing" : "google",
                      lane: plan.item.lane,
                      family: plan.item.family,
                    },
                  });

                  if (queryRuns[index]) {
                    queryRuns[index].searchLatencyMs += perQueryLatencyMs;
                  }

                  try {
                    await onQuerySettled?.({
                      items: items.map((res) => ({
                        title: res.title,
                        url: res.url,
                        content: res.content || "",
                        sourceProvider: "brightdata" as const,
                      })),
                      plans: [plan],
                      queryRuns: [queryRuns[index]],
                    });
                  } catch (hookErr: any) {
                    logEvent(
                      `WARN: streaming extraction hook failed for "${plan.executableQuery}": ${hookErr?.message || hookErr}`,
                    );
                  }

                  return { index, results: items, fallbackProvider: undefined };
                }),
              );

              return chunkResults;
            } catch (batchErr: any) {
              const classified = classifyBrightDataError(batchErr);
              stats.brightDataFailures += chunk.length;
              state.brightDataStats.failed += chunk.length;
              incrementCounter(
                state.brightDataStats.failureReasons,
                classified.reasonCode,
              );
              if (classified.reasonCode === "target_transient")
                state.brightDataStats.transientFailures += chunk.length;
              if (classified.reasonCode === "transport_transient") {
                state.brightDataStats.transportFailures += chunk.length;
                state.brightDataStats.processRestarts++;
                brightDataTransportRetryAfter = Date.now() + 15_000;
              }
              if (classified.providerDisabled) {
                state.brightDataStats.providerDisabled += chunk.length;
                brightDataProviderDisabled = true;
              }
              logEvent(
                `[Search Fallback] Bright Data batch search failed (${classified.reasonCode}); falling back per query...`,
              );

              for (const { plan } of chunk) {
                recordTrace({
                  phase: "search",
                  operation: "brightdata_search",
                  status: "error",
                  provider: "brightdata",
                  round,
                  query: plan.executableQuery,
                  latencyMs: Date.now() - chunkStarted,
                  error: {
                    message: classified.reasonCode + ": " + classified.message,
                  },
                  brightData: getTraceBrightDataStatus(),
                  metadata: {
                    batch: true,
                    reason: classified.reasonCode,
                  },
                });
              }

              const fallbackChunkResults = await Promise.all(
                chunk.map(async ({ plan, index }) => {
                  const singleQuery =
                    toLinkedInSearchQuery({ ...plan.item, excludeNonProfilePaths: plan.item.lane === "person" || !plan.item.lane }) ||
                    plan.executableQuery;
                  const singleStarted = Date.now();
                  try {
                    if (
                      brightDataProviderDisabled ||
                      (brightDataTransportRetryAfter &&
                        Date.now() < brightDataTransportRetryAfter)
                    ) {
                      throw new Error(
                        `Bright Data batch failure recovery skipped: ${classified.reasonCode}`,
                      );
                    }
                    const singleResults = await ports.brightDataSearch(
                      singleQuery,
                      bdSearchOptions,
                      `round_${round}`,
                    );
                    const isBing = singleResults.some((r) => r.sourceEngine === "bing");
                    recordTrace({
                      phase: "search",
                      operation: "brightdata_search",
                      status: "success",
                      provider: "brightdata",
                      round,
                      query: plan.executableQuery,
                      latencyMs: Date.now() - singleStarted,
                      counts: { rawCandidates: singleResults.length },
                      brightData: getTraceBrightDataStatus(),
                      metadata: {
                        batchFallback: true,
                        engine: isBing ? "bing" : "google",
                      },
                    });
                    try {
                      await onQuerySettled?.({
                        items: singleResults.map((res) => ({
                          title: res.title,
                          url: res.url,
                          content: res.content || "",
                          sourceProvider: "brightdata" as const,
                        })),
                        plans: [plan],
                        queryRuns: [queryRuns[index]],
                      });
                    } catch (hookErr: any) {
                      logEvent(
                        `WARN: streaming extraction hook failed for "${plan.executableQuery}": ${hookErr?.message || hookErr}`,
                      );
                    }
                    return { index, results: singleResults, fallbackProvider: undefined };
                  } catch (singleErr: any) {
                    if (isTavilyConfigured) {
                      try {
                        const fallbackStarted = Date.now();
                        if (creditReservationEnabled) {
                          const monthlyReservation = reserveProviderUsage(
                            "tavily",
                            1,
                            tavilyCapabilities?.monthlyLimit,
                          );
                          if (!monthlyReservation.allowed) {
                            logEvent(
                              `Round ${round}: skipped Tavily fallback task after local monthly reservation.`,
                            );
                            return { index, results: [] as any[], fallbackProvider: undefined };
                          }
                        } else {
                          recordProviderUsage("tavily", 1);
                        }
                        queryRuns[index].providerUnits += 1;
                        const res = await ports.tavilySearch(plan.executableQuery, {
                          ...plan.item.tavily,
                          signal: state.abortController.signal,
                        });
                        const fallbackItems = (res.items || [])
                          .map((item: any) => ({
                            title: String(item.title || ""),
                            url: String(item.url || ""),
                            content: String(
                              item.content || item.raw_content || item.snippet || "",
                            ),
                            sourceProvider: "tavily" as const,
                          }))
                          .filter((item: any) => item.url && item.title);

                        recordTrace({
                          phase: "search",
                          operation: "tavily_search",
                          status: "success",
                          provider: "tavily",
                          round,
                          query: plan.executableQuery,
                          latencyMs: Date.now() - fallbackStarted,
                          counts: { rawCandidates: fallbackItems.length },
                          metadata: {
                            fallbackFrom: "brightdata",
                            originalReason: classified.reasonCode,
                          },
                        });

                        try {
                          await onQuerySettled?.({
                            items: fallbackItems,
                            plans: [plan],
                            queryRuns: [queryRuns[index]],
                          });
                        } catch (hookErr: any) {
                          logEvent(
                            `WARN: streaming extraction hook failed for "${plan.executableQuery}": ${hookErr?.message || hookErr}`,
                          );
                        }

                        return {
                          index,
                          results: fallbackItems,
                          fallbackProvider: "tavily",
                        };
                      } catch (fallbackError: any) {
                        logEvent(
                          `WARN: Tavily fallback search also failed for query "${plan.executableQuery}": ${fallbackError?.message || String(fallbackError)}`,
                        );
                      }
                    }
                    return { index, results: [] as any[], fallbackProvider: undefined };
                  } finally {
                    if (queryRuns[index]) {
                      queryRuns[index].searchLatencyMs += Date.now() - singleStarted;
                    }
                  }
                }),
              );
              return fallbackChunkResults;
            }
          },
        })),
        {
          concurrency: Number(process.env.BRIGHTDATA_SEARCH_CONCURRENCY || 2),
          intervalCap: Number(process.env.BRIGHTDATA_SEARCH_INTERVAL_CAP || 0),
          intervalMs: Number(process.env.BRIGHTDATA_SEARCH_INTERVAL_MS || 1_000),
          signal: state.abortController.signal,
        },
      );

      bdResults = bdBatchResults.flat();
    } else {
      bdResults = await runProviderQueue(
        plans.map(({ plan, index }) => ({
          id: `${config.sessionId}:brightdata:r${round}:q${index + 1}`,
          priority: 1_000 - plan.item.priority,
          run: async () => {
            const bdSearchStarted = Date.now();
            let physicalAttempts = 0;
            let recovered = false;

            if (
              brightDataProviderDisabled ||
              (brightDataTransportRetryAfter &&
                Date.now() < brightDataTransportRetryAfter)
            ) {
              state.brightDataStats.skipped++;
              const skipReason = brightDataProviderDisabled
                ? "provider_disabled"
                : "transport_cooldown";
              logEvent(
                `Round ${round}: skipped Bright Data search due to ${skipReason} (${Math.max(0, Math.ceil((brightDataTransportRetryAfter - Date.now()) / 1000))}s remaining).`,
              );
              recordTrace({
                phase: "search",
                operation: "brightdata_search",
                status: "skipped",
                provider: "brightdata",
                round,
                query: plan.executableQuery,
                metadata: {
                  reason: skipReason,
                  cooldownRemainingMs: Math.max(0, brightDataTransportRetryAfter - Date.now()),
                },
              });
              return { index, results: [] as any[], fallbackProvider: undefined };
            }

            try {
              const results = await executeBrightDataSearchWithRetry(
                async (attempt) => {
                  const attemptStarted = Date.now();
                  if (!freeTierBudget.reserveBrightDataSearch()) {
                    state.brightDataStats.skipped++;
                    logEvent(
                      `Round ${round}: skipped Bright Data search attempt ${attempt} after local session reservation (PROVIDER_CREDIT_RESERVATION=true).`,
                    );
                    recordTrace({
                      phase: "search",
                      operation: "brightdata_search",
                      status: "skipped",
                      provider: "brightdata",
                      round,
                      query: plan.executableQuery,
                      metadata: {
                        attempt,
                        maxAttempts: brightDataSearchRetryMax + 1,
                        reason: "session_credit_reservation",
                      },
                    });
                    return [] as BrightDataSearchResult[];
                  }
                  if (creditReservationEnabled) {
                    const monthlyReservation = reserveProviderUsage(
                      "brightdata",
                      1,
                      brightDataCapabilities.monthlyLimit,
                    );
                    if (!monthlyReservation.allowed) {
                      state.brightDataStats.skipped++;
                      logEvent(
                        `Round ${round}: skipped Bright Data search attempt ${attempt} after local monthly reservation (PROVIDER_CREDIT_RESERVATION=true).`,
                      );
                      recordTrace({
                        phase: "search",
                        operation: "brightdata_search",
                        status: "skipped",
                        provider: "brightdata",
                        round,
                        query: plan.executableQuery,
                        metadata: {
                          attempt,
                          maxAttempts: brightDataSearchRetryMax + 1,
                          reason: "monthly_credit_reservation",
                        },
                      });
                      return [] as BrightDataSearchResult[];
                    }
                  } else {
                    recordProviderUsage("brightdata", 1);
                  }

                  physicalAttempts++;
                  queryRuns[index].providerUnits += 1;
                  const linkedInQuery = toLinkedInSearchQuery({
                    ...plan.item,
                    excludeNonProfilePaths: plan.item.lane === "person" || !plan.item.lane,
                  });
                  const shouldFetchPage2 = duplicateCollisionRate > DUPLICATE_PAGE2_RATE;
                  const bdSearchOptions: BrightDataSearchOptions = {
                    ...(shouldFetchPage2 ? { start: 10 } : {}),
                    // Without this, a cancelled session keeps issuing paid SERP calls (and
                    // waiting through the 500-1200ms jitter) for results nobody will read.
                    signal: state.abortController.signal,
                  };
                  try {
                    const attemptResults = await ports.brightDataSearch(
                      linkedInQuery || plan.executableQuery,
                      bdSearchOptions,
                      `round_${round}`,
                    );
                    if (attempt > 1) recovered = true;
                    const isBing = attemptResults.some(
                      (r) => r.sourceEngine === "bing",
                    );
                    recordTrace({
                      phase: "search",
                      operation: "brightdata_search",
                      status: "success",
                      provider: "brightdata",
                      round,
                      query: plan.executableQuery,
                      latencyMs: Date.now() - attemptStarted,
                      counts: { rawCandidates: attemptResults.length },
                      brightData: getTraceBrightDataStatus(),
                      metadata: {
                        attempt,
                        maxAttempts: brightDataSearchRetryMax + 1,
                        recovered: attempt > 1,
                        engine: isBing ? "bing" : "google",
                      },
                    });
                    return attemptResults;
                  } catch (error: any) {
                    const classified = classifyBrightDataError(error);
                    const willRetry =
                      classified.retryable && attempt <= brightDataSearchRetryMax;
                    incrementCounter(
                      state.brightDataStats.failureReasons,
                      classified.reasonCode,
                    );
                    if (classified.reasonCode === "target_transient")
                      state.brightDataStats.transientFailures++;
                    if (classified.reasonCode === "transport_transient") {
                      state.brightDataStats.transportFailures++;
                      state.brightDataStats.processRestarts++;
                      brightDataTransportRetryAfter = Date.now() + 15_000;
                    }
                    if (classified.providerDisabled) {
                      state.brightDataStats.providerDisabled++;
                      brightDataProviderDisabled = true;
                    }
                    recordTrace({
                      phase: "search",
                      operation: "brightdata_search",
                      status: willRetry ? "info" : "error",
                      provider: "brightdata",
                      round,
                      query: plan.executableQuery,
                      latencyMs: Date.now() - attemptStarted,
                      error: {
                        message:
                          classified.reasonCode + ": " + classified.message,
                      },
                      brightData: getTraceBrightDataStatus(),
                      metadata: {
                        attempt,
                        maxAttempts: brightDataSearchRetryMax + 1,
                        retrying: willRetry,
                      },
                    });
                    throw classified;
                  }
                },
                {
                  maxRetries: brightDataSearchRetryMax,
                  baseDelayMs: brightDataSearchRetryBaseDelayMs,
                  onRetry: ({ error, nextAttempt, delayMs }) => {
                    state.brightDataStats.searchRetries++;
                    logEvent(
                      `Round ${round}: Bright Data ${error.reasonCode}; retrying search attempt ${nextAttempt}/${brightDataSearchRetryMax + 1} after ${delayMs}ms.`,
                    );
                  },
                },
              );

              if (recovered) state.brightDataStats.searchRecovered++;

              try {
                await onQuerySettled?.({
                  items: results.map((res) => ({
                    title: res.title,
                    url: res.url,
                    content: res.content || "",
                    sourceProvider: "brightdata" as const,
                  })),
                  plans: [plan],
                  queryRuns: [queryRuns[index]],
                });
              } catch (hookErr: any) {
                logEvent(
                  `WARN: streaming extraction hook failed for "${plan.executableQuery}": ${hookErr?.message || hookErr}`,
                );
              }

              return { index, results, fallbackProvider: undefined };
            } catch (error: any) {
              const classified = classifyBrightDataError(error);
              stats.brightDataFailures++;
              state.brightDataStats.failed++;
              logEvent(
                `[Search Fallback] Bright Data search challenged or unavailable (${classified.reasonCode}) after ${physicalAttempts} attempt(s); gracefully using fallback.`,
              );

              if (isTavilyConfigured) {
                try {
                  const fallbackStarted = Date.now();
                  if (creditReservationEnabled) {
                    const monthlyReservation = reserveProviderUsage(
                      "tavily",
                      1,
                      tavilyCapabilities?.monthlyLimit,
                    );
                    if (!monthlyReservation.allowed) {
                      logEvent(
                        `Round ${round}: skipped Tavily fallback task after local monthly reservation.`,
                      );
                      return { index, results: [] as any[], fallbackProvider: undefined };
                    }
                  } else {
                    recordProviderUsage("tavily", 1);
                  }
                  queryRuns[index].providerUnits += 1;
                  const tavilyOptions = plan.item.tavily;
                  const res = await ports.tavilySearch(plan.executableQuery, {
                    ...tavilyOptions,
                    signal: state.abortController.signal,
                  });
                  const fallbackItems = (res.items || [])
                    .map((item: any) => ({
                      title: String(item.title || ""),
                      url: String(item.url || ""),
                      content: String(
                        item.content || item.raw_content || item.snippet || "",
                      ),
                      sourceProvider: "tavily" as const,
                    }))
                    .filter((item: any) => item.url && item.title);

                  recordTrace({
                    phase: "search",
                    operation: "tavily_search",
                    status: "success",
                    provider: "tavily",
                    round,
                    query: plan.executableQuery,
                    latencyMs: Date.now() - fallbackStarted,
                    counts: { rawCandidates: fallbackItems.length },
                    metadata: {
                      fallbackFrom: "brightdata",
                      originalReason: classified.reasonCode,
                    },
                  });

                  try {
                    await onQuerySettled?.({
                      items: fallbackItems,
                      plans: [plan],
                      queryRuns: [queryRuns[index]],
                    });
                  } catch (hookErr: any) {
                    logEvent(
                      `WARN: streaming extraction hook failed for "${plan.executableQuery}": ${hookErr?.message || hookErr}`,
                    );
                  }

                  return {
                    index,
                    results: fallbackItems,
                    fallbackProvider: "tavily",
                  };
                } catch (fallbackError: any) {
                  logEvent(
                    `WARN: Tavily fallback search also failed for query "${plan.executableQuery}": ${fallbackError.message || String(fallbackError)}`,
                  );
                }
              }

              return { index, results: [] as any[], fallbackProvider: undefined };
            } finally {
              if (queryRuns[index]) {
                queryRuns[index].searchLatencyMs += Date.now() - bdSearchStarted;
              }
            }
          },
        })),
        {
          concurrency: Number(process.env.BRIGHTDATA_SEARCH_CONCURRENCY || 2),
          intervalCap: Number(process.env.BRIGHTDATA_SEARCH_INTERVAL_CAP || 0),
          intervalMs: Number(process.env.BRIGHTDATA_SEARCH_INTERVAL_MS || 1_000),
          signal: state.abortController.signal,
        },
      );
    }

    for (const result of bdResults) {
      if (!result) continue;
      const { index, results } = result;
      for (const res of results) {
        roundItems.push({
          item: {
            title: res.title,
            url: res.url,
            content: res.snippet || res.description || res.content || "",
            sourceProvider:
              result.fallbackProvider === "tavily" ||
              res.sourceProvider === "tavily"
                ? "tavily"
                : "brightdata",
          },
          resultIndex: index,
        });
      }
    }
  };

  const executeBrightDataDatasetLane = async (
    plans: { plan: (typeof roundPlans)[0]; index: number }[],
  ) => {
    if (
      plans.length === 0 ||
      !isBrightDataDatasetEnabled() ||
      (!isBrightDataPro() && !ports?.brightDataSearchDataset)
    )
      return;

    const zeroHitSkipThreshold = Math.floor(
      Number(process.env.BRIGHTDATA_DATASET_ZERO_HIT_SKIP ?? 1),
    );
    if (
      zeroHitSkipThreshold > 0 &&
      (state.datasetLaneZeroStreak || 0) >= zeroHitSkipThreshold
    ) {
      state.datasetLaneZeroStreak = 0; // Cooldown consumed
      logEvent(
        `Round ${round}: dataset lane skipped (cooldown from ${zeroHitSkipThreshold} zero-hit round(s)).`,
      );
      return;
    }

    const datasetTimeoutMs = Math.max(
      3000,
      Math.min(
        30000,
        Number(process.env.BRIGHTDATA_DATASET_TIMEOUT_MS) || 10000,
      ),
    );

    const datasetSearchFn =
      ports?.brightDataSearchDataset ||
      (!ports ? brightDataSearchDataset : undefined);
    if (!datasetSearchFn) return;

    state.datasetSearchAfterByFilter = state.datasetSearchAfterByFilter || {};
    let totalHitsThisRound = 0;

    await Promise.allSettled(
      plans.map(async ({ plan, index }) => {
        const locationRequirement = config.contract?.requirements?.find(
          (r) => r.scope === "person_location",
        );
        const fallbackCountry = locationRequirement?.acceptableTerms?.[0];
        const filter = toDatasetFilter(plan.item, fallbackCountry);
        if (!filter) return;

        const startedAt = Date.now();
        logEvent(
          `Round ${round}: executing Bright Data Pro dataset search (gd_l1viktl72bvl7bjuj0)...`,
        );
        recordTrace({
          phase: "search",
          operation: "brightdata_dataset_search",
          status: "started",
          provider: "brightdata",
          round,
          query: plan.executableQuery,
          metadata: { filter: JSON.stringify(filter) },
        });

        const filterKey = JSON.stringify(filter);
        const searchAfterCursor =
          state.datasetSearchAfterByFilter![filterKey] ||
          (plans.length === 1 ? state.datasetSearchAfter : undefined);

        try {
          const datasetResult = await datasetSearchFn(
            "gd_l1viktl72bvl7bjuj0",
            filter,
            10,
            undefined,
            searchAfterCursor,
            datasetTimeoutMs,
          );

          const hits = datasetResult?.hits || [];
          if (hits.length > 0) {
            totalHitsThisRound += hits.length;
            if (datasetResult?.search_after) {
              state.datasetSearchAfterByFilter![filterKey] =
                datasetResult.search_after;
              if (plans.length === 1) {
                state.datasetSearchAfter = datasetResult.search_after;
              }
            }
            recordProviderUsage("brightdata", hits.length);
            state.brightDataStats.succeeded += hits.length;
            usingBrightDataSearch = true;

            for (const hit of hits) {
              if (!hit?.url) continue;
              roundItems.push({
                item: {
                  title: `${hit.position || "Professional"} at ${hit.current_company_name || (typeof hit.current_company === "object" ? hit.current_company?.name : "") || "Company"}`,
                  url: hit.url,
                  content: JSON.stringify(hit),
                  sourceProvider: "brightdata_dataset",
                  raw: {
                    ...hit,
                    sourceProvider: "brightdata_dataset",
                  },
                },
                resultIndex: index,
              });
            }

            logEvent(
              `Round ${round}: Bright Data dataset discovery found ${hits.length} structured dossiers in ${Date.now() - startedAt}ms.`,
            );
            recordTrace({
              phase: "search",
              operation: "brightdata_dataset_search",
              status: "success",
              provider: "brightdata",
              round,
              query: plan.executableQuery,
              counts: { candidates: hits.length },
              metadata: {
                latencyMs: Date.now() - startedAt,
                took: datasetResult?.took,
                totalHits: datasetResult?.total_hits,
              },
            });
          } else {
            logEvent(
              `Round ${round}: Bright Data dataset search returned 0 hits in ${Date.now() - startedAt}ms.`,
            );
            recordTrace({
              phase: "search",
              operation: "brightdata_dataset_search",
              status: "success",
              provider: "brightdata",
              round,
              query: plan.executableQuery,
              counts: { candidates: 0 },
              metadata: { latencyMs: Date.now() - startedAt },
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logEvent(
            `Round ${round}: Bright Data dataset search failed: ${msg}`,
          );
          recordTrace({
            phase: "search",
            operation: "brightdata_dataset_search",
            status: "error",
            provider: "brightdata",
            round,
            query: plan.executableQuery,
            metadata: { error: msg },
          });
        }
      }),
    );

    if (totalHitsThisRound > 0) {
      state.datasetLaneZeroStreak = 0;
    } else {
      state.datasetLaneZeroStreak = (state.datasetLaneZeroStreak || 0) + 1;
    }
  };

  const bdSearchMode = brightDataSearchMode as BrightDataSearchMode;
  const canAttemptBD =
    brightDataReady &&
    !brightDataProviderDisabled &&
    brightDataSearchMode !== "off";

  // Wave 1: Tavily plans + Unconditional Bright Data plans
  const tavilyPlans = roundPlans
    .map((plan, index) => ({ plan, index }))
    .filter(({ plan }) =>
      shouldRunTavilyForTask(plan.item, discoveryProviderMode, isTavilyConfigured),
    );

  const unconditionalBdPlans = canAttemptBD
    ? roundPlans
        .map((plan, index) => ({ plan, index }))
        .filter(({ plan }) =>
          shouldRunBrightDataForTask(
            plan.item,
            discoveryProviderMode,
            bdSearchMode,
            {
              brightDataReady: true,
              tavilyResultCount: 999, // large count ensures only unconditional tasks run in Wave 1
            },
          ),
        )
    : [];

  const datasetPlansLimit = Math.max(
    1,
    Math.min(
      4,
      Math.floor(Number(process.env.BRIGHTDATA_DATASET_PLANS_PER_ROUND) || 2),
    ),
  );
  const hasDatasetCapability =
    isBrightDataDatasetEnabled() &&
    (isBrightDataPro() || Boolean(ports?.brightDataSearchDataset));
  const datasetPlans =
    hasDatasetCapability && canAttemptBD
      ? roundPlans
          .map((plan, index) => ({ plan, index }))
          .filter(({ plan }) => !plan.item.lane || plan.item.lane === "person")
          .slice(0, datasetPlansLimit)
      : [];

  // Run Wave 1 (Tavily || Unconditional Bright Data || Bright Data Dataset) concurrently in parallel
  await Promise.allSettled([
    executeTavilyLane(tavilyPlans),
    executeBrightDataLane(unconditionalBdPlans, "Wave 1 parallel"),
    executeBrightDataDatasetLane(datasetPlans),
  ]);

  // Aggregate Tavily items into roundItems
  let tavilyResultCount = 0;
  for (const [resultIndex, result] of tavilyResultsByIndex.entries()) {
    const items = Array.isArray(result.items) ? result.items : [];
    for (const item of items) {
      item.sourceProvider = "tavily";
      roundItems.push({ item, resultIndex });
      tavilyResultCount++;
    }
  }

  // Wave 2: Conditional supplemental Bright Data plans (tasks triggered only if Tavily underdelivers)
  if (canAttemptBD) {
    const executedBdIndices = new Set(unconditionalBdPlans.map((p) => p.index));
    const conditionalBdPlans = roundPlans
      .map((plan, index) => ({ plan, index }))
      .filter(
        ({ plan, index }) =>
          !executedBdIndices.has(index) &&
          shouldRunBrightDataForTask(
            plan.item,
            discoveryProviderMode,
            bdSearchMode,
            {
              brightDataReady: true,
              tavilyResultCount,
            },
          ),
      );

    if (conditionalBdPlans.length > 0) {
      await executeBrightDataLane(conditionalBdPlans, "Wave 2 supplemental");
    }
  }

  return {
    roundItems,
    usingBrightDataSearch,
    brightDataProviderDisabled,
    brightDataTransportRetryAfter,
  };
}
