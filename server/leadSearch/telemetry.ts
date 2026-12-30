import {
  type LLMProviderAttempt,
  type LLMUsage,
  getPrimaryLLMModel,
  getPrimaryLLMProvider,
} from "../services/llm.js";
import { estimateTokenCount } from "./llmBudget.js";
import type { RequirementClass, ProspectContract } from "./prospectContract.js";

import type {
  MiningProvider,
  MiningPhase,
  MiningEventStatus,
} from "../../src/types.js";

export type { MiningProvider, MiningPhase, MiningEventStatus };

export function summarizeLLM(
  purpose: string,
  promptText: string,
  output: unknown,
  _latencyMs: number,
  parseRetries = 0,
  providerAttempts: LLMProviderAttempt[] = [],
  usage?: LLMUsage,
  promptVersion?: string,
) {
  const route = getLLMRouteLabel();
  const successfulAttempt = providerAttempts.find(
    (attempt) => attempt.status === "success",
  );
  const inputTokens = usage
    ? usage.inputTokens
    : estimateTokenCount(promptText);
  const outputTokens = usage
    ? usage.outputTokens
    : estimateTokenCount(
        typeof output === "string" ? output : JSON.stringify(output || ""),
      );
  const resolvedModel =
    usage?.model ||
    successfulAttempt?.actualModel ||
    successfulAttempt?.model ||
    route.model;
  const resolvedProvider = usage?.provider || successfulAttempt?.provider || route.provider;
  return {
    purpose,
    model: resolvedModel,
    route: usage?.provider || successfulAttempt?.provider || route.route,
    fallbackUsed:
      providerAttempts.length > 1 &&
      providerAttempts.slice(1).some(
        (attempt) => attempt.status === "success" || attempt.status === "error",
      ),
    providerAttempts,
    inputTokens,
    outputTokens,
    totalTokens: usage?.totalTokens ?? (inputTokens + outputTokens),
    reasoningTokens: usage?.reasoningTokens,
    cachedTokens: usage?.cachedTokens,
    estimatedCostUsd: estimateLLMCostUsd(inputTokens, outputTokens, resolvedProvider, resolvedModel),
    parseRetries,
    promptVersion,
  };
}

/**
 * Phase 1: Emit classification distribution for a contract.
 * Used to understand requirement class composition in production.
 */
export function summarizeContractClassification(contract: ProspectContract) {
  const classCounts = new Map<RequirementClass, number>();
  for (const req of contract.requirements) {
    const cls = req.requirementClass || 'ranking_signal';
    classCounts.set(cls, (classCounts.get(cls) || 0) + 1);
  }
  const distribution = Object.fromEntries(classCounts);
  return {
    contractId: contract.version,
    policyVersion: contract.policyVersion,
    requirementCount: contract.requirements.length,
    classDistribution: distribution,
    identityHardCount: contract.requirements.filter(r => r.requirementClass === 'identity_hard').length,
    contextHardCount: contract.requirements.filter(r => r.requirementClass === 'context_hard').length,
    systemInvariantCount: contract.requirements.filter(r => r.requirementClass === 'system_invariant').length,
    evidenceRequiredCount: contract.requirements.filter(r => r.requirementClass === 'evidence_required').length,
    rankingSignalCount: contract.requirements.filter(r => r.requirementClass === 'ranking_signal').length
  };
}

export type MiningTraceEvent = {
  id: string;
  seq?: number;
  timestamp: string;
  phase: MiningPhase;
  operation: string;
  status: MiningEventStatus;
  provider?: MiningProvider;
  model?: string;
  promptVersion?: string;
  round?: number;
  query?: string;
  chunk?: {
    index: number;
    total: number;
    inputChars?: number;
  };
  latencyMs?: number;
  counts?: Record<string, number>;
  llm?: {
    purpose?: string;
    model?: string;
    route?: string;
    promptVersion?: string;
    fallbackUsed?: boolean;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
    cachedTokens?: number;
    estimatedCostUsd?: number;
    finishReason?: string;
    parseRetries?: number;
    providerAttempts?: Array<{
      providerId: string;
      provider: string;
      model: string;
      status: "success" | "error" | "skipped";
      statusCode?: number;
      latencyMs: number;
      queueWaitMs?: number;
      error?: string;
    }>;
  };
  tavily?: {
    searchDepth?: string;
    maxResults?: number;
    includeDomains?: string[];
  };
  brightData?: {
    transport?: string;
    target?: string;
    targetCount?: number;
    circuitOpen?: boolean;
    cooldownMsRemaining?: number;
    disabledReason?: string | null;
  };
  email?: {
    status?: string;
    cacheHit?: boolean;
    evidenceCount?: number;
    sourceTypes?: string[];
  };
  error?: {
    message: string;
    code?: string;
  };
  metadata?: Record<string, any>;
};

