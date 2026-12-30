import {
  readQueryPerformance,
  readStoredCompanyNames,
  readStoredCompanyDomains,
  readStoredMetroSaturation,
  readDiscoveredCompanyNames,
  readOutcomeRate,
  readOutcomeRateByScope,
} from "../../db.js";
import { looksLikeCompanyHint } from "../observations.js";
import {
  openAIStructured,
  searchQueriesSchema,
  STRATEGIST_SYSTEM_PROMPT,
  DEFAULT_PRIMARY_MODEL,
  sanitizeModelName,
  type LLMProviderAttempt,
  type LLMUsage,
} from "../../services/llm.js";
import {
  normalizeQueryPlanItems,
  toLinkedInSearchQuery,
  type QueryRunStats,
  type SearchQueryPlanItem,
} from "../strategist.js";
import {
  buildFallbackQueryPlan as buildScoutFallbackQueryPlan,
  buildRetrievalTasks,
  buildStrategistPrompt as buildScoutStrategistPrompt,
  type SearchSpec,
  type RetrievalTask,
} from "../searchSpec.js";
import {
  enforceContractQueries,
  COUNTRY_CANONICAL_MAP,
  COUNTRY_TO_METROS,
  metroWithCountry,
} from "../prospectContract.js";
import {
  buildQuerySignature,
  isNearDuplicateQuery,
  isSignatureExhausted,
  type QuerySignature,
} from "../querySignature.js";
import {
  computeStallLevel,
  buildStallDirectives,
  buildOrthogonalQueryMatrix,
  buildDirectoryDiscoveryQueries,
} from "../stallLadder.js";
import { formatLatencySeconds } from "../terminalLog.js";
import {
  scheduleAdaptiveRetrievalTasks,
  deriveContractDomainCluster,
  quantizeBriefToCentroid,
  centroidScopeKey,
  buildScopeKey,
} from "../adaptiveScheduler.js";
import { clampEnvInt } from "../sessionHelpers.js";
import { PLAN_NOVELTY_RATE } from "../pipelineThresholds.js";
import { resolveGeo } from "../queryUnderstanding.js";
import { summarizeLLM } from "../telemetry.js";

export const STRATEGIST_PROMPT_VERSION = "v1.0.0";
import { mineQueryRefinements } from "../collectionCapacity.js";
import type { SessionContext } from "../pipelineTypes.js";

export type PlanStageInput = {
  round: number;
  remaining: number;
  generatedQueries: string[];
  seenQueryTexts: Set<string>;
  searchSpec: SearchSpec & { requiresPerson?: boolean };
  discoveryProviderMode: any;
  stats: any;
  generation?: number;
  signal?: AbortSignal;
  isRecovery?: boolean;
  isSpeculative?: boolean;
  maxRounds?: number;
  domainCluster?: string;
  brightDataSearchMode?: any;
  brightDataReady?: boolean;
  brightDataProviderDisabled?: boolean;
  brightDataTransportRetryAfter?: number;
  tavilyCapabilities?: any;
  brightDataCapabilities?: any;
  [key: string]: any;
};

export type ExecutableQueryPlan = {
  item: RetrievalTask;
  executableQuery: string;
};

export type PlanStageOutput = {
  roundPlans: ExecutableQueryPlan[];
  queryRuns: QueryRunStats[];
  proposedQueries: string[];
  stopReason?: string;
  generation?: number;
  adaptiveSchedulerState?: any;
  debugLogs?: any[];
};

const pushStateDebugLog = (state: { debugLogs: any[] }, log: any, maxLogs = 500) => {
  if (state.debugLogs.length >= maxLogs) {
    state.debugLogs.splice(0, state.debugLogs.length - maxLogs + 1);
  }
  state.debugLogs.push(log);
};

// Re-exported from the shared planner-routing module so the fast-tier order has a single
// source of truth across the strategist, intent-signal, and post-intent call sites.
export {
  resolvePlannerProviderOrder,
  PLANNER_PROVIDER_HARD_TIMEOUT_MS,
} from "../plannerRouting.js";
import { resolvePlannerProviderOrder, PLANNER_PROVIDER_HARD_TIMEOUT_MS } from "../plannerRouting.js";
import { readPlanCache, writePlanCache } from "../planCache.js";
import { createHash } from "node:crypto";

