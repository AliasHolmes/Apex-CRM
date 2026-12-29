import crypto from "crypto";
import {
  buildProfileDedupeKeys,
  normalizeDedupeValue,
  normalizeCompanyName,
  getLeadLinkedInUrl,
} from "../../src/utils/leadDedupe.js";

import {
  readExistingIdentityKeys,
  insertSearchLog,
  upsertMiningSession,
  pruneExpiredEnrichmentCache,
  pruneExpiredKnowledgeGraph,
  recordProviderUsage,
  saveMiningSessionCheckpoint,
  readMiningSessionCheckpoint,
  readMiningSessionById,
  readResumableMiningSessions,
  getProspectContractCache,
  upsertProspectContractCache,
  readStoredCompanyDomains,
  getSavedSearchExcludeList,
  readSavedSearchById,
  markSavedSearchRun,
  updateSavedSearchExcludeList,
  getSearchCacheEntry,
  upsertSearchCacheEntry,
} from "../db.js";
import * as db from "../db.js";

const getRecentProspectContractByBrief: ((rawBrief: string, policyVersion?: string) => any | null) | undefined = (
  db as { getRecentProspectContractByBrief?: (rawBrief: string, policyVersion?: string) => any | null }
).getRecentProspectContractByBrief;
import {
  hasOpenAIKey,
  hasTavilyKey,
  tavilySearch,
  openAIStructured,
  createLLMSessionCircuitBreaker,
  normalizeTavilyCountry,
  getPrimaryLLMModel,
  clearProviderCooldowns,
  type LLMProviderAttempt,
  type LLMUsage,
} from "../services/llm.js";
import {
  closeBrightDataClient,
  classifyBrightDataError,
  getBrightDataStatus,
  isBrightDataConfigured,
  probeBrightDataRecovery,
  scrapeAsMarkdown,
  scrapeBatchAsMarkdown,
  brightDataSearch,
  brightDataSearchBatch,
  brightDataSearchDataset,
  type BrightDataSearchOptions,
  type BrightDataSearchResult,
  shouldAttemptBrightData,
  extractLinkedInProfileUrlFromResult,
} from "../services/brightdata.js";
import {
  extractLinkedInUsername,
  normalizeLinkedInUrl,
  canonicalLinkedInIdentity,
} from "../services/linkedinEvidence.js";
import {
  type EvidenceQuality,
  type LeadSourceProvider,
} from "./scoring.js";
import { SignalStore } from "./signalStore.js";
import { buildRetrievalCacheKey } from "./retrievalCache.js";
import { DEFAULT_DECISION_MAKER_ROLES } from "./defaultRoles.js";
import {
  toLinkedInSearchQuery,
  type QueryRunStats,
} from "./strategist.js";
import {
  incrementRejection,
} from "./rejections.js";
import {
  MiningTelemetryRecorder,
  summarizeContractClassification,
  summarizeLLM,
  type MiningTraceEvent,
} from "./telemetry.js";
import {
  DISCOVERY_MODES,
  buildFallbackSearchSpec,
  normalizeSearchSpec,
  type SearchSpec,
  type DiscoveryMode,
} from "./searchSpec.js";
import {
  ScoutFreeTierBudget,
  brightDataFreeTierCapabilities,
  tavilyFreeTierCapabilities,
  isProviderCreditReservationEnabled,
} from "./freeTier.js";
import {
  resolveDiscoveryProviderMode,
  resolveBrightDataSearchMode,
} from "./discoveryRouting.js";
import { executePlanStage } from "./stages/planStage.js";
import { executeRetrieveStage } from "./stages/retrieveStage.js";
import { executeFuseStage } from "./stages/fuseStage.js";
import {
  executeExtractStage,
} from "./stages/extractStage.js";
import { executeVerifyStage } from "./stages/verifyStage.js";
import { executeEnrichStage } from "./stages/enrichStage.js";
import {
  evaluateIncrementalJudgeBatches,
  MAX_PARKED_CANDIDATES,
} from "./stages/judgeStage.js";
import { createLiveRollingPool } from "./liveRollingPool.js";
import { executeSelectStage } from "./stages/selectStage.js";
import { executePersistStage } from "./stages/persistStage.js";
import { shadowEvaluateSession } from "./accountGraph/shadowEvaluator.js";
import { executeAccountFirstDiscovery } from "./accountGraph/accountFirstEngine.js";
import {
  ensureAccountGraphSeeded,
  extractExclusionKeysFromLeads,
  getAccountFirstMode,
  getSeedAccountsForBrief,
  mergeHybridLeads,
  shouldRunAccountFirst,
  syncClassicLeadsIntoAccountGraph,
  type SeedAccountsResult,
} from "./accountGraph/hybridCoordinator.js";
import type {
  SessionConfig,
  PipelineSessionState,
  PipelinePorts,
  SessionContext,
  MiningSessionCheckpoint,
} from "./pipelineTypes.js";
import type { EngineLead } from "./leadDomain.js";
import { LeadQueryRunTracker } from "./pipelineTypes.js";
import {
  applyContractDelta,
  buildDeterministicProspectContract,
  buildProspectContractPrompt,
  COUNTRY_CANONICAL_MAP,
  COUNTRY_TO_METROS,
  namesKnownMetro,
  normalizeProspectContract,
  prospectContractSchema,
  PROSPECT_CONTRACT_POLICY_VERSION,
  CONTRACT_COMPILER_PROMPT_VERSION,
  searchSpecFromProspectContract,
  validateAndHealContractCoherence,
  type ProspectContract,
} from "./prospectContract.js";
import { ablateSearchSpec } from "./constraintAblation.js";
import { resolveGeo } from "./queryUnderstanding.js";
import {
  finalistCandidateFromLead,
  triPartitionCandidatesByEvidence,
  type FinalistCandidate,
} from "./finalistJudge.js";
import { buildRoundDiagnostics } from "./roundDiagnostics.js";
import {
  buildCollectionCapacity,
  shouldKeepCollectingAfterStall,
  expectedNewQualified,
} from "./collectionCapacity.js";
import { isFlagEnabled } from "./featureFlags.js";
import {
  buildFallbackEvidence,
  findEvidenceForLead,
  buildCheckpointEvidence,
  computeEarlyStopThreshold,
  clampEnvFloat,
  clampEnvInt,
  boundedNumber,
  qualifiedLeadKeys,
  shouldRunExtraIntentRound,
  requestContextFromOptions,
  resumeOptionsFromCheckpoint,
} from "./sessionHelpers.js";
import { colorizeTerminalLog, formatLatencySeconds } from "./terminalLog.js";

export interface DiscoveryRequest {
  sessionId?: string;
  promptQuery: string;
  requestedLimit?: number;
  searchSpec?: SearchSpec;
  discoveryMode?: DiscoveryMode;
  discoveryProviderMode?: string;
  excludeList?: string[];
  savedSearchId?: string;
  parentSessionId?: string;
  deltaBrief?: string;
  profileEnrichmentStage?: string;
}

export interface DiscoveryEventListener {
  onLog?: (message: string) => void;
  onTraceEvent?: (event: MiningTraceEvent) => void;
  onDelta?: (delta: Partial<DiscoveryResult>) => void;
}

export interface DiscoveryResult {
  apiVersion?: number;
  sessionId: string;
  leads: Record<string, any>[];
  total: number;
  requestedLimit: number;
  shortfall?: number;
  shortfallReason?: string;
  stats: Record<string, any>;
  traceSummary: Record<string, any>;
  persistence?: {
    createdCount: number;
    updatedCount: number;
    duplicateCount: number;
  };
  persistenceStatus?: "complete" | "partial" | "failed";
  sandboxMode?: boolean;
  stopReason?: string;
  cancelled?: boolean;
}

export function normalizeCandidateKey(key: string): string {
  if (key.startsWith("text:") && key.includes("@")) {
    const at = key.indexOf("@");
    const name = normalizeDedupeValue(key.slice(5, at));
    const comp = normalizeCompanyName(key.slice(at + 1));
    if (name && comp) return `name_company:${name}::${comp}`;
  }
  return key;
}

export function candidateStableId(
  lead: Record<string, any>,
  rawUrl?: string,
): string {
  const url = rawUrl || getLeadLinkedInUrl(lead);
  const linkedinKey = canonicalLinkedInIdentity(url);
  if (linkedinKey) return linkedinKey;
  const normalizedUrl = normalizeLinkedInUrl(url);
  if (normalizedUrl && normalizedUrl.includes("linkedin.com/in/"))
    return `url:${normalizedUrl.toLowerCase()}`;
  const email = normalizeDedupeValue(
    lead.contactDetails?.email || lead.email || lead.profile?.contactDetails?.email,
  );
  if (email) return `email:${email}`;
  const name = normalizeDedupeValue(lead.fullName || lead.profile?.fullName);
  const company = normalizeCompanyName(
    lead.currentCompany || lead.company || lead.profile?.currentCompany,
  );
  if (name && company) return `name_company:${name}::${company}`;
  if (name) return `name:${name}`;
  return `id:${crypto.randomUUID()}`;
}

function createAcceptedLeadSurvivesChecker(acceptedLeads: any[]): (lead: any) => boolean {
  const acceptedIdentityKeys = new Set<string>();
  const identityKey = (lead: any) =>
    String(lead?.id || lead?.contactDetails?.linkedinUrl || lead?.sourceUrl || "");
  for (const lead of acceptedLeads) {
    const key = identityKey(lead);
    if (key) acceptedIdentityKeys.add(key);
  }
  return (lead: any) =>
    acceptedLeads.includes(lead) ||
    (identityKey(lead) ? acceptedIdentityKeys.has(identityKey(lead)) : false);
}

export function isExcludedCandidate(
  lead: any,
  excludedValues: Iterable<string>,
): boolean {
  const name = normalizeDedupeValue(lead?.fullName || lead?.profile?.fullName);
  const email = normalizeDedupeValue(
    lead?.contactDetails?.email || lead?.email || lead?.profile?.contactDetails?.email,
  );
  const rawCandidateUrl = getLeadLinkedInUrl(lead) || lead?.profileUrl || "";
  const linkedin = normalizeDedupeValue(rawCandidateUrl);
  const canonicalKey = canonicalLinkedInIdentity(rawCandidateUrl);
  const username = canonicalKey ? canonicalKey.slice("linkedin:".length) : (rawCandidateUrl ? extractLinkedInUsername(rawCandidateUrl) : "");
  for (const rawExclusion of excludedValues) {
    const exclusion = normalizeDedupeValue(rawExclusion);
    if (!exclusion) continue;
    if (email && email === exclusion) return true;
    const exclusionUsername = extractLinkedInUsername(rawExclusion);
    if (username && exclusionUsername && username === exclusionUsername) return true;
    if (linkedin) {
      if (linkedin === exclusion) return true;
      if (
        (exclusion.includes("linkedin.com/in/") ||
          exclusion.startsWith("linkedin:")) &&
        linkedin.includes(exclusion)
      ) {
        return true;
      }
    }
    if (name && name === exclusion) return true;
    if (username && (username === exclusion || exclusion === canonicalKey))
      return true;
  }
  return false;
}

// Canonical candidate-to-lead mapping lives in leadMapping.ts; re-exported here
// so checkpoint persistence and existing tests share one implementation.
export { mapCandidateToPersistedLead } from "./leadMapping.js";


export type ExecuteDiscoveryOptions = {
  sessionId: string;
  promptQuery: string;
  requestedLimit: number;
  startedAt: number;
  sessionAbortController: AbortController;
  activeSessions: Map<string, string[]>;
  activeSessionLogTotals?: Map<string, number>;
  activeSessionControllers: Map<string, AbortController>;
  activeSessionEvents: Map<string, MiningTelemetryRecorder>;
  cancelledSessions: Set<string>;
  searchSpec?: SearchSpec;
  discoveryMode?: DiscoveryMode;
  discoveryProviderMode?: string;
  excludeList?: string[];
  savedSearchId?: string;
  initialCheckpoint?: MiningSessionCheckpoint;
  listener?: DiscoveryEventListener;
  /** Phase 5: multi-turn follow-ups. When set, deltaBrief is applied on top of the parent contract. */
  parentSessionId?: string;
  deltaBrief?: string;
  profileEnrichmentStage?: string;
  /**
   * Invoked once after the run releases its live buffers. The engine keeps them briefly so
   * SSE subscribers can drain logs/traces emitted after the last poll (normally the terminal
   * round logs) instead of losing them on the final cleanup.
   */
  retainSessionBuffers?: (buffers: {
    sessionId: string;
    logs: string[] | undefined;
    logTotal: number;
    events: MiningTelemetryRecorder | undefined;
  }) => void;
};