export type ProviderSummary = Record<
  string,
  {
    calls: number;
    successes: number;
    failures: number;
    skipped: number;
    latencyMs: number;
    avgLatencyMs: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    fallbackUses: number;
    models?: Record<string, number>;
  }
>;

export type CostSummary = {
  /** Total estimated USD: searchCostUsd + llmEstimatedUsd. When OmniRoute local models report $0, this is search-only USD (see costBasis). */
  estimatedUsd: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  /** estimatedUsd / returned leads. Search-only USD when costBasis === "search_only". */
  costPerAcceptedLead?: number;
  tokensPerAcceptedLead?: number;
  searchCredits?: {
    tavilySearch?: number;
    tavilyExtract?: number;
    brightDataSerp?: number;
    brightDataScrape?: number;
    totalCredits?: number;
  };
  searchCostUsd?: number;
  /** Estimated LLM token USD (0 for OmniRoute local models with no USD billing). */
  llmEstimatedUsd?: number;
  /** Distinguishes search-only USD totals (when llmEstimatedUsd === 0) from combined LLM+search totals. */
  costBasis?: "search_only" | "llm_and_search";
};

export type TargetEffortStats = {
  mode: "exhaustive_bounded";
  requested: number;
  selectableQualified: number;
  shortfall: number;
  waves: number;
  queryExecutions: number;
  maxQueryExecutions: number;
  acceptedCandidates: number;
  candidateCeiling: number;
  emptyWaves: number;
  estimatedQualificationYield: number;
  terminationReason: string;
};

export type FinalistJudgeStats = {
  autoQualified: number;
  reviewed: number;
  qualified: number;
  hardFailed: number;
  unknown: number;
  unjudged: number;
  batchesRun: number;
  batchesSkipped: number;
  retries: number;
  rescued: number;
};

export type PhaseTimelineItem = {
  phase: MiningPhase;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  status: MiningEventStatus;
  events: number;
};

export type MiningTraceSummary = {
  sessionId: string;
  query: string;
  requested: number;
  status: "running" | "success" | "error" | "cancelled";
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  stopReason?: string;
  returned?: number;
  eventCount: number;
  providerSummary: ProviderSummary;
  costSummary: CostSummary;
  phaseTimeline: PhaseTimelineItem[];
  targetEffort?: TargetEffortStats;
  finalistJudge?: FinalistJudgeStats;
  existingCrmLeadsSkipped?: number;
};

export type MiningSessionTrace = MiningTraceSummary & {
  schemaVersion: number;
  finalStats?: Record<string, any>;
  events: MiningTraceEvent[];
};

const SCHEMA_VERSION = 1;
const PROVIDER_KEYS: MiningProvider[] = [
  "llm",
  "tavily",
  "brightdata",
  "sqlite",
  "system",
];

const nowIso = () => new Date().toISOString();

export function clampSearchLogRetentionLimit(
  raw = process.env.SEARCH_LOG_RETENTION_LIMIT,
): number {
  const parsed = Number(raw || 50);
  if (!Number.isFinite(parsed)) return 50;
  return Math.min(Math.max(Math.round(parsed), 10), 500);
}

export function sanitizeTelemetryString(
  value: unknown,
  maxLength = 300,
): string {
  const text = String(value || "").replace(
    /Bearer\s+[A-Za-z0-9._-]+/gi,
    "Bearer [REDACTED]",
  );
  return text.length > maxLength
    ? `${text.slice(0, maxLength)}... [truncated]`
    : text;
}