export async function executePlanStage(
  ctx: SessionContext,
  input: PlanStageInput,
): Promise<PlanStageOutput> {
  const {
    round,
    remaining,
    generatedQueries,
    searchSpec,
    discoveryProviderMode,
    stats,
  } = input;
  // Speculative planning is a dry run: proposed queries must be inspectable
  // without mutating the caller's committed dedupe set. Operate on a copy so a
  // speculative pass never pollutes the running round's seen-query state.
  const seenQueryTexts = input.isSpeculative
    ? new Set(input.seenQueryTexts)
    : input.seenQueryTexts;
  const { config, state, logEvent, recordTrace } = ctx;

  const briefText = config.contract?.brief || config.promptQuery || "";
  const centroidEnabled = process.env.LEAD_ADAPTIVE_CENTROID_ENABLED === "true";
  const domainCluster = centroidEnabled
    ? quantizeBriefToCentroid(config.contract || briefText)
    : deriveContractDomainCluster(config.contract, briefText);
  const existingPlanCache = (state as any)._planStageCache;
  (state as any)._planStageCache = {
    historicalPerformance: readQueryPerformance(100, domainCluster),
    crmCompanies: existingPlanCache?.crmCompanies ?? readStoredCompanyNames(100),
    crmDomains: existingPlanCache?.crmDomains ?? readStoredCompanyDomains(50),
    metroSaturation: existingPlanCache?.metroSaturation ?? readStoredMetroSaturation(),
  };
  const { historicalPerformance, crmCompanies, crmDomains, metroSaturation } = (state as any)._planStageCache;
  // G5: key by domain_cluster|family|lane|provider so cluster rows and
  // CRM feedback rows no longer collide on one key and overwrite each other.
  // Compact to top 12 relevant entries to keep strategist prompt tokens lean & fast.
  const historicalYield = Object.fromEntries(
    historicalPerformance.slice(0, 12).map((row: any) => [
      centroidEnabled
        ? centroidScopeKey(
            {
              family: row.family || "general",
              lane: row.lane || "person",
              providerPreference: row.provider || "tavily",
            },
            row.domain_cluster && row.domain_cluster !== "global" ? row.domain_cluster : domainCluster,
          )
        : buildScopeKey({
            domainCluster: row.domain_cluster && row.domain_cluster !== "global" ? row.domain_cluster : domainCluster,
            family: row.family,
            lane: row.lane,
            provider: row.provider,
          }),
      {
        runs: Number(row.runs || 0),
        outcomeRuns: Number(row.outcome_runs || 0),
        accepted: Number(row.accepted_candidates || 0),
        qualified: Number(row.qualified_candidates || 0),
        rescued: Number(row.rescued_candidates || 0),
        returned: Number(row.returned_candidates || 0),
        unique: Number(row.unique_candidates || 0),
        duplicates: Number(row.duplicate_candidates || 0),
        providerUnits: Number(row.provider_units || 0),
        searchLatencyMs: Number(row.search_latency_ms || 0),
        requirementFailDigest: row.requirement_fail_digest || undefined,
      },
    ]),
  );

  const effectiveSignal = input.signal || state.abortController.signal;
  const isRecoveryMode = Boolean(
    input.isRecovery ||
      (state.previousRoundSummary?.shouldRecover && (state.recoveryAttempts || 0) < 2),
  );

  const localDebugLogs: any[] = [];
  const currentRecoveryAttempt = isRecoveryMode ? ((state.recoveryAttempts || 0) + 1) : 0;
  if (isRecoveryMode) {
    const missingHardReqs =
      Array.isArray((state.previousRoundSummary as any)?.missingHardRequirementIds)
        ? (state.previousRoundSummary as any).missingHardRequirementIds
        : [];
    const missingSoftSignals =
      Array.isArray((state.previousRoundSummary as any)?.missingSoftSignalIds)
        ? (state.previousRoundSummary as any).missingSoftSignalIds
        : [];
    const allMissing = [...missingHardReqs, ...missingSoftSignals];
    logEvent(
      `Round ${round}: executing recovery query planning (attempt ${currentRecoveryAttempt}/2) with Scout Strategist for missing criteria: [${allMissing.join(", ")}].`,
    );
  }

  const signalCompanies = ctx.state.signalStore
    ? ctx.state.signalStore.getUniqueCompanyNames()
    : [];


  if (crmDomains.length > 0) {
    searchSpec.exclusions = searchSpec.exclusions || { companies: [], domains: [] };
    searchSpec.exclusions.domains = Array.from(
      new Set([...(searchSpec.exclusions.domains || []), ...crmDomains]),
    ).slice(0, 30);
  }

  // G14: merge cross-session discovered companies so earlier discoveries
  // inform the strategist prompt instead of being write-only.
  const discoveredCompanies = readDiscoveredCompanyNames(25).filter(looksLikeCompanyHint);
  const knownCompanyEntities = Array.from(
    new Set([...crmCompanies, ...signalCompanies, ...discoveredCompanies]),
  ).slice(0, 30);

  const envTasks = Number(process.env.LEAD_ADAPTIVE_TASKS_PER_ROUND);
  const prevAccepted = Number(
    (state.previousRoundSummary as any)?.acceptedLeads ??
      (state.previousRoundSummary as any)?.accepted ??
      -1,
  );
  // CRM-saturation detection (ADR-0012): the share of the most recent round's rejections
  // that were duplicate_existing_lead. A dominant share means persona queries keep
  // re-finding companies already in the CRM; the engine then sweeps more metros and
  // injects account-first queries at signal companies instead of re-mining the persona
  // surface.
  const lastRoundRejections = (() => {
    const runs: QueryRunStats[] = (state as any).queryRuns || [];
    if (runs.length === 0) return {};
    let lastRound = -1;
    for (const run of runs) {
      lastRound = Math.max(lastRound, Number(run.round || 0));
    }
    const merged: Record<string, number> = {};
    for (const run of runs) {
      if (Number(run.round || 0) !== lastRound) continue;
      for (const [reason, count] of Object.entries(run.rejectionReasons || {})) {
        merged[reason] = (merged[reason] || 0) + Number(count || 0);
      }
    }
    return merged;
  })();
  const lastRoundRejectionTotal = Object.values(lastRoundRejections).reduce(
    (sum, count) => sum + count,
    0,
  );
  const crmDuplicateShare =
    lastRoundRejectionTotal > 0
      ? (lastRoundRejections.duplicate_existing_lead || 0) / lastRoundRejectionTotal
      : 0;
  const lowYieldBoost =
    crmDuplicateShare >= 0.5
      ? 2.0
      : isRecoveryMode || (round > 1 && prevAccepted >= 0 && prevAccepted <= 2)
        ? 1.5
        : 1.0;
  const shortfallDrivenTasks = Math.ceil(Math.max(remaining, config.capacity?.candidateBatchSize || 12) / 3.5);
  const maxTasks =
    Number.isFinite(envTasks) && envTasks > 0
      ? envTasks
      : Math.min(
          12,
          Math.max(
            3,
            Math.ceil(shortfallDrivenTasks * lowYieldBoost),
          ),
        );

  // 1. Geography resolution and unvisited regional metros
  const resolvedGeo = resolveGeo(briefText);
  let targetCountryCanonical: string | null = resolvedGeo.countryAnchor;
  if (!targetCountryCanonical && config.contract?.identitySpec?.locations?.length) {
    for (const loc of config.contract.identitySpec.locations) {
      const geo = resolveGeo(loc);
      if (geo.countryAnchor) {
        targetCountryCanonical = geo.countryAnchor;
        break;
      }
    }
  }

  const allKnownMetros = Array.from(new Set(Object.values(COUNTRY_TO_METROS).flat()));
  const lowerPrevQueries = (generatedQueries || []).map((q) => q.toLowerCase());
  const exploredMetros = allKnownMetros.filter((metro) =>
    lowerPrevQueries.some((q) => q.includes(metro.toLowerCase())),
  );
  // Non-rigid saturation: If user specifically locked query to a single metro, preserve it;
  // otherwise, flag high-saturation metros (>=20 leads) to encourage geographic exploration.
  const isSingleMetroBrief = resolvedGeo.metros.length === 1;
  const crmSaturationDominates = crmDuplicateShare >= 0.5 && !isSingleMetroBrief;
  const saturatedMetros = allKnownMetros.filter((metro) => {
    if (isSingleMetroBrief && resolvedGeo.metros[0].toLowerCase() === metro.toLowerCase()) {
      return false;
    }
    const count = metroSaturation[metro.toLowerCase()] || 0;
    // When CRM duplicates dominate the round, the existing-metro threshold tightens from
    // 20 to 10 so the strategist pivots to unmined metros earlier.
    const saturationThreshold = crmSaturationDominates ? 10 : 20;
    return count >= saturationThreshold;
  });

  const eligibleMetros: string[] = [];
  if (targetCountryCanonical) {
    const rawMetros =
      COUNTRY_TO_METROS[targetCountryCanonical.toLowerCase()] ||
      COUNTRY_TO_METROS[
        (COUNTRY_CANONICAL_MAP[targetCountryCanonical.toLowerCase()] || "").toLowerCase()
      ] || [];
    for (const m of rawMetros) {
      eligibleMetros.push(metroWithCountry(m, targetCountryCanonical));
    }
  }
  const unvisitedMetros = eligibleMetros.filter((m) => {
    const mLower = m.toLowerCase();
    const isExplored = exploredMetros.some((em) => mLower.includes(em.toLowerCase()));
    const isSaturated = saturatedMetros.some((sm) => mLower.includes(sm.toLowerCase()));
    return !isExplored && !isSaturated;
  });

  // 2. Stall Ladder and Exhausted Signatures (Novelty Feedback + Cross-Session Saturation)
  const roundHistory = (state as any).roundHistory || ((state as any).previousRoundSummary ? [(state as any).previousRoundSummary] : []);
  const stallLevel = computeStallLevel(roundHistory);

  const exhaustedSigs: QuerySignature[] = [];
  const previousQueryRuns: QueryRunStats[] = (state as any).queryRuns || [];
  for (const qr of previousQueryRuns) {
    const raw = Number(qr.rawCandidates ?? 0);
    const unique = Number(qr.uniqueCandidates ?? 0);
    const novelty = unique / Math.max(raw, 1);
    if (raw >= 5 && novelty < PLAN_NOVELTY_RATE && qr.query) {
      exhaustedSigs.push(buildQuerySignature(qr.query, { contract: config.contract }));
    }
  }


  const minedRefinementTerms = mineQueryRefinements(
    (state as any).acceptedLeads || (state as any).qualifiedLeads || [],
    config.contract,
    round,
  );

  const stallDirective = buildStallDirectives(stallLevel, config.contract, {
    unvisitedMetros,
    minedRefinements: minedRefinementTerms,
  });
  if (stallDirective.effectiveLevel > 0) {
    logEvent(`Round ${round}: [Strategist] Injected ${stallDirective.summary}.`);
  }

  let planItems: SearchQueryPlanItem[] = [];

  // Round-level plan cache (ADR-0012): skip the strategist call when nothing that
  // changes its output has changed since an identical plan was generated. Recovery
  // rounds, speculative dry runs, and stall-directive rounds always re-plan.
  const planCacheEnabled = process.env.LEAD_PLAN_CACHE_ENABLED !== "false";
  const planCacheable =
    planCacheEnabled &&
    !input.isSpeculative &&
    !isRecoveryMode &&
    round > 1 &&
    stallDirective.effectiveLevel === 0;
  let planCacheKey = "";
  if (planCacheable) {
    const planCacheKeyInput = JSON.stringify({
      cluster: domainCluster,
      spec: searchSpec,
      target: config.targetLimit,
      maxTasks,
      saturatedMetros: Object.entries(metroSaturation || {})
        .filter(([, count]) => Number(count || 0) >= 20)
        .map(([metro]) => metro)
        .sort(),
      signalCompanies: (signalCompanies || []).slice(0, 20),
      knownCompanyEntities: Array.from(knownCompanyEntities || []).slice(0, 20).sort(),
      missingRequirementIds:
        (state.previousRoundSummary as any)?.missingHardRequirementIds || [],
    });
    planCacheKey = createHash("sha1")
      .update(planCacheKeyInput)
      .digest("hex")
      .slice(0, 16);
    const cachedPlan = readPlanCache(planCacheKey) as SearchQueryPlanItem[] | null;
    if (cachedPlan && cachedPlan.length > 0) {
      planItems = cachedPlan;
      logEvent(
        `Round ${round}: plan cache hit (key ${planCacheKey}); skipping the Strategist LLM call and reusing ${planItems.length} planned queries.`,
      );
      recordTrace({
        phase: "strategy",
        operation: "strategist_planning",
        status: "success",
        provider: "llm",
        round,
        latencyMs: 0,
        counts: { generatedQueries: planItems.length },
        metadata: { planCacheHit: true },
      });
    }
  }

  // Round 1 optimization: use contract.initialQueries directly when available,
  // avoiding a redundant 5-20s Strategist LLM call (the contract compiler already
  // generated these queries during prospect contract compilation).
  if (
    round === 1 &&
    !isRecoveryMode &&
    Array.isArray(config.contract?.initialQueries) &&
    config.contract.initialQueries.length >= Math.max(2, Math.min(maxTasks, 4))
  ) {
    planItems = config.contract.initialQueries;
    logEvent(
      `Round 1: using ${planItems.length} contract-compiled initial queries (skipping redundant Strategist LLM call).`,
    );
  }

  const isDeterministicMode =
    process.env.LEAD_PLANNER_DETERMINISTIC === "1" ||
    process.env.LEAD_PLANNER_DETERMINISTIC === "true";

  if (planItems.length === 0 && isDeterministicMode) {
    logEvent(
      `Round ${round}: deterministic query planning active (skipping Strategist LLM).`,
    );
  } else if (planItems.length === 0) {
    const failedQueries = ((state as any).queryRuns || [])
      .filter((r: any) => ((r.acceptedLeads ?? r.acceptedCandidates ?? 0) === 0) && r.query)
      .map((r: any) => r.query as string);

    const strategistPrompt = buildScoutStrategistPrompt({
      query: config.promptQuery,
      spec: searchSpec,
      round,
      maxRounds: config.maxRounds,
      remaining,
      previousQueries: generatedQueries,
      previousRoundSummary: state.previousRoundSummary as any,
      queryPerformance: historicalYield,
      discoveryMode: discoveryProviderMode,
      contract: config.contract,
      missingRequirementIds: (state.previousRoundSummary as any)
        ?.missingHardRequirementIds,
      discoveredCompanies: signalCompanies,
      knownCompanyEntities,
      metroSaturation,
      isRecovery: isRecoveryMode,
      recoveryAttempt: currentRecoveryAttempt,
      minedRefinementTerms,
      failedQueries,
      logEvent,
    });

    const crmSaturationDirective = crmSaturationDominates
      ? `\nCRM SATURATION DIRECTIVE: ${(crmDuplicateShare * 100).toFixed(0)}% of the previous round's rejections were duplicate_existing_lead. Do NOT re-target the metros already mined (${saturatedMetros.slice(0, 8).join(", ") || "none"}). Prefer unvisited secondary metros and different query framings.`
      : "";
    const effectivePrompt = stallDirective.directiveText
      ? `${strategistPrompt}\n${stallDirective.directiveText}${crmSaturationDirective}`
      : `${strategistPrompt}${crmSaturationDirective}`;

    const strategyStarted = Date.now();
    const strategyProviderAttempts: LLMProviderAttempt[] = [];
    let strategyUsage: LLMUsage | undefined;
    const label = isRecoveryMode ? `recovery_round_${round}` : `strategist_round_${round}`;
    const strategistMaxTokens = Math.max(
      8192,
      maxTasks * 800 + (isRecoveryMode ? 4000 : 0),
    );

    try {
      recordTrace({
        phase: "strategy",
        operation: isRecoveryMode ? "recovery_planning" : "strategist_planning",
        status: "started",
        provider: "llm",
        round,
        metadata: { promptLength: effectivePrompt.length, isRecovery: isRecoveryMode, remaining },
      });
      const queryResult = await openAIStructured<any>(
        effectivePrompt,
        searchQueriesSchema,
        STRATEGIST_SYSTEM_PROMPT,
        {
          maxTokens: strategistMaxTokens,
          temperature: 0.1,
          circuitBreaker: state.llmCircuitBreaker,
          signal: effectiveSignal,
          tierProviderOrder: resolvePlannerProviderOrder(),
          providerHardTimeoutMs: PLANNER_PROVIDER_HARD_TIMEOUT_MS,
          maxRetries: 0,
          metadata: {
            stage: "strategist",
            round,
            itemCount: maxTasks,
            promptSize: strategistPrompt.length,
            sessionId: config.sessionId,
          },
          onProviderAttempt: (attempt) =>
            strategyProviderAttempts.push(attempt),
          onUsage: (usage) => {
            strategyUsage = usage;
          },
        },
      );
      const successfulAttempt = strategyProviderAttempts.find(
        (attempt) => attempt.status === "success",
      );
      const resolvedModel = sanitizeModelName(
        strategyUsage?.model ||
        successfulAttempt?.actualModel ||
        successfulAttempt?.model ||
        process.env.OPENAI_MODEL ||
        DEFAULT_PRIMARY_MODEL,
      );
      const latency = Date.now() - strategyStarted;
      const tokens = strategyUsage?.totalTokens;
      logEvent(
        `[LLM 200 OK] ${successfulAttempt?.provider || "LLM"} \u00b7 model: ${resolvedModel} \u00b7 ${formatLatencySeconds(latency)}${tokens ? ` \u00b7 ${tokens.toLocaleString()} tok` : ""} [Strategist Planning: ${normalizeQueryPlanItems(queryResult).length} queries]`,
      );

      const reqLog = {
        timestamp: new Date().toISOString(),
        type: "llm_request",
        label,
        model: resolvedModel,
        prompt: strategistPrompt,
        systemInstruction: STRATEGIST_SYSTEM_PROMPT,
        response: queryResult,
      };
      localDebugLogs.push(reqLog);
      if (!input.isSpeculative) {
        pushStateDebugLog(state, reqLog);
      }
      planItems = normalizeQueryPlanItems(queryResult);
      if (planCacheable && planCacheKey && planItems.length > 0) {
        writePlanCache(planCacheKey, planItems);
      }
      if (isRecoveryMode && planItems.length > 0 && !input.isSpeculative) {
        state.recoveryAttempts = (state.recoveryAttempts || 0) + 1;
      }
      recordTrace({
        phase: "strategy",
        operation: isRecoveryMode ? "recovery_planning" : "strategist_planning",
        status: "success",
        provider: "llm",
        model: resolvedModel,
        round,
        latencyMs: latency,
        counts: { generatedQueries: planItems.length },
        promptVersion: STRATEGIST_PROMPT_VERSION,
        llm: summarizeLLM(
          "strategy",
          strategistPrompt,
          queryResult,
          latency,
          0,
          strategyProviderAttempts,
          strategyUsage,
          STRATEGIST_PROMPT_VERSION,
        ),
        metadata: {
          promptVersion: STRATEGIST_PROMPT_VERSION,
        },
      });
    } catch (e: any) {
      if (effectiveSignal?.aborted) {
        logEvent(`Round ${round}: planning was aborted by generation guard.`);
        return { roundPlans: [], queryRuns: [], proposedQueries: [], generation: input.generation };
      }
      const failedAttempt = strategyProviderAttempts[strategyProviderAttempts.length - 1];
      const failedModel = sanitizeModelName(
        failedAttempt?.actualModel ||
        failedAttempt?.model ||
        process.env.OPENAI_MODEL ||
        DEFAULT_PRIMARY_MODEL,
      );
      recordTrace({
        phase: "strategy",
        operation: isRecoveryMode ? "recovery_planning" : "strategist_planning",
        status: "error",
        provider: "llm",
        model: failedModel,
        round,
        latencyMs: Date.now() - strategyStarted,
        error: { message: e.message || String(e) },
        promptVersion: STRATEGIST_PROMPT_VERSION,
        llm: summarizeLLM(
          "strategy",
          strategistPrompt,
          "",
          Date.now() - strategyStarted,
          0,
          strategyProviderAttempts,
          strategyUsage,
          STRATEGIST_PROMPT_VERSION,
        ),
        metadata: {
          promptVersion: STRATEGIST_PROMPT_VERSION,
        },
      });
      logEvent(
        `[LLM ERROR] Strategist failed in round ${round}: ${e.message}. Using fallback queries.`,
      );
      const errLog = {
        timestamp: new Date().toISOString(),
        type: "llm_error",
        label,
        prompt: strategistPrompt,
        error: e.message,
      };
      localDebugLogs.push(errLog);
      if (!input.isSpeculative) {
        pushStateDebugLog(state, errLog);
      }
    }
  }

  if (planItems.length === 0) {
    if (
      round === 1 &&
      Array.isArray(config.contract?.initialQueries) &&
      config.contract.initialQueries.length > 0
    ) {
      planItems = config.contract.initialQueries;
      logEvent(
        `Round 1: using ${planItems.length} initial contract fallback queries.`,
      );
    } else if (config.contract) {
      planItems = buildOrthogonalQueryMatrix(config.contract, {
        unvisitedMetros,
        round,
        count: maxTasks,
        targetCountryCanonical,
      });
      logEvent(
        `Round ${round}: generated ${planItems.length} deterministic orthogonal matrix queries.`,
      );
    } else {
      planItems = buildScoutFallbackQueryPlan(config.promptQuery, searchSpec);
      logEvent(
        `Round ${round}: using ${planItems.length} deterministic fallback queries.`,
      );
    }
  }

  planItems = enforceContractQueries(planItems, config.contract).map((item) => ({
    ...item,
    query: dedupeRepeatedQueryPhrases(item.query),
  }));

  // Step 5: Guarantee Round-1+ Account Graph seed slots (distinct from noisy scraped discoveredCompanies).
  // Track attempted/dropped seed names on session state so near-duplicate drops never
  // cause Rounds 5-8 to re-select and re-drop the same two companies (wasting 40% of slots).
  const attemptedSeeds: Set<string> = input.isSpeculative
    ? new Set<string>((state as any).attemptedSeededCompanies || [])
    : ((state as any).attemptedSeededCompanies instanceof Set
        ? (state as any).attemptedSeededCompanies
        : ((state as any).attemptedSeededCompanies = new Set<string>()));
  const rawSeededCompanies: string[] = Array.isArray(input.seededCompanyNames)
    ? input.seededCompanyNames
    : Array.isArray((state as any).seededCompanyNames)
      ? (state as any).seededCompanyNames
      : [];
  const lowerGeneratedForSeeds = (generatedQueries || []).map((q) => q.toLowerCase());
  const unusedSeededCompanies = rawSeededCompanies.filter((name) => {
    const stripped = String(name || "").split("|")[0].trim();
    if (!isValidFlywheelCompany(stripped)) return false;
    const norm = stripped.toLowerCase();
    if (attemptedSeeds.has(norm)) return false;
    return !lowerGeneratedForSeeds.some((q) => q.includes(`"${norm}"`));
  });
  const seedSlots = unusedSeededCompanies.length > 0 ? Math.min(2, Math.floor(maxTasks / 4)) : 0;
  const seedQueryKeys = new Set<string>();
  if (seedSlots > 0) {
    // Pre-build candidates and skip any that are already seen/near-duplicate BEFORE trimming planItems.
    const preHistorySigs: QuerySignature[] = (generatedQueries || []).map((q) =>
      buildQuerySignature(q, { contract: config.contract }),
    );
    const seedItems: SearchQueryPlanItem[] = [];
    for (const candidateName of unusedSeededCompanies) {
      if (seedItems.length >= seedSlots) break;
      const stripped = String(candidateName || "").split("|")[0].trim();
      const norm = stripped.toLowerCase();
      const built = buildAccountFlywheelItems([stripped], searchSpec, maxTasks, {
        maxItems: 1,
        priority: 1,
        category: "account_graph_seed",
        seedAccountGuard: true,
      });
      if (built.length === 0) {
        attemptedSeeds.add(norm);
        continue;
      }
      const sItem = built[0];
      const execQ = toLinkedInSearchQuery(sItem);
      const key = execQ.toLowerCase().trim();
      const sig = buildQuerySignature(execQ, { contract: config.contract });
      if (seenQueryTexts.has(key) || isNearDuplicateQuery(sig, preHistorySigs)) {
        attemptedSeeds.add(norm);
        continue;
      }
      attemptedSeeds.add(norm);
      preHistorySigs.push(sig);
      seedItems.push(sItem);
    }
    if (seedItems.length > 0) {
      const trimTarget = Math.max(1, maxTasks - seedItems.length);
      if (planItems.length > trimTarget) {
        planItems = planItems.slice(0, trimTarget);
      }
      for (const sItem of seedItems) {
        seedQueryKeys.add(sItem.query.toLowerCase().replace(/^site:linkedin\.com\/in\/\s*/i, "").trim());
        seedQueryKeys.add(sItem.query.toLowerCase().trim());
      }
      planItems = [...seedItems, ...planItems];
      logEvent(
        `Round ${round}: reserved ${seedItems.length} Account Graph seed slot(s) (${seedItems.map((i) => i.query).join(" | ")}).`,
      );
    }
  }

  // Reverse flywheel (ADR-0012): noisy scraped discoveredCompanies remain gated by crmSaturationDominates || round >= 2.
  const hasFlywheelCompanies =
    (discoveredCompanies && discoveredCompanies.length > 0) ||
    (signalCompanies && signalCompanies.length > 0);
  const flywheelSlotsAvailable = planItems.length < maxTasks;
  const flywheelTimingOk = crmSaturationDominates || round >= 2;
  if (hasFlywheelCompanies && flywheelSlotsAvailable && flywheelTimingOk) {
    if (discoveredCompanies.length > 0) {
      for (const company of discoveredCompanies) {
        if (!signalCompanies.includes(company)) {
          signalCompanies.push(company);
        }
      }
    }
    const accountItems = buildAccountFlywheelItems(signalCompanies, searchSpec, maxTasks);
    if (accountItems.length > 0) {
      planItems = [...planItems, ...accountItems];
      logEvent(
        `Round ${round}: injected ${accountItems.length} account-flywheel queries at discovered companies${crmSaturationDominates ? ` (CRM saturation dominant at ${(crmDuplicateShare * 100).toFixed(0)}% duplicate_existing_lead)` : ""}.`,
      );
    }
  }

  // Signal lane capping for person briefs:
  // Historical telemetry shows tavily|signal (380/382 zero-accepted) and
  // corroborate|signal (176/177 zero-accepted) burn credits without converting.
  // Check both requiresPerson and mode === "person_first" (session 13b9e069 had
  // requiresPerson undefined while mode was "person_first", leaking 7 dead signal runs).
  const isPersonBrief =
    searchSpec?.requiresPerson === true || searchSpec?.mode === "person_first";
  if (isPersonBrief) {
    let signalCount = 0;
    let reallocatedCount = 0;
    for (const item of planItems) {
      const isSignal =
        item.lane === "signal" ||
        (!item.lane &&
          (item.family === "pain_signal" ||
            item.family === "growth_signal" ||
            item.family === "tooling_signal"));
      if (isSignal) {
        const prov = String(item.providerPreference || "tavily").toLowerCase();
        const isZeroYieldProvider = prov === "tavily" || prov === "corroborate";
        signalCount++;
        if (isZeroYieldProvider || signalCount > 1) {
          item.lane = "person";
          if (item.intent === "find_buying_signal" || !item.intent) {
            item.intent = "find_decision_makers";
          }
          // Rewrite signal wording into a person-lane query so we don't burn SERP calls on /jobs/ or /posts/.
          const cleanedSignal = String(item.query || "")
            .replace(/\b(?:jobs?|careers?|openings?|hiring)\b/gi, " ")
            .replace(/\s+/g, " ")
            .trim();
          const roleTerm =
            Array.isArray(searchSpec?.person?.includeTitles) && searchSpec.person.includeTitles[0]
              ? String(searchSpec.person.includeTitles[0]).trim()
              : "founder";
          if (cleanedSignal) {
            const hasRole = new RegExp(`\\b${roleTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(cleanedSignal);
            item.query = hasRole ? cleanedSignal : `${roleTerm} ${cleanedSignal}`.trim();
          } else {
            item.query = roleTerm;
          }
          reallocatedCount++;
        }
      }
    }
    if (reallocatedCount > 0) {
      logEvent(
        `Round ${round}: reallocated ${reallocatedCount} low-yield signal lane query slot(s) to person lane for person brief.`,
      );
    }
  }

  const rawTasks = buildRetrievalTasks(planItems, searchSpec).map(t => {
    const qNorm = String(t.query || "").toLowerCase().trim();
    const qStripped = qNorm.replace(/^site:linkedin\.com\/in\/\s*/i, "").trim();
    const isSeed = seedQueryKeys.size > 0 && (seedQueryKeys.has(qNorm) || seedQueryKeys.has(qStripped));
    return {
      ...t,
      domainCluster: t.domainCluster || domainCluster,
      centroid: centroidEnabled ? quantizeBriefToCentroid(config.contract || briefText) : undefined,
      ...(isSeed ? { category: "account_graph_seed", seedAccountGuard: true, priority: 1 } : {}),
    };
  });

  if (isPersonBrief) {
    let signalTaskCount = 0;
    for (const task of rawTasks) {
      if (task.lane === "signal") {
        const prov = String(task.providerPreference || "tavily").toLowerCase();
        const isZeroYieldProvider = prov === "tavily" || prov === "corroborate";
        signalTaskCount++;
        if (isZeroYieldProvider || signalTaskCount > 1) {
          task.lane = "person";
        }
      }
    }
  }

  const adaptiveSchedule = scheduleAdaptiveRetrievalTasks(
    rawTasks,
    historicalPerformance,
    {
      enabled: process.env.LEAD_ADAPTIVE_SCHEDULER_ENABLED !== "false",
      maxTasks: Math.min(maxTasks, rawTasks.length),
      minOutcomeRuns: Number(process.env.LEAD_ADAPTIVE_MIN_OUTCOME_RUNS || 8),
      explorationStrength: Number(
        process.env.LEAD_ADAPTIVE_EXPLORATION_STRENGTH || 1.25,
      ),
      round,
      explorationFloorEvery: clampEnvInt(
        "LEAD_ADAPTIVE_EXPLORATION_FLOOR_EVERY",
        3,
        0,
        10,
      ),
      outcomeRate: readOutcomeRate().rate,
      outcomeRateByScope: new Map(
        Array.from(readOutcomeRateByScope(10).entries()).map(([k, v]) => [k, v.shrunkRate])
      ),
    },
  );

  const adaptiveSchedulerState = {
    active: adaptiveSchedule.active,
    totalOutcomeRuns: adaptiveSchedule.totalOutcomeRuns,
    selected: adaptiveSchedule.decisions
      .filter((decision) => decision.selected)
      .map((decision) => decision.scopeKey),
    deferred: adaptiveSchedule.decisions
      .filter((decision) => !decision.selected)
      .map((decision) => decision.scopeKey),
  };

  if (!input.isSpeculative) {
    stats.scout.adaptiveScheduler = adaptiveSchedulerState;
  }

  if (adaptiveSchedule.active) {
    logEvent(
      `Round ${round}: adaptive scheduler selected ${adaptiveSchedule.tasks.length}/${planItems.length} tasks using finalist-attributed outcomes.`,
    );
    const scheduleLog = {
      timestamp: new Date().toISOString(),
      type: "adaptive_schedule",
      round,
      decisions: adaptiveSchedule.decisions,
    };
    localDebugLogs.push(scheduleLog);
    if (!input.isSpeculative) {
      pushStateDebugLog(state, scheduleLog);
    }
  }

  if (searchSpec?.requiresPerson === true) {
    let signalScheduledCount = 0;
    for (const task of adaptiveSchedule.tasks) {
      if (task.lane === "signal") {
        signalScheduledCount++;
        if (signalScheduledCount > 1) {
          task.lane = "person";
        }
      }
    }
  }

  // Filter against seenQueryTexts and canonical query signatures
  const proposedQueries: string[] = [];
  const historySigs: QuerySignature[] = (generatedQueries || []).map((q) =>
    buildQuerySignature(q, { contract: config.contract }),
  );

  const personCrmNegativeTerms =
    crmSaturationDominates && Array.isArray(crmCompanies) && crmCompanies.length > 0
      ? crmCompanies
          .filter(
            (c: string) =>
              typeof c === "string" &&
              c.trim().length >= 3 &&
              !c.includes('"') &&
              !c.includes("\n"),
          )
          .slice(0, 4)
          .map((c: string) => `-"${c.trim()}"`)
          .join(" ")
      : "";

  if (personCrmNegativeTerms) {
    logEvent(
      `Round ${round}: CRM saturation dominant (${(crmDuplicateShare * 100).toFixed(0)}%); injected negative company exclusions into person lane tasks: ${personCrmNegativeTerms}`,
    );
  }

  const candidatePlans = adaptiveSchedule.tasks.map((item) => {
    const isPerson = item.lane === "person" || !item.lane || item.lane === "account" || item.intent === "find_decision_makers";
    const taskItem =
      isPerson && personCrmNegativeTerms
        ? { ...item, query: `${item.query} ${personCrmNegativeTerms}`.trim() }
        : item;
    const executableQuery = isPerson ? toLinkedInSearchQuery(taskItem) : taskItem.query;
    return {
      item: { ...taskItem, domainCluster: taskItem.domainCluster || domainCluster },
      executableQuery,
    };
  });

  const roundPlans: ExecutableQueryPlan[] = [];
  for (const plan of candidatePlans) {
    const key = plan.executableQuery.toLowerCase().trim();
    if (seenQueryTexts.has(key)) continue;
    const sig = buildQuerySignature(plan.executableQuery, { contract: config.contract });
    if (isSignatureExhausted(sig, exhaustedSigs)) {
      logEvent(
        `Round ${round}: Dropping query "${plan.executableQuery}" - signature [${sig.roleClass}|${sig.orgClass}|${sig.geoAnchor}] exhausted by low novelty rate.`,
      );
      continue;
    }
    if (isNearDuplicateQuery(sig, historySigs)) {
      logEvent(
        `Round ${round}: Dropping query "${plan.executableQuery}" - near-duplicate of previously planned query signature.`,
      );
      continue;
    }
    historySigs.push(sig);
    seenQueryTexts.add(key);
    proposedQueries.push(plan.executableQuery);
    roundPlans.push(plan);
  }

  // Stall Level 2+ Deterministic Grid Backfill (Phase 3D)
  if (roundPlans.length < Math.min(4, maxTasks) && config.contract && stallLevel >= 2) {
    const needed = Math.min(4, maxTasks) - roundPlans.length;
    logEvent(
      `Round ${round}: Level ${stallLevel} Stall - backfilling ${needed} query slot(s) with deterministic stall grid.`,
    );
    const gridItems = buildOrthogonalQueryMatrix(config.contract, {
      unvisitedMetros,
      round,
      count: 4,
      targetCountryCanonical,
    });
    const gridTasks = buildRetrievalTasks(gridItems, searchSpec);
    for (const task of gridTasks) {
      if (roundPlans.length >= Math.min(4, maxTasks)) break;
      const isPerson = task.lane === "person" || !task.lane || task.lane === "account" || task.intent === "find_decision_makers";
      const taskItem =
        isPerson && personCrmNegativeTerms
          ? { ...task, query: `${task.query} ${personCrmNegativeTerms}`.trim() }
          : task;
      const executableQuery = isPerson ? toLinkedInSearchQuery(taskItem) : taskItem.query;
      const key = executableQuery.toLowerCase().trim();
      if (seenQueryTexts.has(key)) continue;
      const sig = buildQuerySignature(executableQuery, { contract: config.contract });
      if (isSignatureExhausted(sig, exhaustedSigs) || isNearDuplicateQuery(sig, historySigs)) {
        continue;
      }
      historySigs.push(sig);
      seenQueryTexts.add(key);
      proposedQueries.push(executableQuery);
      roundPlans.push({
        item: { ...taskItem, domainCluster: taskItem.domainCluster || domainCluster },
        executableQuery,
      });
    }
  }

  // Stall Level 3 Directory Discovery (Phase 3E)
  if (stallLevel === 3 && config.contract && roundPlans.length < maxTasks) {
    const dirItems = buildDirectoryDiscoveryQueries(config.contract, targetCountryCanonical);
    const dirTasks = buildRetrievalTasks(dirItems, searchSpec);
    for (const task of dirTasks) {
      if (roundPlans.length >= maxTasks) break;
      const executableQuery = task.query;
      const key = executableQuery.toLowerCase().trim();
      if (seenQueryTexts.has(key)) continue;
      const sig = buildQuerySignature(executableQuery, { contract: config.contract });
      if (isNearDuplicateQuery(sig, historySigs)) continue;
      historySigs.push(sig);
      seenQueryTexts.add(key);
      proposedQueries.push(executableQuery);
      roundPlans.push({
        item: { ...task, domainCluster: task.domainCluster || domainCluster },
        executableQuery,
      });
    }
  }

  if (roundPlans.length === 0 && config.contract) {
    const roles = config.contract.identitySpec?.roles || ['founder', 'owner', 'CEO', 'managing partner', 'director'];
    const rawLocations = (config.contract.identitySpec?.locations || []).length > 0
      ? config.contract.identitySpec!.locations!
      : [];
    const companyTypes = (config.contract.identitySpec?.companyTypes || []).length > 0
      ? config.contract.identitySpec!.companyTypes!
      : ['agency', 'consultancy', 'firm', 'studio'];
    const tooling = config.contract.intentSpec?.toolingKeywords || [];
    const painSignals = config.contract.intentSpec?.painSignals || [];
    const suffixes = ['executive profile', 'leadership', 'founder profile', 'portfolio', 'team leadership'];

    let contractCountry = "";
    const locTerms = (config.contract?.requirements || [])
      .filter((r: any) => r.scope === "person_location")
      .flatMap((r: any) => r.acceptableTerms || [])
      .filter(Boolean);
    for (const term of [...locTerms, ...rawLocations]) {
      const cleanTerm = String(term || "").trim().toLowerCase();
      if (COUNTRY_CANONICAL_MAP[cleanTerm]) {
        contractCountry = COUNTRY_CANONICAL_MAP[cleanTerm];
        break;
      }
    }
    if (!contractCountry) {
      // Shared resolver: pronoun-colliding ISO codes ("help us", "contact me") never anchor geo.
      contractCountry =
        resolveGeo(String(config.contract?.brief || config.promptQuery || "")).countryAnchor || "";
    }

    const locations = rawLocations.map((loc) => {
      if (contractCountry && !loc.toLowerCase().includes(contractCountry.toLowerCase()) && !/^(any|all|global|worldwide|remote)$/i.test(loc)) {
        return `${loc} ${contractCountry}`;
      }
      return loc;
    });

    const candidateVariants: string[] = [];
    const locPool = locations.length > 0 ? locations : [''];
    for (const role of roles) {
      for (const comp of companyTypes) {
        for (const loc of locPool) {
          candidateVariants.push(`${role} ${comp} ${loc}`.trim());
          if (tooling.length > 0) {
            candidateVariants.push(`${role} ${comp} ${tooling[0]} ${loc}`.trim());
          }
          if (painSignals.length > 0) {
            candidateVariants.push(`${role} ${comp} ${painSignals[0]} ${loc}`.trim());
          }
          for (const suffix of suffixes) {
            candidateVariants.push(`${role} ${comp} ${loc} ${suffix}`.trim());
          }
        }
      }
    }

    const maxFallbackPlans = Math.max(4, maxTasks);
    for (const candidateQuery of candidateVariants) {
      const lowerQ = candidateQuery.toLowerCase().trim();
      if (seenQueryTexts.has(lowerQ) || proposedQueries.includes(candidateQuery)) continue;
      const sig = buildQuerySignature(candidateQuery, { contract: config.contract });
      if (isNearDuplicateQuery(sig, historySigs)) continue;
      historySigs.push(sig);
      seenQueryTexts.add(lowerQ);
      proposedQueries.push(candidateQuery);
      const taskQuery = personCrmNegativeTerms
        ? `${candidateQuery} ${personCrmNegativeTerms}`.trim()
        : candidateQuery;
      roundPlans.push({
        item: {
          query: taskQuery,
          family: 'persona_title',
          intent: 'find_decision_makers',
          priority: roundPlans.length + 1,
          lane: 'person',
          providerPreference: 'tavily',
          domainCluster,
          tavily: { searchDepth: 'basic', topic: 'general' }
        } as any,
        executableQuery: toLinkedInSearchQuery({ query: taskQuery, lane: 'person' })
      });
      if (roundPlans.length >= maxFallbackPlans) break;
    }
    if (roundPlans.length > 0) {
      logEvent(`Round ${round}: generated ${roundPlans.length} novel dynamic semantic fallback queries.`);
    }
  }

  if (roundPlans.length === 0) {
    logEvent(`Round ${round}: strategist produced no new queries.`);
    return {
      roundPlans: [],
      queryRuns: [],
      proposedQueries: [],
      stopReason: "exhausted",
      generation: input.generation,
      adaptiveSchedulerState,
      debugLogs: localDebugLogs,
    };
  }

  const queryRuns: QueryRunStats[] = roundPlans.map((plan) => {
    const run: QueryRunStats = {
      round,
      query: plan.executableQuery,
      family: plan.item.family,
      intent: plan.item.intent,
      rawCandidates: 0,
      uniqueCandidates: 0,
      evidenceBlocks: 0,
      extractedLeads: 0,
      acceptedLeads: 0,
      rejectionReasons: {},
      lane: plan.item.lane,
      providerPreference: plan.item.providerPreference,
      tavilySearchDepth: plan.item.tavily?.searchDepth ?? "basic",
      corroboratedCandidates: 0,
      searchLatencyMs: 0,
      providerUnits: 0,
      qualifiedFinalists: 0,
      rescuedFinalists: 0,
      returnedFinalists: 0,
    };
    return run;
  });

  return {
    roundPlans,
    queryRuns,
    proposedQueries,
    generation: input.generation,
    adaptiveSchedulerState,
    debugLogs: localDebugLogs,
  };
}

/**
 * Reverse-flywheel plan items (ADR-0012): decision-maker queries aimed at the specific
 * companies already discovered with hiring/tooling signals, used when the CRM-duplicate
 * share of the previous round made broader persona queries unproductive.
 */
const NON_COMPANY_FLYWHEEL_REGEX =
  /\b(?:roles?|responsibilities|consulting\s+and|internal\s+roles?|services\s+and|job\s+descriptions?|job\s+boards?|careers?|hiring|apply|jobs|opportunit(?:y|ies)|internships?|requirements?|test\s+agency|dictionary|wikipedia|directory|directories|blog|blogs|news|magazine|podcasts?|guides?|forums?|newsletters?|reviews?|rankings?|top\s+\d+|best\s+of|partner\s+directory|solutions\s+partner|gtm\s+engineering|case\s+stud(?:y|ies)|revenuebase|built\s+in\s+[a-z]+|cambridge|ycombinator|harnham)\b/i;

export function dedupeRepeatedQueryPhrases(query: string): string {
  const cleaned = String(query || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return cleaned;
  const tokens = cleaned.split(" ");
  const norm = (t: string) => t.toLowerCase().replace(/^["']|["']$/g, "").replace(/s$/, "");
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const skip = tok === "OR" || tok === "AND" || tok === "-" || tok.startsWith("site:");
    // Collapse immediate repeated 2-word phrase (e.g. "hiring SDR hiring SDRs" -> "hiring SDRs")
    if (
      !skip &&
      out.length >= 2 &&
      i + 1 < tokens.length &&
      norm(out[out.length - 2]) === norm(tok) &&
      norm(out[out.length - 1]) === norm(tokens[i + 1])
    ) {
      // Keep the longer/pluralized trailing variant when lengths differ.
      if (tokens[i + 1].length > out[out.length - 1].length) {
        out[out.length - 2] = tok;
        out[out.length - 1] = tokens[i + 1];
      }
      i++;
      continue;
    }
    // Collapse immediate repeated single word (e.g. "founder founder" -> "founder")
    if (!skip && out.length >= 1 && norm(out[out.length - 1]) === norm(tok) && !tok.includes('"')) {
      if (tok.length > out[out.length - 1].length) out[out.length - 1] = tok;
      continue;
    }
    out.push(tok);
  }
  return out.join(" ");
}

export function isValidFlywheelCompany(company: string): boolean {
  const clean = String(company || "").split("|")[0].trim();
  if (clean.length < 3 || clean.length > 50) return false;
  if (!/[a-zA-Z]/.test(clean)) return false;
  if (NON_COMPANY_FLYWHEEL_REGEX.test(clean)) return false;
  // Reject unspaced all-lowercase handles like "steadythreadmedia" or "fraxngtm"
  if (/^[a-z0-9]{11,}$/.test(clean)) return false;
  if (/^(?:founder|owner|ceo|director|consultant|manager|executive|engineer|lead|specialist)s?$/i.test(clean)) {
    return false;
  }
  return true;
}

export function buildAccountFlywheelItems(
  companies: string[],
  searchSpec: SearchSpec & { requiresPerson?: boolean },
  maxTasks: number,
  options?: {
    maxItems?: number;
    priority?: number;
    category?: string;
    seedAccountGuard?: boolean;
  },
): SearchQueryPlanItem[] {
  const titles =
    Array.isArray(searchSpec?.person?.includeTitles) && searchSpec.person.includeTitles.length > 0
      ? searchSpec.person.includeTitles.slice(0, 3)
      : ["founder", "CEO", "owner"];
  const defaultBudget = Math.max(1, Math.min(3, Math.floor(maxTasks / 4) || 1));
  const companyBudget =
    options?.maxItems && options.maxItems > 0
      ? Math.min(options.maxItems, defaultBudget)
      : defaultBudget;
  const items: SearchQueryPlanItem[] = [];
  const isPersonRequired = searchSpec?.requiresPerson !== false;
  for (const company of companies) {
    if (items.length >= companyBudget) break;
    const cleanCompany = String(company || "").split("|")[0].trim();
    if (!isValidFlywheelCompany(cleanCompany)) continue;
    const roleClause = titles.map((title) => `"${title}"`).join(" OR ");
    items.push({
      query: isPersonRequired
        ? `site:linkedin.com/in/ "${cleanCompany}" (${roleClause})`
        : `"${cleanCompany}" (${roleClause})`,
      family: "company_type",
      intent: "find_decision_makers",
      lane: isPersonRequired ? "person" : "account",
      priority: options?.priority ?? 60,
      ...(options?.category ? { category: options.category } : {}),
      ...(options?.seedAccountGuard ? { seedAccountGuard: true } : {}),
    } as SearchQueryPlanItem);
  }
  return items;
}