export async function executeDiscoverySession(
  options: ExecuteDiscoveryOptions,
): Promise<DiscoveryResult> {
  const {
    sessionId,
    promptQuery,
    requestedLimit,
    startedAt,
    sessionAbortController,
    activeSessions,
    activeSessionLogTotals,
    activeSessionControllers,
    activeSessionEvents,
    cancelledSessions,
  } = options;

  // Clear short in-memory cooldowns when no other session is concurrently active so a previous
  // session's rate-limit backoff does not delay this one, without wiping the backoff of an
  // already-running session. OUT states (auth failure / exhausted quota) are NOT cleared here:
  // they expire on their own (LLM_AUTH_OUT_MS / LLM_QUOTA_OUT_MS) and are then re-tested.
  if (!activeSessions || activeSessions.size <= 1) {
    clearProviderCooldowns();
  }

  const sessionLogs: string[] = [];
  const debugLogs: any[] = [];
  const throwIfCancelled = () => {
    if (
      !cancelledSessions.has(sessionId) &&
      !sessionAbortController.signal.aborted
    )
      return;
    const error = new Error("Lead discovery was cancelled.");
    error.name = "AbortError";
    throw error;
  };
  const structuredLogs =
    String(process.env.APEX_STRUCTURED_LOGS || "")
      .trim()
      .toLowerCase() === "true";
  const logEvent = (msg: string) => {
    throwIfCancelled();
    const line = structuredLogs
      ? JSON.stringify({ ts: new Date().toISOString(), sessionId, msg })
      : `[${new Date().toISOString()}] ${msg}`;
    console.log(structuredLogs ? line : colorizeTerminalLog(line));
    sessionLogs.push(line);
    if (activeSessionLogTotals) {
      activeSessionLogTotals.set(
        sessionId,
        (activeSessionLogTotals.get(sessionId) || 0) + 1,
      );
    }
    // Bound session log memory for very long sessions (last 1,500 lines kept).
    if (sessionLogs.length > 1500) {
      sessionLogs.splice(0, sessionLogs.length - 1500);
    }
    activeSessions.set(sessionId, sessionLogs);
    if (options.listener?.onLog) options.listener.onLog(line);
  };

  let generatedQueries: string[] = [];
  let rawResultsCount = 0;
  let leadsFound = 0;
  if (!promptQuery || promptQuery.length > 2_000) {
    throw new Error(
      "query must be a non-empty string of 2,000 characters or fewer.",
    );
  }
  const telemetry = new MiningTelemetryRecorder(
    sessionId,
    promptQuery,
    requestedLimit,
    new Date(startedAt).toISOString(),
  );
  const isResumedRun = Boolean(options.initialCheckpoint);
  upsertMiningSession({
    id: sessionId,
    status: "running",
    prompt: promptQuery,
    requestedLimit,
    // A resume keeps the original start time and drops the previous run's end state.
    // A fresh run with a reused sessionId must also discard the old checkpoint; otherwise a
    // crash before the first new checkpoint would resume the previous run's state.
    ...(isResumedRun
      ? {
          completedAt: null,
          errorMessage: null,
          cancellationRequestedAt: null,
        }
      : {
          startedAt: new Date(startedAt).toISOString(),
          completedAt: null,
          errorMessage: null,
          cancellationRequestedAt: null,
          checkpoint: null,
        }),
  });
  const checkpointRequestContext = requestContextFromOptions(options);
  activeSessionControllers.set(sessionId, sessionAbortController);
  // Store the recorder reference once (not per-event array copies) so live
  // trace consumers read the bounded internal buffer directly.
  activeSessionEvents.set(sessionId, telemetry);
  const recordTrace = (
    event: Omit<MiningTraceEvent, "id" | "timestamp"> & { timestamp?: string },
  ) => {
    const recorded = telemetry.record(event);
    if (options.listener?.onTraceEvent) {
      try {
        options.listener.onTraceEvent(recorded);
      } catch (err) {
        console.warn(
          `[find-leads] ${sessionId}: listener.onTraceEvent threw error:`,
          err,
        );
      }
    }
    return recorded;
  };
  const traceLogFields = () => {
    const trace = telemetry.getTrace();
    // Size guard: trace_events can reach megabytes on long sessions. If the
    // serialized payload exceeds ~1.8MB, window to the most recent subset
    // rather than zeroing out all events.
    let events = trace.events;
    try {
      const serialized = JSON.stringify(events);
      if (Buffer.byteLength(serialized, 'utf8') > 1_800_000) {
        let windowed = events.slice(-1000);
        while (windowed.length > 50 && Buffer.byteLength(JSON.stringify(windowed), 'utf8') > 1_800_000) {
          windowed = windowed.slice(Math.floor(windowed.length / 2));
        }
        events = windowed;
      }
    } catch {
      events = [];
    }
    return {
      traceEvents: events,
      providerSummary: trace.providerSummary,
      costSummary: trace.costSummary,
      phaseTimeline: trace.phaseTimeline,
      schemaVersion: trace.schemaVersion,
    };
  };
  const safeInsertSearchLog = (
    entry: Parameters<typeof insertSearchLog>[0],
  ) => {
    try {
      insertSearchLog({ ...entry, ...traceLogFields() });
    } catch (error) {
      console.warn(
        "[find-leads] failed to write search log:",
        error instanceof Error ? error.message : String(error),
      );
    }
  };
  const brightDataStats = {
    configured: isBrightDataConfigured(),
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    cacheHits: 0,
    searchAttempted: 0,
    searchSucceeded: 0,
    searchEmptyResults: 0,
    searchRetries: 0,
    searchRecovered: 0,
    searchGoogleAttempted: 0,
    searchGoogleSucceeded: 0,
    searchBingAttempted: 0,
    searchBingSucceeded: 0,
    searchBingRecovered: 0,
    profileScrapesAttempted: 0,
    profileScrapesSucceeded: 0,
    companyScrapesAttempted: 0,
    companyScrapesSucceeded: 0,
    negativeCacheHits: 0,
    batchScrapesAttempted: 0,
    batchScrapesSucceeded: 0,
    batchScrapesPartial: 0,
    batchScrapesFailed: 0,
    profileRetryQueued: 0,
    profileRetryAttempted: 0,
    profileRetrySucceeded: 0,
    transientFailures: 0,
    transportFailures: 0,
    providerDisabled: 0,
    emptyResponses: 0,
    negativeCacheWrites: 0,
    negativeCacheSkippedTransient: 0,
    processRestarts: 0,
    probesSucceeded: 0,
    rejectionReasons: {} as Record<string, number>,
    failureReasons: {} as Record<string, number>,
  };

  const trackableBrightDataSearch = async (
    query: string,
    options: BrightDataSearchOptions = {},
    phaseLabel: string = "search",
  ): Promise<BrightDataSearchResult[]> => {
    brightDataStats.searchAttempted++;
    let results: BrightDataSearchResult[];
    try {
      results = await brightDataSearch(query, {
        ...options,
        onEngineAttempt: (engine) => {
          if (engine === "google") brightDataStats.searchGoogleAttempted++;
          else if (engine === "bing") brightDataStats.searchBingAttempted++;
          options.onEngineAttempt?.(engine);
        },
        onBingFallback: (evt) => {
          brightDataStats.searchBingRecovered++;
          if (options.onBingFallback) {
            options.onBingFallback(evt);
          } else {
            logEvent(
              `[Search Fallback] [${phaseLabel}] Google SERP challenged; Bing fallback rescued ${evt.resultsCount} result(s) for "${query}".`,
            );
          }
        },
      });
    } catch (err: any) {
      const isAbort = Boolean(options.signal?.aborted) || err?.name === "AbortError";
      // Round-lane calls are already recorded in retrieveStage.ts; only record here
      // for Phase 4/5 callers that invoke trackableBrightDataSearch directly.
      if (!isAbort && phaseLabel.startsWith("phase_")) {
        const classified = classifyBrightDataError(err);
        brightDataStats.failed++;
        const reasonKey = classified.reasonCode || "unknown_error";
        brightDataStats.failureReasons[reasonKey] =
          (brightDataStats.failureReasons[reasonKey] || 0) + 1;
      }
      throw err;
    }

    brightDataStats.searchSucceeded++;
    if (results.length > 0) {
      const isBing = results.some((r) => r.sourceEngine === "bing");
      if (isBing) {
        brightDataStats.searchBingSucceeded++;
      } else {
        brightDataStats.searchGoogleSucceeded++;
      }
    } else {
      brightDataStats.searchEmptyResults++;
    }

    return results;
  };

  const trackableBrightDataSearchBatch = async (
    queries: string[],
    options: BrightDataSearchOptions = {},
    phaseLabel: string = "search",
  ): Promise<Map<string, BrightDataSearchResult[]>> => {
    brightDataStats.searchAttempted += queries.length;
    let resultsMap: Map<string, BrightDataSearchResult[]>;
    try {
      resultsMap = await brightDataSearchBatch(queries, {
        ...options,
        onEngineAttempt: (engine) => {
          if (engine === "google") brightDataStats.searchGoogleAttempted += queries.length;
          else if (engine === "bing") brightDataStats.searchBingAttempted += queries.length;
          options.onEngineAttempt?.(engine);
        },
        onBingFallback: (evt) => {
          brightDataStats.searchBingRecovered++;
          if (options.onBingFallback) {
            options.onBingFallback(evt);
          } else {
            logEvent(
              `[Search Fallback] [${phaseLabel}] Google SERP batch challenged; Bing fallback rescued ${evt.resultsCount} result(s).`,
            );
          }
        },
      });
    } catch (err: any) {
      const isAbort = Boolean(options.signal?.aborted) || err?.name === "AbortError";
      // retrieveStage.ts records round-lane batch failures; avoid double-counting.
      if (!isAbort && phaseLabel.startsWith("phase_")) {
        const classified = classifyBrightDataError(err);
        brightDataStats.failed += queries.length;
        const reasonKey = classified.reasonCode || "unknown_error";
        brightDataStats.failureReasons[reasonKey] =
          (brightDataStats.failureReasons[reasonKey] || 0) + queries.length;
      }
      throw err;
    }

    let totalSucceeded = 0;
    for (const q of queries) {
      if (resultsMap.has(q)) {
        totalSucceeded++;
        const results = resultsMap.get(q) || [];
        if (results.length > 0) {
          const isBing = results.some((r) => r.sourceEngine === "bing");
          if (isBing) {
            brightDataStats.searchBingSucceeded++;
          } else {
            brightDataStats.searchGoogleSucceeded++;
          }
        } else {
          brightDataStats.searchEmptyResults++;
        }
      } else {
        brightDataStats.failed++;
        brightDataStats.failureReasons.batch_missing_entry =
          (brightDataStats.failureReasons.batch_missing_entry || 0) + 1;
      }
    }
    brightDataStats.searchSucceeded += totalSucceeded;

    return resultsMap;
  };

  const stats = {
    requested: Math.min(Math.max(Number(requestedLimit) || 5, 1), 200),
    returned: 0,
    rawCandidates: 0,
    cacheHits: 0,
    cacheWrites: 0,
    enriched: 0,
    brightDataFailures: 0,
    rounds: 0,
    stopReason: "not_started",
    existingCrmLeadsSkipped: 0,
    rejectionReasons: {} as Record<string, number>,
    queryRuns: [] as QueryRunStats[],
    brightData: brightDataStats,
    sourceProvider: "tavily" as "tavily" | "brightdata_search" | "mixed",
    brightDataSearchResults: 0,
    scout: {
      mode: "person_first" as DiscoveryMode,
      maxPerCompany: 2,
      spec: null as SearchSpec | null,
      contract: null as any,
      discoveryProviderMode: "hybrid" as string,
      brightDataSearchMode: "primary" as string,
      creditReservation: "disabled" as string,
      freeTier: {} as Record<string, unknown>,
      lightweightEvidenceUpgrades: 0,
      brightDataEvidenceUpgrades: 0,
      adaptiveScheduler: null as null | {
        active: boolean;
        totalOutcomeRuns: number;
        selected: string[];
        deferred: string[];
      },
    },
  };

  type EvidenceMeta = {
    evidenceBlock: string;
    evidenceQuality: EvidenceQuality;
    sourceProvider: LeadSourceProvider;
    sourceUrl: string;
    sourceQuery: string;
    sourceRound: number;
    queryRun?: QueryRunStats;
    sourceProviders?: string[];
    sourceCount?: number;
    lanes?: string[];
    corroborated?: boolean;
  };

  const acceptedLeads: any[] = [];
  let persistedCount = 0;
  const persistedLeadIds = new Set<string>();

  try {
    throwIfCancelled();
    logEvent(`--- NEW ADAPTIVE MINING SESSION: ${sessionId} ---`);
    recordTrace({
      phase: "session",
      operation: "start",
      status: "started",
      provider: "system",
      counts: { requested: stats.requested },
      metadata: { queryLength: String(promptQuery || "").length },
    });
    safeInsertSearchLog({
      id: sessionId,
      timestamp: new Date().toISOString(),
      prompt: promptQuery,
      generatedQueries: [],
      status: "running",
      errorMessage: "",
      rawResultsCount: 0,
      leadsFound: 0,
      detailedLogs: sessionLogs.join("\n"),
      debugLogs: JSON.stringify(debugLogs),
    });

    const query = promptQuery;
    const excludeList = Array.isArray(options.excludeList)
      ? options.excludeList
          .filter((item): item is string => typeof item === "string")
          .slice(0, 5000)
      : [];
    if (!query) throw new Error("Search criteria/query is required");
    if (!hasOpenAIKey())
      throw new Error(
        "No LLM API key configured. Add BYESU_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY to your .env file.",
      );

    const originalTargetLimit = stats.requested;
    let targetLimit = originalTargetLimit;
    let hybridPrefixLeads: Record<string, any>[] = [];
    let hybridAfStats: Record<string, any> | null = null;
    let hybridAfPersistence = {
      createdCount: 0,
      updatedCount: 0,
      duplicateCount: 0,
    };
    let seededGraphResult: SeedAccountsResult | null = null;
    const hybridFallbackEnabled = isFlagEnabled.accountHybridFallback();
    const accountFirstMode = getAccountFirstMode();

    if (
      shouldRunAccountFirst({
        initialCheckpoint: options.initialCheckpoint,
        parentSessionId: options.parentSessionId,
      })
    ) {
      ensureAccountGraphSeeded(logEvent);
      if (accountFirstMode === "seed_classic") {
        // Unified Account-Seeded architecture (default): reuse verified Account Graph orgs
        // in 0ms as priority Classic seeds while keeping 100% of candidates under Classic's
        // proven Extractor + Verifier + Company Attribution + Finalist Judge + Telemetry.
        try {
          seededGraphResult = await getSeedAccountsForBrief(
            query,
            Math.min(Math.max(originalTargetLimit, 10), 25),
          );
          (stats as any).engine = "hybrid_seeded";
          (stats as any).icpId = seededGraphResult.icpId;
          (stats as any).accountsFromGraph = seededGraphResult.accounts.length;
          logEvent(
            `[Hybrid] Seeded ${seededGraphResult.accounts.length} verified Account Graph company(ies) (icp=${seededGraphResult.icpId}, mode=seed_classic) into Classic pipeline.`,
          );
          recordTrace({
            phase: "strategy",
            operation: "account_graph_seed",
            status: "success",
            provider: "sqlite",
            counts: { accountsSeeded: seededGraphResult.accounts.length },
            metadata: { icpId: seededGraphResult.icpId, mode: "seed_classic" },
          });
        } catch (seedErr: any) {
          logEvent(
            `[Hybrid] Account Graph seed skipped (continuing Classic): ${seedErr?.message || seedErr}`,
          );
        }
      } else {
        logEvent(
          `[Hybrid] Running standalone Account-First Graph phase for session ${sessionId} (target=${originalTargetLimit}, hybridFallback=${hybridFallbackEnabled}).`,
        );
        try {
          const afResult = await executeAccountFirstDiscovery({
            sessionId,
            brief: query,
            targetLimit: originalTargetLimit,
            excludeList,
            signal: sessionAbortController.signal,
            logEvent,
            recordTrace: (ev) => recordTrace(ev as any),
          });
          const mappedLeads = afResult.persistedLeads;
          const afStatsSummary = {
            icpId: afResult.icpId,
            accountsFromGraph: afResult.accountsFromGraph,
            accountsDiscovered: afResult.accountsDiscovered,
            leadsReturned: mappedLeads.length,
            refereeCalls: afResult.refereeCalls,
            externalSearchCalls: afResult.externalSearchCalls,
          };

          if (mappedLeads.length >= originalTargetLimit || !hybridFallbackEnabled) {
            const shortfall = Math.max(0, originalTargetLimit - mappedLeads.length);
            const derivedStatus: "success" | "partial_success" =
              mappedLeads.length >= originalTargetLimit ? "success" : "partial_success";
            const stopReason =
              mappedLeads.length >= originalTargetLimit ? "target_reached" : "exhausted";
            const shortfallReason =
              shortfall > 0
                ? `Found ${mappedLeads.length}/${originalTargetLimit} verified matches via Account-First Graph.`
                : undefined;
            const afStats = {
              ...stats,
              requested: originalTargetLimit,
              returned: mappedLeads.length,
              persistedCount: mappedLeads.length,
              persistenceStatus: "complete" as const,
              createdCount: afResult.persistence.createdCount,
              updatedCount: afResult.persistence.updatedCount,
              duplicateCount: afResult.persistence.duplicateCount,
              fulfillmentStatus: shortfall === 0 ? "complete" : "partial",
              shortfall,
              shortfallReason,
              stopReason,
              engine: hybridFallbackEnabled ? "account_first" : "account_first_only",
              ...afStatsSummary,
              accountFirst: afStatsSummary,
            };
            persistedCount = mappedLeads.length;
            telemetry.finish("success", afStats);
            const traceSummary = telemetry.getSummary();
            const nowIso = new Date().toISOString();
            safeInsertSearchLog({
              id: sessionId,
              timestamp: nowIso,
              prompt: query,
              generatedQueries: [],
              status: derivedStatus as any,
              errorMessage: "",
              rawResultsCount: afResult.accountsFromGraph + afResult.accountsDiscovered,
              leadsFound: mappedLeads.length,
              detailedLogs: `${sessionLogs.join("\n")}\n\nSTATS_SUMMARY:\n${JSON.stringify(afStats, null, 2)}`,
              debugLogs: JSON.stringify(debugLogs),
              providerSummary: traceSummary.providerSummary,
              costSummary: traceSummary.costSummary,
              phaseTimeline: traceSummary.phaseTimeline,
              schemaVersion: (traceSummary as any).schemaVersion || 1,
            });
            upsertMiningSession({
              id: sessionId,
              status: derivedStatus as any,
              completedAt: nowIso,
              errorMessage: null,
              stats: afStats,
              traceSummary,
            });
            if (
              typeof options.savedSearchId === "string" &&
              readSavedSearchById(options.savedSearchId)
            ) {
              markSavedSearchRun(options.savedSearchId);
              const afExclusions = extractExclusionKeysFromLeads(mappedLeads);
              if (afExclusions.length > 0) {
                updateSavedSearchExcludeList(options.savedSearchId, afExclusions);
              }
            }
            return {
              apiVersion: 1,
              leads: mappedLeads,
              persistence: afResult.persistence,
              persistenceStatus: "complete",
              stats: afStats,
              traceSummary,
              sandboxMode: false,
              sessionId,
              total: mappedLeads.length,
              requestedLimit: originalTargetLimit,
              shortfall,
              shortfallReason,
              stopReason,
              cancelled: false,
            };
          }

          // Partial result with hybrid fallback enabled: keep verified Account-First winners
          // and cascade ONLY the remaining gap into the Classic pipeline.
          hybridPrefixLeads = mappedLeads;
          hybridAfPersistence = afResult.persistence;
          hybridAfStats = afStatsSummary;
          for (const lead of hybridPrefixLeads) {
            if (lead?.id) persistedLeadIds.add(String(lead.id));
          }
          persistedCount = persistedLeadIds.size;
          for (const key of extractExclusionKeysFromLeads(hybridPrefixLeads)) {
            if (excludeList.length >= 5000) break;
            excludeList.push(key);
          }
          const remaining = originalTargetLimit - hybridPrefixLeads.length;
          targetLimit = remaining;
          stats.requested = remaining;
          (stats as any).engine = "hybrid";
          (stats as any).accountFirst = hybridAfStats;
          logEvent(
            `[Hybrid] Account-First returned ${hybridPrefixLeads.length}/${originalTargetLimit} verified lead(s) (graph=${afResult.accountsFromGraph}, discovered=${afResult.accountsDiscovered}). Cascading remaining ${remaining} lead(s) to Classic pipeline.`,
          );
        } catch (afErr: any) {
          if (
            sessionAbortController.signal.aborted ||
            afErr?.name === "AbortError" ||
            String(afErr?.message || "").includes("cancelled")
          ) {
            throw afErr;
          }
          logEvent(
            `[Hybrid] Account-First phase failed (falling back cleanly to Classic for full ${originalTargetLimit}): ${afErr?.message || afErr}`,
          );
        }
      }
    }
    const rerankPoolMultiplier = process.env.LEAD_SEARCH_RERANK_POOL_MULTIPLIER
      ? Math.min(
          Math.max(
            Number(process.env.LEAD_SEARCH_RERANK_POOL_MULTIPLIER),
            1.1,
          ),
          2.0,
        )
      : undefined;

    const rawMode =
      options.discoveryMode || options.discoveryProviderMode || "person_first";
    const requestedMode = (DISCOVERY_MODES as readonly string[]).includes(rawMode)
      ? (rawMode as DiscoveryMode)
      : "person_first";

    const parentSession = options.parentSessionId
      ? readMiningSessionById(options.parentSessionId)
      : null;
    const parentContract: ProspectContract | undefined = options.parentSessionId
      ? parentSession?.checkpoint?.contract ||
        (parentSession?.stats as any)?.scout?.contract ||
        readMiningSessionCheckpoint(options.parentSessionId)?.contract
      : undefined;
    const parentSpec = options.parentSessionId
      ? (parentSession?.stats as any)?.scout?.spec
      : undefined;

    let searchSpec = normalizeSearchSpec(
      options.searchSpec || parentSpec,
      parentContract?.brief || query,
    );
    if (!options.searchSpec && !parentSpec) {
      searchSpec = buildFallbackSearchSpec(
        parentContract?.brief || query,
        requestedMode,
      );
    }

    const contractSpecHash = searchSpec
      ? crypto.createHash("sha1").update(JSON.stringify(searchSpec)).digest("hex").slice(0, 8)
      : "default";

    const crmDomains = readStoredCompanyDomains(30);
    if (crmDomains.length > 0) {
      searchSpec.exclusions = searchSpec.exclusions || { companies: [], domains: [] };
      searchSpec.exclusions.domains = Array.from(
        new Set([...(searchSpec.exclusions.domains || []), ...crmDomains]),
      ).slice(0, 30);
    }

    // Build deterministic contract first as fallback (or restore from checkpoint / parent session).
    const fallbackContract =
      options.initialCheckpoint?.contract ||
      parentContract ||
      buildDeterministicProspectContract(query, searchSpec);

    // Compile contract using LLM if OpenAI/Byesu key is configured and not resuming from existing or parent contract.
    let contract = options.initialCheckpoint?.contract || parentContract || fallbackContract;
    if (!options.initialCheckpoint?.contract && !parentContract) {
      const normalizedBriefKey = query.replace(/\s+/g, " ").trim().toLowerCase();
      const cacheKey = `${normalizedBriefKey}::${contractSpecHash}`;
      const cached = getProspectContractCache(cacheKey, PROSPECT_CONTRACT_POLICY_VERSION);
      if (cached) {
        const hydrated = normalizeProspectContract(cached, query, fallbackContract);
        const coherence = validateAndHealContractCoherence(hydrated, query);
        contract = coherence.contract;
        if (coherence.warnings.length) {
          for (const warning of coherence.warnings) {
            console.warn(`[prospectContract][coherence] ${warning}`);
          }
          logEvent(
            `Contract coherence gate healed the hydrated contract (${coherence.warnings.length} issue(s)).`,
          );
        }
        logEvent(
          `Hydrated prospect quality contract v${contract.policyVersion} from contract cache.`,
        );
      } else if (hasOpenAIKey()) {
        const contractStarted = Date.now();
        const contractPrompt = buildProspectContractPrompt(query);
        const contractAttempts: LLMProviderAttempt[] = [];
        let contractUsage: LLMUsage | undefined;
        try {
          const contractMaxTokens = Math.max(
            16384,
            Math.ceil(contractPrompt.length * 1.5),
          );
          const compiled = await openAIStructured<any>(
            contractPrompt,
            prospectContractSchema,
            `You are an expert B2B lead generation strategist. Compile the targeting contract.`,
            {
              maxTokens: contractMaxTokens,
              temperature: 0,
              signal: sessionAbortController.signal,
              timeoutMs: Math.max(
                30_000,
                Number(process.env.LLM_CONTRACT_TIMEOUT_MS || 120_000),
              ),
              maxRetries: 1,
              retryOnParseFailure: true,
              metadata: {
                stage: "contract",
                promptSize: contractPrompt.length,
                sessionId,
              },
              onProviderAttempt: (attempt) => contractAttempts.push(attempt),
              onUsage: (usage) => {
                contractUsage = usage;
              },
            },
          );
          contract = normalizeProspectContract(compiled, query, fallbackContract);
          const coherence = validateAndHealContractCoherence(contract, query);
          contract = coherence.contract;
          if (coherence.warnings.length) {
            for (const warning of coherence.warnings) {
              console.warn(`[prospectContract][coherence] ${warning}`);
            }
            logEvent(
              `Contract coherence gate healed the compiled contract (${coherence.warnings.length} issue(s)).`,
            );
          }
          const hardCount = contract.requirements.filter(
            (req) => req.importance === "hard",
          ).length;
          const successfulAttempt = contractAttempts.find((a) => a.status === "success");
          const resolvedModel =
            contractUsage?.model ||
            successfulAttempt?.actualModel ||
            successfulAttempt?.model ||
            getPrimaryLLMModel();
          const latency = Date.now() - contractStarted;
          const droppedCount = contract.droppedUngroundedRequirements?.length || 0;
          recordTrace({
            phase: "strategy",
            operation: "compile_contract",
            status: "success",
            provider: "llm",
            model: resolvedModel,
            latencyMs: latency,
            promptVersion: CONTRACT_COMPILER_PROMPT_VERSION,
            llm: summarizeLLM(
              "compile_contract",
              contractPrompt,
              compiled,
              latency,
              0,
              contractAttempts,
              contractUsage,
              CONTRACT_COMPILER_PROMPT_VERSION,
            ),
            counts: { hardRequirements: hardCount, droppedUngrounded: droppedCount },
            metadata: {
              policyVersion: contract.policyVersion,
              promptVersion: CONTRACT_COMPILER_PROMPT_VERSION,
            },
          });
          upsertProspectContractCache(cacheKey, query, PROSPECT_CONTRACT_POLICY_VERSION, contract);
        } catch (err: any) {
          recordTrace({
            phase: "strategy",
            operation: "compile_contract",
            status: "error",
            provider: "llm",
            latencyMs: Date.now() - contractStarted,
            promptVersion: CONTRACT_COMPILER_PROMPT_VERSION,
            error: { message: err?.message || String(err) },
            metadata: {
              promptVersion: CONTRACT_COMPILER_PROMPT_VERSION,
            },
          });
          logEvent(
            `[LLM ERROR] Prospect contract compiler failed (${formatLatencySeconds(Date.now() - contractStarted)}): ${err.message || String(err)}. Using un-cached deterministic contract for this session.`,
          );
          let warmContractLoaded = false;
          try {
            // If warm contract exists (matching current policy version and unexpired),
            // validate coherence before reusing it instead of the deterministic fallback.
            const warmContract = typeof getRecentProspectContractByBrief === "function"
              ? getRecentProspectContractByBrief(query, PROSPECT_CONTRACT_POLICY_VERSION)
              : null;
            if (warmContract && (warmContract.contractVersion || warmContract.policyVersion || warmContract.version)) {
              if (!Array.isArray(warmContract.requirements)) {
                warmContract.requirements = [];
              }
              const warmCoherence = validateAndHealContractCoherence(
                normalizeProspectContract(warmContract, query, fallbackContract),
                query,
              );
              contract = warmCoherence.contract;
              warmContractLoaded = true;
            }
          } catch {
            // Ignore error and fall through
          }
          if (!warmContractLoaded) {
            const coherence = validateAndHealContractCoherence(fallbackContract, query);
            contract = coherence.contract;
            if (coherence.warnings.length) {
              for (const warning of coherence.warnings) {
                console.warn(`[prospectContract][coherence] ${warning}`);
              }
            }
          }
          // Deliberately NOT cached: persisting the fallback under the standard TTL
          // turned one transient compile failure into a 7-day poison for every
          // future session of the same brief (7 of 33 historical cache rows).
          // Transient failures must stay session-local.
        }
      }
    }
    if (parentContract) {
      const effectiveDelta = options.deltaBrief || query;
      const unvalidated = applyContractDelta(parentContract, effectiveDelta, searchSpec);
      const coherence = validateAndHealContractCoherence(unvalidated, query);
      contract = coherence.contract;
      logEvent(
        `Applied multi-turn contract delta from parent session ${options.parentSessionId} (${contract.requirements.length} requirements).`,
      );
    } else if (options.deltaBrief) {
      const unvalidated = applyContractDelta(contract, options.deltaBrief, searchSpec);
      const coherence = validateAndHealContractCoherence(unvalidated, query);
      contract = coherence.contract;
    }
    stats.scout.contract = contract;

    // Record contract classification telemetry (Phase 1)
    const taxonomySummary = summarizeContractClassification(contract);
    recordTrace({
      phase: "strategy",
      provider: "system",
      operation: "contract_taxonomy_classification",
      query: "contract.taxonomy.classification",
      status: "info",
      metadata: taxonomySummary,
    });

    if (contract.droppedUngroundedRequirements && contract.droppedUngroundedRequirements.length > 0) {
      recordTrace({
        phase: "strategy",
        provider: "system",
        operation: "contract_dropped_ungrounded",
        query: "contract.dropped_ungrounded",
        status: "info",
        counts: { droppedCount: contract.droppedUngroundedRequirements.length },
        metadata: { dropped: contract.droppedUngroundedRequirements },
      });
    }

    // Apply contract synonyms to searchSpec
    searchSpec = searchSpecFromProspectContract(searchSpec, contract);

    const contractHardCount = contract.requirements.filter(
      (req) => req.importance === "hard",
    ).length;
    let collectionCapacity = buildCollectionCapacity({
      targetLimit,
      poolMultiplier: rerankPoolMultiplier,
      poolMax: Math.max(
        Number(process.env.LEAD_SEARCH_RERANK_POOL_MAX || 240),
        targetLimit,
      ),
      baseRounds:
        process.env.LEAD_SEARCH_BASE_ROUNDS &&
        Number.isFinite(Number(process.env.LEAD_SEARCH_BASE_ROUNDS))
          ? Number(process.env.LEAD_SEARCH_BASE_ROUNDS)
          : undefined,
      contractHardReqCount: contractHardCount,
      maxRoundsCap:
        Number(process.env.LEAD_SEARCH_MAX_ROUNDS || 0) || undefined,
    });
    let rerankPoolTarget = collectionCapacity.rerankPoolTarget;
    let maxRounds = collectionCapacity.maxRounds;
    // Candidate cap for every checkpoint this session writes. Bounded by the session's own
    // recovery ceiling (never below the previous fixed 240) so a resume cannot silently drop
    // accepted/qualified leads - or leave them without evidence - that the collection loop
    // was allowed to accumulate. db.ts sheds diagnostics and bulky per-lead fields before
    // persisting, so an oversized checkpoint is compacted rather than truncated.
    const checkpointCandidateCap = Math.max(240, collectionCapacity.candidateCeiling);
    // Ceiling for the in-loop budget extension below.
    // If LEAD_SEARCH_MAX_ROUNDS_EXTENDED_CEILING is set, respect it.
    // Otherwise allow up to +2 dynamic rounds beyond collectionCapacity.maxRounds (clamped to 10)
    // when late rounds are actively producing candidates and target remains unmet.
    const extendedCeilingEnv = Number(process.env.LEAD_SEARCH_MAX_ROUNDS_EXTENDED_CEILING || 0);
    const configuredRoundCeiling = extendedCeilingEnv > 0
      ? extendedCeilingEnv
      : Math.min(10, collectionCapacity.maxRounds + 2);
    if (collectionCapacity.poolCapped) {
      logEvent(
        `Requested ${targetLimit} prospects exceeds the ${collectionCapacity.rerankPoolTarget}-candidate evidence-pool safety cap; continuing on a best-effort basis.`,
      );
    }

    const minScore = clampEnvInt("LEAD_SEARCH_MIN_SCORE", 6, 1, 10);
    const ttlDays = clampEnvInt("BRIGHTDATA_CACHE_TTL_DAYS", 7, 1, 30);
    const enrichmentCap = clampEnvInt(
      "BRIGHTDATA_ENRICHMENT_CAP",
      Math.max(targetLimit * 3, 20),
      1,
      500,
    );
    // Default 15-minute safety timeout for synchronous sessions; set
    // LEAD_SEARCH_TIMEOUT_MS=0 to disable entirely.
    const safetyTimeoutMs =
      process.env.LEAD_SEARCH_TIMEOUT_MS !== undefined &&
      process.env.LEAD_SEARCH_TIMEOUT_MS !== ""
        ? boundedNumber(process.env.LEAD_SEARCH_TIMEOUT_MS, 15 * 60 * 1000, 0, 86400000)
        : 15 * 60 * 1000;

    const discoveryProviderMode = resolveDiscoveryProviderMode({
      brightDataConfigured: isBrightDataConfigured(),
      tavilyConfigured: hasTavilyKey(),
    });
    const brightDataSearchMode = resolveBrightDataSearchMode({
      discoveryMode: discoveryProviderMode,
    });
    const brightDataSearchRetryMax = clampEnvInt("BRIGHTDATA_SEARCH_RETRY_MAX", 1, 0, 2);
    const brightDataSearchRetryBaseDelayMs = clampEnvInt(
      "BRIGHTDATA_SEARCH_RETRY_BASE_DELAY_MS",
      750,
      0,
      10_000,
    );
    const profileConcurrency = clampEnvInt("BRIGHTDATA_PROFILE_CONCURRENCY", 1, 1, 10);
    const profileMaxPerSearch = clampEnvInt(
      "BRIGHTDATA_PROFILE_MAX_PER_SEARCH",
      Math.max(targetLimit * 2, 10),
      0,
      1000,
    );
    const companyIntentEnabled =
      process.env.BRIGHTDATA_COMPANY_INTENT_ENABLED === "true";
    const companyIntentMinScore = clampEnvInt("BRIGHTDATA_COMPANY_INTENT_MIN_SCORE", 8, 1, 10);
    const companyIntentMaxPerSearch = clampEnvInt(
      "BRIGHTDATA_COMPANY_INTENT_MAX_PER_SEARCH",
      0,
      0,
      1000,
    );
    const companyIntentConcurrency = clampEnvInt(
      "BRIGHTDATA_COMPANY_INTENT_CONCURRENCY",
      clampEnvInt("COMPANY_INTENT_CONCURRENCY", 3, 1, 10),
      1,
      10,
    );
    const linkedinPostIntentEnabled =
      String(process.env.LINKEDIN_POST_INTENT_ENABLED || "").toLowerCase() !==
      "false";
    // Default to post_filter profile enrichment (search snippet grounding + public company site probing)
    const profileEnrichmentStage =
      options.profileEnrichmentStage ||
      process.env.BRIGHTDATA_PROFILE_ENRICHMENT_STAGE ||
      "post_filter";

    const freeTierBudget = new ScoutFreeTierBudget();
    const tavilyCapabilities = tavilyFreeTierCapabilities();
    const brightDataCapabilities = brightDataFreeTierCapabilities();
    const creditReservationEnabled = isProviderCreditReservationEnabled();
    stats.scout = {
      mode: searchSpec.mode,
      maxPerCompany: searchSpec.maxPerCompany,
      spec: searchSpec,
      contract,
      discoveryProviderMode,
      brightDataSearchMode,
      creditReservation: creditReservationEnabled ? "enabled" : "disabled",
      freeTier: {
        tavily: tavilyCapabilities,
        brightData: brightDataCapabilities,
        session: freeTierBudget.snapshot(),
      },
      lightweightEvidenceUpgrades: 0,
      brightDataEvidenceUpgrades: 0,
      adaptiveScheduler: null,
    };
    logEvent(
      `Discovery mode=${discoveryProviderMode}, Bright Data search=${brightDataSearchMode}, creditReservation=${creditReservationEnabled ? "enabled" : "disabled (key rotation)"}.`,
    );

    const expiredRows = pruneExpiredEnrichmentCache();
    if (expiredRows > 0)
      logEvent(`Pruned ${expiredRows} expired enrichment cache rows.`);

    // Schema v26 knowledge-graph tables (candidate verdicts, company profiles, attribution
    // verdicts) had no pruner of their own before ADR-0013.
    const expiredGraphRows = pruneExpiredKnowledgeGraph();
    if (expiredGraphRows > 0)
      logEvent(`Pruned ${expiredGraphRows} expired knowledge-graph rows.`);

    const existingKeys = readExistingIdentityKeys();
    const excludedValues = new Set<string>();
    for (const exclusion of excludeList) {
      const normalized = normalizeDedupeValue(exclusion);
      if (!normalized) continue;
      excludedValues.add(normalized);
      const linkedinKey = canonicalLinkedInIdentity(exclusion);
      if (linkedinKey) {
        existingKeys.add(linkedinKey);
        excludedValues.add(linkedinKey);
        const handle = linkedinKey.slice("linkedin:".length);
        if (handle) excludedValues.add(handle);
      } else if (normalized.startsWith("email:")) {
        existingKeys.add(normalized);
        const email = normalized.slice("email:".length);
        if (email) excludedValues.add(email);
      } else {
        if (normalized.includes("@")) {
          existingKeys.add(`email:${normalized}`);
          excludedValues.add(normalized);
        } else {
          existingKeys.add(`name:${normalized}`);
          excludedValues.add(normalized);
        }
      }
    }

    const checkpointAcceptedLeads = (candidates: any[], stageLabel: string) => {
      if (!candidates || candidates.length === 0) return;
      for (let i = 0; i < candidates.length; i++) {
        if (!candidates[i].id) {
          candidates[i].id = `lead-${crypto.randomUUID()}`;
        }
      }
      recordTrace({
        phase: "candidate_processing",
        operation: "checkpoint_leads",
        status: "success",
        provider: "system",
        counts: { candidates: candidates.length },
        metadata: { checkpointStage: stageLabel },
      });
    };
    const leadQueryRuns = new LeadQueryRunTracker();
    const seenCandidateKeys = new Set<string>();
    const seenPersonIdentifiers = new Set<string>();
    const seenQueryTexts = new Set<string>();
    const evidenceByUrl = new Map<string, EvidenceMeta>();
    let brightDataReady = shouldAttemptBrightData();
    let brightDataProviderDisabled = !brightDataReady;
    let brightDataTransportRetryAfter = 0;
    const urlRetryQueue = new Set<string>();
    let previousRoundSummary: Record<string, any> = {};
    const roundHistory: any[] = Array.isArray(options.initialCheckpoint?.roundHistory)
      ? [...options.initialCheckpoint.roundHistory]
      : (options.initialCheckpoint?.previousRoundSummary ? [options.initialCheckpoint.previousRoundSummary] : []);
    let intentExtraRoundsRun = 0;
    let previousIntentCorroboratedCount = 0;
    const llmCircuitBreaker = createLLMSessionCircuitBreaker();
    const failedExtractionRoundsBeforeStop = Math.min(
      Math.max(
        Number(process.env.LEAD_EXTRACTION_FAILURE_ROUNDS_BEFORE_STOP || 2),
        1,
      ),
      4,
    );
    let consecutiveFailedExtractionRounds = 0;

    if (!brightDataReady) {
      const status = getBrightDataStatus();
      brightDataProviderDisabled =
        status.health === "provider_disabled" ||
        status.health === "unconfigured";
      logEvent(
        isBrightDataConfigured()
          ? "Bright Data is temporarily unavailable. Continuing with cache/Tavily fallbacks."
          : "Bright Data token not configured. Continuing Tavily-only.",
      );
    }

    let consecutiveStalledRounds = 0;
    let providerImpairedStallRounds = 0;
    let acceptedCountBeforeRound = 0;
    let accumulatedViableCount = Number(
      options.initialCheckpoint?.previousRoundSummary?.viableCandidates || 0,
    );
    // Runtime requirement-ablation watchdog state: consecutive zero-pass rounds
    // per hard context requirement id (see the round epilogue below).
    const requirementStallStreaks = new Map<string, number>();
    const defaultJudgePassRate = clampEnvFloat(
      "LEAD_JUDGE_PASS_RATE_ASSUMPTION",
      0.7,
      0.3,
      1.0,
    );

    const qualifiedLeads: any[] = [];
    const seenQualifiedKeys = new Set<string>();

    const tryAddQualifiedLead = (lead: any): boolean => {
      if (!lead) return false;
      const keys = qualifiedLeadKeys(lead);
      if (keys.some((key) => seenQualifiedKeys.has(key))) return false;
      for (const key of keys) seenQualifiedKeys.add(key);
      qualifiedLeads.push(lead);
      return true;
    };

    const sessionConfig: SessionConfig = {
      sessionId,
      promptQuery,
      targetLimit,
      minScore,
      ttlDays,
      startedAt,
      contract,
      capacity: collectionCapacity,
      maxRounds,
      creditReservationEnabled,
      companyIntentEnabled,
      companyIntentMaxPerSearch,
      companyIntentMinScore,
      linkedinPostIntentEnabled,
      profileEnrichmentStage,
      profileConcurrency,
      profileMaxPerSearch,
      // Ceilings match the recommended maximums in configValidation.ts and the per-provider
      // slot capacity (BYESU_CONCURRENT_SLOTS); the default stays 1
      // so behaviour is unchanged unless opted in.
      // The cap is 8 so extraction can fill the primary provider's full slot count; provider slots bound
      // real concurrency, a lower code ceiling would idle slots during extraction waves.
      extractionConcurrency: Math.max(
        Math.min(
          Math.max(Number(process.env.LEAD_EXTRACTION_CONCURRENCY || 1), 1),
          8,
        ),
        1,
      ),
      judgeConcurrency: Math.min(
        Math.max(Number(process.env.FINALIST_JUDGE_CONCURRENCY || 4), 1),
        8,
      ),
    };

    const initialSignalStore = SignalStore.fromJSON(
      options.initialCheckpoint?.signalStoreState,
    );
    const seededCompanyNames: string[] = [];
    if (seededGraphResult && seededGraphResult.accounts.length > 0) {
      for (const entry of seededGraphResult.accounts) {
        const acc = entry.account;
        if (acc.displayName) seededCompanyNames.push(acc.displayName);
        initialSignalStore.addCompanySignal(acc.displayName, {
          url: acc.sourceUrl || (acc.rootDomain ? `https://${acc.rootDomain}` : ""),
          confidence: 0.9,
          text: [acc.industry, acc.primaryOffering, acc.hqCountry].filter(Boolean).join(" | "),
          round: 1,
        });
      }
    }

    const sessionState: PipelineSessionState = {
      round: 1,
      seenCandidateKeys,
      existingKeys,
      queryRuns: stats.queryRuns,
      acceptedLeads,
      qualifiedLeads,
      finalLeads: [],
      rejectionCounts: stats.rejectionReasons,
      brightDataStats,
      freeTierBudget,
      llmCircuitBreaker,
      abortController: sessionAbortController,
      telemetry,
      debugLogs,
      seededCompanyNames,
      urlRetryQueue,
      previousRoundSummary,
      roundHistory,
      signalStore: initialSignalStore,
      recoveryAttempts: Number(
        options.initialCheckpoint?.recoveryAttempts || 0,
      ),
      datasetSearchAfter: options.initialCheckpoint?.datasetSearchAfter,
      parkedCandidates: Array.isArray(options.initialCheckpoint?.parkedCandidates)
        ? [...options.initialCheckpoint.parkedCandidates]
        : [],
      parkedRecheckHistory: options.initialCheckpoint?.parkedRecheckHistory
        ? { ...options.initialCheckpoint.parkedRecheckHistory }
        : {},
    };

    const pipelinePorts: PipelinePorts = {
      brightDataSearch: (q, opts, label) =>
        trackableBrightDataSearch(q, opts, label),
      brightDataSearchBatch: (queries, opts, label) =>
        trackableBrightDataSearchBatch(queries, opts, label),
      brightDataSearchDataset: (datasetId, filter, size, sort, searchAfter, timeoutMs) =>
        brightDataSearchDataset(datasetId, filter, size, sort, searchAfter, timeoutMs),
      tavilySearch: (q, opts) => tavilySearch(q, opts),
      // Thread the session abort signal through so cancelling stops paid Bright Data work
      // instead of letting in-flight and queued scrapes run to completion.
      scrapeMarkdown: (url, format) =>
        scrapeAsMarkdown(url, undefined, sessionState.abortController.signal, format),
      scrapeBatchMarkdown: (urls, format) =>
        scrapeBatchAsMarkdown(
          urls,
          undefined,
          sessionState.abortController.signal,
          format,
        ),
    };

    const sessionCtx: SessionContext = {
      config: sessionConfig,
      state: sessionState,
      ports: pipelinePorts,
      logEvent,
      recordTrace,
    };

    if (options.initialCheckpoint) {
      const cp = options.initialCheckpoint;
      logEvent(
        `[Resume] Resuming session ${sessionId} from round ${cp.round} (${(cp.acceptedLeads || []).length} accepted leads).`,
      );
      stats.rounds = cp.round;
      // Restore query runs from either format: current checkpoints carry the
      // full array in `queryRuns`; checkpoints written before the delta
      // serialization fix carry only the tail in `queryRunsDelta`. Both merge
      // through the same dedupe guard.
      const restoredRuns = [
        ...(Array.isArray(cp.queryRuns) ? cp.queryRuns : []),
        ...(Array.isArray(cp.queryRunsDelta) ? cp.queryRunsDelta : []),
      ];
      if (restoredRuns.length > 0) {
        // Guard against double-counting when a checkpoint was saved twice at the
        // same round boundary (crash between checkpoint write and next stage).
        const restoredKeys = new Set(
          stats.queryRuns.map((run) => `${run.round}:${run.query}`),
        );
        for (const run of restoredRuns) {
          const key = `${run.round}:${run.query}`;
          if (restoredKeys.has(key)) continue;
          restoredKeys.add(key);
          stats.queryRuns.push(run);
          // Store the same normalised key the planner compares against
          // (plan.executableQuery.toLowerCase().trim()), so an already-executed query is
          // recognised as seen after a resume instead of being searched again.
          if (run.query) seenQueryTexts.add(String(run.query).toLowerCase().trim());
        }
      }
      // Restore planner history from the already-restored runs so near-duplicate signature
      // suppression, explored-metro state, the strategist's previous-query list and the
      // saturated-geo check survive a resume. Derived rather than checkpointed because
      // stats.queryRuns already carries every executed query text.
      const restoredQueryKeys = new Set<string>();
      for (const run of stats.queryRuns) {
        if (!run.query) continue;
        const queryKey = run.query.toLowerCase().trim();
        if (!queryKey || restoredQueryKeys.has(queryKey)) continue;
        restoredQueryKeys.add(queryKey);
        generatedQueries.push(run.query);
      }
      // Replace (not merge) counters so a re-saved checkpoint at the same
      // boundary cannot double rejection/failure tallies.
      stats.rejectionReasons = { ...(cp.rejectionCounts || {}) };
      sessionState.rejectionCounts = stats.rejectionReasons;
      if (brightDataStats.failureReasons) {
        brightDataStats.failureReasons = { ...(cp.failureCounts || {}) };
      }
      if (cp.brightDataStats)
        Object.assign(brightDataStats, cp.brightDataStats);
      if (cp.previousRoundSummary) {
        previousRoundSummary = cp.previousRoundSummary;
        accumulatedViableCount = Number(
          cp.previousRoundSummary.viableCandidates || 0,
        );
      }
      if (Array.isArray(cp.roundHistory)) {
        roundHistory.length = 0;
        roundHistory.push(...cp.roundHistory);
      } else if (cp.previousRoundSummary) {
        roundHistory.length = 0;
        roundHistory.push(cp.previousRoundSummary);
      }
      if (Array.isArray(cp.acceptedLeads)) {
        for (const lead of cp.acceptedLeads) {
          acceptedLeads.push(lead);
          buildProfileDedupeKeys(lead).forEach((k) => {
            existingKeys.add(k);
            seenCandidateKeys.add(k);
          });
          const stableId = candidateStableId(lead);
          if (stableId) seenCandidateKeys.add(stableId);
          const linkedinUrl =
            lead?.contactDetails?.linkedinUrl || lead?.sourceUrl || "";
          const linkedinKey = canonicalLinkedInIdentity(linkedinUrl);
          if (linkedinKey) {
            seenCandidateKeys.add(linkedinKey);
            seenCandidateKeys.add(linkedinKey.slice("linkedin:".length));
          }
          const normalized = normalizeLinkedInUrl(linkedinUrl);
          if (normalized) {
            seenCandidateKeys.add(normalized);
            seenCandidateKeys.add(`url:${normalized}`);
          }
          const username = linkedinKey ? linkedinKey.slice("linkedin:".length) : extractLinkedInUsername(linkedinUrl);
          const personKey = normalized || username || stableId || linkedinUrl;
          if (personKey) seenPersonIdentifiers.add(personKey);
        }
      }
      if (Array.isArray(cp.qualifiedLeads)) {
        for (const lead of cp.qualifiedLeads) {
          tryAddQualifiedLead(lead);
          buildProfileDedupeKeys(lead).forEach((k) => {
            existingKeys.add(k);
            seenCandidateKeys.add(k);
          });
          const stableId = candidateStableId(lead);
          if (stableId) seenCandidateKeys.add(stableId);
        }
      }
      if (Array.isArray(cp.disqualifiedCandidates)) {
        for (const lead of cp.disqualifiedCandidates) {
          buildProfileDedupeKeys(lead).forEach((k) => {
            existingKeys.add(k);
            seenCandidateKeys.add(k);
          });
          const stableId = candidateStableId(lead);
          if (stableId) seenCandidateKeys.add(stableId);
          const linkedinUrl =
            lead?.contactDetails?.linkedinUrl || lead?.sourceUrl || "";
          const linkedinKey = canonicalLinkedInIdentity(linkedinUrl);
          if (linkedinKey) {
            seenCandidateKeys.add(linkedinKey);
            seenCandidateKeys.add(linkedinKey.slice("linkedin:".length));
          }
          const normalized = normalizeLinkedInUrl(linkedinUrl);
          if (normalized) {
            seenCandidateKeys.add(normalized);
            seenCandidateKeys.add(`url:${normalized}`);
          }
          const username = linkedinKey ? linkedinKey.slice("linkedin:".length) : extractLinkedInUsername(linkedinUrl);
          const personKey = normalized || username || stableId || linkedinUrl;
          if (personKey) seenPersonIdentifiers.add(personKey);
        }
      }
      if (Array.isArray((cp as any).seenCandidateKeys)) {
        for (const k of (cp as any).seenCandidateKeys) {
          if (typeof k === "string" && k) seenCandidateKeys.add(k);
        }
      }
      if (cp.evidenceByUrl && typeof cp.evidenceByUrl === "object") {
        for (const [url, meta] of Object.entries(cp.evidenceByUrl)) {
          evidenceByUrl.set(url, meta as EvidenceMeta);
        }
      }
      if (cp.leadQueryRunMap) {
        leadQueryRuns.fromJSON(cp.leadQueryRunMap);
        leadQueryRuns.relink(stats.queryRuns);
      }
      // Restore crash-time debug context so post-resume diagnostics retain
      // what happened before the interruption.
      if (Array.isArray(cp.debugLogsTail) && cp.debugLogsTail.length > 0) {
        debugLogs.push(...cp.debugLogsTail.slice(-25));
      }
    }

    const isResumingAtJudging = options.initialCheckpoint?.stage === "judge";
    // A post_finalist_judge checkpoint is written only after collection AND finalist judging
    // have both finished, so resuming it must not re-enter the paid discovery loop (plan,
    // retrieve, extract, verify, enrich, judge). The candidate guard keeps a degenerate
    // zero-qualified post_finalist_judge checkpoint on the collection path, where it can
    // still recover by re-collecting instead of failing the empty-pool guard below.
    const isResumingAfterJudging =
      options.initialCheckpoint?.stage === "post_finalist_judge" &&
      (acceptedLeads.length > 0 || qualifiedLeads.length > 0);
    const skipCollection = isResumingAtJudging || isResumingAfterJudging;
    const initialRound =
      options.initialCheckpoint?.round &&
      options.initialCheckpoint.stage === "enrich"
        ? options.initialCheckpoint.round + 1
        : options.initialCheckpoint?.round || 1;

    const planningGeneration = { value: 0 };
    let lastRecoveryProbeAt = 0;

    if (skipCollection) {
      logEvent(
        `Resuming session directly at Finalist Judging stage with ${acceptedLeads.length} checkpointed candidate leads and restored evidence map.`,
      );
    } else {
      const maxCandidatePoolLimit = collectionCapacity.candidateCeiling;
      let effectiveQualifiedBeforeRound = 0;
      const roundYieldHistory: Array<{ round: number; newQualified: number; providerUnits?: number }> = [];
      // Per-round stage wall-clock behind the critical-path log line (see telemetry.ts).
      let roundStageWallMs: Record<string, number> = {};
      const addStageWall = (stage: string, sinceMs: number) => {
        roundStageWallMs[stage] = (roundStageWallMs[stage] || 0) + (Date.now() - sinceMs);
      };

      for (
        let round = initialRound;
        round <= maxRounds && acceptedLeads.length < maxCandidatePoolLimit;
        round++
      ) {
        // ARCHITECTURE NOTE: Speculative planning overlap (running next round's strategist while judging finishes)
        // is deferred because it would compete with attribution and judging for the same
        // provider slots (BYESU_CONCURRENT_SLOTS).
        if (safetyTimeoutMs > 0 && Date.now() - startedAt > safetyTimeoutMs) {
          stats.stopReason = "timeout";
          break;
        }

        // Proactive Bright Data recovery: once cooldown expires, probe with a
        // minimal search instead of waiting for the next real task to fail.
        if (
          brightDataProviderDisabled &&
          isBrightDataConfigured() &&
          Date.now() - lastRecoveryProbeAt > 60_000
        ) {
          lastRecoveryProbeAt = Date.now();
          const recovered = await probeBrightDataRecovery().catch(() => false);
          if (recovered) {
            brightDataProviderDisabled = false;
            brightDataReady = true;
            brightDataStats.probesSucceeded =
              (brightDataStats.probesSucceeded || 0) + 1;
            logEvent(
              "Bright Data recovered via proactive recovery probe; re-enabling lane.",
            );
          }
        }

        stats.rounds = round;
        roundStageWallMs = {};
        sessionState.round = round;
        sessionState.previousRoundSummary = previousRoundSummary;
        sessionState.roundHistory = roundHistory;
        acceptedCountBeforeRound = acceptedLeads.length;

        const cushionMultiplier = targetLimit <= 15 ? 1.35 : targetLimit <= 35 ? 1.25 : 1.15;
        const qualifiedTargetWithCushion = Math.max(
          Math.ceil(targetLimit * cushionMultiplier),
          targetLimit <= 10 ? targetLimit + 2 : targetLimit + 4,
        );
        const effectiveQualifiedCount = qualifiedLeads.reduce((acc, lead) => {
          if (lead.qualification?.verdict === "qualified") return acc + 1;
          if (lead.qualification?.verdict === "qualified_partial") return acc + 0.75;
          return acc;
        }, 0);
        const remainingQualifiedNeeded = Math.max(0, qualifiedTargetWithCushion - effectiveQualifiedCount);
        const passRateForTarget = Math.max(
          0.10,
          Math.min(1.0, Number(previousRoundSummary?.judgePassRateEstimate) || defaultJudgePassRate),
        );
        const remaining = Math.min(
          collectionCapacity.candidateCeiling,
          Math.max(
            Math.ceil(remainingQualifiedNeeded / passRateForTarget),
            remainingQualifiedNeeded > 0 ? collectionCapacity.candidateBatchSize : 0,
          ),
        );

        const rationalizedPoolCeiling = collectionCapacity.candidateCeiling;
        const dynamicCandidatesNeeded = Math.ceil(
          (remainingQualifiedNeeded * 1.25) / passRateForTarget,
        );
        const roundStagePoolTarget = isFlagEnabled.progressiveQualification()
          ? (effectiveQualifiedCount >= qualifiedTargetWithCushion
              ? rerankPoolTarget
              : Math.min(
                  rationalizedPoolCeiling,
                  Math.max(
                    rerankPoolTarget,
                    acceptedLeads.length + collectionCapacity.candidateBatchSize,
                    acceptedLeads.length + dynamicCandidatesNeeded,
                  ),
                ))
          : rerankPoolTarget;

        const currentGen = planningGeneration.value;
        const planStartedAt = Date.now();
        const planResult = await executePlanStage(sessionCtx, {
          round,
          remaining,
          generatedQueries,
          seenQueryTexts,
          searchSpec,
          discoveryProviderMode,
          stats,
          generation: currentGen,
        });
        addStageWall("plan", planStartedAt);

        if (planResult.stopReason) {
          stats.stopReason = planResult.stopReason;
          break;
        }

        // Commit scheduler state from the accepted plan
        if (planResult.adaptiveSchedulerState) {
          stats.scout.adaptiveScheduler = planResult.adaptiveSchedulerState;
        }

        // Commit queries from the accepted plan to seenQueryTexts and generatedQueries
        if (Array.isArray(planResult.proposedQueries)) {
          for (const q of planResult.proposedQueries) {
            const key = q.toLowerCase().trim();
            seenQueryTexts.add(key);
            generatedQueries.push(q);
          }
        }

        const { roundPlans, queryRuns } = planResult;
        stats.queryRuns.push(...queryRuns);

        // --- Streaming extraction seam (ADR-0013, graduated) ---
        // Fuse and extract each query's results as its search settles, instead of letting
        // the fastest query wait for the slowest one in the round. The final pass below
        // still runs for the remainder (and for replenishment items).
        const earlyProcessedItems = new Set<any>();
        // Streaming-seam exclusion is by URL key, not object identity: the
        // Bright Data hook hands over freshly mapped copies while roundItems
        // holds different objects for the same results.
        const earlyProcessedKeys = new Set<string>();
        const queueItemKey = (item: any) =>
          String(item?.url || "").trim().toLowerCase();
        const earlyExtractedKeys = new Set<string>();
        const earlyFusedItems: any[] = [];
        const earlyProfiles: any[] = [];
        const earlyWaveStopReasons: string[] = [];
        const itemIdentityKey = (item: any) =>
          String(item?._normalizedUrl || item?._linkedinUsername || item?.url || "");
        const earlyWaveRawKeys = new WeakMap<any[], string[]>();
        const earlyExtractPool = createLiveRollingPool<any[], void>({
            // One wave at a time; each wave's chunks fill the provider slots internally.
            concurrency: 1,
            run: async (items) => {
              if (!items || items.length === 0) return;
              try {
                const wave = await executeExtractStage(sessionCtx, {
                  round,
                  candidateItems: items,
                  rerankPoolTarget: roundStagePoolTarget,
                  candidateCeiling: collectionCapacity.candidateCeiling,
                  brightDataReady,
                  brightDataProviderDisabled,
                  tavilyCapabilities,
                  brightDataCapabilities,
                  consecutiveFailedExtractionRounds,
                  failedExtractionRoundsBeforeStop,
                  evidenceByUrl,
                  stats,
                });
                earlyProfiles.push(...wave.extractedProfiles);
                consecutiveFailedExtractionRounds =
                  wave.consecutiveFailedExtractionRounds;
                if (wave.stopReason) earlyWaveStopReasons.push(wave.stopReason);
              } catch (waveErr: any) {
                // Un-mark ONLY this failing wave's items so other completed waves
                // are never re-fused or double-counted in rawCandidates.
                for (const item of items) {
                  const key = itemIdentityKey(item);
                  if (key) earlyExtractedKeys.delete(key);
                }
                const rawKeys = earlyWaveRawKeys.get(items) || [];
                for (const rk of rawKeys) {
                  if (rk) earlyProcessedKeys.delete(rk);
                }
                console.warn(
                  `[llm] Early extraction wave failed (final pass will retry): ${waveErr?.message || waveErr}`,
                );
              }
            },
          });
        const earlyCoalesceTarget = clampEnvInt("LEAD_EXTRACTION_COALESCE_TARGET", 6, 1, 12);
        const earlyCoalesceMs = clampEnvInt("LEAD_EXTRACTION_COALESCE_MS", 600, 0, 5000);
        let pendingEarlyFused: any[] = [];
        let pendingEarlyRawKeys: string[] = [];
        let earlyFlushTimer: ReturnType<typeof setTimeout> | null = null;
        const flushEarlyExtractBuffer = () => {
          if (earlyFlushTimer) {
            clearTimeout(earlyFlushTimer);
            earlyFlushTimer = null;
          }
          if (pendingEarlyFused.length === 0) return;
          const batchFused = pendingEarlyFused;
          const batchRawKeys = pendingEarlyRawKeys;
          pendingEarlyFused = [];
          pendingEarlyRawKeys = [];
          earlyWaveRawKeys.set(batchFused, batchRawKeys);
          earlyExtractPool.submit(batchFused);
        };
        const onQuerySettled = async (batch: {
          items: any[];
          plans: any[];
          queryRuns: any[];
        }) => {
          if (batch.items.length === 0) return;
          const fresh = batch.items.filter((item) => {
            const key = queueItemKey(item);
            return key
              ? !earlyProcessedKeys.has(key)
              : !earlyProcessedItems.has(item);
          });
          if (fresh.length === 0) return;
          const freshRawKeys: string[] = [];
          for (const item of fresh) {
            earlyProcessedItems.add(item);
            const key = queueItemKey(item);
            if (key) {
              earlyProcessedKeys.add(key);
              freshRawKeys.push(key);
            }
          }
          const batchFuse = await executeFuseStage(sessionCtx, {
            round,
            roundItems: fresh.map((item) => ({ item, resultIndex: 0 })),
            roundPlans: batch.plans,
            queryRuns: batch.queryRuns,
            searchSpec,
            stats,
          });
          const fused = batchFuse.candidateItems || [];
          if (fused.length === 0) return;
          earlyFusedItems.push(...fused);
          for (const item of fused) {
            const key = itemIdentityKey(item);
            if (key) {
              earlyExtractedKeys.add(key);
              seenPersonIdentifiers.add(key);
            }
          }
          pendingEarlyFused.push(...fused);
          pendingEarlyRawKeys.push(...freshRawKeys);
          if (pendingEarlyFused.length >= earlyCoalesceTarget || earlyCoalesceMs === 0) {
            flushEarlyExtractBuffer();
          } else if (!earlyFlushTimer) {
            earlyFlushTimer = setTimeout(flushEarlyExtractBuffer, earlyCoalesceMs);
          }
        };

        const searchStartedAt = Date.now();
        let retrieveResult: Awaited<ReturnType<typeof executeRetrieveStage>>;
        try {
          retrieveResult = await executeRetrieveStage(sessionCtx, {
            round,
            roundPlans,
            queryRuns,
            discoveryProviderMode,
            brightDataSearchMode,
            brightDataReady,
            brightDataProviderDisabled,
            brightDataTransportRetryAfter,
            brightDataSearchRetryMax,
            brightDataSearchRetryBaseDelayMs,
            tavilyCapabilities,
            brightDataCapabilities,
            stats,
            onQuerySettled,
          });
        } finally {
          flushEarlyExtractBuffer();
        }

        // Let in-flight early waves finish before the final pass so two extractStage
        // runs never compete for the same candidate.
        try {
          await earlyExtractPool.drain();
        } catch (drainErr: any) {
          console.warn(
            `[llm] Early extraction pool drained with an error: ${drainErr?.message || drainErr}`,
          );
        }

        brightDataProviderDisabled = retrieveResult.brightDataProviderDisabled;
        brightDataTransportRetryAfter =
          retrieveResult.brightDataTransportRetryAfter;

        // Fuse provider observations before extraction. This retains independent
        // corroboration rather than discarding Bright Data results as duplicates.
        // Items already fused by the streaming seam are excluded by URL key, so
        // rawCandidates counters and the signal store stay exact.
        const remainingRoundItems = retrieveResult.roundItems.filter((entry) => {
          const key = queueItemKey(entry.item);
          return key
            ? !earlyProcessedKeys.has(key)
            : !earlyProcessedItems.has(entry.item);
        });
        const fuseResult = await executeFuseStage(sessionCtx, {
          round,
          roundItems: remainingRoundItems,
          roundPlans,
          queryRuns,
          searchSpec,
          stats,
        });
        addStageWall("search", searchStartedAt);

        if (fuseResult.stopReason) {
          stats.stopReason = fuseResult.stopReason;
          break;
        }

        const { roundCandidateKeys } = fuseResult;
        let candidateItems = [...earlyFusedItems, ...fuseResult.candidateItems];
        for (const item of candidateItems) {
          const key = item._normalizedUrl || item._linkedinUsername || item.url;
          if (key) seenPersonIdentifiers.add(key);
        }

        // Dynamic In-Round Replenishment:
        // If CRM duplicates starve candidateItems below the desired batch threshold,
        // run up to 2 replenishment passes using single-concept unvisited metro/role queries.
        const desiredBatchThreshold = Math.min(
          collectionCapacity.candidateBatchSize,
          Math.max(4, remaining),
        );
        const crmDuplicatesEncountered =
          (stats.rejectionReasons?.duplicate_existing_lead || 0) > 0 ||
          (stats.existingCrmLeadsSkipped || 0) > 0;

        if (
          candidateItems.length < desiredBatchThreshold &&
          hasTavilyKey()
        ) {
          const roleTerms = (contract?.requirements || [])
            .filter((r: any) => r.scope === "person_role")
            .flatMap((r: any) => r.acceptableTerms || [])
            .filter(Boolean);
          const baseRoles =
            roleTerms.length > 0
              ? roleTerms
              : [...DEFAULT_DECISION_MAKER_ROLES];

          const locTerms = (contract?.requirements || [])
            .filter((r: any) => r.scope === "person_location")
            .flatMap((r: any) => r.acceptableTerms || [])
            .filter(Boolean);

          let targetCountry = "";
          for (const term of locTerms) {
            const cleanTerm = String(term || "").trim().toLowerCase();
            if (COUNTRY_CANONICAL_MAP[cleanTerm]) {
              targetCountry = COUNTRY_CANONICAL_MAP[cleanTerm];
              break;
            }
          }
          if (!targetCountry) {
            for (const term of locTerms) {
              const cleanTerm = String(term || "").trim().toLowerCase();
              for (const [cKey, cName] of Object.entries(COUNTRY_CANONICAL_MAP)) {
                if (cKey.length > 2 && cleanTerm.includes(cKey)) {
                  targetCountry = cName;
                  break;
                }
              }
              if (targetCountry) break;
            }
          }
          if (!targetCountry) {
            const rawBrief = String(contract?.brief || promptQuery || "");
            const geoRes = resolveGeo(rawBrief);
            if (geoRes.countryAnchor) {
              targetCountry = geoRes.countryAnchor;
            }
          }

          const COUNTRY_TO_TAVILY_CODE: Record<string, string> = {
            UK: "united kingdom",
            USA: "united states",
            Canada: "canada",
            Australia: "australia",
            "New Zealand": "new zealand",
            Germany: "germany",
            France: "france",
            Netherlands: "netherlands",
            Ireland: "ireland",
            Spain: "spain",
            Italy: "italy",
            Switzerland: "switzerland",
            Sweden: "sweden",
            Singapore: "singapore",
            Japan: "japan",
          };
          const tavilyCountry = targetCountry
            ? (COUNTRY_TO_TAVILY_CODE[targetCountry] || normalizeTavilyCountry(targetCountry))
            : undefined;

          // Resolve country terms into their primary tech metros to avoid top-SERP saturation
          const mappedMetros: string[] = [];
          for (const term of locTerms) {
            const cleanTerm = String(term || "").trim().toLowerCase();
            if (COUNTRY_TO_METROS[cleanTerm]) {
              const metros = COUNTRY_TO_METROS[cleanTerm];
              const countrySuffix = COUNTRY_CANONICAL_MAP[cleanTerm] || cleanTerm;
              for (const m of metros) {
                if (countrySuffix && !m.toLowerCase().includes(countrySuffix.toLowerCase())) {
                  mappedMetros.push(`${m} ${countrySuffix}`);
                } else {
                  mappedMetros.push(m);
                }
              }
            } else if (
              cleanTerm.length > 2 &&
              !COUNTRY_CANONICAL_MAP[cleanTerm] &&
              !/^(any|all|global|worldwide|remote)$/i.test(cleanTerm)
            ) {
              if (namesKnownMetro(term)) {
                mappedMetros.push(term);
              } else {
                const countrySuffix = targetCountry;
                if (countrySuffix && !term.toLowerCase().includes(countrySuffix.toLowerCase())) {
                  mappedMetros.push(`${term} ${countrySuffix}`);
                } else {
                  mappedMetros.push(term);
                }
              }
            }
          }

          if (mappedMetros.length === 0 && targetCountry && COUNTRY_TO_METROS[targetCountry.toLowerCase()]) {
            for (const m of COUNTRY_TO_METROS[targetCountry.toLowerCase()]) {
              mappedMetros.push(`${m} ${targetCountry}`);
            }
          }

          const fallbackMetros = [
            "London", "New York", "San Francisco", "Austin", "Toronto",
            "Sydney", "Melbourne", "Chicago", "Boston", "Los Angeles", "Seattle", "Berlin"
          ];
          const candidateLocations = Array.from(
            new Set(mappedMetros.length > 0 ? mappedMetros : fallbackMetros)
          );

          const companyTypeReq = (contract?.requirements || []).find(
            (r: any) => r.scope === "company_type" || r.scope === "company_industry",
          );
          let rawVertical =
            contract?.identitySpec?.companyTypes?.[0] ||
            companyTypeReq?.acceptableTerms?.[0] ||
            searchSpec?.company?.keywords?.[0] ||
            "";

          if (!rawVertical) {
            const basePrompt = contract?.brief || promptQuery || "";
            rawVertical = basePrompt
              .replace(/\b(from|in|based in|located in|near)\b.*$/i, "")
              .replace(/\b(owner|founder|ceo|co-founder|director|managing partner|president|proprietor|executive|vp|head of)\b/gi, "")
              .replace(/[/\\|]/g, " ")
              .replace(/\s+/g, " ")
              .trim();
          }

          let verticalBase = rawVertical.trim();
          if (verticalBase.includes(",")) {
            verticalBase = verticalBase.split(",")[0].trim();
          }
          if (verticalBase.toLowerCase().includes(" and ")) {
            verticalBase = verticalBase.split(/\s+and\s+/i)[0].trim();
          }
          verticalBase = verticalBase.replace(/[^\w\s-]/g, "").replace(/\s+/g, " ").trim();
          const verticalWords = verticalBase.split(/\s+/).filter(Boolean);
          if (verticalWords.length > 3) {
            verticalBase = verticalWords.slice(0, 2).join(" ");
          }
          // Do not force quotation marks onto multi-word verticals; unquoted natural tokens
          // permit flexible SERP matches and prevent search engine zero-yield starvation.
          const verticalTerm = verticalBase;

          const saturatedGeos = new Set<string>();
          for (const loc of candidateLocations) {
            const locLower = loc.toLowerCase();
            if (generatedQueries.some(q => q.toLowerCase().includes(locLower))) {
              saturatedGeos.add(locLower);
            }
          }
          if (saturatedGeos.size >= candidateLocations.length) {
            saturatedGeos.clear();
          }
          const maxReplenishPasses = 2;
          const replenishTasks: Array<{ query: string; loc: string }> = [];
          
          for (let pass = 1; pass <= maxReplenishPasses && candidateItems.length < desiredBatchThreshold; pass++) {
            let replenishQuery = "";
            let chosenLoc = "";
            for (let lIdx = 0; lIdx < candidateLocations.length; lIdx++) {
              const loc = candidateLocations[(pass - 1 + lIdx) % candidateLocations.length];
              if (saturatedGeos.has(loc.toLowerCase())) continue;
              for (let rIdx = 0; rIdx < baseRoles.length; rIdx++) {
                const role = baseRoles[(pass - 1 + rIdx) % baseRoles.length];
                const q = `${verticalTerm} ${role} ${loc}`.replace(/\s+/g, " ").trim();
                const key = q.toLowerCase().trim();
                if (!seenQueryTexts.has(key)) {
                  replenishQuery = q;
                  chosenLoc = loc;
                  seenQueryTexts.add(key);
                  generatedQueries.push(q);
                  break;
                }
              }
              if (replenishQuery) break;
            }
            if (replenishQuery) {
              replenishTasks.push({ query: replenishQuery, loc: chosenLoc });
            }
          }

          if (replenishTasks.length > 0) {
            const reasonNote = crmDuplicatesEncountered
              ? "CRM duplicates starved batch"
              : "Low provider yield starved batch";
            logEvent(
              `[Dynamic Replenishment] Round ${round}: ${reasonNote} (${candidateItems.length}/${desiredBatchThreshold}). Running ${replenishTasks.length} concurrent replenishment passes.`,
            );

            await Promise.all(replenishTasks.map(async (task, pIdx) => {
              const { query: replenishQuery, loc: chosenLoc } = task;
              const pass = pIdx + 1;
              const replenishStart = Date.now();
              try {
                const execReplenishQuery = toLinkedInSearchQuery({
                  query: replenishQuery,
                  lane: "person",
                });
                const replenishCacheKey = buildRetrievalCacheKey("tavily", execReplenishQuery, {
                  maxResults: 15,
                  searchDepth: "basic",
                  includeDomains: ["linkedin.com"],
                  ...(tavilyCountry ? { country: tavilyCountry } : {}),
                });
                const cachedReplenish = getSearchCacheEntry(replenishCacheKey);
                let rawReplenishItems: any[];
                if (cachedReplenish && cachedReplenish.results.length > 0) {
                  stats.cacheHits++;
                  rawReplenishItems = cachedReplenish.results;
                } else {
                  recordProviderUsage("tavily", 1);
                  const replenishRes = await tavilySearch(execReplenishQuery, {
                    searchDepth: "basic",
                    maxResults: 15,
                    includeDomains: ["linkedin.com"],
                    signal: sessionAbortController.signal,
                    ...(tavilyCountry ? { country: tavilyCountry } : {}),
                  });
                  rawReplenishItems = replenishRes.items || [];
                  if (rawReplenishItems.length === 0 && chosenLoc.includes(" ")) {
                    // Query ablation: drop country suffix (e.g. "Melbourne Australia" -> "Melbourne")
                    // or simplify location when compound geo causes zero-yield on LinkedIn.
                    const ablatedLoc = chosenLoc.split(/\s+/)[0];
                    const queryWords = replenishQuery.split(/\s+/);
                    const ablatedRole = queryWords.length >= 2 ? queryWords[queryWords.length - 2] : "owner";
                    const ablatedReplenishQuery = `${verticalTerm} ${ablatedRole} ${ablatedLoc}`.replace(/\s+/g, " ").trim();
                    const execAblated = toLinkedInSearchQuery({
                      query: ablatedReplenishQuery,
                      lane: "person",
                    });
                    const ablatedCacheKey = buildRetrievalCacheKey("tavily", execAblated, {
                      maxResults: 15,
                      searchDepth: "basic",
                      includeDomains: ["linkedin.com"],
                      ...(tavilyCountry ? { country: tavilyCountry } : {}),
                    });
                    const cachedAblated = getSearchCacheEntry(ablatedCacheKey);
                    if (cachedAblated && cachedAblated.results.length > 0) {
                      rawReplenishItems = cachedAblated.results;
                    } else {
                      recordProviderUsage("tavily", 1);
                      const ablatedRes = await tavilySearch(execAblated, {
                        searchDepth: "basic",
                        maxResults: 15,
                        includeDomains: ["linkedin.com"],
                        signal: sessionAbortController.signal,
                        ...(tavilyCountry ? { country: tavilyCountry } : {}),
                      });
                      rawReplenishItems = ablatedRes.items || [];
                      if (rawReplenishItems.length > 0) {
                        upsertSearchCacheEntry(ablatedCacheKey, rawReplenishItems, "tavily", ttlDays);
                        stats.cacheWrites++;
                      }
                    }
                  }
                  if (rawReplenishItems.length > 0) {
                    upsertSearchCacheEntry(replenishCacheKey, rawReplenishItems, "tavily", ttlDays);
                    stats.cacheWrites++;
                  }
                }

                let addedCount = 0;
                const replenishRun: QueryRunStats = {
                  round,
                  query: execReplenishQuery,
                  family: "replenishment_metro",
                  intent: "find_decision_makers",
                  rawCandidates: rawReplenishItems.length,
                  uniqueCandidates: 0,
                  evidenceBlocks: 0,
                  extractedLeads: 0,
                  acceptedLeads: 0,
                  rejectionReasons: {},
                  lane: "person",
                  providerPreference: "tavily",
                  searchLatencyMs: Date.now() - replenishStart,
                  providerUnits: cachedReplenish ? 0 : 1,
                  qualifiedFinalists: 0,
                  rescuedFinalists: 0,
                  returnedFinalists: 0,
                };

                for (const item of rawReplenishItems) {
                  let url = item.url;
                  let username = extractLinkedInUsername(url);
                  let normalizedUrl = normalizeLinkedInUrl(url);
                  if (!username || !normalizedUrl) {
                    const recoveredUrl = extractLinkedInProfileUrlFromResult(item);
                    if (recoveredUrl) {
                      url = recoveredUrl;
                      username = extractLinkedInUsername(url);
                      normalizedUrl = normalizeLinkedInUrl(url);
                    }
                  }
                  if (!username || !normalizedUrl) continue;

                  const linkedinKey = canonicalLinkedInIdentity(username || url);
                  const candidateKeys = [
                    linkedinKey,
                    username,
                    `url:${normalizedUrl}`,
                    normalizedUrl,
                  ].filter(Boolean);

                  if (candidateKeys.some((k) => existingKeys.has(k))) {
                    incrementRejection(stats.rejectionReasons, "duplicate_existing_lead");
                    stats.existingCrmLeadsSkipped = (stats.existingCrmLeadsSkipped || 0) + 1;
                    continue;
                  }

                  if (candidateKeys.some((k) => seenCandidateKeys.has(k) || roundCandidateKeys.has(k))) {
                    continue;
                  }

                  for (const k of candidateKeys) {
                    roundCandidateKeys.add(k);
                    seenCandidateKeys.add(k);
                  }

                  item.sourceProvider = "tavily";
                  item._normalizedUrl = normalizedUrl;
                  item._linkedinUsername = username;
                  item._sourceQuery = replenishQuery;
                  item._sourceRound = round;
                  item._queryFamily = "replenishment_metro";
                  item._queryIntent = "find_decision_makers";
                  item._expectedSignal = "Replenished decision maker";
                  item._sourceProviders = ["tavily"];
                  item._lanes = ["person"];
                  item._queryRun = replenishRun;

                  candidateItems.push(item);
                  addedCount++;
                  const repKey = normalizedUrl || username || item.url;
                  if (repKey) seenPersonIdentifiers.add(repKey);
                  if (candidateItems.length >= desiredBatchThreshold) break;
                }

                replenishRun.uniqueCandidates = addedCount;

                if (addedCount === 0 && rawReplenishItems.length > 0 && chosenLoc) {
                  saturatedGeos.add(chosenLoc.toLowerCase());
                }

                logEvent(
                  `[Dynamic Replenishment] Pass ${pass}/${maxReplenishPasses} added ${addedCount} candidate(s); batch now at ${candidateItems.length}/${desiredBatchThreshold}.`,
                );
                stats.queryRuns.push(replenishRun);
              } catch (err: any) {
                logEvent(`[Dynamic Replenishment] Pass ${pass} failed: ${err.message}`);
              }
            }));
          }
        }

        rawResultsCount = seenPersonIdentifiers.size;
        stats.rawCandidates = rawResultsCount;

        const extractStartedAt = Date.now();
        // The streaming seam already extracted the queries that settled early; only the
        // remainder (late queries, replenishment items) goes through the final pass.
        const itemsForFinalExtraction = candidateItems.filter((item) => {
          const key = itemIdentityKey(item);
          return !key || !earlyExtractedKeys.has(key);
        });
        const extractResult = await executeExtractStage(sessionCtx, {
          round,
          candidateItems: itemsForFinalExtraction,
          rerankPoolTarget: roundStagePoolTarget,
          candidateCeiling: collectionCapacity.candidateCeiling,
          brightDataReady,
          brightDataProviderDisabled,
          tavilyCapabilities,
          brightDataCapabilities,
          consecutiveFailedExtractionRounds,
          failedExtractionRoundsBeforeStop,
          evidenceByUrl,
          stats,
        });

        addStageWall("extract", extractStartedAt);
        brightDataProviderDisabled = extractResult.brightDataProviderDisabled;
        consecutiveFailedExtractionRounds =
          extractResult.consecutiveFailedExtractionRounds;

        if (extractResult.stopReason || earlyWaveStopReasons.length > 0) {
          stats.stopReason = extractResult.stopReason || earlyWaveStopReasons[0];
          break;
        }

        const provisionalLeads = [...earlyProfiles, ...extractResult.extractedProfiles];

        const { postFilterLeads } = await executeVerifyStage(sessionCtx, {
          round,
          provisionalLeads,
          evidenceByUrl,
          searchSpec,
          excludeList,
          stats,
        });

        let candidateLeadsForEnrichment = postFilterLeads;

        const roundFinalistCandidates: FinalistCandidate[] = postFilterLeads.map((pfl, idx) => {
          const lead = pfl.lead;
          const dedupeKey = normalizeDedupeValue(lead.contactDetails?.linkedinUrl || lead.sourceUrl || "");
          const stableId = dedupeKey ? `c${dedupeKey}` : (lead.id ? `c_${lead.id}` : `c_r${round}_${idx}`);
          return finalistCandidateFromLead(
            stableId,
            lead,
            pfl.evidenceMeta?.evidenceBlock,
            contract,
          );
        });

        const triage = triPartitionCandidatesByEvidence(roundFinalistCandidates, contract);

        // 1. Auto-qualified leads: apply the qualification now, but DEFER committing them to
        //    qualifiedLeads until enrichment has run. They previously went straight in here,
        //    and because they are not excluded from the enrichment pool, a lead enrichment
        //    later rejected (not_decision_maker / score_below_minimum) still reached
        //    selectStage and was persisted - and still counted toward the early-exit target.
        const autoQualifiedLeads: any[] = [];
        for (const { candidate, qualification } of triage.autoQualified) {
          candidate.lead.qualification = qualification;
          candidate.lead.whyThisLead = qualification.reason;
          candidate.lead.finalSelectionScore = qualification.finalScore;
          if (candidate.lead.scoreBreakdown) {
            candidate.lead.scoreBreakdown.finalScore = qualification.finalScore;
          }
          candidate.lead.scoreOverride = qualification.finalScore;
          autoQualifiedLeads.push(candidate.lead);
        }
        if (triage.autoQualified.length > 0) {
          logEvent(
            `Round ${round} Triage: ${triage.autoQualified.length} candidate(s) auto-qualified deterministically; 0 LLM tokens spent.`,
          );
        }

        // 2. Auto-failed leads: mark _autoFailed and attribute failure
        for (const { candidate, reason: _reason, failedRequirementId } of triage.autoFailed) {
          candidate.lead._autoFailed = true;
          const qRun = leadQueryRuns.get(candidate.lead);
          if (qRun && failedRequirementId) {
            qRun.requirementFailCounts = qRun.requirementFailCounts || {};
            qRun.requirementFailCounts[failedRequirementId] = (qRun.requirementFailCounts[failedRequirementId] || 0) + 1;
          }
        }
        if (triage.autoFailed.length > 0) {
          logEvent(
            `Round ${round} Triage: ${triage.autoFailed.length} candidate(s) dropped deterministically before enrichment (${triage.autoFailed[0]?.reason}).`,
          );
        }

        // Prune auto-failed leads from enrichment
        candidateLeadsForEnrichment = postFilterLeads.filter(pfl => !pfl.lead._autoFailed);

        // --- Streaming judge seam (ADR-0012) ---
        // Judge candidates are submitted to a live pool as profile enrichment completes,
        // so the judge stage overlaps enrichment instead of waiting for it. Site-probe
        // signals are absent at submit time but are NOT part of the judge prompt (they
        // only gate admission via companyProbeOutcome), so verdicts are unchanged; the
        // admission/site-probe-dependent checks still run at drain time.
        const pendingJudgeCandidates = new Map<any, FinalistCandidate>();
        const submittedJudgeLeads = new Set<any>();
        const streamAutoQualified: any[] = [];
        const streamJudgeQualified: FinalistCandidate[] = [];
        const streamRequirementFailCounts: Record<string, number> = {};
        const currentQualifiedCountForJudge = () =>
          Math.floor(
            qualifiedLeads.reduce((acc, lead) => {
              if (lead.qualification?.verdict === "qualified") return acc + 1;
              if (lead.qualification?.verdict === "qualified_partial") return acc + 0.75;
              return acc;
            }, 0),
          );

        for (const candidate of triage.needsJudge) {
          pendingJudgeCandidates.set(candidate.lead, candidate);
        }
        const judgePool = createLiveRollingPool<
          FinalistCandidate[],
          {
            qualifiedCandidates: FinalistCandidate[];
            requirementFailCounts: Record<string, number>;
          }
        >({
          // Four groups may run at once; real parallelism is bounded by the primary provider slot
          // queue (8 slots), and each group parallelizes internally at judge concurrency.
          concurrency: 4,
          run: async (group) => {
            if (group.length === 0) return { qualifiedCandidates: [], requirementFailCounts: {} };
            const result = await evaluateIncrementalJudgeBatches(sessionCtx, {
              candidates: group,
              contract,
              stats,
              leadQueryRuns,
              round,
              targetCushion: qualifiedTargetWithCushion,
              currentQualifiedCount: currentQualifiedCountForJudge(),
            });
            // Accumulate group results for the drain-time commit below.
            streamJudgeQualified.push(...(result.qualifiedCandidates || []));
            for (const [reqId, cnt] of Object.entries(result.requirementFailCounts || {})) {
              streamRequirementFailCounts[reqId] =
                (streamRequirementFailCounts[reqId] || 0) + Number(cnt || 0);
            }
            return {
              qualifiedCandidates: result.qualifiedCandidates || [],
              requirementFailCounts: result.requirementFailCounts || {},
            };
          },
        });

        // Readiness coalescing (ADR-0013): enrichStage fires per-target, so ready leads are
        // buffered into micro-batches of ~3 (or flushed after a short debounce) instead of
        // submitting one candidate per judge call. This restores the prefill amortization
        // the micro-batching design exists for and keeps the judge prompt batching intact.
        const readyBatchTarget = Math.max(
          1,
          Math.min(8, Number(process.env.LEAD_STREAMING_JUDGE_BATCH_TARGET || 3)),
        );
        const readyFlushMs = Math.max(
          0,
          Number(process.env.LEAD_STREAMING_JUDGE_FLUSH_MS || 120),
        );
        const pendingReadyGroup: FinalistCandidate[] = [];
        let readyFlushTimer: ReturnType<typeof setTimeout> | null = null;
        const flushReadyGroup = () => {
          if (readyFlushTimer) {
            clearTimeout(readyFlushTimer);
            readyFlushTimer = null;
          }
          if (pendingReadyGroup.length === 0) return;
          judgePool.submit([...pendingReadyGroup]);
          pendingReadyGroup.length = 0;
        };
        const queueReadyCandidates = (candidates: FinalistCandidate[]) => {
          pendingReadyGroup.push(...candidates);
          if (
            pendingReadyGroup.length >= readyBatchTarget ||
            sessionAbortController.signal.aborted
          ) {
            flushReadyGroup();
            return;
          }
          if (!readyFlushTimer) {
            readyFlushTimer = setTimeout(() => {
              readyFlushTimer = null;
              flushReadyGroup();
            }, readyFlushMs);
            readyFlushTimer.unref?.();
          }
        };

        const onTargetsReady = (readyLeads: EngineLead[]) => {
          const group: FinalistCandidate[] = [];
          for (const lead of readyLeads) {
            const preBuilt = pendingJudgeCandidates.get(lead);
            if (!preBuilt || submittedJudgeLeads.has(lead)) continue;
            submittedJudgeLeads.add(lead);

            // Re-derive evidence: profile enrichment may have upgraded the block since
            // the pre-enrichment triage snapshot.
            const evidence =
              findEvidenceForLead(lead, evidenceByUrl) ||
              buildFallbackEvidence(lead, promptQuery, round);
            const candidate = finalistCandidateFromLead(
              preBuilt.candidateId,
              lead,
              evidence?.evidenceBlock,
              contract,
            );
            const partition = triPartitionCandidatesByEvidence([candidate], contract);

            for (const { candidate: c, qualification } of partition.autoQualified) {
              c.lead.qualification = qualification;
              c.lead.whyThisLead = qualification.reason;
              c.lead.finalSelectionScore = qualification.finalScore;
              if (c.lead.scoreBreakdown) {
                c.lead.scoreBreakdown.finalScore = qualification.finalScore;
              }
              c.lead.scoreOverride = qualification.finalScore;
              streamAutoQualified.push(c.lead);
            }
            for (const { candidate: c, failedRequirementId } of partition.autoFailed) {
              c.lead._autoFailed = true;
              const qRun = leadQueryRuns.get(c.lead);
              if (qRun && failedRequirementId) {
                qRun.requirementFailCounts = qRun.requirementFailCounts || {};
                qRun.requirementFailCounts[failedRequirementId] =
                  (qRun.requirementFailCounts[failedRequirementId] || 0) + 1;
              }
            }
            for (const candidate of partition.needsJudge) group.push(candidate);
          }
          if (group.length > 0) queueReadyCandidates(group);
        };

        const enrichStartedAt = Date.now();
        const enrichResult = await executeEnrichStage(sessionCtx, {
          round,
          postFilterLeads: candidateLeadsForEnrichment,
          rerankPoolTarget: roundStagePoolTarget,
          candidateCeiling: collectionCapacity.candidateCeiling,
          profileEnrichmentStage,
          profileMaxPerSearch,
          enrichmentCap,
          profileConcurrency,
          ttlDays,
          contract,
          searchSpec,
          brightDataProviderDisabled,
          brightDataTransportRetryAfter,
          stats,
          leadQueryRuns,
          trackableBrightDataSearch,
          onTargetsReady,
        });
        addStageWall("enrich", enrichStartedAt);

        brightDataProviderDisabled = enrichResult.brightDataProviderDisabled;
        brightDataTransportRetryAfter =
          enrichResult.brightDataTransportRetryAfter;

        // Commit the deferred auto-qualified leads, but only those enrichment actually
        // accepted. `acceptedLeads` is mutated in place by enrichStage, so it now holds the
        // post-enrichment set; anything absent from it was rejected as not_decision_maker or
        // score_below_minimum and must not reach selectStage.
        if (autoQualifiedLeads.length > 0) {
          const survivedEnrichment = createAcceptedLeadSurvivesChecker(acceptedLeads);
          let committed = 0;
          for (const lead of autoQualifiedLeads) {
            if (!survivedEnrichment(lead)) continue;
            if (tryAddQualifiedLead(lead)) committed += 1;
          }
          const dropped = autoQualifiedLeads.length - committed;
          logEvent(
            `Round ${round} Triage: committed ${committed} auto-qualified lead(s) after enrichment` +
              (dropped > 0 ? `; dropped ${dropped} rejected by enrichment.` : "."),
          );
        }

        // --- Streaming drain (ADR-0012, graduated) ---
        // Groups were judged while enrichment ran; finish the remainder here.
        if (sessionState.reInjectedCandidates && sessionState.reInjectedCandidates.length > 0) {
          for (const reinjected of sessionState.reInjectedCandidates) {
            logEvent(
              `Round ${round}: Parked candidate ${reinjected.lead.fullName || reinjected.candidateId} re-injected for judging.`,
            );
          }
          judgePool.submit([...sessionState.reInjectedCandidates]);
          sessionState.reInjectedCandidates = [];
        }
        // Safety net: candidates that never became ready (e.g. aborted enrichment).
        const neverReady = Array.from(pendingJudgeCandidates.values()).filter(
          (candidate) => !submittedJudgeLeads.has(candidate.lead),
        );
        if (neverReady.length > 0) queueReadyCandidates(neverReady);
        // Flush the coalescing buffer so nothing is left unjudged at drain.
        flushReadyGroup();

        const drainStartedAt = Date.now();
        try {
          await judgePool.drain();
        } catch (drainError: any) {
          console.warn(
            `[llm] Streaming judge pool drained with an error: ${drainError?.message || drainError}`,
          );
        }
        addStageWall("judge", drainStartedAt);

        // Drain-time admission: candidates submitted before the acceptance phase finished
        // may have been rejected by enrichment; only survivors qualify (same rule as the
        const survivedEnrichment = createAcceptedLeadSurvivesChecker(acceptedLeads);

        let streamAutoCommitted = 0;
        for (const lead of streamAutoQualified) {
          if (!survivedEnrichment(lead)) continue;
          if (tryAddQualifiedLead(lead)) streamAutoCommitted++;
        }
        let streamQualified = 0;
        for (const qCand of streamJudgeQualified) {
          if (!survivedEnrichment(qCand)) continue;
          if (tryAddQualifiedLead(qCand)) streamQualified++;
        }
        logEvent(
          `Round ${round} Streaming Judge: auto-qualified ${streamAutoCommitted}, qualified ${streamQualified} (overlapped with enrichment). Cumulative qualified: ${qualifiedLeads.length}.`,
        );

        // Judge-failure-triggered constraint relaxation (Fix 6C), same rule as the
        // wholesale path but over merged group fail counts.
        const judgedCount = submittedJudgeLeads.size;
        if (
          streamJudgeQualified.length === 0 &&
          judgedCount >= 2 &&
          qualifiedLeads.length < targetLimit * 0.5
        ) {
          const judgeFailCounts =
            Object.keys(streamRequirementFailCounts).length > 0
              ? streamRequirementFailCounts
              : (() => {
                  const counts: Record<string, number> = {};
                  for (const run of stats.queryRuns.filter((r) => r.round === round)) {
                    for (const [reqId, cnt] of Object.entries(run.requirementFailCounts || {})) {
                      counts[reqId] = (counts[reqId] || 0) + Number(cnt);
                    }
                  }
                  return counts;
                })();
          const universallyFailed = Object.entries(judgeFailCounts)
            .filter(([, cnt]) => cnt >= judgedCount)
            .sort((a, b) => b[1] - a[1]);
          for (const [failedReqId] of universallyFailed) {
            const ablation = ablateSearchSpec(searchSpec, contract, failedReqId);
            if (ablation.ablated) {
              searchSpec = ablation.spec;
              contract = ablation.contract;
              sessionConfig.contract = contract;
              stats.scout.contract = contract;
              stats.scout.spec = searchSpec;
              previousRoundSummary.shouldRecover = true;
              previousRoundSummary.missingHardRequirementIds = Array.from(
                new Set([
                  ...(previousRoundSummary.missingHardRequirementIds || []),
                  failedReqId,
                ]),
              );
              logEvent(
                `Round ${round}: 100% of judged candidates failed requirement "${ablation.ablatedRequirementId}" (Tier ${ablation.tier}). Relaxed constraint to soft and triggered recovery.`,
              );
              break;
            }
          }
        }

        const roundRuns = stats.queryRuns.filter((run) => run.round === round);
        const roundDiagnosticsObj = buildRoundDiagnostics({
          round,
          rawCandidates: roundRuns.reduce(
            (sum, run) => sum + run.rawCandidates,
            0,
          ),
          extractedCandidates: roundRuns.reduce(
            (sum, run) => sum + run.extractedLeads,
            0,
          ),
          leads: acceptedLeads.slice(acceptedCountBeforeRound),
          contract,
          targetLimit,
          alreadyQualified: accumulatedViableCount,
          maxRounds: maxRounds || 6,
        });

        accumulatedViableCount += roundDiagnosticsObj.viableCandidates;

        // Runtime requirement-ablation watchdog: a hard context requirement
        // (person_location / company_type / company_industry) that passed ZERO
        // of >= 5 round candidates, for 2 consecutive rounds, while the
        // identity lane still passes, is provably unyielding - most often a
        // compile seam that slipped impossible values through the grounding
        // gate ("outbound pipeline" as a location). Demote it to soft so the
        // session cannot burn every remaining round gating on an impossible
        // requirement. Session-local: the cached contract is untouched.
        const identityHealthy =
          (roundDiagnosticsObj.classSummary?.identityPassRate ?? 1) >= 0.4;
        for (const diag of roundDiagnosticsObj.requirements) {
          const watchdogReq = contract.requirements.find(
            (item) => item.id === diag.requirementId,
          );
          if (!watchdogReq || watchdogReq.importance !== "hard") continue;
          if (
            watchdogReq.scope === "person_role" ||
            watchdogReq.scope === "signal" ||
            watchdogReq.scope === "company_size"
          ) {
            continue;
          }
          const leadCount = diag.pass + diag.fail;
          const unyielding =
            leadCount >= 5 &&
            diag.pass === 0 &&
            diag.fail >= 5 &&
            identityHealthy;
          if (!unyielding) {
            requirementStallStreaks.delete(diag.requirementId);
            continue;
          }
          const streak = (requirementStallStreaks.get(diag.requirementId) || 0) + 1;
          requirementStallStreaks.set(diag.requirementId, streak);
          if (streak < 2) {
            logEvent(
              `[WATCHDOG] Requirement ${diag.requirementId} passed 0 of ${leadCount} candidates while identity passed; armed (${streak}/2) for session-local ablation.`,
            );
            continue;
          }
          requirementStallStreaks.delete(diag.requirementId);
          const watchdogAblation = ablateSearchSpec(searchSpec, contract, diag.requirementId, {
            allowTier1Context: true,
          });
          if (!watchdogAblation.ablated) continue;
          searchSpec = watchdogAblation.spec;
          contract = watchdogAblation.contract;
          sessionConfig.contract = contract;
          stats.scout.contract = contract;
          stats.scout.spec = searchSpec;
          previousRoundSummary.shouldRecover = true;
          previousRoundSummary.missingHardRequirementIds = Array.from(
            new Set([
              ...(previousRoundSummary.missingHardRequirementIds || []),
              diag.requirementId,
            ]),
          );
          logEvent(
            `[WATCHDOG] Demoted unyielding context requirement ${watchdogAblation.ablatedRequirementId} to soft ranking signal to prevent stall.`,
          );
        }

        const combinedMissingHardIds = Array.from(
          new Set([
            ...(roundDiagnosticsObj.missingHardRequirementIds || []),
            ...(previousRoundSummary.missingHardRequirementIds || []),
          ]),
        );

        previousRoundSummary = {
          rawCandidates: roundDiagnosticsObj.rawCandidates,
          uniqueCandidates: roundRuns.reduce(
            (sum, run) => sum + run.uniqueCandidates,
            0,
          ),
          extractedLeads: roundDiagnosticsObj.extractedCandidates,
          acceptedLeads: roundRuns.reduce(
            (sum, run) => sum + run.acceptedLeads,
            0,
          ),
          viableCandidates: accumulatedViableCount,
          shouldRecover: Boolean(roundDiagnosticsObj.shouldRecover || previousRoundSummary.shouldRecover),
          missingHardRequirementIds: combinedMissingHardIds,
          rejectionReasons: stats.rejectionReasons,
        };
        sessionState.previousRoundSummary = previousRoundSummary;
        roundHistory.push(previousRoundSummary);
        sessionState.roundHistory = roundHistory;

        // Invalidate previous generation if post-judging diagnostics or ablation demand recovery
        if (
          previousRoundSummary.shouldRecover &&
          combinedMissingHardIds.length > 0 &&
          (sessionState.recoveryAttempts || 0) < 2
        ) {
          planningGeneration.value++;
          logEvent(
            `Round ${round}: shouldRecover triggered for missing criteria [${combinedMissingHardIds.join(", ")}]. Switching to authoritative recovery plan.`,
          );
        }

        logEvent(
          `Round ${round} diagnostics: ${roundDiagnosticsObj.viableCandidates} round candidates (${accumulatedViableCount} cumulative) show all hard terms; recovery=${previousRoundSummary.shouldRecover ? "needed" : "not needed"}.`,
        );
        checkpointAcceptedLeads(
          acceptedLeads.slice(acceptedCountBeforeRound),
          `round_${round}`,
        );
        saveMiningSessionCheckpoint(sessionId, {
          sessionId,
          round,
          stage: "enrich",
          promptQuery,
          targetLimit,
          contract,
          searchSpec,
          requestContext: checkpointRequestContext,
          queryRuns: stats.queryRuns,
          acceptedLeads: acceptedLeads.slice(0, checkpointCandidateCap),
          qualifiedLeads: qualifiedLeads.slice(0, checkpointCandidateCap),
          finalLeads: [],
          rejectionCounts: stats.rejectionReasons,
          failureCounts: brightDataStats.failureReasons,
          brightDataStats,
          existingCrmLeadsSkipped: stats.existingCrmLeadsSkipped,
          previousRoundSummary,
          roundHistory: roundHistory.slice(-10),
          evidenceByUrl: buildCheckpointEvidence(
            evidenceByUrl,
            acceptedLeads.slice(0, checkpointCandidateCap),
            checkpointCandidateCap,
          ),
          leadQueryRunMap: leadQueryRuns.toJSON(),
          debugLogsTail: debugLogs.slice(-25),
          signalStoreState: sessionState.signalStore?.toJSON(),
          recoveryAttempts: sessionState.recoveryAttempts,
          datasetSearchAfter: sessionState.datasetSearchAfter,
          seenCandidateKeys: Array.from(seenCandidateKeys).slice(-2000),
          parkedCandidates:
            sessionState.parkedCandidates?.slice(-MAX_PARKED_CANDIDATES) || [],
          parkedRecheckHistory: sessionState.parkedRecheckHistory || {},
          updatedAt: new Date().toISOString(),
        });

        const currentTraceSummary = telemetry.getSummary();
        upsertMiningSession({
          id: sessionId,
          status: "running",
          stats: {
            ...stats,
            round,
            viableCandidates: accumulatedViableCount,
            acceptedCount: acceptedLeads.length,
          },
          traceSummary: currentTraceSummary,
        });

        safeInsertSearchLog({
          id: sessionId,
          timestamp: new Date().toISOString(),
          prompt: promptQuery,
          generatedQueries,
          status: "running",
          errorMessage: "",
          rawResultsCount,
          leadsFound: acceptedLeads.length,
          detailedLogs: sessionLogs.join("\n"),
          debugLogs: JSON.stringify(debugLogs.slice(-25)),
          providerSummary: currentTraceSummary.providerSummary,
          costSummary: currentTraceSummary.costSummary,
          phaseTimeline: currentTraceSummary.phaseTimeline,
          schemaVersion: (currentTraceSummary as any).schemaVersion || 1,
        });

        logEvent(telemetry.formatRoundCriticalPath(round, roundStageWallMs));

        // Early shortlist termination:
        const judgePassRateEstimate =
          Number(previousRoundSummary?.judgePassRateEstimate) ||
          defaultJudgePassRate;
        const earlyStopTargetThreshold = computeEarlyStopThreshold(
          targetLimit,
          judgePassRateEstimate,
        );
        previousRoundSummary.judgePassRateEstimate = judgePassRateEstimate;

        const roundEndEffectiveQualified = qualifiedLeads.reduce((acc, lead) => {
          if (lead.qualification?.verdict === "qualified") return acc + 1;
          if (lead.qualification?.verdict === "qualified_partial") return acc + 0.75;
          return acc;
        }, 0);

        const newQualifiedInRound = Math.max(0, roundEndEffectiveQualified - effectiveQualifiedBeforeRound);
        effectiveQualifiedBeforeRound = roundEndEffectiveQualified;
        const roundYieldRuns = stats.queryRuns.filter((run) => run.round === round);
        const roundUnits = roundYieldRuns.reduce((s: number, r: any) => s + (r.providerUnits || 1), 0) || 1;
        roundYieldHistory.push({ round, newQualified: newQualifiedInRound, providerUnits: roundUnits });

        const uniqueCompanies = new Set(
          qualifiedLeads
            .filter(
              (l) =>
                l.qualification?.verdict === "qualified" ||
                l.qualification?.verdict === "qualified_partial",
            )
            .map((l) =>
              String(l.currentCompany || l.company || l.profile?.currentCompany || l.companyName || "").trim().toLowerCase(),
            )
            .filter(Boolean),
        ).size;
        const minCompanyDiversity = Math.ceil(targetLimit * 0.8);

        // Gate breadth: only apply intent gating when there are actual signal-scope requirements
        // or populated intent/tooling triggers in the contract. Never fire solely on soft headcount/identity attributes.
        const hasIntentRequirements =
          (contract.requirements || []).some((r) => r.scope === "signal") ||
          Boolean(
            contract.intentSpec &&
              ((contract.intentSpec.toolingKeywords || []).length > 0 ||
                (contract.intentSpec.painSignals || []).length > 0 ||
                (contract.intentSpec.hiringSignals || []).length > 0 ||
                (contract.intentSpec.growthSignals || []).length > 0),
          );

        // Build dynamic intent pattern from contract intentSpec instead of hardcoded keywords
        const contractIntentTerms = [
          ...(contract.intentSpec?.toolingKeywords || []),
          ...(contract.intentSpec?.painSignals || []),
          ...(contract.intentSpec?.hiringSignals || []),
          ...(contract.intentSpec?.growthSignals || []),
        ].filter((t) => typeof t === "string" && t.trim().length >= 2);
        const dynamicIntentRegex =
          contractIntentTerms.length > 0
            ? new RegExp(
                `\\b(?:${contractIntentTerms.map((t) => t.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
                "i",
              )
            : null;

        // In dual-stream intent mode, verify intent corroboration among qualified leads
        const signalReqIds = new Set(
          (contract?.requirements || [])
            .filter(
              (req: any) =>
                req.scope === "signal" ||
                req.evidenceModality === "open_web_signal" ||
                req.importance === "soft",
            )
            .map((req: any) => req.id),
        );
        const intentCorroboratedCount = qualifiedLeads.filter((lead) => {
          if (
            lead.qualification?.verdict !== "qualified" &&
            lead.qualification?.verdict !== "qualified_partial"
          ) {
            return false;
          }
          const hasPassedSignalReq =
            Array.isArray(lead.qualification?.requirements) &&
            lead.qualification.requirements.some(
              (r: any) =>
                r.status === "pass" &&
                (signalReqIds.has(r.requirementId) ||
                  r.requirementId?.startsWith("signal") ||
                  r.requirementId?.startsWith("pain") ||
                  r.requirementId?.startsWith("tool") ||
                  r.requirementId?.includes("intent") ||
                  r.requirementId?.includes("hiring") ||
                  r.scope === "signal"),
            );
          const combinedLeadText = [
            lead.match_reasons,
            lead.whyThisLead,
            lead.evidence?.evidenceBlock,
            Array.isArray(lead.evidenceReasons)
              ? lead.evidenceReasons.join(" ")
              : "",
          ]
            .filter(Boolean)
            .join(" ");
          const hasIntentSignals = Boolean(
            (lead.signals && lead.signals.length > 0) ||
              lead.companyIntentEvidence ||
              lead.postIntentEvidence ||
              (dynamicIntentRegex &&
                combinedLeadText &&
                dynamicIntentRegex.test(combinedLeadText)),
          );
          return hasPassedSignalReq || hasIntentSignals;
        }).length;

        const minIntentRequiredRatio = 0.35;
        const requiredIntentCount = Math.ceil(targetLimit * minIntentRequiredRatio);
        const intentThresholdMet =
          !hasIntentRequirements || intentCorroboratedCount >= requiredIntentCount;

        const isTargetReached =
          (roundEndEffectiveQualified >= targetLimit && uniqueCompanies >= minCompanyDiversity) ||
          (roundEndEffectiveQualified >= qualifiedTargetWithCushion);

        // The baseline for "is corroboration rising?" must advance every round, not stay at 0.
        const priorIntentCorroboratedCount = previousIntentCorroboratedCount;
        previousIntentCorroboratedCount = intentCorroboratedCount;

        if (isTargetReached) {
          const allowExtraIntentRound = shouldRunExtraIntentRound({
            intentThresholdMet,
            extraRoundsRun: intentExtraRoundsRun,
            intentCorroboratedCount,
            previousIntentCorroboratedCount: priorIntentCorroboratedCount,
            round,
            maxRounds,
            acceptedCount: acceptedLeads.length,
            candidateCeiling: collectionCapacity.candidateCeiling,
          });

          if (allowExtraIntentRound) {
            intentExtraRoundsRun++;
            logEvent(
              `Round ${round}: Candidate target reached (${roundEndEffectiveQualified.toFixed(1)}/${targetLimit}), attempting 1 extra round for intent recovery (${intentCorroboratedCount}/${requiredIntentCount} needed, rising from ${priorIntentCorroboratedCount}). Continuing to Round ${round + 1}.`,
            );
            previousRoundSummary.shouldRecover = true;
            const intentReqIds = (contract.requirements || [])
              .filter((r) => r.scope === "signal")
              .map((r) => r.id);
            previousRoundSummary.missingSoftSignalIds = Array.from(
              new Set([
                ...(previousRoundSummary.missingSoftSignalIds || []),
                ...intentReqIds,
              ]),
            );
          } else {
            logEvent(
              `Round ${round}: Target fulfilled early (${roundEndEffectiveQualified.toFixed(1)}/${targetLimit} effective qualified, ${uniqueCompanies} unique companies >= ${minCompanyDiversity}${hasIntentRequirements ? `, ${intentCorroboratedCount}/${requiredIntentCount} intent-corroborated` : ""}). Stopping discovery loop early.`,
            );
            stats.stopReason = "target_fulfilled_early";
            break;
          }
        } else if (!isFlagEnabled.progressiveQualification()) {
          if (
            acceptedLeads.length >= collectionCapacity.candidateCeiling ||
            (acceptedLeads.length >= targetLimit &&
              acceptedLeads.length >= earlyStopTargetThreshold)
          ) {
            logEvent(
              `Round ${round}: Sufficient candidates (accepted=${acceptedLeads.length}, threshold=${earlyStopTargetThreshold}, target=${targetLimit}) collected. Stopping discovery loop early.`,
            );
            stats.stopReason = "target_fulfilled_early";
            break;
          }
        } else if (acceptedLeads.length >= collectionCapacity.candidateCeiling) {
          logEvent(
            `Round ${round}: Reached candidate ceiling safety cap (${acceptedLeads.length}/${collectionCapacity.candidateCeiling} candidates). Stopping discovery loop.`,
          );
          stats.stopReason = "max_rounds";
          break;
        }

        const lastRoundProviderImpaired =
          extractResult.consecutiveFailedExtractionRounds > 0 ||
          brightDataProviderDisabled === true ||
          (candidateItems.length === 0 &&
            brightDataStats.searchAttempted > 0 &&
            (brightDataStats.searchSucceeded || 0) === 0);

        const newAcceptedInRound =
          acceptedLeads.length - acceptedCountBeforeRound;
        if (newAcceptedInRound === 0) {
          if (lastRoundProviderImpaired) {
            providerImpairedStallRounds++;
            logEvent(
              `Round ${round}: Stalled due to provider impairment (not query exhaustion); not counting toward stall exit (${providerImpairedStallRounds}/3).`,
            );
            if (providerImpairedStallRounds >= 3) {
              logEvent(
                `Round ${round}: 3 consecutive provider-impaired rounds. Stopping discovery loop due to provider exhaustion.`,
              );
              stats.stopReason = "provider_exhausted";
              break;
            }
          } else {
            consecutiveStalledRounds++;
            const missingHardCount = (previousRoundSummary?.missingHardRequirementIds?.length || 0);
            const canRecover =
              Boolean(
                previousRoundSummary?.shouldRecover &&
                missingHardCount > 0,
              ) && (sessionState.recoveryAttempts || 0) < 2;

            if (consecutiveStalledRounds >= 2 && acceptedLeads.length > 0) {
              if (canRecover && round < maxRounds) {
                logEvent(
                  `Round ${round}: 2 consecutive stalled rounds, but criteria are missing [${previousRoundSummary?.missingHardRequirementIds?.join(", ")}] and recovery attempts remain (${sessionState.recoveryAttempts || 0}/2). Continuing to recovery plan.`,
                );
              } else if (
                shouldKeepCollectingAfterStall({
                  completedRound: round,
                  maxRounds,
                  acceptedLeads: acceptedLeads.length,
                  rerankPoolTarget: rerankPoolTarget,
                })
              ) {
                logEvent(
                  `Round ${round}: 2 consecutive rounds produced 0 new accepted leads. Continuing bounded collection budget (${round}/${maxRounds}) with a new retrieval plan.`,
                );
              } else {
                logEvent(
                  `Round ${round}: collection budget exhausted after ${consecutiveStalledRounds} stalled rounds with ${acceptedLeads.length} leads.`,
                );
                stats.stopReason = "max_rounds";
                break;
              }
            }
            if (consecutiveStalledRounds >= 3 && acceptedLeads.length === 0) {
              if (canRecover && round < maxRounds) {
                logEvent(
                  `Round ${round}: 3 stalled rounds with 0 accepted leads, but recovery is available (${sessionState.recoveryAttempts}/2). Transitioning to recovery plan.`,
                );
              } else {
                logEvent(
                  `Round ${round}: 3 consecutive rounds produced 0 candidates. Early exiting round loop to prevent endless API token burning.`,
                );
                stats.stopReason = "exhausted";
                break;
              }
            }
          }
        } else {
          consecutiveStalledRounds = 0;
          providerImpairedStallRounds = 0;
          if (
            isFlagEnabled.progressiveQualification() &&
            round >= maxRounds &&
            maxRounds < configuredRoundCeiling &&
            acceptedLeads.length < collectionCapacity.candidateCeiling
          ) {
            const expYield = expectedNewQualified(roundYieldHistory, 2);
            const trailingUnits = roundYieldHistory.slice(-2).reduce((s, r) => s + (r.providerUnits || 1), 0);
            const trailingYieldPerUnit = trailingUnits > 0 ? (expYield * 2) / trailingUnits : 0;
            const wouldSuppressExtension = expYield <= 0;

            logEvent(
              `[MarginalYield] Round ${round}: newQualified=${newQualifiedInRound.toFixed(1)}, providerUnits=${roundUnits}, trailingYieldPerUnit=${trailingYieldPerUnit.toFixed(3)}, wouldSuppressExtension=${wouldSuppressExtension}.`,
            );

            const suppressDueToMarginalYield =
              (process.env.LEAD_MARGINAL_YIELD_STOP_ENABLED === "true" || isFlagEnabled.marginalYieldStop()) &&
              wouldSuppressExtension &&
              roundYieldHistory.length >= 2;

            if (suppressDueToMarginalYield) {
              logEvent(
                `Round ${round}: Dynamic round budget extension suppressed due to marginal yield exhaustion (trailing expected new qualified = 0).`,
              );
            } else if (roundEndEffectiveQualified < qualifiedTargetWithCushion) {
              const previousMax = maxRounds;
              // Never exceed the configured/derived ceiling. The previous hard-coded 10
              // silently overrode LEAD_SEARCH_MAX_ROUNDS, which is how a run configured for
              // 6 rounds (and documented as 2-4) reached 10.
              maxRounds = Math.min(maxRounds + 2, configuredRoundCeiling);
              logEvent(
                `Round ${round}: Dynamic round budget extension (${previousMax} -> ${maxRounds}, ceiling ${configuredRoundCeiling}). Effective qualified (${roundEndEffectiveQualified.toFixed(1)}/${qualifiedTargetWithCushion}) below target but collection is active (+${newAcceptedInRound} leads this round).`,
              );
            }
          }
        }
      }
    }

    if (acceptedLeads.length === 0) {
      throw new Error(
        "Could not extract any new qualified profiles from search results. Try more specific criteria.",
      );
    }

    saveMiningSessionCheckpoint(sessionId, {
      sessionId,
      round: stats.rounds || 1,
      stage: "judge",
      promptQuery,
      targetLimit,
      contract,
      searchSpec,
      requestContext: checkpointRequestContext,
      queryRuns: stats.queryRuns,
      acceptedLeads: acceptedLeads.slice(0, checkpointCandidateCap),
      qualifiedLeads: qualifiedLeads.slice(0, checkpointCandidateCap),
      finalLeads: [],
      rejectionCounts: stats.rejectionReasons,
      failureCounts: brightDataStats.failureReasons,
      brightDataStats,
      existingCrmLeadsSkipped: stats.existingCrmLeadsSkipped,
      previousRoundSummary,
      roundHistory: roundHistory.slice(-10),
      evidenceByUrl: buildCheckpointEvidence(
        evidenceByUrl,
        acceptedLeads.slice(0, checkpointCandidateCap),
        checkpointCandidateCap,
      ),
      leadQueryRunMap: leadQueryRuns.toJSON(),
      debugLogsTail: debugLogs.slice(-25),
      signalStoreState: sessionState.signalStore?.toJSON(),
      recoveryAttempts: sessionState.recoveryAttempts,
      datasetSearchAfter: sessionState.datasetSearchAfter,
      seenCandidateKeys: Array.from(seenCandidateKeys).slice(-2000),
      parkedCandidates:
        sessionState.parkedCandidates?.slice(-MAX_PARKED_CANDIDATES) || [],
      parkedRecheckHistory: sessionState.parkedRecheckHistory || {},
      updatedAt: new Date().toISOString(),
    });

    // Checkpoint migration safety: If resuming an older session where qualifiedLeads was empty
    // but acceptedLeads exist, perform an initial micro-batch evaluation pass
    if (qualifiedLeads.length === 0 && acceptedLeads.length > 0) {
      const maxCandidateCeiling = collectionCapacity.candidateCeiling;
      const needsJudgeCandidates: FinalistCandidate[] = acceptedLeads.slice(0, maxCandidateCeiling).map((lead, idx) => {
        const evidence = findEvidenceForLead(lead, evidenceByUrl) || buildFallbackEvidence(lead, promptQuery, stats.rounds || 1);
        const dedupeKey = normalizeDedupeValue(lead.contactDetails?.linkedinUrl || lead.sourceUrl || "");
        const stableId = dedupeKey ? `c${dedupeKey}` : (lead.id ? `c_${lead.id}` : `c_mig_${idx}`);
        return finalistCandidateFromLead(stableId, lead, evidence?.evidenceBlock, contract);
      });
      const incrementalResult = await evaluateIncrementalJudgeBatches(sessionCtx, {
        candidates: needsJudgeCandidates,
        contract,
        stats,
        leadQueryRuns,
        round: stats.rounds || 1,
        targetCushion: targetLimit,
        currentQualifiedCount: 0,
      });
      for (const qCand of incrementalResult.qualifiedCandidates) {
        tryAddQualifiedLead(qCand);
      }
    }

    if (qualifiedLeads.length < targetLimit) {
      const shortfall = targetLimit - qualifiedLeads.length;
      logEvent(
        `Progressive Qualification complete: ${qualifiedLeads.length}/${targetLimit} leads verified. Honest shortfall: ${shortfall} lead(s) below target due to strict qualification standards.`,
      );
    }
    checkpointAcceptedLeads(qualifiedLeads, "post_finalist_judge");

    const qualifiedKeySet = new Set<string>();
    for (const q of qualifiedLeads) {
      if (q.id) qualifiedKeySet.add(q.id);
      const url = q.contactDetails?.linkedinUrl || q.sourceUrl || "";
      if (url) {
        qualifiedKeySet.add(url);
        const norm = normalizeLinkedInUrl(url);
        if (norm) qualifiedKeySet.add(norm);
        const uName = extractLinkedInUsername(url);
        if (uName) qualifiedKeySet.add(uName);
      }
      buildProfileDedupeKeys(q).forEach((k) => qualifiedKeySet.add(k));
    }

    const seenDisqualifiedKeys = new Set<string>();
    const disqualifiedCandidates: any[] = [];
    for (const lead of acceptedLeads) {
      const keys = [
        lead.id,
        lead.contactDetails?.linkedinUrl,
        lead.sourceUrl,
        ...buildProfileDedupeKeys(lead),
      ].filter(Boolean);
      const isQualified = keys.some((k) => qualifiedKeySet.has(k as string));
      if (!isQualified) {
        const primaryKey = (lead.id || lead.contactDetails?.linkedinUrl || lead.sourceUrl || keys[0]) as string;
        if (primaryKey && !seenDisqualifiedKeys.has(primaryKey)) {
          seenDisqualifiedKeys.add(primaryKey);
          disqualifiedCandidates.push(lead);
        }
      }
    }

    saveMiningSessionCheckpoint(sessionId, {
      sessionId,
      round: stats.rounds || 1,
      stage: "post_finalist_judge",
      promptQuery,
      targetLimit,
      contract,
      searchSpec,
      requestContext: checkpointRequestContext,
      queryRuns: stats.queryRuns,
      acceptedLeads: qualifiedLeads.slice(0, checkpointCandidateCap),
      qualifiedLeads: qualifiedLeads.slice(0, checkpointCandidateCap),
      disqualifiedCandidates: disqualifiedCandidates.slice(0, checkpointCandidateCap),
      finalLeads: [],
      rejectionCounts: stats.rejectionReasons,
      failureCounts: brightDataStats.failureReasons,
      brightDataStats,
      existingCrmLeadsSkipped: stats.existingCrmLeadsSkipped,
      previousRoundSummary,
      roundHistory: roundHistory.slice(-10),
      evidenceByUrl: buildCheckpointEvidence(
        evidenceByUrl,
        qualifiedLeads.slice(0, checkpointCandidateCap),
        checkpointCandidateCap,
      ),
      leadQueryRunMap: leadQueryRuns.toJSON(),
      debugLogsTail: debugLogs.slice(-25),
      signalStoreState: sessionState.signalStore?.toJSON(),
      recoveryAttempts: sessionState.recoveryAttempts,
      datasetSearchAfter: sessionState.datasetSearchAfter,
      seenCandidateKeys: Array.from(seenCandidateKeys).slice(-2000),
      parkedCandidates:
        sessionState.parkedCandidates?.slice(-MAX_PARKED_CANDIDATES) || [],
      parkedRecheckHistory: sessionState.parkedRecheckHistory || {},
      updatedAt: new Date().toISOString(),
    });

    if (acceptedLeads.length > 0 && qualifiedLeads.length > 0) {
      const observedPassRate = Number(
        (qualifiedLeads.length / acceptedLeads.length).toFixed(2),
      );
      previousRoundSummary.judgePassRateEstimate = Math.min(
        Math.max(observedPassRate, 0.3),
        1.0,
      );
    }

    const selectResult = await executeSelectStage(sessionCtx, {
      contract,
      searchSpec,
      ttlDays,
      stats,
      leadQueryRuns,
      trackableBrightDataSearch,
      companyIntentEnabled,
      companyIntentMaxPerSearch,
      companyIntentConcurrency: companyIntentConcurrency,
    });

    const { finalLeads } = selectResult;
    leadsFound = selectResult.leadsFound;

    const persistResult = await executePersistStage(sessionCtx, {
      finalLeads,
      leadsFound,
      rawResultsCount,
      generatedQueries,
      stats,
      savedSearchId: options.savedSearchId,
      persistedLeadIds,
      sessionLogs,
      safeInsertSearchLog,
    });

    if (isFlagEnabled.accountGraphShadow()) {
      try {
        const shadowSummary = await shadowEvaluateSession({
          brief: query,
          acceptedLeads: finalLeads,
          disqualifiedCandidates,
          sessionId,
          persistMatchScores: true,
          logEvent,
        });
        (stats as any).accountGraphShadow = shadowSummary;
      } catch (shadowErr: any) {
        logEvent(`[AccountGraph Shadow] non-fatal error: ${shadowErr?.message || shadowErr}`);
      }
    }

    // Feed Classic winners back into the Account Graph so every run compounds future SQL-first hits.
    if (persistResult.mappedLeads.length > 0) {
      try {
        const syncSummary = await syncClassicLeadsIntoAccountGraph({
          brief: query,
          leads: persistResult.mappedLeads,
          sessionId,
          logEvent,
        });
        (stats as any).accountGraphSync = syncSummary;
      } catch (syncErr: any) {
        logEvent(`[Hybrid] Classic-to-Graph sync non-fatal error: ${syncErr?.message || syncErr}`);
      }
    }

    if (hybridPrefixLeads.length === 0 && ((stats as any).accountGraphSync || (stats as any).accountGraphShadow)) {
      const updatedStats = {
        ...stats,
        persistedCount: persistResult.persistedCount,
        persistenceStatus: persistResult.persistenceStatus,
        createdCount: persistResult.result.persistence.createdCount,
        updatedCount: persistResult.result.persistence.updatedCount,
        duplicateCount: persistResult.result.persistence.duplicateCount,
        shortfall: persistResult.result.shortfall,
        shortfallReason: persistResult.result.shortfallReason,
      };
      const syncNowIso = new Date().toISOString();
      const traceSummary = persistResult.result.traceSummary;
      const derivedStatus: "success" | "partial_success" | "error" =
        persistResult.persistenceStatus === "failed"
          ? "error"
          : persistResult.persistenceStatus === "partial"
            ? "partial_success"
            : persistResult.mappedLeads.length >= originalTargetLimit
              ? "success"
              : "partial_success";
      safeInsertSearchLog({
        id: sessionId,
        timestamp: syncNowIso,
        prompt: query,
        generatedQueries,
        status: derivedStatus as any,
        errorMessage: derivedStatus === "success" ? "" : `persistence ${persistResult.persistenceStatus}`,
        rawResultsCount,
        leadsFound,
        detailedLogs: `${sessionLogs.join("\n")}\n\nSTATS_SUMMARY:\n${JSON.stringify(updatedStats, null, 2)}`,
        debugLogs: JSON.stringify(debugLogs),
        providerSummary: traceSummary?.providerSummary,
        costSummary: traceSummary?.costSummary,
        phaseTimeline: traceSummary?.phaseTimeline,
        schemaVersion: (traceSummary as any)?.schemaVersion || 1,
      });
      upsertMiningSession({
        id: sessionId,
        status: derivedStatus as any,
        completedAt: syncNowIso,
        errorMessage:
          derivedStatus === "success" || derivedStatus === "partial_success"
            ? null
            : `persistence ${persistResult.persistenceStatus}`,
        stats: updatedStats,
        traceSummary,
      });
      persistResult.result.stats = updatedStats;
    }

    if (hybridPrefixLeads.length > 0) {
      const combinedLeads = mergeHybridLeads(
        hybridPrefixLeads,
        persistResult.mappedLeads,
      );
      const mergedPersistence = {
        createdCount:
          hybridAfPersistence.createdCount +
          persistResult.result.persistence.createdCount,
        updatedCount:
          hybridAfPersistence.updatedCount +
          persistResult.result.persistence.updatedCount,
        duplicateCount:
          hybridAfPersistence.duplicateCount +
          persistResult.result.persistence.duplicateCount,
      };
      const shortfall = Math.max(0, originalTargetLimit - combinedLeads.length);
      const derivedStatus: "success" | "partial_success" =
        combinedLeads.length >= originalTargetLimit ? "success" : "partial_success";
      const stopReason =
        combinedLeads.length >= originalTargetLimit
          ? "target_reached"
          : stats.stopReason || "exhausted";
      const shortfallReason =
        shortfall > 0
          ? `Found ${combinedLeads.length}/${originalTargetLimit} verified matches via Hybrid (Account-First: ${hybridPrefixLeads.length}, Classic: ${persistResult.mappedLeads.length}).`
          : undefined;
      const mergedStats = {
        ...stats,
        requested: originalTargetLimit,
        returned: combinedLeads.length,
        persistedCount: combinedLeads.length,
        persistenceStatus: persistResult.persistenceStatus,
        createdCount: mergedPersistence.createdCount,
        updatedCount: mergedPersistence.updatedCount,
        duplicateCount: mergedPersistence.duplicateCount,
        fulfillmentStatus: shortfall === 0 ? "complete" : "partial",
        shortfall,
        shortfallReason,
        stopReason,
        engine: "hybrid",
        accountFirst: hybridAfStats,
        classicBackstopLeads: persistResult.mappedLeads.length,
      };
      persistedCount = combinedLeads.length;
      const mergedNowIso = new Date().toISOString();
      const traceSummary = persistResult.result.traceSummary;
      safeInsertSearchLog({
        id: sessionId,
        timestamp: mergedNowIso,
        prompt: query,
        generatedQueries,
        status: derivedStatus as any,
        errorMessage: "",
        rawResultsCount:
          rawResultsCount +
          Number(hybridAfStats?.accountsFromGraph || 0) +
          Number(hybridAfStats?.accountsDiscovered || 0),
        leadsFound: combinedLeads.length,
        detailedLogs: `${sessionLogs.join("\n")}\n\nSTATS_SUMMARY:\n${JSON.stringify(mergedStats, null, 2)}`,
        debugLogs: JSON.stringify(debugLogs),
        providerSummary: traceSummary?.providerSummary,
        costSummary: traceSummary?.costSummary,
        phaseTimeline: traceSummary?.phaseTimeline,
        schemaVersion: (traceSummary as any)?.schemaVersion || 1,
      });
      upsertMiningSession({
        id: sessionId,
        status: derivedStatus as any,
        completedAt: mergedNowIso,
        errorMessage: null,
        stats: mergedStats,
        traceSummary,
      });
      if (
        typeof options.savedSearchId === "string" &&
        readSavedSearchById(options.savedSearchId)
      ) {
        const afExclusions = extractExclusionKeysFromLeads(hybridPrefixLeads);
        if (afExclusions.length > 0) {
          updateSavedSearchExcludeList(options.savedSearchId, afExclusions);
        }
      }
      logEvent(
        `[Hybrid] Session ${sessionId} complete: ${combinedLeads.length}/${originalTargetLimit} total (Account-First=${hybridPrefixLeads.length}, Classic=${persistResult.mappedLeads.length}).`,
      );
      return {
        apiVersion: 1,
        leads: combinedLeads,
        persistence: mergedPersistence,
        persistenceStatus: persistResult.persistenceStatus,
        stats: mergedStats,
        traceSummary,
        sandboxMode: false,
        sessionId,
        total: combinedLeads.length,
        requestedLimit: originalTargetLimit,
        shortfall,
        shortfallReason,
        stopReason,
        cancelled: false,
      };
    }

    persistedCount = persistResult.persistedCount;
    return persistResult.result;
  } catch (error: any) {
    console.error("Error in /api/find-leads:", error);
    const cancelled =
      error?.name === "AbortError" ||
      String(error?.message || "").includes("cancelled");
    telemetry.finish(cancelled ? "cancelled" : "error", {
      ...stats,
      error: error.message || "Failed to locate leads.",
    });
    const traceSummary = telemetry.getSummary();
    // Report only what actually reached SQLite -- never inflate with unpersisted candidates.
    const effectiveLeadsFound = persistedCount;
    const persistenceStatus: "complete" | "partial" | "failed" =
      persistedCount > 0 ? "partial" : "failed";

    const detailedLogsText = `${sessionLogs.join("\n")}\n\nSTATS_SUMMARY:\n${JSON.stringify(stats, null, 2)}`;
    safeInsertSearchLog({
      id: sessionId,
      timestamp: new Date().toISOString(),
      prompt: promptQuery,
      generatedQueries,
      status: cancelled ? "cancelled" : "error",
      errorMessage: error.message || "Failed to locate leads.",
      rawResultsCount,
      leadsFound: effectiveLeadsFound,
      detailedLogs: detailedLogsText,
      debugLogs: JSON.stringify(debugLogs),
      providerSummary: traceSummary.providerSummary,
      costSummary: traceSummary.costSummary,
      phaseTimeline: traceSummary.phaseTimeline,
      schemaVersion: (traceSummary as any).schemaVersion || 1,
    });

    upsertMiningSession({
      id: sessionId,
      status: cancelled ? "cancelled" : "error",
      completedAt: new Date().toISOString(),
      errorMessage: error.message || "Failed to locate leads.",
      stats: { ...stats, persistedCount, persistenceStatus },
      traceSummary,
    });

    throw error;
  } finally {
    // Capture the final buffers before releasing them so the wrapper can keep them briefly
    // for SSE subscribers; deleting first dropped every log line emitted since the last poll.
    const finalLogs = activeSessions.get(sessionId);
    const finalLogTotal =
      activeSessionLogTotals?.get(sessionId) ?? finalLogs?.length ?? 0;
    const finalEvents = activeSessionEvents.get(sessionId);
    activeSessions.delete(sessionId);
    activeSessionLogTotals?.delete(sessionId);
    activeSessionEvents.delete(sessionId);
    cancelledSessions.delete(sessionId);
    activeSessionControllers.delete(sessionId);
    options.retainSessionBuffers?.({
      sessionId,
      logs: finalLogs,
      logTotal: finalLogTotal,
      events: finalEvents,
    });
    // Re-use healthy MCP subprocess connections across discovery runs for performance;
    // only close if the client encountered transport errors or entered a cooldown state.
    await closeBrightDataClient({
      onlyIfIdle: true,
      onlyIfUnhealthy: true,
      reason: "find-leads-complete",
    });
  }
}

export class SessionAlreadyActiveError extends Error {
  constructor(public readonly sessionId: string) {
    super(
      `A lead mining session with this sessionId is already active: ${sessionId}`,
    );
    this.name = "SessionAlreadyActiveError";
  }
}

/**
 * How long a finished session's live log/trace buffers stay readable. The SSE hub polls
 * every 250 ms and reads the terminal DB row on the transition, so a few seconds is
 * enough to flush the final logs; the bound keeps memory from growing across many runs.
 */
const SESSION_BUFFER_RETENTION_MS = (() => {
  const raw = Number(process.env.LEAD_SESSION_BUFFER_RETENTION_MS ?? 15_000);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
})();

type RetainedSessionBuffers = {
  token: string;
  logs: string[];
  logTotal: number;
  events: MiningTelemetryRecorder | null;
  timer: NodeJS.Timeout;
};

export class DiscoverySessionEngine {
  private activeSessions = new Map<string, string[]>();
  private activeSessionLogTotals = new Map<string, number>();
  private activeSessionControllers = new Map<string, AbortController>();
  private activeSessionEvents = new Map<string, MiningTelemetryRecorder>();
  private cancelledSessions = new Set<string>();
  private retainedSessionBuffers = new Map<string, RetainedSessionBuffers>();

  /**
   * Keep a completed run's buffers readable for a short grace period. A run token guards
   * against a timer from an old run deleting the buffers of a newer run that reuses the
   * same sessionId (tryClaim clears the retained entry, which also clears the timer).
   */
  private retainSessionBuffers(buffers: {
    sessionId: string;
    logs: string[] | undefined;
    logTotal: number;
    events: MiningTelemetryRecorder | undefined;
  }): void {
    const { sessionId } = buffers;
    this.clearRetainedSessionBuffers(sessionId);
    if (SESSION_BUFFER_RETENTION_MS <= 0) return;
    if (!buffers.logs && !buffers.events) return;
    const token = crypto.randomUUID
      ? crypto.randomUUID()
      : crypto.randomBytes(16).toString("hex");
    const timer = setTimeout(() => {
      const current = this.retainedSessionBuffers.get(sessionId);
      if (!current || current.token !== token) return;
      this.retainedSessionBuffers.delete(sessionId);
    }, SESSION_BUFFER_RETENTION_MS);
    // A finished run's debug buffer must not keep the process alive on its own.
    timer.unref?.();
    this.retainedSessionBuffers.set(sessionId, {
      token,
      logs: buffers.logs ? [...buffers.logs] : [],
      logTotal: buffers.logTotal,
      events: buffers.events || null,
      timer,
    });
  }

  private clearRetainedSessionBuffers(sessionId: string): void {
    const retained = this.retainedSessionBuffers.get(sessionId);
    if (!retained) return;
    clearTimeout(retained.timer);
    this.retainedSessionBuffers.delete(sessionId);
  }

  /**
   * Atomically claim a session slot. The has-check and the placeholder insert
   * happen synchronously with no await between them, so two concurrent
   * execute/resume calls can never both pass (fixes the TOCTOU race where the
   * route-level isActive() pre-check had already been bypassed).
   */
  private tryClaim(sessionId: string): boolean {
    if (this.activeSessions.has(sessionId)) return false;
    // A fresh claim supersedes any retained tail from the previous run of this id.
    this.clearRetainedSessionBuffers(sessionId);
    this.activeSessions.set(sessionId, []);
    this.activeSessionLogTotals.set(sessionId, 0);
    return true;
  }

  cancel(sessionId: string): boolean {
    if (!sessionId) return false;
    this.cancelledSessions.add(sessionId);
    const controller = this.activeSessionControllers.get(sessionId);
    if (controller) {
      controller.abort();
      return true;
    }
    return false;
  }

  isActive(sessionId: string): boolean {
    return this.activeSessions.has(sessionId);
  }

  /**
   * Number of sessions currently executing. Used by the API to cap concurrent runs: each
   * session drives paid Tavily / Bright Data / LLM work, and an unbounded number of them
   * can be started by simply POSTing distinct sessionIds.
   */
  getActiveCount(): number {
    return this.activeSessions.size;
  }

  getActiveSessionId(): string | null {
    const first = this.activeSessions.keys().next().value;
    return first || null;
  }

  getActiveSessionIds(): string[] {
    return Array.from(this.activeSessions.keys());
  }

  getLiveTrace(sessionId: string): MiningTraceEvent[] | null {
    return (
      this.activeSessionEvents.get(sessionId)?.getEvents() ??
      this.retainedSessionBuffers.get(sessionId)?.events?.getEvents() ??
      null
    );
  }

  getLiveTraceTotal(sessionId: string): number {
    const active = this.activeSessionEvents.get(sessionId);
    if (active) {
      return active.getTotalEventsRecorded() ?? (active.getEvents()?.length || 0);
    }
    const retained = this.retainedSessionBuffers.get(sessionId)?.events;
    if (retained) {
      return (
        retained.getTotalEventsRecorded() ?? (retained.getEvents()?.length || 0)
      );
    }
    return 0;
  }

  getLiveLogs(sessionId: string): string[] | null {
    return (
      this.activeSessions.get(sessionId) ??
      this.retainedSessionBuffers.get(sessionId)?.logs ??
      null
    );
  }

  getLiveLogTotal(sessionId: string): number {
    const activeTotal = this.activeSessionLogTotals.get(sessionId);
    if (activeTotal !== undefined) return activeTotal;
    const activeLogs = this.activeSessions.get(sessionId);
    if (activeLogs) return activeLogs.length;
    const retained = this.retainedSessionBuffers.get(sessionId);
    return retained ? retained.logTotal : 0;
  }

  addLog(sessionId: string, message: string): void {
    const logs = this.activeSessions.get(sessionId) || [];
    logs.push(message);
    // Same bound as the internal logEvent path (last 1,500 lines) so external callers
    // (e.g. the cancel route) cannot grow a session buffer without limit.
    if (logs.length > 1500) {
      logs.splice(0, logs.length - 1500);
    }
    this.activeSessionLogTotals.set(
      sessionId,
      (this.activeSessionLogTotals.get(sessionId) || 0) + 1,
    );
    this.activeSessions.set(sessionId, logs);
  }

  /** Retain logs for late SSE subscribers and free the active slot when external runners finish. */
  finalizeExternalSession(sessionId: string): void {
    const logs = this.activeSessions.get(sessionId);
    const logTotal = this.activeSessionLogTotals.get(sessionId) ?? (logs?.length || 0);
    const events = this.activeSessionEvents.get(sessionId);
    if (logs || events) {
      this.retainSessionBuffers({ sessionId, logs, logTotal, events });
    }
    this.activeSessions.delete(sessionId);
    this.activeSessionLogTotals.delete(sessionId);
    this.activeSessionEvents.delete(sessionId);
    this.cancelledSessions.delete(sessionId);
  }

  async execute(
    request: DiscoveryRequest,
    listener?: DiscoveryEventListener,
  ): Promise<DiscoveryResult> {
    const promptQuery = String(request.promptQuery || request.deltaBrief || "").trim();
    if (!promptQuery || promptQuery.length > 2000) {
      throw new Error(
        "query must be a non-empty string of 2,000 characters or fewer.",
      );
    }

    const sessionId =
      request.sessionId?.trim() ||
      (crypto.randomUUID
        ? crypto.randomUUID()
        : crypto.randomBytes(16).toString("hex"));
    if (!this.tryClaim(sessionId)) {
      throw new SessionAlreadyActiveError(sessionId);
    }

    try {
      const sessionAbortController = new AbortController();
      this.activeSessionControllers.set(sessionId, sessionAbortController);

      return await executeDiscoverySession({
        sessionId,
        promptQuery,
        requestedLimit: Math.min(
          Math.max(Number(request.requestedLimit) || 5, 1),
          200,
        ),
        startedAt: Date.now(),
        sessionAbortController,
        activeSessions: this.activeSessions,
        activeSessionLogTotals: this.activeSessionLogTotals,
        activeSessionControllers: this.activeSessionControllers,
        activeSessionEvents: this.activeSessionEvents,
        cancelledSessions: this.cancelledSessions,
        searchSpec: request.searchSpec,
        discoveryMode: request.discoveryMode,
        discoveryProviderMode: request.discoveryProviderMode,
        excludeList: Array.isArray(request.excludeList)
          ? request.excludeList
              .filter((item): item is string => typeof item === "string")
              .slice(0, 5000)
          : undefined,
        savedSearchId: request.savedSearchId,
        parentSessionId: request.parentSessionId,
        deltaBrief: request.deltaBrief,
        profileEnrichmentStage: request.profileEnrichmentStage,
        listener,
        retainSessionBuffers: (buffers) => this.retainSessionBuffers(buffers),
      });
    } catch (err) {
      this.activeSessions.delete(sessionId);
      this.activeSessionLogTotals.delete(sessionId);
      this.activeSessionControllers.delete(sessionId);
      this.activeSessionEvents.delete(sessionId);
      this.cancelledSessions.delete(sessionId);
      throw err;
    }
  }

  getResumableSessions() {
    return readResumableMiningSessions();
  }

  async resume(
    sessionId: string,
    listener?: DiscoveryEventListener,
  ): Promise<DiscoveryResult> {
    const trimmedId = (sessionId || "").trim();
    if (!trimmedId) {
      throw new Error("sessionId is required to resume a mining session.");
    }
    // Claim BEFORE the checkpoint read so a concurrent resume cannot slip
    // through the gap between the isActive check and controller registration.
    if (!this.tryClaim(trimmedId)) {
      throw new SessionAlreadyActiveError(trimmedId);
    }
    const checkpoint = readMiningSessionCheckpoint(trimmedId);
    if (!checkpoint) {
      this.activeSessions.delete(trimmedId);
      this.activeSessionLogTotals.delete(trimmedId);
      throw new Error(
        `No resumable checkpoint found for session: ${trimmedId}`,
      );
    }

    const sessionAbortController = new AbortController();
    this.activeSessionControllers.set(trimmedId, sessionAbortController);

    // Replay the original request's context. Without it a resumed run loses its exclusions
    // and never records itself against the saved search it belongs to.
    const replay = resumeOptionsFromCheckpoint(checkpoint);
    const savedSearchExclusions = replay.savedSearchId
      ? getSavedSearchExcludeList(replay.savedSearchId)
      : [];
    const excludeList =
      replay.excludeList || savedSearchExclusions.length > 0
        ? Array.from(new Set([...(replay.excludeList || []), ...savedSearchExclusions])).slice(0, 5000)
        : undefined;

    try {
      return await executeDiscoverySession({
        sessionId: trimmedId,
        promptQuery: checkpoint.promptQuery,
        requestedLimit: checkpoint.targetLimit,
        startedAt: Date.now(),
        sessionAbortController,
        activeSessions: this.activeSessions,
        activeSessionLogTotals: this.activeSessionLogTotals,
        activeSessionControllers: this.activeSessionControllers,
        activeSessionEvents: this.activeSessionEvents,
        cancelledSessions: this.cancelledSessions,
        searchSpec: checkpoint.searchSpec,
        initialCheckpoint: checkpoint,
        discoveryMode: replay.discoveryMode as DiscoveryMode | undefined,
        discoveryProviderMode: replay.discoveryProviderMode,
        savedSearchId: replay.savedSearchId,
        parentSessionId: replay.parentSessionId,
        deltaBrief: replay.deltaBrief,
        excludeList,
        listener,
        retainSessionBuffers: (buffers) => this.retainSessionBuffers(buffers),
      });
    } catch (err) {
      // executeDiscoverySession only cleans up once it is inside its own try block; an early
      // throw (corrupt checkpoint, DB error) would otherwise leave this session claimed
      // forever, blocking delete and any further resume until the process restarts.
      this.activeSessions.delete(trimmedId);
      this.activeSessionLogTotals.delete(trimmedId);
      this.activeSessionControllers.delete(trimmedId);
      this.activeSessionEvents.delete(trimmedId);
      this.cancelledSessions.delete(trimmedId);
      throw err;
    }
  }
}

export const discoveryEngine = new DiscoverySessionEngine();