export const DEFAULT_PROVIDER_COST_PER_1M: Record<string, { input: number; output: number }> = {
  omniroute: { input: 0.0, output: 0.0 }, // local OmniRoute -- no USD billing
  byesu: { input: 1.5, output: 6.0 }, // gpt-6.1-sol
  openai: { input: 2.5, output: 10.0 }, // gpt-4o
  gemini: { input: 0.15, output: 0.6 }, // gemini-2.5-flash
  groq: { input: 0.59, output: 0.79 },
  openrouter: { input: 0.3, output: 0.9 }, // OpenRouter public pricing (devstral-2512 reference)
  default: { input: 1.5, output: 6.0 },
};

export const DEFAULT_MODEL_COST_PER_1M: Record<string, { input: number; output: number }> = {
  // Active primary + failsafe models
  "gemini-4-helium":         { input: 0.0, output: 0.0 }, // OmniRoute local (backend-reported model_name) -- no USD billing
  "gemini-helium-medium":    { input: 0.0, output: 0.0 }, // OmniRoute local -- no USD billing
  "gemini-helium-high":      { input: 0.0, output: 0.0 }, // OmniRoute local -- no USD billing
  "gemini-helium-low":       { input: 0.0, output: 0.0 }, // OmniRoute local -- no USD billing
  "devstral-2512":           { input: 0.3, output: 0.9 }, // OpenRouter public pricing
  "qwen/qwen3.8-27b":        { input: 0.29, output: 0.59 }, // Groq public pricing
  "meta-llama/llama-3.3-70b-instruct:free": { input: 0.0, output: 0.0 }, // OpenRouter free tier -- no USD billing
  // Legacy entries kept for historical session replay
  "gemini-4-hydrogen-sonar": { input: 0.0, output: 0.0 }, // Removed OmniRoute model -- no USD billing
  "gemini-3.8-flash-high":   { input: 0.0, output: 0.0 }, // Deprecated OmniRoute local -- no USD billing
  "gemini-2.5-flash": { input: 0.15, output: 0.6 },
  "gemini-2.0-flash": { input: 0.1, output: 0.4 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "gpt-6.1-sol": { input: 1.5, output: 6.0 },
  "llama-3.3-70b-versatile": { input: 0.59, output: 0.79 },
  "groq/llama-3.3-70b-versatile": { input: 0.59, output: 0.79 },
};

export function estimateLLMCostUsd(
  inputTokens = 0,
  outputTokens = 0,
  provider?: string,
  model?: string,
): number {
  const modelKey = (model || "").trim().toLowerCase();
  const providerKey = (provider || "").trim().toLowerCase();
  const prefixRate = /^gemini-(?:4-)?helium\b/.test(modelKey)
    ? { input: 0.0, output: 0.0 }
    : undefined;
  const defaultRate =
    DEFAULT_MODEL_COST_PER_1M[modelKey] ||
    prefixRate ||
    DEFAULT_PROVIDER_COST_PER_1M[providerKey] ||
    DEFAULT_PROVIDER_COST_PER_1M.default;

  const envInput = process.env.LLM_OBSERVABILITY_INPUT_COST_PER_1M;
  const envOutput = process.env.LLM_OBSERVABILITY_OUTPUT_COST_PER_1M;

  const inputPerMillion =
    envInput !== undefined && envInput !== "" ? Number(envInput) : defaultRate.input;
  const outputPerMillion =
    envOutput !== undefined && envOutput !== "" ? Number(envOutput) : defaultRate.output;

  if (!Number.isFinite(inputPerMillion) || !Number.isFinite(outputPerMillion))
    return 0;
  return Number(
    (
      (inputTokens / 1_000_000) * inputPerMillion +
      (outputTokens / 1_000_000) * outputPerMillion
    ).toFixed(6),
  );
}

export function getLLMRouteLabel() {
  const mode = "direct";
  const model = getPrimaryLLMModel();
  const provider = getPrimaryLLMProvider();
  return { mode, model, provider, route: `${mode}:${model}` };
}

function blankProviderSummary(): ProviderSummary {
  const summary: ProviderSummary = {};
  for (const provider of PROVIDER_KEYS) {
    summary[provider] = {
      calls: 0,
      successes: 0,
      failures: 0,
      skipped: 0,
      latencyMs: 0,
      avgLatencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      fallbackUses: 0,
      models: {},
    };
  }
  return summary;
}

function accumulateProviderEvent(
  summary: ProviderSummary,
  event: MiningTraceEvent,
) {
  if (!event.provider) return;
  const item =
    summary[event.provider] ||
    (summary[event.provider] = blankProviderSummary()[event.provider]);
  if (event.status === "started" || event.status === "info") return;
  item.calls++;
  if (event.status === "success") item.successes++;
  else if (event.status === "error") item.failures++;
  else if (event.status === "skipped") item.skipped++;
  item.latencyMs += Number(event.latencyMs || 0);
  item.inputTokens += Number(event.llm?.inputTokens || 0);
  item.outputTokens += Number(event.llm?.outputTokens || 0);
  const explicitTotal = Number(event.llm?.totalTokens);
  const inferredTotal =
    Number(event.llm?.inputTokens || 0) +
    Number(event.llm?.outputTokens || 0);
  item.totalTokens +=
    Number.isFinite(explicitTotal) && explicitTotal > 0
      ? explicitTotal
      : inferredTotal;
  item.estimatedCostUsd = Number(
    (
      item.estimatedCostUsd + Number(event.llm?.estimatedCostUsd || 0)
    ).toFixed(6),
  );
  if (event.llm?.fallbackUsed) item.fallbackUses++;
  item.avgLatencyMs =
    item.calls > 0 ? Math.round(item.latencyMs / item.calls) : 0;

  const modelName = event.model || event.llm?.model;
  if (modelName) {
    if (!item.models) item.models = {};
    item.models[modelName] = (item.models[modelName] || 0) + 1;
  }
}

function accumulatePhaseEvent(
  byPhase: Map<
    MiningPhase,
    PhaseTimelineItem & { firstMs?: number; lastMs?: number }
  >,
  event: MiningTraceEvent,
) {
  const atMs = Date.parse(event.timestamp);
  const existing = byPhase.get(event.phase) || {
    phase: event.phase,
    status: "info" as MiningEventStatus,
    events: 0,
  };
  existing.events++;
  if (Number.isFinite(atMs)) {
    existing.firstMs =
      existing.firstMs === undefined
        ? atMs
        : Math.min(existing.firstMs, atMs);
    existing.lastMs =
      existing.lastMs === undefined ? atMs : Math.max(existing.lastMs, atMs);
    existing.startedAt = new Date(existing.firstMs).toISOString();
    existing.endedAt = new Date(existing.lastMs).toISOString();
    existing.durationMs = Math.max(0, existing.lastMs - existing.firstMs);
  }
  if (event.status === "error") existing.status = "error";
  else if (existing.status !== "error" && event.status === "success")
    existing.status = "success";
  else if (existing.status === "info") existing.status = event.status;
  byPhase.set(event.phase, existing);
}

export type CriticalPathStage =
  | "plan"
  | "search"
  | "extract"
  | "enrich"
  | "judge"
  | "other";

/** LLM work attributed to one pipeline stage of one round. Sums run across parallel calls. */
export type StageLatency = { calls: number; llmMs: number; queueMs: number };

const CRITICAL_PATH_ORDER: CriticalPathStage[] = [
  "plan",
  "search",
  "extract",
  "enrich",
  "judge",
  "other",
];
const CRITICAL_PATH_LABELS: Record<CriticalPathStage, string> = {
  plan: "Plan",
  search: "Search",
  extract: "Extract",
  enrich: "Enrich",
  judge: "Judge",
  other: "Other",
};

export function classifyCriticalPathStage(
  event: Pick<MiningTraceEvent, "phase" | "operation">,
): CriticalPathStage {
  if (/judge/i.test(event.operation)) return "judge";
  switch (event.phase) {
    case "strategy":
      return "plan";
    case "search":
      return "search";
    case "extraction":
      return "extract";
    case "enrichment":
      return "enrich";
    case "candidate_processing":
      return "judge";
    default:
      return "other";
  }
}

const formatSeconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;

/**
 * One log line per round: wall-clock per stage, plus the LLM time and queue wait behind it.
 * The LLM and queue figures are sums across parallel calls, so they can exceed the wall-clock.
 */
export function formatCriticalPathLine(
  round: number,
  stageWallMs: Record<string, number>,
  latency: Record<string, StageLatency>,
): string {
  const known = new Set<string>(CRITICAL_PATH_ORDER);
  const stages = [
    ...CRITICAL_PATH_ORDER,
    ...Object.keys({ ...stageWallMs, ...latency }).filter((name) => !known.has(name)),
  ];
  const parts: string[] = [];
  let totalMs = 0;
  for (const stage of stages) {
    const wallMs = Number(stageWallMs[stage]) || 0;
    const detail = latency[stage];
    totalMs += wallMs;
    if (wallMs <= 0 && !(detail && detail.calls > 0)) continue;
    const label = CRITICAL_PATH_LABELS[stage as CriticalPathStage] ?? stage;
    const llm = detail && detail.calls > 0
      ? ` (${detail.calls} call${detail.calls === 1 ? "" : "s"}, LLM sum ${formatSeconds(detail.llmMs)}, Queue sum ${formatSeconds(detail.queueMs)})`
      : "";
    parts.push(`${label}: ${formatSeconds(wallMs)}${llm}`);
  }
  parts.push(`Total: ${formatSeconds(totalMs)}`);
  return `[Round ${round} Critical Path] ${parts.join(" | ")}`;
}

export class MiningTelemetryRecorder {
  private events: MiningTraceEvent[] = [];
  private sequence = 0;
  private endedAt?: string;
  private status: "running" | "success" | "error" | "cancelled" = "running";
  private finalStats?: Record<string, any>;
  private maxEvents: number;
  private eventsTrimmed = 0;
  private cumulativeProviderSummary: ProviderSummary = blankProviderSummary();
  private phaseTimelineAccumulator = new Map<
    MiningPhase,
    PhaseTimelineItem & { firstMs?: number; lastMs?: number }
  >();

  constructor(
    private readonly sessionId: string,
    private readonly query: string,
    private readonly requested: number,
    private readonly startedAt = nowIso(),
  ) {
    const configured = Number(process.env.LEAD_TELEMETRY_MAX_EVENTS || 2000);
    this.maxEvents =
      Number.isFinite(configured) && configured > 0
        ? Math.min(Math.max(Math.floor(configured), 500), 20_000)
        : 2000;
  }

  record(
    event: Omit<MiningTraceEvent, "id" | "timestamp" | "error"> & {
      timestamp?: string;
      error?: string | { message?: string; code?: string } | null;
    },
  ) {
    const promptVer =
      event.promptVersion ||
      event.llm?.promptVersion ||
      (event.metadata?.promptVersion as string | undefined);
    const traceEvent: MiningTraceEvent = {
      ...event,
      promptVersion: promptVer,
      id: `${this.sessionId}-${++this.sequence}`,
      seq: this.sequence,
      timestamp: event.timestamp || nowIso(),
      error:
        typeof event.error === "string"
          ? { message: sanitizeTelemetryString(event.error) }
          : event.error && typeof event.error === "object"
            ? {
                ...event.error,
                message: sanitizeTelemetryString(
                  typeof event.error.message === "string"
                    ? event.error.message
                    : String(event.error.message || ""),
                ),
              }
            : undefined,
      metadata: event.metadata ? sanitizeMetadata(event.metadata) : undefined,
    };

    accumulateProviderEvent(this.cumulativeProviderSummary, traceEvent);
    accumulatePhaseEvent(this.phaseTimelineAccumulator, traceEvent);
    this.accumulateRoundLatency(traceEvent);

    this.events.push(traceEvent);
    // Ring behavior: keep memory bounded for long sessions. Oldest events are
    // dropped; summaries still reflect totals via eventCount accounting below.
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
      this.eventsTrimmed++;
    }

    if (
      llmStageLogger &&
      (traceEvent.provider === "llm" || traceEvent.llm) &&
      traceEvent.status !== "started"
    ) {
      try {
        const attempts = traceEvent.llm?.providerAttempts;
        const queueWaitMs = Array.isArray(attempts)
          ? attempts.reduce((sum, a) => sum + (Number(a?.queueWaitMs) || 0), 0)
          : 0;
        const costUsd = Number(traceEvent.llm?.estimatedCostUsd || 0);
        const reasoningTokens = Array.isArray(attempts)
          ? attempts.reduce((sum, a) => sum + (Number((a as any)?.tokens?.reasoning) || 0), 0)
          : 0;
        const cachedTokens = Array.isArray(attempts)
          ? attempts.reduce((sum, a) => sum + (Number((a as any)?.tokens?.cached) || 0), 0)
          : 0;
        llmStageLogger({
          searchLogId: this.sessionId,
          stage: traceEvent.phase || traceEvent.operation || "unknown",
          round: traceEvent.round ?? 1,
          status: traceEvent.status,
          inputTokens: traceEvent.llm?.inputTokens ?? 0,
          outputTokens: traceEvent.llm?.outputTokens ?? 0,
          latencyMs: traceEvent.latencyMs ?? 0,
          queueWaitMs,
          costUsd,
          reasoningTokens,
          cachedTokens,
          modelName: traceEvent.model || traceEvent.llm?.model || undefined,
          provider: traceEvent.llm?.route || "llm",
          promptVersion: traceEvent.promptVersion || traceEvent.llm?.promptVersion,
          createdAt: traceEvent.timestamp,
        });
      } catch (err) {
        // ignore logger errors so search pipeline never fails from logging
      }
    }

    return traceEvent;
  }

  // Kept outside the bounded event ring so per-round totals stay exact in long sessions.
  private roundLatency = new Map<number, Map<CriticalPathStage, StageLatency>>();

  private accumulateRoundLatency(event: MiningTraceEvent) {
    if (event.round === undefined || event.status === "started") return;
    const attempts = event.llm?.providerAttempts;
    if (!Array.isArray(attempts) || attempts.length === 0) return;
    const stage = classifyCriticalPathStage(event);
    const byStage =
      this.roundLatency.get(event.round) ||
      new Map<CriticalPathStage, StageLatency>();
    const entry = byStage.get(stage) || { calls: 0, llmMs: 0, queueMs: 0 };
    entry.calls++;
    for (const attempt of attempts) {
      entry.llmMs += Number(attempt.latencyMs) || 0;
      entry.queueMs += Number(attempt.queueWaitMs) || 0;
    }
    byStage.set(stage, entry);
    this.roundLatency.set(event.round, byStage);
  }

  getRoundLatency(round: number): Record<string, StageLatency> {
    const result: Record<string, StageLatency> = {};
    for (const [stage, entry] of this.roundLatency.get(round) ?? []) {
      result[stage] = { ...entry };
    }
    return result;
  }

  formatRoundCriticalPath(round: number, stageWallMs: Record<string, number>) {
    return formatCriticalPathLine(round, stageWallMs, this.getRoundLatency(round));
  }

  finish(
    status: "success" | "error" | "cancelled",
    finalStats?: Record<string, any>,
  ) {
    this.status = status;
    this.endedAt = nowIso();
    this.finalStats = finalStats;
    this.record({
      phase: "session",
      operation: "complete",
      // A cancellation is a user action, not a failure: keep it out of the error counters.
      status: status === "cancelled" ? "info" : status,
      provider: "system",
      counts: {
        returned: Number(finalStats?.returned || 0),
        requested: this.requested,
      },
      metadata: {
        stopReason: finalStats?.stopReason,
      },
    });
  }

  /**
   * Live event buffer. Returns the internal array reference (do not mutate).
   * Bounded by LEAD_TELEMETRY_MAX_EVENTS (default 2000) - oldest events are
   * dropped once the cap is exceeded.
   */
  getEvents() {
    return this.events;
  }

  getTrimmedEventCount() {
    return this.eventsTrimmed;
  }

  getTotalEventsRecorded(): number {
    return this.sequence;
  }

  getSummary(): MiningTraceSummary {
    const providerSummary = JSON.parse(
      JSON.stringify(this.cumulativeProviderSummary),
    );
    const llm = providerSummary.llm || blankProviderSummary().llm;
    const returned = Number(this.finalStats?.returned || 0);
    const tavily = providerSummary.tavily || blankProviderSummary().tavily;
    const brightdata = providerSummary.brightdata || blankProviderSummary().brightdata;
    const tavilyCalls = Number(tavily.calls || 0);
    const brightdataCalls = Number(brightdata.calls || 0);
    const searchCredits = {
      tavilySearch: tavilyCalls,
      tavilyExtract: 0,
      brightDataSerp: brightdataCalls,
      brightDataScrape: 0,
      totalCredits: tavilyCalls + brightdataCalls,
    };
    const searchCostUsd = Number(((tavilyCalls * 0.008) + (brightdataCalls * 0.0015)).toFixed(6));
    const llmEstimatedUsd = Number((llm.estimatedCostUsd || 0).toFixed(6));
    const totalEstimatedUsd = Number((llmEstimatedUsd + searchCostUsd).toFixed(6));
    const costBasis: "search_only" | "llm_and_search" =
      llmEstimatedUsd > 0 ? "llm_and_search" : "search_only";

    const costSummary: CostSummary = {
      // OmniRoute local models report $0 billing; check costBasis before reading estimatedUsd as all-in cost.
      estimatedUsd: totalEstimatedUsd,
      inputTokens: llm.inputTokens,
      outputTokens: llm.outputTokens,
      totalTokens: llm.totalTokens,
      costPerAcceptedLead:
        returned > 0
          ? Number((totalEstimatedUsd / returned).toFixed(6))
          : undefined,
      tokensPerAcceptedLead:
        returned > 0 ? Math.round(llm.totalTokens / returned) : undefined,
      searchCredits,
      searchCostUsd,
      llmEstimatedUsd,
      costBasis,
    };
    const endedAt = this.endedAt;
    const startMs = Date.parse(this.startedAt);
    const endMs = endedAt ? Date.parse(endedAt) : undefined;
    const phaseTimeline = Array.from(
      this.phaseTimelineAccumulator.values(),
    ).map(({ firstMs, lastMs, ...item }) => item);
    return {
      sessionId: this.sessionId,
      query: this.query,
      requested: this.requested,
      status: this.status,
      startedAt: this.startedAt,
      endedAt,
      durationMs:
        endMs && Number.isFinite(startMs)
          ? Math.max(0, endMs - startMs)
          : undefined,
      stopReason: this.finalStats?.stopReason,
      returned,
      existingCrmLeadsSkipped: this.finalStats?.existingCrmLeadsSkipped,
      eventCount: this.sequence,
      providerSummary,
      costSummary,
      phaseTimeline,
    };
  }

  getTrace(): MiningSessionTrace {
    return {
      ...this.getSummary(),
      schemaVersion: SCHEMA_VERSION,
      finalStats: this.finalStats,
      events: this.getEvents(),
    };
  }
}

function sanitizeMetadata(metadata: Record<string, any>) {
  const sanitized: Record<string, any> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (key === "promptVersion") {
      sanitized[key] = sanitizeTelemetryString(value, 50);
      continue;
    }
    if (/prompt|raw|evidence|api[_-]?key|token|secret/i.test(key)) {
      if (typeof value === "string") {
        sanitized[`${key}Length`] = value.length;
      } else {
        sanitized[key] = "[redacted]";
      }
      continue;
    }
    if (typeof value === "string")
      sanitized[key] = sanitizeTelemetryString(value, 500);
    else sanitized[key] = value;
  }
  return sanitized;
}

export type LlmStageLogEntry = {
  searchLogId?: string;
  stage: string;
  round?: number;
  status: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  /** Sum of provider-slot wait across this call's attempts (0 when a slot was free). */
  queueWaitMs?: number;
  costUsd?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  modelName?: string;
  provider?: string;
  promptVersion?: string;
  createdAt?: string;
};

let llmStageLogger: ((entry: LlmStageLogEntry) => void) | null = null;

export function setLlmStageLogger(
  logger: ((entry: LlmStageLogEntry) => void) | null,
) {
  llmStageLogger = logger;
}
