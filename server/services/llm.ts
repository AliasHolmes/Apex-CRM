import crypto from "crypto";
import {
  ApiKeyPool,
  KeyRotationError,
  executeWithKeyRotation,
  parseApiKeys,
} from "./keyRotator.js";
import { sendDirectLangfuseTrace } from "./langfuse.js";
import { getLlmCacheEntry, upsertLlmCacheEntry } from "../db.js";
import { abortableSleep } from "./sleepUtils.js";

export const Type = {
  STRING: "STRING",
  NUMBER: "NUMBER",
  INTEGER: "INTEGER",
  BOOLEAN: "BOOLEAN",
  ARRAY: "ARRAY",
  OBJECT: "OBJECT",
};

// -----------------------------------------------------------------------------
// OpenAI-compatible REST API helpers with direct provider fallback chain.
// -----------------------------------------------------------------------------

export type AgentToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, any>;
  };
};

export type AgentToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: AgentToolCall[];
  tool_call_id?: string;
  name?: string;
};

export type ChatCompletionCoreResult = {
  content: string;
  toolCalls?: AgentToolCall[];
  finishReason?: string;
  usage?: LLMUsage;
  actualModel: string;
};

type LLMProvider = {
  id: "primary" | "byesu" | "openrouter" | "groq";
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  headers?: Record<string, string>;
};

export type LLMProviderSummary = Omit<LLMProvider, "apiKey" | "headers"> & {
  configured: boolean;
};

export type LLMProviderAttempt = {
  providerId: LLMProvider["id"];
  provider: string;
  model: string;
  actualModel?: string;
  tokens?: {
    input: number;
    output: number;
    total: number;
    reasoning?: number;
    cached?: number;
  };
  status: "success" | "error" | "skipped";
  statusCode?: number;
  latencyMs: number;
  queueWaitMs?: number;
  error?: string;
};

export type LLMUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  provider: string;
  model: string;
};

export type LLMSessionCircuitBreaker = {
  failureThreshold: number;
  failureCounts: Partial<Record<LLMProvider["id"], number>>;
  disabledProviderIds: Set<LLMProvider["id"]>;
  /**
   * Providers this breaker disabled because process-wide health marked them OUT. These
   * entries are released when health reaches half-open, so a tripped provider is re-tested
   * within the same session. Manually disabled providers are never released automatically.
   */
  healthDisabledProviderIds?: Set<LLMProvider["id"]>;
};

export type LLMRoutingTier = "fast" | "reasoning" | "balanced";

export type LLMExecutionOptions = {
  onProviderAttempt?: (attempt: LLMProviderAttempt) => void;
  onUsage?: (usage: LLMUsage) => void;
  timeoutMs?: number;
  hardTimeoutMs?: number;
  providerHardTimeoutMs?: Partial<Record<string, number>>;
  tierProviderOrder?: string[];
  maxRetries?: number;
  circuitBreaker?: LLMSessionCircuitBreaker;
  signal?: AbortSignal;
  reasoningEffort?: "low" | "medium" | "high" | "none";
  disableThinking?: boolean;
  routingTier?: LLMRoutingTier;
  metadata?: Record<string, any>;
  stream?: boolean;
};

export function createLLMSessionCircuitBreaker(
  failureThreshold?: number,
): LLMSessionCircuitBreaker {
  const envRaw = process.env.LLM_SESSION_PROVIDER_FAILURE_THRESHOLD;
  const envThreshold =
    envRaw !== undefined && envRaw.trim() !== "" ? Number(envRaw) : undefined;
  const candidate =
    failureThreshold !== undefined && Number.isFinite(failureThreshold)
      ? failureThreshold
      : Number.isFinite(envThreshold) && (envThreshold as number) > 0
        ? (envThreshold as number)
        : 4;
  const resolved = Number.isFinite(candidate) && candidate > 0 ? candidate : 4;
  return {
    failureThreshold: Math.max(1, Math.floor(resolved)),
    failureCounts: {},
    disabledProviderIds: new Set<LLMProvider["id"]>(),
    healthDisabledProviderIds: new Set<LLMProvider["id"]>(),
  };
}

export function isExhaustedQuotaError(
  status?: number,
  bodyOrMessage?: string,
  parsedCode?: string | number,
): boolean {
  if (status === 402 || status === 432 || status === 433) return true;
  if (status !== 429) return false;
  if (!bodyOrMessage) return false;
  if (parsedCode !== undefined && String(parsedCode).trim() === "1300") {
    return true;
  }
  try {
    const parsed = JSON.parse(bodyOrMessage);
    const code = parsed?.error?.code ?? parsed?.code;
    if (code !== undefined && String(code).trim() === "1300") {
      return true;
    }
  } catch {
    // Non-JSON or prefixed string
  }
  return /\b(insufficient[_ -]?(?:credits?|quota|balance)|out of credits?|quota[_ -]?exceeded|exceeded your quota|payment required|usage limit exceeded)\b/i.test(bodyOrMessage) ||
    /(?:"code"\s*:\s*"?1300"?\b|\bcode["':\s]+1300\b|\berror[_\s-]?code["':\s]+1300\b|\binsufficient[_ -]?quota\b|\bquota[_ -]?exceeded\b)/i.test(
      bodyOrMessage,
    );
}

const DEFAULT_PRIMARY_BASE = "https://byesu.com/v1";
export const DEFAULT_PRIMARY_MODEL = "gpt-6.1-sol";
export const DEFAULT_OMNIROUTE_MODEL = "gemini-helium-medium";
const DEFAULT_OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const DEFAULT_OPENROUTER_MODEL = "meta-llama/llama-3.3-70b-instruct:free";
const DEFAULT_GROQ_BASE = "https://api.groq.com/openai/v1";
const DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile";

const tavilyKeyPool = new ApiKeyPool("Tavily", () =>
  parseApiKeys(process.env.TAVILY_API_KEYS, [process.env.TAVILY_API_KEY]),
);

function cleanBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function getOpenRouterHeaders(baseUrl?: string): Record<string, string> {
  if (baseUrl && !baseUrl.includes("openrouter.ai")) {
    return {};
  }
  const headers: Record<string, string> = {
    "X-Title": process.env.OPENROUTER_APP_TITLE || "Apex CRM",
  };
  const referer = process.env.OPENROUTER_HTTP_REFERER || process.env.APP_URL;
  if (referer && referer !== "MY_APP_URL") {
    headers["HTTP-Referer"] = referer;
  }
  return headers;
}

/** @deprecated Atria has been decommissioned. Kept for backwards compatibility. */
export function isAtriaConfigured(): boolean {
  return false;
}

/** @deprecated Atria has been decommissioned. Kept for backwards compatibility. */
export function isAtriaPrimary(): boolean {
  return false;
}

/**
 * Strips the failing 'antigravity/' routing prefix to ensure direct provider routing.
 * Also maps deprecated Gemini 3.8 Flash identifiers ('gemini-3.8-flash-high',
 * 'gemini-3.8-flash-n') and removed 'gemini-4-hydrogen-sonar' to the active
 * OmniRoute model 'gemini-helium-medium'.
 */
export function sanitizeModelName(model: string): string {
  if (!model) return model;
  const trimmed = model.trim();
  if (trimmed.startsWith("antigravity/")) {
    return sanitizeModelName(trimmed.slice("antigravity/".length));
  }
  if (
    trimmed === "gemini-3.8-flash-n" ||
    trimmed === "gemini-3.8-flash-high" ||
    trimmed === "gemini-4-hydrogen-sonar"
  ) {
    return DEFAULT_OMNIROUTE_MODEL;
  }
  return trimmed;
}

function isLocalOmniRouteBase(baseUrl?: string): boolean {
  return /omniroute|localhost|127\.0\.0\.1|20128/i.test(baseUrl || "");
}

function getDefaultPrimaryModelForBase(baseUrl?: string): string {
  return isLocalOmniRouteBase(baseUrl) ? DEFAULT_OMNIROUTE_MODEL : DEFAULT_PRIMARY_MODEL;
}

function getDirectLLMProviderCandidates(): LLMProvider[] {
  const direct: LLMProvider[] = [];

  // Tier 1: Primary Default Provider (OmniRoute or Byesu if OPENAI_BASE is unset)
  const isPrimaryLocalOmni = isLocalOmniRouteBase(process.env.OPENAI_BASE);
  const primaryName = process.env.OPENAI_PROVIDER_NAME || (isPrimaryLocalOmni ? "OmniRoute" : "Byesu");
  const primaryBase = cleanBaseUrl(process.env.OPENAI_BASE || DEFAULT_PRIMARY_BASE);
  const primaryModel = sanitizeModelName(
    process.env.OPENAI_MODEL || getDefaultPrimaryModelForBase(process.env.OPENAI_BASE),
  );
  const primaryKey = process.env.OPENAI_API_KEY || (process.env.OPENAI_BASE ? "" : process.env.BYESU_API_KEY || "");

  direct.push({
    id: "primary",
    name: primaryName,
    baseUrl: primaryBase,
    model: primaryModel,
    apiKey: primaryKey,
  });

  // Tier 2: Secondary Provider (Byesu - when primary is not Byesu itself and BYESU_API_KEY is configured)
  const isPrimaryByesu = /byesu/i.test(primaryName) || /byesu/i.test(primaryBase);
  const byesuKey = process.env.BYESU_API_KEY;
  if (!isPrimaryByesu && byesuKey) {
    direct.push({
      id: "byesu",
      name: "Byesu",
      baseUrl: cleanBaseUrl(process.env.BYESU_BASE || "https://byesu.com/v1"),
      model: sanitizeModelName(process.env.BYESU_MODEL || DEFAULT_PRIMARY_MODEL),
      apiKey: byesuKey,
    });
  }

  // Tier 2: Failsafe Pair (Groq Failsafe 1, OpenRouter/Mistral Failsafe 2)
  direct.push({
    id: "groq",
    name: "Groq",
    baseUrl: cleanBaseUrl(process.env.GROQ_BASE_URL || DEFAULT_GROQ_BASE),
    model: sanitizeModelName(process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL),
    apiKey: process.env.GROQ_API_KEY || "",
  });

  const openRouterBase = cleanBaseUrl(
    process.env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_BASE,
  );
  direct.push({
    id: "openrouter",
    name: process.env.OPENROUTER_PROVIDER_NAME || "OpenRouter",
    baseUrl: openRouterBase,
    model: sanitizeModelName(process.env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL),
    apiKey: process.env.OPENROUTER_API_KEY || "",
    headers: getOpenRouterHeaders(openRouterBase),
  });

  return direct;
}

function getLLMProviderCandidates(): LLMProvider[] {
  return getDirectLLMProviderCandidates();
}

function getConfiguredLLMProviders(): LLMProvider[] {
  return getDirectLLMProviderCandidates().filter(
    (provider) => !!provider.apiKey,
  );
}

const getGroqMaxOutputTokens = () =>
  Number(process.env.GROQ_MAX_OUTPUT_TOKENS || 950);
const REASONING_MODEL_REGEX = /\b(gpt-5|gpt-6|o[134]|deepseek-r1|reasoning|gemini.*high|gemini.*thinking|gemini-helium(?:-[a-z0-9-]+)?|gemini-4-hydrogen(?:-[a-z0-9-]+)?)\b/i;

const TASK_REASONING_EFFORT: Record<string, "low" | "medium" | "high"> = {
  judge: "high",
  post_finalist_judge: "medium",
  contract: "medium",
  agent_harness: "medium",
  strategist: "low",
  extraction: "low",
  company_attribution: "low",
  intent_signals: "low",
  post_intent: "low",
  enrich: "low",
};

/** @deprecated Atria has been decommissioned. Kept for backwards compatibility. */
export function resetAtriaReasoningEffortRefusal(): void {}

export function isReasoningProvider(provider: { id: string; model: string }): boolean {
  return REASONING_MODEL_REGEX.test(sanitizeModelName(provider.model));
}

export function parseFastProviderIds(raw?: string): string[] {
  return String(raw || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Reorders within tiers only: Primary tier (Byesu) remains primary,
 * Failsafe tier (Groq, OpenRouter) remains failsafe.
 */
export function orderProvidersForTier<T extends { id: string }>(
  providers: T[],
  tier: LLMRoutingTier | undefined,
  fastProviderIds: string[],
): T[] {
  if (tier !== "fast" || fastProviderIds.length === 0) return providers;
  // LLM_FAST_PROVIDER_IDS may reorder providers inside a tier, never promote a failsafe
  // provider ahead of the primary provider.
  const tierRank = (provider: T) => (provider.id === "primary" ? 0 : 1);
  const rank = (provider: T) => {
    const index = fastProviderIds.indexOf(provider.id);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return providers
    .map((provider, index) => ({ provider, index }))
    .sort(
      (a, b) =>
        tierRank(a.provider) - tierRank(b.provider) ||
        rank(a.provider) - rank(b.provider) ||
        a.index - b.index,
    )
    .map(({ provider }) => provider);
}

export function describeLLMRoute(
  tier?: LLMRoutingTier,
  tierProviderOrder?: string[],
): {
  providerId: string | null;
  reasoning: boolean;
  outputTokenCap: number;
} {
  const fastIds =
    tierProviderOrder && tierProviderOrder.length > 0
      ? tierProviderOrder
      : parseFastProviderIds(process.env.LLM_FAST_PROVIDER_IDS);
  const ordered = orderProvidersForTier(
    getConfiguredLLMProviders(),
    tierProviderOrder?.length ? "fast" : tier,
    fastIds,
  );
  // Health-aware: when Byesu is out the failsafe serves the call, so callers
  // that size batches from this (e.g. Groq's 950-token cap) must see the failsafe provider.
  const first = ordered.find((p) => !isProviderOut(p.id)) ?? ordered[0];
  if (!first) return { providerId: null, reasoning: false, outputTokenCap: Number.POSITIVE_INFINITY };
  return {
    providerId: first.id,
    reasoning: isReasoningProvider(first),
    outputTokenCap: first.id === "groq" ? getGroqMaxOutputTokens() : Number.POSITIVE_INFINITY,
  };
}

export function getLLMProviderSummaries(): LLMProviderSummary[] {
  return getLLMProviderCandidates().map(({ apiKey, headers, ...provider }) => ({
    ...provider,
    configured: !!apiKey,
  }));
}

export function hasTavilyKey(): boolean {
  return tavilyKeyPool.hasConfiguredKeys();
}

export function getTavilyKeyStatus() {
  return tavilyKeyPool.getStatus();
}

export function getAPIKey(): string {
  return getConfiguredLLMProviders()[0]?.apiKey || "";
}

export function getPrimaryLLMModel(): string {
  const providers = getConfiguredLLMProviders();
  return sanitizeModelName(
    providers[0]?.model ||
      process.env.OPENAI_MODEL ||
      getDefaultPrimaryModelForBase(process.env.OPENAI_BASE),
  );
}

export function getPrimaryLLMProvider(): string {
  const providers = getConfiguredLLMProviders();
  return providers[0]?.name || "Byesu";
}
/**
 * Wraps fetch with a hard AbortController timeout and automatic retry on 5xx/network errors.
 * Prevents indefinite hangs when an LLM provider is slow or overloaded.
 * Default: 45s timeout, no retries. Provider fallback owns recovery so the
 * same overloaded endpoint is not repeatedly charged before failover.
 */
export function sleepWithSignal(waitMs: number, signal?: AbortSignal | null): Promise<void> {
  return abortableSleep(waitMs, signal, "LLM request was aborted by caller.");
}

export function boundedNumber(value: unknown, fallback: number, min = 0, max = Infinity): number {
  // An empty env var is "unset": Number("") is 0, which would otherwise clamp
  // to min (e.g. LLM_STALL_TIMEOUT_MS="" becoming a 50ms stall abort).
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(num, min), max);
}

export async function withBodyTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal | null,
  description = "LLM body read stalled",
  provider?: LLMProvider,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const p: LLMProvider = provider || { id: "primary", name: "LLM", baseUrl: "", model: "", apiKey: "" };
        const err = new LLMStallError(p, `LLM_STALL: ${description} exceeded ${Math.round(timeoutMs / 1000)}s.`, timeoutMs);
        reject(err);
      }, timeoutMs);
      if (signal) {
        onAbort = () => {
          const cancelError = new Error("LLM request was aborted by caller.");
          cancelError.name = "AbortError";
          reject(cancelError);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export const CLOUDFLARE_MAX_TIMEOUT_MS = 115_000;

export function resolveDynamicQueueTimeoutMs(): number {
  const configured = Number(process.env.LLM_QUEUE_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.max(1_000, Math.min(configured, 300_000));
  }
  return CLOUDFLARE_MAX_TIMEOUT_MS + 15_000;
}

/**
 * Hard bound on the slot wait queue. Without it an unbounded burst of waiters
 * (e.g. mining retries) grows memory and starvation pressure without limit.
 * Callers get a fast `ProviderQueueFullError` instead of an unbounded wait.
 */
export function resolveMaxQueueWaiters(): number {
  const configured = Number(process.env.LLM_MAX_QUEUE_WAITERS);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.floor(Math.min(configured, 10_000));
  }
  return 250;
}

/**
 * Fairness valve: a background waiter that has been queued longer than this is
 * promoted into the interactive section so an unbounded stream of interactive
 * requests cannot live-lock it indefinitely.
 */
export function resolveQueueAgingPromotionMs(): number {
  const configured = Number(process.env.LLM_QUEUE_AGING_PROMOTION_MS);
  if (Number.isFinite(configured) && configured >= 0) {
    return Math.min(configured, 300_000);
  }
  return 30_000;
}

/**
 * Executes an HTTP fetch with automatic retry on 5xx/429.
 * When a request fails, backoff sleep listens to callerSignal and throws AbortError immediately.
 */
async function fetchWithRetry(
  url: string,
  options: RequestInit,
  timeoutMs?: number,
  maxRetries?: number,
  _providerId?: string,
  _isReasoning = false,
): Promise<Response> {

  // Precedence: explicit per-call value, then LLM_MAX_RETRIES, then 1. An empty env var is
  // "unset" (Number("") would otherwise silently become 0 and disable retries).
  const envRetriesRaw = process.env.LLM_MAX_RETRIES;
  const envRetries =
    envRetriesRaw !== undefined && envRetriesRaw.trim() !== ""
      ? Number(envRetriesRaw)
      : Number.NaN;
  const rawRetries =
    typeof maxRetries === "number" && Number.isFinite(maxRetries) && maxRetries >= 0
      ? maxRetries
      : envRetries;
  const effectiveMaxRetries =
    Number.isFinite(rawRetries) && rawRetries >= 0 ? Math.floor(rawRetries) : 1;

  const isCloudflareUrl = /byesu\.com/i.test(url);
  const defaultTimeout = isCloudflareUrl ? CLOUDFLARE_MAX_TIMEOUT_MS : 300_000;
  const rawTimeout = Number(timeoutMs || process.env.LLM_TIMEOUT_MS || defaultTimeout);
  const effectiveTimeoutMs = isCloudflareUrl
    ? Math.min(
        Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : CLOUDFLARE_MAX_TIMEOUT_MS,
        CLOUDFLARE_MAX_TIMEOUT_MS,
      )
    : Math.max(
        Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 300_000,
        15_000,
      );
  const retry429 =
    process.env.LLM_RETRY_429 !== "false" && effectiveMaxRetries > 0;

  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Connection: "keep-alive",
    ...((options.headers as Record<string, string>) || {}),
  };
  const requestOptions = {
    ...options,
    headers,
  };

  let lastError: Error = new Error("Unknown fetch error");
  let lastResponse: Response | undefined;
  for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
    const callerSignal = requestOptions.signal;
    if (callerSignal?.aborted) {
      const abortErr = new Error("LLM request was aborted by caller.");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    let controller: AbortController | undefined;
    let timer: NodeJS.Timeout | undefined;
    let headerStallTimer: NodeJS.Timeout | undefined;
    let isHeaderStalled = false;

    try {
      controller = new AbortController();
      timer = setTimeout(() => controller?.abort(), effectiveTimeoutMs);

      // Early headers stall detection: abort if initial response headers don't arrive within stall threshold
      // For Byesu (non-streaming reasoning endpoint), headers do not arrive until full completion;
      // allow Byesu its full dynamic timeout (75s - 115s/210s) without premature 45s header abort.
      const isByesuProvider = _providerId === "byesu" || /byesu/i.test(url);
      const isLocalOmni = /omniroute|localhost|127\.0\.0\.1|20128/i.test(url);
      const defaultHeaderStallMs = (_isReasoning || isLocalOmni) ? 90_000 : 45_000;
      const stallHeaderTimeoutMs = boundedNumber(process.env.LLM_STALL_TIMEOUT_MS, defaultHeaderStallMs, 50);
      if (!isByesuProvider && stallHeaderTimeoutMs < effectiveTimeoutMs) {
        headerStallTimer = setTimeout(() => {
          isHeaderStalled = true;
          controller?.abort(new Error(`LLM_STALL: No response headers received within ${Math.round(stallHeaderTimeoutMs / 1000)}s.`));
        }, stallHeaderTimeoutMs);
      }
      let compositeSignal = controller.signal;
      if (callerSignal) {
        if (callerSignal.aborted) {
          clearTimeout(timer);
          const abortErr = new Error("LLM request was aborted by caller.");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        if (typeof AbortSignal.any === "function") {
          compositeSignal = AbortSignal.any([controller.signal, callerSignal]);
        } else {
          callerSignal.addEventListener("abort", () => controller?.abort(), {
            once: true,
          });
        }
      }
      const res = await fetch(url, {
        ...requestOptions,
        signal: compositeSignal,
      });

      if (headerStallTimer) clearTimeout(headerStallTimer);
      if (timer) clearTimeout(timer);
      lastResponse = res;

      // 413 is a deterministic payload-budget failure and must never be
      // retried unchanged. 429 rate limit responses use exponential backoff.
      const is429 = res.status === 429;
      let isExhaustedQuota = false;
      if (is429) {
        try {
          const bodyPeek = await withBodyTimeout(res.clone().text(), 10_000, callerSignal, "429 body peek");
          if (isExhaustedQuotaError(429, bodyPeek)) {
            isExhaustedQuota = true;
          }
        } catch {
          // ignore clone/read error
        }
      }
      const isRetryableStatus =
        res.status !== 413 &&
        !isExhaustedQuota &&
        ((res.status >= 500 && res.status <= 599) || (is429 && retry429));

      const statusMaxRetries = effectiveMaxRetries;
      if (isRetryableStatus && attempt < statusMaxRetries) {
        const retryAfter = res.headers.get("retry-after");
        const retryAfterSeconds = retryAfter ? Number(retryAfter) : Number.NaN;
        const retryAfterDateMs =
          retryAfter && !Number.isFinite(retryAfterSeconds)
            ? Date.parse(retryAfter) - Date.now()
            : Number.NaN;
        const advertisedWaitMs = Number.isFinite(retryAfterSeconds)
          ? retryAfterSeconds * 1000
          : retryAfterDateMs;
        const exponentialWaitMs = Math.pow(2, attempt) * 1500 + Math.floor(Math.random() * 500);
        const waitMs = Math.min(
          Math.max(
            Number.isFinite(advertisedWaitMs)
              ? advertisedWaitMs
              : exponentialWaitMs,
            1000,
          ),
          30_000,
        );
        console.warn(
          `\x1b[33m[LLM ${res.status} RATE LIMIT]\x1b[0m Attempt ${attempt + 1}/${statusMaxRetries + 1}. Retrying in ${waitMs}ms...`,
        );
        try {
          await res.body?.cancel();
        } catch {
          // ignore cancel error
        }
        await sleepWithSignal(waitMs, callerSignal);
        continue;
      }
      return res;
    } catch (err: any) {
      if (headerStallTimer) clearTimeout(headerStallTimer);
      if (timer) clearTimeout(timer);
      lastResponse = undefined;
      const isCallerAbort = Boolean(callerSignal?.aborted);
      if (isHeaderStalled) {
        const isLocalOmni = /omniroute|localhost|127\.0\.0\.1|20128/i.test(url);
        const defaultHeaderStallMs = (_isReasoning || isLocalOmni) ? 90_000 : 45_000;
        const stallHeaderTimeoutMs = boundedNumber(process.env.LLM_STALL_TIMEOUT_MS, defaultHeaderStallMs, 50);
        const stallErr = new LLMStallError(
          { id: (_providerId as LLMProvider["id"]) || "primary", name: _providerId || "LLM", baseUrl: url, model: "", apiKey: "" },
          `LLM request stalled after ${Math.round(stallHeaderTimeoutMs / 1000)}s (no response headers received).`,
          stallHeaderTimeoutMs,
        );
        throw stallErr;
      }
      const isFetchTimeout =
        !isCallerAbort &&
        ((controller && controller.signal.aborted) ||
          err?.name === "AbortError" ||
          err?.name === "TimeoutError" ||
          /timed out/i.test(err?.message || ""));

      if (isCallerAbort) {
        const abortErr = new Error("LLM request was aborted by caller.");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (isFetchTimeout) {
        lastError = new Error(
          `LLM request timed out after ${Math.round(effectiveTimeoutMs / 1000)}s` +
            (isCloudflareUrl ? ` (bounded within Cloudflare 120s limit)` : ""),
        );
        break;
      }
      lastError =
        err instanceof Error
          ? err
          : new Error(String(err));
      if (attempt < effectiveMaxRetries) {
        const waitMs = Math.pow(2, attempt) * 2000;
        console.warn(
          `[llm] Fetch error on attempt ${attempt + 1}/${effectiveMaxRetries + 1}: ${lastError.message}. Retrying in ${waitMs}ms...`,
        );
        await sleepWithSignal(waitMs, callerSignal);
      }
    }
  }
  if (lastResponse) {
    return lastResponse;
  }
  throw lastError;
}

export class LLMProviderError extends Error {
  provider: LLMProvider;
  status?: number;
  isTokenLimit: boolean;
  errorCode?: string | number;
  resetSeconds?: number;

  constructor(
    provider: LLMProvider,
    status: number | undefined,
    message: string,
    errorCode?: string | number,
    resetSeconds?: number,
  ) {
    super(`[${provider.name}] ${message}`);
    this.name = "LLMProviderError";
    this.provider = provider;
    this.status = status;
    this.errorCode = errorCode;
    this.resetSeconds = resetSeconds;
    const is429OrRateLimit = status === 429 || /429|rate[-_ ]?limit/i.test(message);
    this.isTokenLimit =
      !is429OrRateLimit &&
      (status === 413 ||
        /413|context[-_ ]?window[-_ ]?(?:exceeded|overflow)|maximum context length|payload too large/i.test(
          message,
        ));
  }
}

export class LLMStallError extends LLMProviderError {
  public readonly isStall = true;
  public readonly isTimeout = true;
  public readonly elapsedMs: number;

  constructor(provider: LLMProvider, message: string, elapsedMs: number = 0) {
    super(provider, 408, message);
    this.name = "LLMStallError";
    this.elapsedMs = elapsedMs;
  }
}

export function isStallError(error: unknown): error is LLMStallError {
  return Boolean(
    error &&
      (error instanceof LLMStallError || (error as any).isStall === true),
  );
}

/**
 * Marks an error whose `message` embeds untrusted text - model output, scraped page content,
 * or lead data. Provider-failure classification must never regex-match these messages:
 * prospect data routinely contains "413" (area code, "Suite 413"), "timeout", "aborted" and
 * similar tokens, which previously tripped the circuit breaker on a perfectly healthy provider
 * and even aborted the entire fallback chain.
 */
const UNTRUSTED_MESSAGE = Symbol.for("apex.llm.untrustedMessage");

function markUntrustedMessage<T extends Error>(error: T): T {
  (error as unknown as Record<symbol, unknown>)[UNTRUSTED_MESSAGE] = true;
  return error;
}

/** True when `error` is an Error whose message is known to contain untrusted text. */
export function hasUntrustedMessage(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return Boolean(
    (error as unknown as Record<symbol, unknown>)[UNTRUSTED_MESSAGE],
  );
}

/**
 * Sanitises a JSON.parse error before it is embedded in an error message. JSON.parse echoes a
 * snippet of the offending text (e.g. `Unexpected token 'o', "not json at all" is not valid
 * JSON`), which would otherwise re-introduce untrusted model output into a message that
 * failure classification regex-matches.
 */
function sanitizeParseError(message: string): string {
  return message.replace(/"[^"]*"/g, '"[redacted]"').slice(0, 120);
}

/**
 * Builds a structured-output parse failure. The offending completion is attached as
 * `rawExcerpt` rather than interpolated into `message`, because provider-failure
 * classification regex-matches messages and model/lead text is untrusted.
 */
function buildParseFailureError(
  provider: LLMProvider,
  summary: string,
  rawText: string,
): Error {
  const error = new Error(`[${provider.name}] ${summary}`);
  (error as unknown as { rawExcerpt?: string }).rawExcerpt = rawText.slice(
    0,
    300,
  );
  return markUntrustedMessage(error);
}

export function truncateProviderError(message: string): string {
  return message.length > 500
    ? `${message.slice(0, 500)}... [truncated]`
    : message;
}

function formatProviderFailures(errors: Error[]): string {
  return errors.map((error) => error.message).join(" | ");
}

export function isCircuitBreakingProviderFailure(error: Error): boolean {
  const status = error instanceof LLMProviderError ? error.status : undefined;
  const isTokenLimit =
    error instanceof LLMProviderError ? error.isTokenLimit : false;
  // True when the message embeds untrusted model/lead text (e.g. a JSON parse failure that
  // echoes the completion). Such a message is DATA, not a fault signal: prospect records
  // routinely contain "413" (area code, "Suite 413"), "timeout" and "connection error", which
  // previously tripped the breaker on a perfectly healthy provider. For these errors only a
  // typed `status` is trustworthy - never the message body.
  const untrusted = hasUntrustedMessage(error);

  // HTTP 429 rate limits are transient concurrency throttles and do not trip the circuit breaker
  // (quota-exhausted 429 with code 1300 is handled separately via isExhaustedQuota)
  if (status === 429) return false;
  if (!untrusted && /429|rate[-_ ]?limit/i.test(error.message)) return false;

  if (
    status === 404 ||
    status === 408 ||
    status === 413 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 524 ||
    (status !== undefined && status >= 520 && status <= 526) ||
    isTokenLimit
  )
    return true;
  if (
    status === 500 &&
    !untrusted &&
    /empty or invalid response|unable to get json response|connection error|internalservererror|openai.*exception|litellm.*error|econnrefused/i.test(
      error.message,
    )
  )
    return true;

  // No typed status and an untrusted message: this is a malformed response, not an outage.
  if (untrusted) return false;

  return /timed out|timeout|connection timed out|no deployments available|cooldown|413|origin took too long|origin web server|connection error|econnrefused|fetch failed/i.test(
    error.message,
  );
}

export const providerCooldowns = new Map<string, number>();
export const providerRateLimitBackoffUntil = new Map<string, number>();

// --- Provider Concurrency & Slot Management ---
// Primary (OmniRoute / Byesu) supports up to 8 parallel slots (configurable via OPENAI_CONCURRENT_SLOTS / BYESU_CONCURRENT_SLOTS).
// Groq and OpenRouter/Mistral form the failsafe tier, invoked only when primary is out.

export function getProviderConcurrencyLimit(providerId: string): number {
  if (providerId === "primary") {
    const isNonByesuBase = Boolean(
      process.env.OPENAI_BASE && !process.env.OPENAI_BASE.includes("byesu.com"),
    );
    const configured = Number(
      process.env.OPENAI_CONCURRENT_SLOTS ||
        (isNonByesuBase ? 8 : (process.env.BYESU_CONCURRENT_SLOTS || 8)),
    );
    return Number.isFinite(configured) && configured >= 1
      ? Math.floor(configured)
      : 8;
  }
  if (providerId === "byesu") {
    const configured = Number(process.env.BYESU_CONCURRENT_SLOTS || 8);
    return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 8;
  }
  // Keep returning 0 for retired "atria" id (pinned by backwards-compat unit tests)
  if (providerId === "atria") {
    return 0;
  }
  return 1;
}

export const providerActiveSlots = new Map<string, number>();

export function getProviderActiveSlots(providerId: string): number {
  return providerActiveSlots.get(providerId) || 0;
}

export function isProviderSlotFree(providerId: string): boolean {
  return getProviderActiveSlots(providerId) < getProviderConcurrencyLimit(providerId);
}

export function acquireProviderSlot(providerId: string): void {
  const current = providerActiveSlots.get(providerId) || 0;
  providerActiveSlots.set(providerId, current + 1);
}

export function releaseProviderSlot(providerId: string): void {
  const current = providerActiveSlots.get(providerId) || 0;
  providerActiveSlots.set(providerId, Math.max(0, current - 1));
  pumpProviderSlotWaitQueue();
}

type ProviderSlotWaiter = {
  getCandidates: () => LLMProvider[];
  resolve: (provider: LLMProvider) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal | null;
  isInteractive?: boolean;
  enqueuedAt: number;
  cleanup?: () => void;
  /** True when the waiter can never be served (e.g. every candidate went OUT). */
  isAbandoned?: () => boolean;
};

const providerSlotWaitQueue: ProviderSlotWaiter[] = [];
let isPumpingSlots = false;

export function pumpProviderSlotWaitQueue(): void {
  if (isPumpingSlots) return;
  isPumpingSlots = true;
  try {
    // Aging promotion: background waiters that have waited too long are moved
    // ahead of any younger interactive inserts so they cannot be starved forever.
    const agingMs = resolveQueueAgingPromotionMs();
    if (agingMs > 0) {
      const now = Date.now();
      const aged: ProviderSlotWaiter[] = [];
      for (let i = providerSlotWaitQueue.length - 1; i >= 0; i--) {
        const waiter = providerSlotWaitQueue[i];
        if (!waiter.isInteractive && now - waiter.enqueuedAt >= agingMs) {
          waiter.isInteractive = true;
          aged.unshift(waiter);
          providerSlotWaitQueue.splice(i, 1);
        }
      }
      if (aged.length) {
        let insertAt = providerSlotWaitQueue.findIndex((w) => !w.isInteractive);
        if (insertAt === -1) insertAt = providerSlotWaitQueue.length;
        providerSlotWaitQueue.splice(insertAt, 0, ...aged);
      }
    }
    for (let i = 0; i < providerSlotWaitQueue.length; i++) {
      const waiter = providerSlotWaitQueue[i];
      if (waiter.signal?.aborted) continue;
      if (waiter.isAbandoned?.()) {
        providerSlotWaitQueue.splice(i, 1);
        i--;
        const abandonedErr = new Error("Every provider this call was waiting for is out.");
        abandonedErr.name = "ProviderSlotAbandonedError";
        waiter.reject(abandonedErr);
        continue;
      }
      const candidates = waiter.getCandidates();
      const available = candidates.find(
        (p) =>
          !isProviderProbeInFlight(p.id) &&
          getProviderActiveSlots(p.id) < getProviderConcurrencyLimit(p.id),
      );
      if (available) {
        providerSlotWaitQueue.splice(i, 1);
        i--;
        waiter.cleanup?.();
        acquireProviderSlot(available.id);
        markHalfOpenProbeStarted(available.id);
        waiter.resolve(available);
      }
    }
  } finally {
    isPumpingSlots = false;
  }
}

export function waitForProviderSlot(
  getCandidates: () => LLMProvider[],
  signal?: AbortSignal | null,
  timeoutMs = resolveDynamicQueueTimeoutMs(),
  isInteractive = false,
  isAbandoned?: () => boolean,
): Promise<LLMProvider> {
  return new Promise<LLMProvider>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let onAbort: (() => void) | null = null;
    const enqueuedAt = Date.now();

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    // Declared before onAbort/timer so an already-aborted signal cannot hit the
    // temporal dead zone of the waiter binding below.
    let waiter: ProviderSlotWaiter | undefined;

    onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (waiter) {
        const idx = providerSlotWaitQueue.findIndex((w) => w === waiter);
        if (idx !== -1) providerSlotWaitQueue.splice(idx, 1);
      }
      const abortErr = new Error("LLM request was aborted by caller.");
      abortErr.name = "AbortError";
      reject(abortErr);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }

    // Bound the wait queue: fail fast instead of accepting an unbounded backlog.
    if (providerSlotWaitQueue.length >= resolveMaxQueueWaiters()) {
      const fullErr = new Error(
        "LLM provider concurrency queue is full; request rejected to avoid an unbounded wait.",
      );
      fullErr.name = "ProviderQueueFullError";
      reject(fullErr);
      return;
    }

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (waiter) {
        const idx = providerSlotWaitQueue.findIndex((w) => w === waiter);
        if (idx !== -1) providerSlotWaitQueue.splice(idx, 1);
      }
      const timeoutErr = new Error("LLM request timed out waiting for provider concurrency slot.");
      timeoutErr.name = "TimeoutError";
      reject(timeoutErr);
    }, timeoutMs);

    waiter = {
      getCandidates,
      resolve: (p) => {
        if (settled) {
          // The pump already reserved a slot (and a half-open probe) for this waiter;
          // hand both back so a recovering provider is not wedged by a call that never ran.
          releaseHalfOpenProbe(p.id);
          releaseProviderSlot(p.id);
          return;
        }
        settled = true;
        cleanup();
        resolve(p);
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
      signal,
      isInteractive,
      enqueuedAt,
      cleanup,
      isAbandoned,
    };

    if (isInteractive) {
      const insertIdx = providerSlotWaitQueue.findIndex((w) => !w.isInteractive);
      if (insertIdx === -1) {
        providerSlotWaitQueue.push(waiter);
      } else {
        providerSlotWaitQueue.splice(insertIdx, 0, waiter);
      }
    } else {
      providerSlotWaitQueue.push(waiter);
    }
  });
}

export type ProviderHealthStatus = "healthy" | "cooling_down" | "out" | "half_open";

export type ProviderHealthRecord = {
  status: ProviderHealthStatus;
  consecutiveFatalFailures: number;
  outUntil?: number;
  cooldownUntil?: number;
  outReason?: string;
  halfOpenActive?: boolean;
};

export const providerHealthState = new Map<string, ProviderHealthRecord>();

export function getProviderHealth(providerId: string): ProviderHealthRecord {
  let record = providerHealthState.get(providerId);
  if (!record) {
    record = {
      status: "healthy",
      consecutiveFatalFailures: 0,
    };
    providerHealthState.set(providerId, record);
  }
  const now = Date.now();
  if (record.status === "out" && record.outUntil && now >= record.outUntil) {
    record.status = "half_open";
    record.halfOpenActive = false;
  } else if (record.status === "cooling_down" && record.cooldownUntil && now >= record.cooldownUntil) {
    record.status = "healthy";
    record.cooldownUntil = undefined;
  }
  return record;
}

/** Breaker entries that process-wide health added, so they can be released on recovery. */
function markBreakerDisabledByHealth(
  breaker: LLMSessionCircuitBreaker | undefined,
  providerId: string,
): void {
  if (!breaker) return;
  const pid = providerId as LLMProvider["id"];
  breaker.disabledProviderIds.add(pid);
  if (!breaker.healthDisabledProviderIds) breaker.healthDisabledProviderIds = new Set();
  breaker.healthDisabledProviderIds.add(pid);
}

/**
 * Re-admits a provider this breaker disabled because health marked it OUT, once that OUT
 * window has ended (half-open). Without this a tripped provider stayed disabled for the
 * rest of the session, since only a successful attempt cleared it and none was ever made.
 */
function releaseRecoveredBreakerEntry(
  providerId: string,
  breaker: LLMSessionCircuitBreaker | undefined,
): void {
  const pid = providerId as LLMProvider["id"];
  if (!breaker?.healthDisabledProviderIds?.has(pid)) return;
  if (getProviderHealth(providerId).status === "out") return;
  breaker.healthDisabledProviderIds.delete(pid);
  breaker.disabledProviderIds.delete(pid);
  breaker.failureCounts[pid] = 0;
}

/**
 * OUT means unusable: quota exhausted, auth failure, repeated fatal failures, or a manually
 * opened session breaker. A provider that is merely busy or cooling down is NOT out.
 */
export function isProviderOut(providerId: string, breaker?: LLMSessionCircuitBreaker): boolean {
  releaseRecoveredBreakerEntry(providerId, breaker);
  if (breaker?.disabledProviderIds?.has(providerId as any)) return true;
  return getProviderHealth(providerId).status === "out";
}

/** Briefly backing off after a rate limit, timeout, or transient 5xx. Not an outage. */
export function isProviderCoolingDown(providerId: string): boolean {
  const until = providerCooldowns.get(providerId);
  return Boolean(until && Date.now() < until);
}

/**
 * True while the single half-open probe for a recovering provider is in flight.
 * Other calls must wait instead of piling probes onto a provider that may be down.
 */
function isProviderProbeInFlight(providerId: string): boolean {
  const health = getProviderHealth(providerId);
  return health.status === "half_open" && Boolean(health.halfOpenActive);
}

/** Reserve the single half-open probe slot when a recovering provider is dispatched. */
function markHalfOpenProbeStarted(providerId: string): void {
  const health = getProviderHealth(providerId);
  if (health.status === "half_open") health.halfOpenActive = true;
}

/**
 * Release the half-open probe reservation once the attempt it was taken for has finished,
 * whatever the outcome: success, recorded failure, unrecorded failure (stall, planner hard
 * timeout), or abort. Without this the flag stays true while status stays half_open, so
 * isProviderProbeInFlight blocks every later probe for the process lifetime. Only touches
 * state while the provider is still half-open, so transitions already applied by
 * recordProviderSuccess / recordProviderFailure are never clobbered. Idempotent.
 */
function releaseHalfOpenProbe(providerId: string): void {
  const health = getProviderHealth(providerId);
  if (health.status === "half_open" && health.halfOpenActive) {
    health.halfOpenActive = false;
  }
}

export function getProviderHealthSummaries(): Record<
  string,
  { status: ProviderHealthStatus; consecutiveFatalFailures: number; outReason?: string }
> {
  const summaries: Record<string, any> = {};
  for (const p of getDirectLLMProviderCandidates()) {
    const h = getProviderHealth(p.id);
    summaries[p.id] = {
      status: h.status,
      consecutiveFatalFailures: h.consecutiveFatalFailures,
      outReason: h.outReason,
    };
  }
  return summaries;
}

export function recordProviderSuccess(providerId: string, breaker?: LLMSessionCircuitBreaker): void {
  const record = getProviderHealth(providerId);
  record.status = "healthy";
  record.consecutiveFatalFailures = 0;
  record.outUntil = undefined;
  record.cooldownUntil = undefined;
  record.outReason = undefined;
  record.halfOpenActive = false;
  providerCooldowns.delete(providerId);
  providerRateLimitBackoffUntil.delete(providerId);
  if (breaker) {
    const pid = providerId as LLMProvider["id"];
    breaker.disabledProviderIds.delete(pid);
    breaker.healthDisabledProviderIds?.delete(pid);
    breaker.failureCounts[pid] = 0;
  }
}

function resolveAuthOutMs(): number {
  const configured = Number(process.env.LLM_AUTH_OUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 10 * 60_000;
}

function resolveQuotaOutMs(): number {
  const configured = Number(process.env.LLM_QUOTA_OUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 60 * 60_000;
}

function startProviderCooldown(providerId: string, cooldownMs: number): void {
  if (!(cooldownMs > 0)) return;
  const record = getProviderHealth(providerId);
  // An OUT or half-open provider keeps that state; a cooldown never shortens an outage.
  if (record.status === "out" || record.status === "half_open") return;
  record.status = "cooling_down";
  record.cooldownUntil = Date.now() + cooldownMs;
  providerCooldowns.set(providerId, record.cooldownUntil);
  // Wake queued calls the moment the cooldown ends instead of at the next slot release.
  const timer = setTimeout(() => pumpProviderSlotWaitQueue(), cooldownMs + 5);
  if (typeof timer.unref === "function") timer.unref();
}

export function recordProviderFailure(providerId: string, error: Error, breaker?: LLMSessionCircuitBreaker): void {
  const record = getProviderHealth(providerId);
  // Any finished attempt ends a half-open probe; the outcome below decides the next state.
  record.halfOpenActive = false;
  const status = error instanceof LLMProviderError ? error.status : undefined;
  const untrusted = hasUntrustedMessage(error);
  const isAuth = status === 401 || status === 403;
  const isQuota = isExhaustedQuotaError(
    status,
    error.message,
    error instanceof LLMProviderError ? error.errorCode : undefined,
  );

  if (isAuth || isQuota) {
    // Bounded: once the window ends the provider is re-tested with a single half-open probe,
    // so a rotated key or refilled quota is picked up without a restart.
    record.status = "out";
    record.outUntil = Date.now() + (isAuth ? resolveAuthOutMs() : resolveQuotaOutMs());
    record.outReason = isAuth ? "Authentication failure" : "Quota exhausted (429 code 1300)";
    record.halfOpenActive = false;
    markBreakerDisabledByHealth(breaker, providerId);
    console.warn(`[llm] ${providerId} marked OUT: ${record.outReason}.`);
    return;
  }

  const isFullRequestTimeout = !untrusted && /timed out after/i.test(error.message);
  const configuredCooldown =
    process.env.LLM_PROVIDER_COOLDOWN_MS !== undefined &&
    process.env.LLM_PROVIDER_COOLDOWN_MS.trim() !== ""
      ? Number(process.env.LLM_PROVIDER_COOLDOWN_MS)
      : undefined;
  const cooldownMs =
    configuredCooldown !== undefined && Number.isFinite(configuredCooldown)
      ? configuredCooldown
      : isFullRequestTimeout
        ? 5_000
        : 15_000;

  if (isCircuitBreakingProviderFailure(error)) {
    const pid = providerId as LLMProvider["id"];
    if (breaker) breaker.failureCounts[pid] = (breaker.failureCounts[pid] || 0) + 1;
    record.consecutiveFatalFailures++;
    const threshold = breaker?.failureThreshold || 4;
    if (record.status === "half_open" || record.consecutiveFatalFailures >= threshold) {
      const wasProbe = record.status === "half_open";
      record.status = "out";
      record.outUntil = Date.now() + 60_000;
      record.outReason = wasProbe
        ? `Half-open re-test failed: ${truncateProviderError(error.message)}`
        : `${record.consecutiveFatalFailures} consecutive fatal failures`;
      record.halfOpenActive = false;
      providerCooldowns.delete(providerId);
  providerRateLimitBackoffUntil.delete(providerId);
      markBreakerDisabledByHealth(breaker, providerId);
      console.warn(`[llm] ${providerId} marked OUT for 60s (${record.outReason}).`);
      return;
    }
    startProviderCooldown(providerId, cooldownMs);
    return;
  }

  const resetSeconds = error instanceof LLMProviderError ? error.resetSeconds : undefined;
  // Rate limits and transient upstream errors back off briefly. Bad answers (unparseable
  // output, schema/validation errors) are quality failures, not availability failures: they
  // neither start a cooldown nor count toward OUT.
  const isRateLimited =
    status === 429 || (!untrusted && /429|rate[-_ ]?limit/i.test(error.message));
  const isTransientUpstream =
    (status !== undefined && status >= 500) ||
    (!untrusted && /fetch failed|econnreset|econnrefused|socket hang up|network/i.test(error.message));
  if (isRateLimited || isTransientUpstream || isFullRequestTimeout) {
    let effectiveCooldownMs = cooldownMs;
    if (resetSeconds && resetSeconds > 0) {
      effectiveCooldownMs = Math.min(Math.max(resetSeconds * 1000, 5000), 60000);
      providerRateLimitBackoffUntil.set(providerId, Date.now() + effectiveCooldownMs);
      console.warn(`[llm] ${providerId} rate limited with model cooldown: backing off for ${effectiveCooldownMs / 1000}s.`);
    } else if (isRateLimited) {
      effectiveCooldownMs = Math.max(cooldownMs, 20_000);
      providerRateLimitBackoffUntil.set(providerId, Date.now() + effectiveCooldownMs);
    }
    startProviderCooldown(providerId, effectiveCooldownMs);
  }
}

export function clearProviderCooldowns(): void {
  providerCooldowns.clear();
  providerRateLimitBackoffUntil.clear();
  for (const health of providerHealthState.values()) {
    if (health.status === "cooling_down") {
      health.status = "healthy";
      health.cooldownUntil = undefined;
    }
  }
  pumpProviderSlotWaitQueue();
}

class ProviderOutageError extends Error {
  readonly isNonRetryable = true;
  constructor(message: string) {
    super(message);
    this.name = "ProviderOutageError";
  }
}

/** How long background work waits for Byesu to recover when no failsafe is available. */
function resolvePrimaryRecoveryMaxWaitMs(): number {
  const configured = Number(process.env.LLM_PRIMARY_RECOVERY_MAX_WAIT_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : 10 * 60_000;
}

type AttemptResult<T> = { ok: true; val: T } | { ok: false; err: Error; isTimeout: boolean; isStall?: boolean };

async function withProviderFallback<T>(
  operation: (
    provider: LLMProvider,
    options: LLMExecutionOptions,
  ) => Promise<T>,
  executionOptions: LLMExecutionOptions = {},
  outagePauseStartedAt?: number,
): Promise<T> {
  if (executionOptions.signal?.aborted) {
    const cancelError = new Error("LLM request was aborted by caller.");
    cancelError.name = "AbortError";
    throw cancelError;
  }

  const allConfigured = getConfiguredLLMProviders();
  if (allConfigured.length === 0) {
    throw new Error(
      "No LLM provider available. Configure BYESU_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY in .env.",
    );
  }

  const breaker = executionOptions.circuitBreaker;
  const fastIds =
    executionOptions.tierProviderOrder && executionOptions.tierProviderOrder.length > 0
      ? executionOptions.tierProviderOrder
      : parseFastProviderIds(process.env.LLM_FAST_PROVIDER_IDS);
  const primaryCandidates = allConfigured.filter(
    (p) => p.id === "primary",
  );
  // Provider policy:
  // Byesu (id: "primary") is the sole primary default provider across all stages.
  // Groq and OpenRouter/Mistral form the failsafe tier, invoked only when Byesu is out.
  const primaryTier = orderProvidersForTier(
    primaryCandidates,
    executionOptions.tierProviderOrder?.length ? "fast" : executionOptions.routingTier,
    fastIds,
  );
  const failsafeTier = orderProvidersForTier(
    allConfigured.filter((p) => p.id === "byesu" || p.id === "groq" || p.id === "openrouter"),
    executionOptions.tierProviderOrder?.length ? "fast" : executionOptions.routingTier,
    fastIds,
  );

  const isBackgroundSession = Boolean(executionOptions.metadata?.sessionId);
  const isInteractive = Boolean(
    executionOptions.metadata?.isInteractive ||
    executionOptions.metadata?.priority === "high",
  );
  // Health probes report status; they must not move provider health or reach the failsafe.
  const isHealthProbe = Boolean(executionOptions.metadata?.healthProbe);

  const isCloudflarePrimary = /byesu\.com/i.test(primaryCandidates[0]?.baseUrl || "");
  const defaultBudget = isCloudflarePrimary ? CLOUDFLARE_MAX_TIMEOUT_MS : 300_000;
  const overallCallBudgetMs = Math.max(
    defaultBudget + 30_000,
    Number(process.env.LLM_TIMEOUT_MS || 0) + 30_000,
  );
  // Queue time is not execution time, so slot waits are excluded from the budget.
  const budgetClockStartedAt = Date.now();
  let queueWaitTotalMs = 0;
  const budgetExceeded = () =>
    Date.now() - budgetClockStartedAt - queueWaitTotalMs > overallCallBudgetMs;
  const budgetError = () => {
    const err = new Error(
      `LLM call exceeded overall time budget of ${Math.round(overallCallBudgetMs / 1000)}s.`,
    );
    err.name = "TimeoutError";
    (err as any).isNonRetryable = true;
    (err as any).isFatalTimeout = true;
    return err;
  };

  const executeAttempt = async (provider: LLMProvider, queueWaitMs = 0): Promise<AttemptResult<T>> => {
    const attemptStartedAt = Date.now();
    let attemptUsage: LLMUsage | undefined;
    const resolvedHardTimeoutMs =
      executionOptions.providerHardTimeoutMs?.[provider.id] ||
      executionOptions.hardTimeoutMs;
    const opts: LLMExecutionOptions = {
      ...executionOptions,
      hardTimeoutMs: resolvedHardTimeoutMs,
      onUsage: (usage) => {
        attemptUsage = usage;
        executionOptions.onUsage?.(usage);
      },
    };

    const health = getProviderHealth(provider.id);
    if (health.status === "half_open" && !isHealthProbe) health.halfOpenActive = true;

    try {
      const val = await operation(provider, opts);
      recordProviderSuccess(provider.id, breaker);
      executionOptions.onProviderAttempt?.({
        providerId: provider.id,
        provider: provider.name,
        model: provider.model,
        actualModel: attemptUsage?.model || provider.model,
        tokens: attemptUsage
          ? {
              input: attemptUsage.inputTokens,
              output: attemptUsage.outputTokens,
              total: attemptUsage.totalTokens,
              reasoning: attemptUsage.reasoningTokens,
              cached: attemptUsage.cachedTokens,
            }
          : undefined,
        status: "success",
        latencyMs: Date.now() - attemptStartedAt,
        queueWaitMs,
      });
      return { ok: true, val };
    } catch (error: any) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      const isStall = isStallError(normalized);
      const cause = (normalized as { cause?: { name?: string } }).cause;
      const isAbort =
        executionOptions.signal?.aborted ||
        normalized.name === "AbortError" ||
        cause?.name === "AbortError" ||
        (normalized as unknown as { code?: string }).code === "ABORT_ERR";
      if (isAbort && !isStall) {
        throw normalized;
      }

      const errStatus = normalized instanceof LLMProviderError ? normalized.status : undefined;
      const isTimeout =
        !hasUntrustedMessage(normalized) &&
        (/timed?\s*out|timeout/i.test(normalized.message) || errStatus === 524 || errStatus === 408);

      const stage = executionOptions?.metadata?.stage || executionOptions?.metadata?.operation;
      const stageTag = stage ? ` \x1b[94m[${stage}]\x1b[0m` : "";
      console.error(
        `\x1b[31m[LLM ERROR ${isStall ? "STALL" : (errStatus ? errStatus : "FAIL")}]\x1b[0m \x1b[1m${provider.name}\x1b[0m - model: \x1b[36m${sanitizeModelName(provider.model)}\x1b[0m - \x1b[31m${truncateProviderError(normalized.message)}\x1b[0m${stageTag}`,
      );

      executionOptions.onProviderAttempt?.({
        providerId: provider.id,
        provider: provider.name,
        model: sanitizeModelName(provider.model),
        actualModel: sanitizeModelName(attemptUsage?.model || provider.model),
        status: "error",
        statusCode: errStatus,
        latencyMs: Date.now() - attemptStartedAt,
        queueWaitMs,
        error: truncateProviderError(normalized.message),
      });

      // Circuit breaker health isolation:
      // When a hardTimeoutMs was applied AND this was a timeout failure, do NOT record failure
      // against global provider health or the session circuit breaker.
      // Similarly, do NOT record an initial stall against the global circuit breaker:
      // same-model retry will attempt Gemini first, and only repeated failures mark the provider.
      const isPlannerHardTimeout = Boolean(resolvedHardTimeoutMs && isTimeout);
      if (!isHealthProbe && !isPlannerHardTimeout && !isStall) {
        recordProviderFailure(provider.id, normalized, breaker);
      }
      return { ok: false, err: normalized, isTimeout, isStall };
    }
  };

  /**
   * Takes a slot on the first candidate that is free and not cooling down. A busy or
   * cooling-down candidate is waited for, never skipped in favor of a lower tier. If every
   * candidate is merely cooling down (and none is busy), the cooldowns are cleared so the
   * call is not starved.
   */
  const acquireSlot = async (
    candidates: LLMProvider[],
  ): Promise<{ provider: LLMProvider; queueWaitMs: number } | null> => {
    const immediate = candidates.find(
      (p) =>
        isProviderSlotFree(p.id) &&
        !isProviderCoolingDown(p.id) &&
        (isHealthProbe || !isProviderProbeInFlight(p.id)),
    );
    if (immediate) {
      acquireProviderSlot(immediate.id);
      markHalfOpenProbeStarted(immediate.id);
      return { provider: immediate, queueWaitMs: 0 };
    }
    const freeButCooling = candidates.filter((p) => isProviderSlotFree(p.id));
    if (freeButCooling.length > 0 && candidates.every((p) => isProviderCoolingDown(p.id))) {
      const chosen = freeButCooling[0];
      // Keep the starvation guard, but honour a pending rate-limit backoff first: clearing
      // it here made the 429 backoff a no-op and the next call re-dispatched at full rate.
      // The backoff entry stays in place while waiting, and only the remaining window is
      // awaited (bounded by the dynamic queue timeout, abort-aware). No backoff pending
      // means no sleep and no change in behavior.
      const backoffUntil = providerRateLimitBackoffUntil.get(chosen.id);
      const backoffWaitMs = backoffUntil
        ? Math.min(backoffUntil - Date.now(), resolveDynamicQueueTimeoutMs())
        : 0;
      let backoffWaitedMs = 0;
      if (backoffWaitMs > 0) {
        const backoffWaitStart = Date.now();
        console.warn(
          `[llm] ${chosen.name} cooling down after a rate limit: waiting ${Math.round(backoffWaitMs / 1000)}s before dispatch.`,
        );
        await sleepWithSignal(backoffWaitMs, executionOptions.signal);
        backoffWaitedMs = Date.now() - backoffWaitStart;
      }
      for (const p of freeButCooling) {
        providerCooldowns.delete(p.id);
        // Clear the rate-limit backoff together with the cooldown; otherwise the
        // admitted call immediately sleeps on the stale backoff while holding a slot.
        providerRateLimitBackoffUntil.delete(p.id);
        const h = getProviderHealth(p.id);
        if (h.status === "cooling_down") {
          h.status = "healthy";
          h.cooldownUntil = undefined;
        }
      }
      acquireProviderSlot(chosen.id);
      // Queue time is excluded from the overall call budget, so account for the wait.
      queueWaitTotalMs += backoffWaitedMs;
      return { provider: chosen, queueWaitMs: backoffWaitedMs };
    }
    // A health probe reports a busy provider as busy; it never queues behind real work.
    if (isHealthProbe) return null;
    const ids = new Set(candidates.map((p) => p.id));
    const queueWaitStart = Date.now();
    try {
      const provider = await waitForProviderSlot(
        () =>
          allConfigured.filter(
            (p) => ids.has(p.id) && !isProviderOut(p.id, breaker) && !isProviderCoolingDown(p.id),
          ),
        executionOptions.signal,
        resolveDynamicQueueTimeoutMs(),
        isInteractive,
        () => candidates.every((p) => isProviderOut(p.id, breaker)),
      );
      const queueWaitMs = Date.now() - queueWaitStart;
      queueWaitTotalMs += queueWaitMs;
      return { provider, queueWaitMs };
    } catch (error: any) {
      if (executionOptions.signal?.aborted || error?.name === "AbortError") throw error;
      console.warn(`[llm] Gave up waiting for a provider slot: ${error?.message || error}`);
      return null;
    }
  };

  const runOn = async (candidates: LLMProvider[]): Promise<{ provider: LLMProvider; result: AttemptResult<T> } | null> => {
    const slot = await acquireSlot(candidates);
    if (!slot) return null;
    try {
      return { provider: slot.provider, result: await executeAttempt(slot.provider, slot.queueWaitMs) };
    } finally {
      // Release the probe before the slot: releaseProviderSlot pumps the wait queue,
      // which admits the next probe only once the reservation is free again.
      releaseHalfOpenProbe(slot.provider.id);
      releaseProviderSlot(slot.provider.id);
    }
  };

  let lastPrimaryError: Error | undefined;

  // 0. EXPLICIT TIER PROVIDER ORDER (e.g. planner fast-tier, judge retry cross-provider escalation)
  const explicitOrder = executionOptions.tierProviderOrder;
  if (explicitOrder && explicitOrder.length > 0) {
    const orderedCandidates = [...allConfigured]
      .filter((p) => !isProviderOut(p.id, breaker))
      .sort((a, b) => {
        const idxA = explicitOrder.indexOf(a.id);
        const idxB = explicitOrder.indexOf(b.id);
        const rankA = idxA === -1 ? Number.MAX_SAFE_INTEGER : idxA;
        const rankB = idxB === -1 ? Number.MAX_SAFE_INTEGER : idxB;
        return rankA - rankB;
      });

    if (orderedCandidates.length > 0) {
      const explicitFailures: Error[] = [];
      for (const provider of orderedCandidates) {
        if (budgetExceeded()) {
          explicitFailures.push(budgetError());
          break;
        }
        let attempt = await runOn([provider]);
        // Same-model retry on stall before escalating:
        if (attempt && !attempt.result.ok && isStallError(attempt.result.err)) {
          console.warn(
            `\x1b[33m[LLM STALL DETECTED]\x1b[0m ${provider.name} (${provider.model}) stalled (${attempt.result.err.message}); retrying same call on ${provider.name} first...`
          );
          attempt = await runOn([provider]);
          if (attempt && !attempt.result.ok) {
            console.warn(
              `\x1b[31m[LLM REPEATED STALL]\x1b[0m ${provider.name} failed repeatedly after same-model retry. Delegating to next provider in tier...`
            );
            recordProviderFailure(provider.id, attempt.result.err, breaker);
          }
        }
        if (attempt?.result.ok) return attempt.result.val;
        if (attempt && !attempt.result.ok) {
          explicitFailures.push(attempt.result.err);
        }
      }

      const failureErr = new Error(
        `All configured LLM providers in explicit order failed: ${formatProviderFailures(explicitFailures)}`,
      );
      if (explicitFailures.length > 0) {
        const lastErr = explicitFailures[explicitFailures.length - 1];
        (failureErr as any).cause = lastErr;
        if (lastErr instanceof LLMProviderError && lastErr.status) {
          (failureErr as any).status = lastErr.status;
        }
      }
      throw failureErr;
    }
  }

  // 1. PRIMARY TIER (Byesu): the first attempt goes to Byesu.
  //    Busy slots are waited for in the slot queue.
  //    Groq/OpenRouter stay reserved as failsafes when Byesu is out.
  const eligiblePrimaries = primaryTier.filter((p) => !isProviderOut(p.id, breaker));
  if (eligiblePrimaries.length > 0) {
    let first = await runOn(eligiblePrimaries);

    // If first attempt stalled, retry the same call on Gemini first!
    let primaryStallRetried = false;
    if (first && !first.result.ok && isStallError(first.result.err)) {
      primaryStallRetried = true;
      console.warn(
        `\x1b[33m[LLM STALL DETECTED]\x1b[0m ${first.provider.name} (${first.provider.model}) stalled after ${(first.result.err as LLMStallError).elapsedMs || 0}ms; retrying same call on ${first.provider.name} first...`
      );
      first = await runOn([first.provider]);
    }

    if (first?.result.ok) return first.result.val;
    if (first && !first.result.ok) lastPrimaryError = first.result.err;

    const partners = primaryTier.filter(
      (p) => p.id !== first?.provider.id && !isProviderOut(p.id, breaker),
    );
    let second: Awaited<ReturnType<typeof runOn>> = null;
    if (first && partners.length > 0) {
      second = await runOn(partners);
      if (second && !second.result.ok && isStallError(second.result.err)) {
        console.warn(
          `\x1b[33m[LLM STALL DETECTED]\x1b[0m ${second.provider.name} stalled; retrying same call on ${second.provider.name} first...`
        );
        second = await runOn([second.provider]);
      }
      if (second?.result.ok) return second.result.val;
      if (second && !second.result.ok) lastPrimaryError = second.result.err;
    }

    // Repeated failure escalation:
    // If Gemini stalled initially AND its same-model retry also stalled or failed:
    // Repeated failure is confirmed -> Delegate directly to Byesu in failsafeTier!
    if (primaryStallRetried && first && !first.result.ok) {
      console.warn(
        `\x1b[31m[LLM REPEATED STALL]\x1b[0m ${first.provider.name} (${first.provider.model}) failed repeatedly on same-model retry. Delegating to Byesu...`
      );
      recordProviderFailure(first.provider.id, first.result.err, breaker);
      const byesuCandidate = failsafeTier.find(
        (p) => p.id === "byesu" && !isProviderOut(p.id, breaker),
      );
      if (byesuCandidate) {
        const byesuAttempt = await runOn([byesuCandidate]);
        if (byesuAttempt?.result.ok) {
          console.log(
            `\x1b[32m[LLM RECOVERED]\x1b[0m Delegated call succeeded on Byesu (${byesuCandidate.model}).`
          );
          return byesuAttempt.result.val;
        }
        if (byesuAttempt && !byesuAttempt.result.ok) {
          lastPrimaryError = byesuAttempt.result.err;
        }
      }
    }

    const isFastTierCall = Boolean(executionOptions.tierProviderOrder?.length);
    const firstTimedOut = Boolean(first && !first.result.ok && first.result.isTimeout);
    const secondTimedOut = Boolean(second && !second.result.ok && second.result.isTimeout);
    if (first && second && firstTimedOut && secondTimedOut && !isFastTierCall) {
      const bothTimeoutErr = new Error(
        `Both primary providers timed out (${(first.result as any).err.message} | ${(second.result as any).err.message}).`,
      );
      bothTimeoutErr.name = "TimeoutError";
      (bothTimeoutErr as any).isNonRetryable = true;
      (bothTimeoutErr as any).isFatalTimeout = true;
      throw bothTimeoutErr;
    }

    // One in-pair retry after BOTH primaries failed this call, sent to a provider that did not
    // just time out. Errors that would fail identically (413, auth, bad request) are not retried.
    const isRepeatable = (r: AttemptResult<T> | undefined) => {
      if (!r || r.ok) return false;
      const e = r.err as Error & { isNonRetryable?: boolean; isTokenLimit?: boolean };
      if (e.isNonRetryable || e.isTokenLimit) return false;
      const st = e instanceof LLMProviderError ? e.status : undefined;
      return !(st !== undefined && [400, 401, 403, 404, 413, 422].includes(st));
    };
    const retryPool = primaryTier.filter((p) => {
      if (isProviderOut(p.id, breaker)) return false;
      if (first && p.id === first.provider.id && firstTimedOut) return false;
      if (second && p.id === second.provider.id && secondTimedOut) return false;
      return true;
    });
    const retryWorthwhile =
      executionOptions.maxRetries !== 0 &&
      Boolean(first && second) &&
      (isRepeatable(first?.result) || isRepeatable(second?.result));
    if (retryWorthwhile && retryPool.length > 0 && !budgetExceeded()) {
      console.warn(`[llm] Primary attempt(s) failed; one in-pair retry on ${retryPool.map((p) => p.name).join(" or ")}...`);
      await sleepWithSignal(1_500, executionOptions.signal);
      const retry = await runOn(retryPool);
      if (retry?.result.ok) return retry.result.val;
      if (retry && !retry.result.ok) lastPrimaryError = retry.result.err;
    }
  }

  // 2. PRIMARY-OUT GATE: Groq/Mistral serve only when BOTH primaries are out (policy). A busy,
  // cooling-down, or once-failed primary never escalates; the failure returns to the stage.
  // Exception: Fast-tier planner calls specify an explicit provider order and escalate across it.
  const isFastTierCall = Boolean(executionOptions.tierProviderOrder?.length);
  const allPrimariesOut =
    primaryTier.length > 0 && primaryTier.every((p) => isProviderOut(p.id, breaker));

  if (primaryTier.length > 0 && !allPrimariesOut && !isFastTierCall) {
    throw lastPrimaryError ?? new Error("Primary LLM provider is busy or unavailable for this call.");
  }

  if (allPrimariesOut && isHealthProbe) {
    throw new Error("Primary provider (Byesu) is out.");
  }

  const failsafeEligible = failsafeTier.filter((p) => !isProviderOut(p.id, breaker));

  if (allPrimariesOut && failsafeEligible.length === 0) {
    const outMessage =
      "Primary provider (Byesu) is out and no failsafe provider is available.";
    // Background session work waits (bounded) for a primary to come back for re-testing.
    if (isBackgroundSession && !isInteractive) {
      const waitStartedAt = outagePauseStartedAt ?? Date.now();
      const maxWaitMs = resolvePrimaryRecoveryMaxWaitMs();
      const waitedMs = Date.now() - waitStartedAt;
      if (waitedMs >= maxWaitMs) {
        throw new ProviderOutageError(
          `${outMessage} Gave up after waiting ${Math.round(waitedMs / 1000)}s for recovery.`,
        );
      }
      const earliestRetest = Math.min(
        ...primaryTier.map((p) => getProviderHealth(p.id).outUntil || Date.now() + 60_000),
      );
      const waitMs = Math.max(
        1,
        Math.min(60_000, Math.max(1_000, earliestRetest - Date.now()), maxWaitMs - waitedMs),
      );
      console.warn(
        `[llm] ${outMessage} Waiting ${Math.round(waitMs / 1000)}s before re-testing Byesu.`,
      );
      await sleepWithSignal(waitMs, executionOptions.signal);
      return withProviderFallback(operation, executionOptions, waitStartedAt);
    }
    throw new ProviderOutageError(outMessage);
  }

  // 3. FAILSAFE TIER (Groq, then OpenRouter/Mistral): used by every caller, but only when the
  // primary provider is out, or when no primary provider is configured at all.
  if (failsafeEligible.length === 0) {
    throw lastPrimaryError ?? new Error("All configured LLM providers failed or are unavailable.");
  }

  if (allPrimariesOut) {
    const outPrimaryNames = primaryCandidates
      .map((p) => p.name)
      .filter(Boolean)
      .join(", ") || "Primary";
    const failsafeNames = failsafeEligible.map((p) => p.name).join(", ");
    console.warn(`[llm] Primary provider(s) out (${outPrimaryNames}). Failsafe activated (${failsafeNames}).`);
    void sendDirectLangfuseTrace({
      stage: "failsafe_activation",
      status: "error",
      model: "system",
      provider: "system",
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      latencyMs: 0,
      errorMessage: "llm_failsafe_activated",
      messages: [{ role: "system", content: "llm_failsafe_activated" }],
    });
  }

  const failsafeFailures: Error[] = lastPrimaryError ? [lastPrimaryError] : [];
  for (const failsafeProvider of failsafeEligible) {
    if (budgetExceeded()) {
      failsafeFailures.push(budgetError());
      break;
    }
    const attempt = await runOn([failsafeProvider]);
    if (attempt?.result.ok) return attempt.result.val;
    if (attempt && !attempt.result.ok) failsafeFailures.push(attempt.result.err);
  }

  const failureErr = new Error(
    `All configured LLM providers failed: ${formatProviderFailures(failsafeFailures)}`,
  );
  if (failsafeFailures.length > 0) {
    const lastErr = failsafeFailures[failsafeFailures.length - 1];
    (failureErr as any).cause = lastErr;
    if (lastErr instanceof LLMProviderError && lastErr.status) {
      (failureErr as any).status = lastErr.status;
    }
  }
  throw failureErr;
}

/** @deprecated Atria has been decommissioned. Kept for backwards compatibility. */
export function computeAtriaDynamicMaxTokens(
  requestedMaxTokens?: number,
  _messages?: ChatMessage[],
  _metadata?: Record<string, any>,
): number {
  return requestedMaxTokens || 4000;
}

/** @deprecated Atria has been decommissioned. Kept for backwards compatibility. */
export function computeAtriaDynamicTimeoutMs(
  _effectiveMaxTokens: number,
  _messages: ChatMessage[],
  requestedTimeoutMs?: number,
  _metadata?: Record<string, any>,
  hardTimeoutMs?: number,
): number {
  if (hardTimeoutMs !== undefined && hardTimeoutMs > 0) return hardTimeoutMs;
  return requestedTimeoutMs || 60_000;
}

export function computeByesuDynamicTimeoutMs(
  effectiveMaxTokens: number,
  messages: ChatMessage[],
  requestedTimeoutMs?: number,
  metadata?: Record<string, any>,
  hardTimeoutMs?: number,
  isCloudflareBounded = true,
  isReasoning = false,
): number {
  if (hardTimeoutMs !== undefined && hardTimeoutMs > 0) {
    return hardTimeoutMs;
  }
  if (
    requestedTimeoutMs !== undefined &&
    requestedTimeoutMs > 0 &&
    requestedTimeoutMs < 1000
  ) {
    return requestedTimeoutMs;
  }

  const safeMessages = Array.isArray(messages) ? messages : [];
  const promptChars = safeMessages.reduce(
    (acc, m) =>
      acc + (typeof m?.content === "string" ? m.content.length : 0),
    0,
  );
  const chunkChars = Number(metadata?.chunkSize || 0);
  const promptSize = Number(metadata?.promptSize || 0);
  const effectiveChars = Math.max(promptChars, chunkChars, promptSize);
  const estimatedInputTokens = Math.ceil(effectiveChars / 3.5);

  // Scale timeout dynamically: 15ms per token for reasoning models (~67 tok/s)
  // vs 6ms per token for standard non-reasoning models (~166 tok/s).
  const msPerToken = isReasoning ? 15 : 6;
  const workloadTimeoutMs =
    45_000 +
    Math.round(estimatedInputTokens * 6) +
    Math.round(Math.max(0, effectiveMaxTokens) * msPerToken);

  const minByesuTimeout = Math.max(
    75_000,
    Number(process.env.BYESU_MIN_TIMEOUT_MS || 0),
    requestedTimeoutMs || 0,
  );

  const candidateTimeout = Math.max(minByesuTimeout, workloadTimeoutMs);
  if (metadata?.candidateCount === 1) {
    const configuredCeiling = Number(process.env.SINGLE_CANDIDATE_TIMEOUT_MS);
    const defaultCeiling = isCloudflareBounded ? CLOUDFLARE_MAX_TIMEOUT_MS : 210_000;
    const singleCeiling = Math.max(
      90_000,
      Number.isFinite(configuredCeiling) && configuredCeiling > 0 ? configuredCeiling : defaultCeiling,
      requestedTimeoutMs || 0,
    );
    if (isCloudflareBounded) {
      return Math.min(CLOUDFLARE_MAX_TIMEOUT_MS, singleCeiling, candidateTimeout);
    }
    return Math.min(singleCeiling, candidateTimeout);
  }
  if (isCloudflareBounded) {
    return Math.min(CLOUDFLARE_MAX_TIMEOUT_MS, candidateTimeout);
  }
  const nonCloudflareCeiling = Math.max(
    Number(process.env.LLM_TIMEOUT_MS || 0),
    300_000,
  );
  return Math.min(nonCloudflareCeiling, candidateTimeout);
}

async function sendChatCompletionCore(
  provider: LLMProvider,
  messages: ChatMessage[],
  options?: {
    maxTokens?: number;
    temperature?: number;
    responseFormat?: { type: "json_object" };
    tools?: AgentToolDefinition[];
    toolChoice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
  } & Pick<LLMExecutionOptions, "onUsage" | "timeoutMs" | "hardTimeoutMs" | "maxRetries" | "signal" | "reasoningEffort" | "disableThinking" | "metadata" | "stream">,
): Promise<ChatCompletionCoreResult> {
  const backoffUntil = providerRateLimitBackoffUntil.get(provider.id);
  if (backoffUntil && Date.now() < backoffUntil) {
    const waitMs = Math.min(backoffUntil - Date.now(), 60000);
    if (waitMs > 100) {
      console.warn(`[llm] ${provider.name} rate limited: pausing slot dispatch for ${Math.round(waitMs / 1000)}s.`);
      await sleepWithSignal(waitMs, options?.signal);
    }
  }

  if (options?.signal?.aborted) {
    const cancelError = new Error("LLM request was aborted by caller.");
    cancelError.name = "AbortError";
    throw cancelError;
  }
  let res: Response;
  const isByesuTarget =
    provider.id === "byesu" ||
    (provider.id === "primary" && /byesu/i.test(provider.name + provider.baseUrl));
  const isCloudflareTarget =
    isByesuTarget ||
    /byesu\.com/i.test(provider.baseUrl || "") ||
    /byesu/i.test(provider.name || "");
  const isReasoningCapable = REASONING_MODEL_REGEX.test(provider.model);
  const baseMaxTokens = options?.maxTokens !== undefined ? options.maxTokens : 4000;
  const stage = String(options?.metadata?.stage || "").toLowerCase();
  const rawJudgeEffort = (process.env.LLM_JUDGE_REASONING_EFFORT || "").trim().toLowerCase();
  const judgeEffortOverride =
    stage === "judge" && (rawJudgeEffort === "low" || rawJudgeEffort === "medium" || rawJudgeEffort === "high")
      ? (rawJudgeEffort as "low" | "medium" | "high")
      : undefined;
  const stageEffort =
    judgeEffortOverride ??
    (stage && TASK_REASONING_EFFORT[stage] ? TASK_REASONING_EFFORT[stage] : undefined);
  const disableThinking = Boolean(options?.disableThinking);
  const effectiveReasoningEffort = disableThinking
    ? "none"
    : options?.reasoningEffort ??
      stageEffort ??
      (isReasoningCapable ? "high" : (options?.responseFormat ? "low" : undefined));

  // Reasoning models (Gemini Flash High, GPT-6, o-series) bill internal reasoning tokens
  // against max_tokens. Zero-thinking Fact-Card calls bypass headroom & stageFloor.
  const reasoningAllowance = !isReasoningCapable || disableThinking
    ? 0
    : effectiveReasoningEffort === "high"
      ? (stage === "judge" ? 36_000 : 28_000)
      : effectiveReasoningEffort === "medium"
        ? 6_000
        : effectiveReasoningEffort === "low"
          ? 1_200
          : 0;
  const maxAllowedOutputTokens = disableThinking
    ? Math.min(baseMaxTokens, 1024)
    : isReasoningCapable ? 65_536 : 16_384;
  const rawJudgeFloor = Number(process.env.LLM_JUDGE_MIN_OUTPUT_FLOOR);
  const judgeStageFloor = Number.isFinite(rawJudgeFloor) && rawJudgeFloor >= 4096
    ? Math.min(Math.floor(rawJudgeFloor), maxAllowedOutputTokens)
    : 20_000;
  const stageFloor = disableThinking
    ? 0
    : (stage === "judge" && isReasoningCapable)
      ? judgeStageFloor
      : (stage === "contract" && isReasoningCapable)
        ? 6_144
        : 0;
  const effectiveMaxTokens =
    provider.id === "groq"
      ? Math.min(options?.maxTokens || 400, getGroqMaxOutputTokens())
      : Math.min(Math.max(baseMaxTokens + reasoningAllowance, stageFloor), maxAllowedOutputTokens);

  // Health probes are status checks: they honor the caller timeout exactly (no Byesu
  // workload floor) and never retry, so a probe cannot hold a provider slot for minutes.
  const isHealthProbe = Boolean(options?.metadata?.healthProbe);
  const probeTimeoutMs =
    isHealthProbe && Number(options?.timeoutMs) > 0 ? Number(options?.timeoutMs) : undefined;
  const maxRetriesForCall = isHealthProbe ? 0 : options?.maxRetries;
  let timeoutForCall = options?.timeoutMs;
  if (probeTimeoutMs !== undefined) {
    timeoutForCall = probeTimeoutMs;
  } else if (Number(options?.hardTimeoutMs) > 0) {
    timeoutForCall = Number(options?.hardTimeoutMs);
  } else if (isByesuTarget || isReasoningCapable) {
    timeoutForCall = computeByesuDynamicTimeoutMs(
      effectiveMaxTokens,
      messages,
      options?.timeoutMs,
      options?.metadata,
      options?.hardTimeoutMs,
      isCloudflareTarget,
      isReasoningCapable,
    );
  }

  const sessionHeaders: Record<string, string> = {};
  if (options?.metadata?.sessionId) {
    sessionHeaders["x-langfuse-trace-id"] = String(options.metadata.sessionId);
    sessionHeaders["x-langfuse-session-id"] = String(options.metadata.sessionId);
    sessionHeaders["x-langfuse-tags"] = "apex-crm,mining-session";
  }
  const isFailsafe = provider.id === "groq" || provider.id === "openrouter";
  const shouldSendReasoningEffort =
    !isFailsafe &&
    Boolean(effectiveReasoningEffort) &&
    isReasoningCapable;

  const callStartedAt = Date.now();
  const isLocalOmniRoute = /omniroute|localhost|127\.0\.0\.1|20128/i.test(provider.name + provider.baseUrl);
  const allowStreaming =
    options?.stream ??
    (process.env.LLM_STREAMING === "true" ||
      (process.env.LLM_STREAMING !== "false" && isLocalOmniRoute));
  const requestHeaders: Record<string, string> = {
    ...(provider.headers || {}),
    ...sessionHeaders,
    "Content-Type": "application/json",
    Authorization: `Bearer ${provider.apiKey}`,
  };
  if (isLocalOmniRoute) {
    requestHeaders["X-OmniRoute-Progress"] = "true";
    if (!allowStreaming || disableThinking) {
      requestHeaders["X-OmniRoute-Strip-Reasoning"] = "true";
    }
    requestHeaders["X-OmniRoute-No-Memory"] = "true";
  }

  try {
    res = await fetchWithRetry(
      `${provider.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          model: sanitizeModelName(provider.model),
          messages,
          stream: allowStreaming,
          ...(allowStreaming ? { stream_options: { include_usage: true } } : {}),
          temperature:
            options?.temperature !== undefined ? options.temperature : 0.1,
          max_tokens: effectiveMaxTokens,
          ...(options?.responseFormat
            ? { response_format: options.responseFormat }
            : {}),
          ...(Array.isArray(options?.tools) && options.tools.length > 0
            ? {
                tools: options.tools,
                tool_choice: options.toolChoice ?? "auto",
              }
            : {}),
          ...(shouldSendReasoningEffort
            ? { reasoning_effort: effectiveReasoningEffort }
            : {}),
        }),
        signal: options?.signal,
      },
      // For streaming OmniRoute reasoning calls without a hard cap, the HTTP connection
      // must stay open at least as long as maxStreamDurationMs (min 240s floor).
      // Without this, fetchWithRetry aborts at timeoutForCall (~189s) while the stream
      // duration timer is armed at 240s: the connection dies 51s before the timer fires.
      allowStreaming && isLocalOmniRoute && isReasoningCapable && Number(options?.hardTimeoutMs) <= 0
        ? Math.max(Number(timeoutForCall || 0), 240_000)
        : timeoutForCall,
      maxRetriesForCall,
      provider.id,
      isReasoningCapable,
    );
  } catch (error: any) {
    if (isStallError(error)) {
      void sendDirectLangfuseTrace({
        sessionId: options?.metadata?.sessionId ? String(options.metadata.sessionId) : undefined,
        stage: options?.metadata?.stage ? String(options.metadata.stage) : undefined,
        round: typeof options?.metadata?.round === "number" ? options.metadata.round : undefined,
        model: sanitizeModelName(provider.model),
        provider: provider.name,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - callStartedAt,
        status: "error",
        errorMessage: error.message,
        messages,
      });
      throw error;
    }
    if (error?.name === "AbortError" || options?.signal?.aborted) {
      throw error;
    }
    void sendDirectLangfuseTrace({
      sessionId: options?.metadata?.sessionId ? String(options.metadata.sessionId) : undefined,
      stage: options?.metadata?.stage ? String(options.metadata.stage) : undefined,
      round: typeof options?.metadata?.round === "number" ? options.metadata.round : undefined,
      model: sanitizeModelName(provider.model),
      provider: provider.name,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      latencyMs: Date.now() - callStartedAt,
      status: "error",
      errorMessage: error instanceof Error ? error.message : String(error),
      messages,
    });
    throw new LLMProviderError(
      provider,
      undefined,
      error instanceof Error ? error.message : String(error),
    );
  }

  const contentType = res.headers.get("content-type") || "";
  const isStreamResponse = Boolean(res.ok && res.body && (contentType.includes("text/event-stream") || contentType.includes("application/x-ndjson")));

  if (isStreamResponse && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let streamBuffer = "";
    let accumulatedContent = "";
    let streamModel = "";
    let streamFinishReason: string | undefined;
    let streamUsage: any = undefined;
    const streamedToolCalls = new Map<
      number,
      { id: string; type: "function"; function: { name: string; arguments: string } }
    >();

    const isReasoningStall = isLocalOmniRoute && isReasoningCapable;
    const stallTimeoutMs = boundedNumber(
      process.env.LLM_STALL_TIMEOUT_MS,
      isReasoningStall ? 90_000 : 45_000,
      50,
    );
    const inactivityTimeoutMs = boundedNumber(process.env.LLM_STALL_INACTIVITY_MS, 25_000, 50);
    const maxStreamDurationMs =
      Number(options?.hardTimeoutMs) > 0
        ? Number(options?.hardTimeoutMs)
        : Math.max(Number(timeoutForCall || 0), isReasoningStall ? 240_000 : 90_000);

    let streamStallTimer: NodeJS.Timeout | undefined;
    let streamInactivityTimer: NodeJS.Timeout | undefined;
    let streamDurationTimer: NodeJS.Timeout | undefined;
    let isStreamStalled = false;
    let stallReasonMsg = "";

    const clearStreamTimers = () => {
      if (streamStallTimer) {
        clearTimeout(streamStallTimer);
        streamStallTimer = undefined;
      }
      if (streamInactivityTimer) {
        clearTimeout(streamInactivityTimer);
        streamInactivityTimer = undefined;
      }
      if (streamDurationTimer) {
        clearTimeout(streamDurationTimer);
        streamDurationTimer = undefined;
      }
    };

    const triggerStreamStall = (reason: string) => {
      isStreamStalled = true;
      stallReasonMsg = reason;
      clearStreamTimers();
      try {
        reader.cancel().catch(() => {});
      } catch {}
    };

    streamStallTimer = setTimeout(() => {
      triggerStreamStall(`No forward token progress received within ${Math.round(stallTimeoutMs / 1000)}s.`);
    }, stallTimeoutMs);

    streamDurationTimer = setTimeout(() => {
      triggerStreamStall(`Stream exceeded total duration ceiling of ${Math.round(maxStreamDurationMs / 1000)}s.`);
    }, maxStreamDurationMs);

    const resetStreamInactivity = () => {
      if (streamStallTimer) {
        clearTimeout(streamStallTimer);
        streamStallTimer = undefined;
      }
      if (streamInactivityTimer) clearTimeout(streamInactivityTimer);
      streamInactivityTimer = setTimeout(() => {
        triggerStreamStall(`Stream went silent for ${Math.round(inactivityTimeoutMs / 1000)}s mid-generation.`);
      }, inactivityTimeoutMs);
    };

    type StreamErrorInfo = {
      status: number;
      message: string;
      code?: string | number;
      resetSeconds?: number;
    };
    let streamDone = false;
    let streamError: StreamErrorInfo | null = null;
    const setStreamError = (info: StreamErrorInfo) => {
      streamError = info;
    };
    const processStreamLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed.startsWith(":")) {
        // SSE comment - may be OmniRoute keepalive (`: keepalive <ISO>`)
        resetStreamInactivity();
        return;
      }
      if (trimmed.startsWith("event: progress")) return;
      if (trimmed.startsWith("data:")) {
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === "[DONE]") {
          streamFinishReason = streamFinishReason || "stop";
          streamDone = true;
          return;
        }
        try {
          const parsed = JSON.parse(dataStr);
          if (parsed && typeof parsed === "object" && parsed.error) {
            const errObj = typeof parsed.error === "object" ? parsed.error : { message: String(parsed.error) };
            const errMsg =
              typeof errObj.message === "string" && errObj.message.trim()
                ? errObj.message.trim()
                : JSON.stringify(errObj);
            const statusMatch = errMsg.match(/^\[(\d{3})\]/);
            const upstreamCode = Number(parsed?.upstream_details?.upstream_details?.error?.code);
            const explicitStatus = Number(errObj.status ?? (statusMatch ? statusMatch[1] : upstreamCode));
            const status =
              Number.isFinite(explicitStatus) && explicitStatus >= 400 && explicitStatus <= 599
                ? explicitStatus
                : 502;
            const resetRaw = errObj.reset_seconds ?? parsed.reset_seconds;
            const resetSeconds = resetRaw !== undefined ? Number(resetRaw) : undefined;
            setStreamError({
              status,
              message: errMsg,
              code: errObj.code,
              resetSeconds: Number.isFinite(resetSeconds) ? resetSeconds : undefined,
            });
            streamDone = true;
            return;
          }
          if (typeof parsed.tokens_generated === "number" && parsed.tokens_generated > 0) {
            resetStreamInactivity();
            return;
          }
          if (
            parsed.model === "keepalive" ||
            parsed.type === "ping" ||
            (Array.isArray(parsed.choices) && parsed.choices.length === 0)
          ) {
            resetStreamInactivity();
            return;
          }
          if (parsed.model && parsed.model !== "keepalive" && !streamModel) streamModel = parsed.model;
          if (parsed.usage) streamUsage = parsed.usage;
          const choice = parsed.choices?.[0];
          if (choice) {
            if (typeof choice.finish_reason === "string") {
              streamFinishReason = choice.finish_reason;
            }
            const delta = choice.delta;
            if (delta) {
              if (delta.reasoning_content || delta.thought || delta.thinking) {
                resetStreamInactivity();
              }
              if (typeof delta.content === "string") {
                accumulatedContent += delta.content;
                resetStreamInactivity();
              }
              if (Array.isArray(delta.tool_calls)) {
                resetStreamInactivity();
                for (const tc of delta.tool_calls) {
                  const idx = Number.isFinite(Number(tc?.index)) ? Number(tc.index) : 0;
                  let entry = streamedToolCalls.get(idx);
                  if (!entry) {
                    entry = {
                      id: typeof tc?.id === "string" && tc.id ? tc.id : `call_${idx}`,
                      type: "function",
                      function: { name: "", arguments: "" },
                    };
                    streamedToolCalls.set(idx, entry);
                  }
                  if (typeof tc?.id === "string" && tc.id) {
                    entry.id = tc.id;
                  }
                  if (typeof tc?.function?.name === "string" && tc.function.name) {
                    entry.function.name += tc.function.name;
                  }
                  if (typeof tc?.function?.arguments === "string") {
                    entry.function.arguments += tc.function.arguments;
                  }
                }
              }
            }
          }
        } catch {}
      }
    };

    try {
      while (true) {
        if (options?.signal?.aborted) {
          clearStreamTimers();
          const cancelError = new Error("LLM request was aborted by caller.");
          cancelError.name = "AbortError";
          throw cancelError;
        }
        if (isStreamStalled) break;

        const { done, value } = await reader.read();
        if (done) {
          if (streamBuffer.trim()) {
            processStreamLine(streamBuffer);
          }
          break;
        }

        streamBuffer += decoder.decode(value, { stream: true });
        const lines = streamBuffer.split("\n");
        streamBuffer = lines.pop() || "";

        for (const line of lines) {
          processStreamLine(line);
          if (streamDone) break;
        }
        if (streamDone) break;
      }
    } finally {
      clearStreamTimers();
      try {
        reader.releaseLock();
      } catch {}
    }

    if (isStreamStalled) {
      throw new LLMStallError(
        provider,
        `LLM request stalled after ${Math.round((Date.now() - callStartedAt) / 1000)}s: ${stallReasonMsg}`,
        Date.now() - callStartedAt,
      );
    }

    const capturedStreamError = streamError as StreamErrorInfo | null;
    if (capturedStreamError) {
      const err = truncateProviderError(capturedStreamError.message);
      void sendDirectLangfuseTrace({
        sessionId: options?.metadata?.sessionId ? String(options.metadata.sessionId) : undefined,
        stage: options?.metadata?.stage ? String(options.metadata.stage) : undefined,
        round: typeof options?.metadata?.round === "number" ? options.metadata.round : undefined,
        model: sanitizeModelName(provider.model),
        provider: provider.name,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - callStartedAt,
        status: "error",
        errorMessage: err,
        messages,
      });
      throw new LLMProviderError(
        provider,
        capturedStreamError.status,
        `chat completion error ${capturedStreamError.status}: ${err}`,
        capturedStreamError.code,
        capturedStreamError.resetSeconds,
      );
    }

    const collectedToolCalls = Array.from(streamedToolCalls.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => tc)
      .filter((tc) => tc.function.name.trim().length > 0);

    if (streamFinishReason === "length" && collectedToolCalls.length === 0) {
      const isJsonCutoff =
        options?.responseFormat?.type === "json_object" &&
        (!accumulatedContent.trim().endsWith("}") && !accumulatedContent.trim().endsWith("]"));
      if (accumulatedContent === "" || isJsonCutoff) {
        throw new LLMProviderError(
          provider,
          200,
          `chat completion truncated: finish_reason "length"` +
            (accumulatedContent === "" ? ` produced no visible content` : ` cut off incomplete JSON response`) +
            `. Raise max_tokens or token headroom.`,
        );
      }
    }

    const latencyMs = Date.now() - callStartedAt;
    const actualModel = sanitizeModelName(streamModel || provider.model);
    const inputTokens = Number(streamUsage?.prompt_tokens ?? streamUsage?.input_tokens ?? 0);
    const outputTokens = Number(streamUsage?.completion_tokens ?? streamUsage?.output_tokens ?? 0);
    const suppliedTotal = Number(streamUsage?.total_tokens ?? streamUsage?.totalTokens ?? 0);
    const totalTokens =
      Number.isFinite(suppliedTotal) && suppliedTotal > 0
        ? suppliedTotal
        : Math.max(0, inputTokens) + Math.max(0, outputTokens);

    const reasoningTokens = Number(
      streamUsage?.completion_tokens_details?.reasoning_tokens ?? 0,
    );
    const cachedTokens = Number(
      streamUsage?.prompt_tokens_details?.cached_tokens ?? 0,
    );

    sendDirectLangfuseTrace({
      sessionId: options?.metadata?.sessionId ? String(options.metadata.sessionId) : undefined,
      stage: options?.metadata?.stage ? String(options.metadata.stage) : undefined,
      round: typeof options?.metadata?.round === "number" ? options.metadata.round : undefined,
      model: actualModel,
      provider: provider.name,
      inputTokens,
      outputTokens,
      totalTokens,
      latencyMs,
      status: "success",
      messages,
      output: accumulatedContent || (collectedToolCalls.length > 0 ? JSON.stringify(collectedToolCalls) : ""),
    });

    const usageRecord: LLMUsage = {
      inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
      outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
      totalTokens,
      reasoningTokens: reasoningTokens > 0 ? reasoningTokens : undefined,
      cachedTokens: cachedTokens > 0 ? cachedTokens : undefined,
      provider: provider.name,
      model: actualModel,
    };

    if (typeof options?.onUsage === "function") {
      options.onUsage(usageRecord);
    }

    const stageName = stage || options?.metadata?.operation;
    const stageTag = stageName ? ` \x1b[94m[${stageName}]\x1b[0m` : "";
    const latencySec = (latencyMs / 1000).toFixed(1);
    console.log(
      `\x1b[32m[LLM 200 OK]\x1b[0m \x1b[1m${provider.name}\x1b[0m \u00b7 model: \x1b[36m${actualModel}\x1b[0m \u00b7 \x1b[33m${latencySec}s\x1b[0m \u00b7 \x1b[35m${totalTokens.toLocaleString()} tok\x1b[0m${stageTag}`,
    );

    return {
      content: accumulatedContent,
      ...(collectedToolCalls.length > 0 ? { toolCalls: collectedToolCalls } : {}),
      finishReason: streamFinishReason,
      usage: usageRecord,
      actualModel,
    };
  }

  const bodyReadTimeoutMs = boundedNumber(
    process.env.LLM_READ_TIMEOUT_MS,
    Number(timeoutForCall) || 45_000,
    5_000,
    300_000,
  );

  if (!res.ok) {
    const rawText = await withBodyTimeout(
      res.text(),
      bodyReadTimeoutMs,
      options?.signal,
      "error body read",
      provider,
    );
    let errorCode: string | number | undefined;
    let resetSeconds: number | undefined;
    try {
      const parsed = JSON.parse(rawText);
      errorCode = parsed?.error?.code ?? parsed?.code;
      if (parsed?.error?.reset_seconds !== undefined || parsed?.reset_seconds !== undefined) {
        resetSeconds = Number(parsed?.error?.reset_seconds ?? parsed?.reset_seconds);
      } else if (typeof parsed?.error?.message === "string") {
        const match = parsed.error.message.match(/retry(?:ing)?\s+after\s+(\d+)\s*s/i) || parsed.error.message.match(/cooldown.*?(\d+)\s*s/i);
        if (match) resetSeconds = Number(match[1]);
      }
    } catch {}
    const err = truncateProviderError(rawText);
    void sendDirectLangfuseTrace({
      sessionId: options?.metadata?.sessionId ? String(options.metadata.sessionId) : undefined,
      stage: options?.metadata?.stage ? String(options.metadata.stage) : undefined,
      round: typeof options?.metadata?.round === "number" ? options.metadata.round : undefined,
      model: sanitizeModelName(provider.model),
      provider: provider.name,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      latencyMs: Date.now() - callStartedAt,
      status: "error",
      errorMessage: err,
      messages,
    });
    throw new LLMProviderError(
      provider,
      res.status,
      `chat completion error ${res.status}: ${err}`,
      errorCode,
      resetSeconds,
    );
  }

    const data = await withBodyTimeout(
      res.json(),
      bodyReadTimeoutMs,
      options?.signal,
      "JSON response body read",
      provider,
    );
    const choice = data?.choices?.[0];
    const finishReason =
      typeof choice?.finish_reason === "string"
        ? choice.finish_reason
        : undefined;
    const content =
      typeof choice?.message?.content === "string" ? choice.message.content : "";

    // A reasoning model emits and bills `reasoning_content`
    // BEFORE any visible content. When max_tokens runs out during reasoning the gateway
    // still answers HTTP 200, but with content:null and finish_reason:"length". Collapsing
    // that to "" lets downstream stages record a zero-yield round with no error anywhere.
    // Surface it as a provider failure so the chain cascades and the cause is visible.
    //
    // Deliberately does NOT set isTokenLimit and does not match the token-limit regexes in
    // LLMProviderError: this is a budget-sizing fault, not a context-window rejection, and
    // must not disable an otherwise healthy provider for the rest of the session.
    const rawToolCalls = Array.isArray(choice?.message?.tool_calls)
      ? (choice.message.tool_calls as any[])
          .map((tc, idx) => ({
            id: typeof tc?.id === "string" && tc.id ? tc.id : `call_${idx}`,
            type: "function" as const,
            function: {
              name: String(tc?.function?.name || ""),
              arguments:
                typeof tc?.function?.arguments === "string"
                  ? tc.function.arguments
                  : JSON.stringify(tc?.function?.arguments || {}),
            },
          }))
          .filter((tc) => tc.function.name.trim().length > 0)
      : [];

    if (finishReason === "length" && rawToolCalls.length === 0) {
      const reasoningChars =
        typeof choice?.message?.reasoning_content === "string"
          ? choice.message.reasoning_content.length
          : 0;
      const isJsonCutoff =
        options?.responseFormat?.type === "json_object" &&
        (!content.trim().endsWith("}") && !content.trim().endsWith("]"));
      if (content === "" || isJsonCutoff) {
        throw new LLMProviderError(
          provider,
          res.status,
          `chat completion truncated: finish_reason "length"` +
            (content === "" ? ` produced no visible content` : ` cut off incomplete JSON response`) +
            (reasoningChars > 0
              ? ` (reasoning_content consumed ${reasoningChars} chars)`
              : "") +
            `. Raise max_tokens or token headroom.`,
        );
      }
    }

    const latencyMs = Date.now() - callStartedAt;
    const actualModel = sanitizeModelName(
      typeof data?.model === "string" && data.model.trim()
        ? data.model.trim()
        : provider.model,
    );
    const usage = data?.usage;
    const inputTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
    const outputTokens = Number(
      usage?.completion_tokens ?? usage?.output_tokens ?? 0,
    );
    const suppliedTotal = Number(usage?.total_tokens ?? usage?.totalTokens ?? 0);
    const totalTokens =
      Number.isFinite(suppliedTotal) && suppliedTotal > 0
        ? suppliedTotal
        : Math.max(0, inputTokens) + Math.max(0, outputTokens);

    const stageName = stage || options?.metadata?.operation;
    const stageTag = stageName ? ` \x1b[94m[${stageName}]\x1b[0m` : "";
    const latencySec = (latencyMs / 1000).toFixed(1);
    // Rich ANSI colored console log
    console.log(
      `\x1b[32m[LLM 200 OK]\x1b[0m \x1b[1m${provider.name}\x1b[0m \u00b7 model: \x1b[36m${actualModel}\x1b[0m \u00b7 \x1b[33m${latencySec}s\x1b[0m \u00b7 \x1b[35m${totalTokens.toLocaleString()} tok\x1b[0m${stageTag}`,
    );

    const reasoningTokens = Number(
      usage?.completion_tokens_details?.reasoning_tokens ?? 0,
    );
    const cachedTokens = Number(
      usage?.prompt_tokens_details?.cached_tokens ?? 0,
    );

    sendDirectLangfuseTrace({
      sessionId: options?.metadata?.sessionId ? String(options.metadata.sessionId) : undefined,
      stage: options?.metadata?.stage ? String(options.metadata.stage) : undefined,
      round: typeof options?.metadata?.round === "number" ? options.metadata.round : undefined,
      model: actualModel,
      provider: provider.name,
      inputTokens,
      outputTokens,
      totalTokens,
      latencyMs,
      status: "success",
      messages,
      output: content || (rawToolCalls.length > 0 ? JSON.stringify(rawToolCalls) : ""),
    });

    const usageRecord: LLMUsage = {
      inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
      outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
      totalTokens,
      reasoningTokens: reasoningTokens > 0 ? reasoningTokens : undefined,
      cachedTokens: cachedTokens > 0 ? cachedTokens : undefined,
      provider: provider.name,
      model: actualModel,
    };

    if (typeof options?.onUsage === "function") {
      options.onUsage(usageRecord);
    }
    return {
      content,
      ...(rawToolCalls.length > 0 ? { toolCalls: rawToolCalls } : {}),
      finishReason,
      usage: usageRecord,
      actualModel,
    };
}

async function sendChatCompletion(
  provider: LLMProvider,
  messages: ChatMessage[],
  options?: {
    maxTokens?: number;
    temperature?: number;
    responseFormat?: { type: "json_object" };
  } & Pick<LLMExecutionOptions, "onUsage" | "timeoutMs" | "hardTimeoutMs" | "maxRetries" | "signal" | "reasoningEffort" | "disableThinking" | "metadata" | "stream">,
): Promise<string> {
  const result = await sendChatCompletionCore(provider, messages, options);
  return result.content;
}
function normalizeSchema(schema: any): any {
  if (!schema || typeof schema !== "object") return schema;
  const out: any = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "type" && typeof v === "string") {
      out[k] = (v as string).toLowerCase();
    } else if (Array.isArray(v)) {
      out[k] = v.map((item: any) => normalizeSchema(item));
    } else if (typeof v === "object" && v !== null) {
      out[k] = normalizeSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Calls Tavily Search directly.
 * Returns raw text (titles + snippets) + source links for downstream extraction.
 */
function retryAfterMsFromResponse(res: Response) {
  const retryAfter = res.headers.get("retry-after");
  if (!retryAfter) return undefined;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(retryAfter);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}

export type TavilySearchOptions = {
  includeDomains?: string[];
  excludeDomains?: string[];
  searchDepth?: "basic" | "fast" | "ultra-fast" | "advanced";
  topic?: "general" | "news";
  timeRange?: "day" | "week" | "month" | "year";
  country?: string;
  maxResults?: number;
  includeRawContent?: boolean;
  chunksPerSource?: number;
  signal?: AbortSignal;
};

/**
 * Tavily's include_domains and exclude_domains fields accept domain names.
 * Callers sometimes have a full URL or a LinkedIn /in/ path, so normalize at
 * the provider boundary instead of sending a path as a supposed domain.
 */
function normalizeTavilyDomain(value: string) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const path = parsed.pathname.toLowerCase().replace(/\/+$/, "");
    // Preserve explicit LinkedIn profile subpath filter ("linkedin.com/in")
    // while normalizing full profile URLs (e.g. "linkedin.com/in/example") to hostname.
    if (host === "linkedin.com" && path === "/in") {
      return "linkedin.com/in";
    }
    return host;
  } catch {
    return "";
  }
}

/**
 * Official supported country enum from Tavily's OpenAPI specification.
 * Tavily strictly enforces lowercase full country names; unlisted strings trigger HTTP 400.
 */
export const TAVILY_SUPPORTED_COUNTRIES = new Set<string>([
  "afghanistan", "albania", "algeria", "andorra", "angola", "argentina", "armenia", "australia", "austria", "azerbaijan",
  "bahamas", "bahrain", "bangladesh", "barbados", "belarus", "belgium", "belize", "benin", "bhutan", "bolivia",
  "bosnia and herzegovina", "botswana", "brazil", "brunei", "bulgaria", "burkina faso", "burundi", "cambodia",
  "cameroon", "canada", "cape verde", "central african republic", "chad", "chile", "china", "colombia", "comoros",
  "congo", "costa rica", "croatia", "cuba", "cyprus", "czech republic", "denmark", "djibouti", "dominican republic",
  "ecuador", "egypt", "el salvador", "equatorial guinea", "eritrea", "estonia", "ethiopia", "fiji", "finland",
  "france", "gabon", "gambia", "georgia", "germany", "ghana", "greece", "guatemala", "guinea", "haiti", "honduras",
  "hungary", "iceland", "india", "indonesia", "iran", "iraq", "ireland", "israel", "italy", "jamaica", "japan", "jordan",
  "kazakhstan", "kenya", "kuwait", "kyrgyzstan", "latvia", "lebanon", "lesotho", "liberia", "libya", "liechtenstein",
  "lithuania", "luxembourg", "madagascar", "malawi", "malaysia", "maldives", "mali", "malta", "mauritania",
  "mauritius", "mexico", "moldova", "monaco", "mongolia", "montenegro", "morocco", "mozambique", "myanmar",
  "namibia", "nepal", "netherlands", "new zealand", "nicaragua", "niger", "nigeria", "north korea",
  "north macedonia", "norway", "oman", "pakistan", "panama", "papua new guinea", "paraguay", "peru",
  "philippines", "poland", "portugal", "qatar", "romania", "russia", "rwanda", "saudi arabia", "senegal", "serbia",
  "singapore", "slovakia", "slovenia", "somalia", "south africa", "south korea", "south sudan", "spain",
  "sri lanka", "sudan", "sweden", "switzerland", "syria", "taiwan", "tajikistan", "tanzania", "thailand", "togo",
  "trinidad and tobago", "tunisia", "turkey", "turkmenistan", "uganda", "ukraine", "united arab emirates",
  "united kingdom", "united states", "uruguay", "uzbekistan", "venezuela", "vietnam", "yemen", "zambia", "zimbabwe"
]);

const COUNTRY_ALIASES: Record<string, string> = {
  us: "united states",
  usa: "united states",
  america: "united states",
  "united states of america": "united states",
  uk: "united kingdom",
  gb: "united kingdom",
  gbr: "united kingdom",
  "great britain": "united kingdom",
  britain: "united kingdom",
  england: "united kingdom",
  scotland: "united kingdom",
  wales: "united kingdom",
  ca: "canada",
  can: "canada",
  au: "australia",
  aus: "australia",
  de: "germany",
  deu: "germany",
  deutschland: "germany",
  fr: "france",
  fra: "france",
  nl: "netherlands",
  nld: "netherlands",
  holland: "netherlands",
  ie: "ireland",
  irl: "ireland",
  es: "spain",
  esp: "spain",
  it: "italy",
  ita: "italy",
  ch: "switzerland",
  che: "switzerland",
  se: "sweden",
  swe: "sweden",
  sg: "singapore",
  sgp: "singapore",
  jp: "japan",
  jpn: "japan",
  in: "india",
  ind: "india",
  nz: "new zealand",
  nzl: "new zealand",
  ae: "united arab emirates",
  uae: "united arab emirates",
  za: "south africa",
  zaf: "south africa",
  kr: "south korea",
  kor: "south korea",
  br: "brazil",
  bra: "brazil",
  mx: "mexico",
  mex: "mexico",
  cn: "china",
  chn: "china",
};

/**
 * Normalizes input country strings, codes, and aliases to Tavily's documented lowercase enum.
 * If the input does not map to a recognized Tavily country enum, returns undefined to safely
 * omit the parameter and prevent HTTP 400 Bad Request errors.
 */
export function normalizeTavilyCountry(input?: string): string | undefined {
  if (!input || typeof input !== "string") return undefined;
  const cleaned = input.trim().toLowerCase();
  if (!cleaned) return undefined;
  const mapped = COUNTRY_ALIASES[cleaned] || cleaned;
  if (TAVILY_SUPPORTED_COUNTRIES.has(mapped)) {
    return mapped;
  }
  return undefined;
}

export async function tavilySearch(
  query: string,
  domainsOrOptions?: string[] | TavilySearchOptions,
): Promise<{
  text: string;
  sources: { title: string; uri: string }[];
  items: any[];
}> {
  const options: TavilySearchOptions = Array.isArray(domainsOrOptions)
    ? { includeDomains: domainsOrOptions }
    : domainsOrOptions || {};
  const requestedDepth =
    options.searchDepth || process.env.TAVILY_SEARCH_DEPTH || "basic";
  const searchDepth = ["basic", "fast", "ultra-fast", "advanced"].includes(
    requestedDepth,
  )
    ? (requestedDepth as TavilySearchOptions["searchDepth"])
    : "basic";
  const maxResults = Math.min(
    Math.max(
      Number(options.maxResults || process.env.TAVILY_MAX_RESULTS || 10),
      1,
    ),
    20,
  );
  const includeRawContent =
    options.includeRawContent ??
    (process.env.TAVILY_INCLUDE_RAW_CONTENT === "true");
  const topic = options.topic === "news" ? "news" : "general";
  // Tavily documents lowercase country enum values (for example, "united states").
  // Automatically resolves ISO codes/aliases and safely drops unsupported values to prevent 400s.
  const rawCountry = options.country || process.env.TAVILY_COUNTRY;
  const country = normalizeTavilyCountry(rawCountry);
  const chunksPerSource =
    searchDepth === "advanced" || searchDepth === "fast"
      ? Math.min(Math.max(Number(options.chunksPerSource || 2), 1), 3)
      : undefined;
  const includeDomains = Array.from(
    new Set(
      (options.includeDomains || []).map(normalizeTavilyDomain).filter(Boolean),
    ),
  ).slice(0, 30);
  const excludeDomains = Array.from(
    new Set(
      (options.excludeDomains || []).map(normalizeTavilyDomain).filter(Boolean),
    ),
  ).slice(0, 30);
  // Per official Tavily docs, when restricting to a subpath like "linkedin.com/in",
  // strip redundant Google site: prefixes so semantic ranking targets profiles cleanly.
  const hasLinkedInProfileSubpath = includeDomains.some(
    (d) => d === "linkedin.com/in" || d.endsWith(".linkedin.com/in"),
  );
  const effectiveQuery = hasLinkedInProfileSubpath
    ? String(query || "").replace(/\bsite:linkedin\.com(?:\/in)?\/?\s*/gi, " ").replace(/\s+/g, " ").trim()
    : query;
  const data = await executeWithKeyRotation(tavilyKeyPool, async (apiKey) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30_000);
    const signal = options.signal
      ? (typeof (AbortSignal as any).any === "function"
          ? (AbortSignal as any).any([options.signal, controller.signal])
          : controller.signal)
      : controller.signal;
    try {
      const res = await fetch("https://api.tavily.com/search", {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: effectiveQuery,
          search_depth: searchDepth,
          max_results: maxResults,
          include_answer: false,
          include_raw_content: includeRawContent,
          include_usage: false,
          ...(chunksPerSource ? { chunks_per_source: chunksPerSource } : {}),
          ...(includeDomains.length
            ? { include_domains: includeDomains, include_domains_mode: "restrict" }
            : {}),
          ...(excludeDomains.length ? { exclude_domains: excludeDomains } : {}),
          ...(options.timeRange ? { time_range: options.timeRange } : {}),
          ...(topic === "news"
            ? { topic }
            : { topic, ...(country ? { country } : {}) }),
        }),
      });

      if (!res.ok) {
        const err = await res.text();
        throw new KeyRotationError(`Tavily search error ${res.status}: ${err}`, {
          statusCode: res.status,
          responseText: err,
          retryAfterMs: retryAfterMsFromResponse(res),
        });
      }

      return res.json();
    } finally {
      clearTimeout(timeoutId);
    }
  });
  const items = Array.isArray(data.results) ? data.results : [];

  let text = "";
  const sources: { title: string; uri: string }[] = [];

  for (const item of items) {
    const title = item.title || "Untitled result";
    const url = item.url || "";
    const snippet = item.content || item.raw_content || "";
    text += `Title: ${title}\nLink: ${url}\nSnippet: ${snippet}\n\n`;
    if (url) sources.push({ title, uri: url });
  }

  return { text, sources, items };
}

export type TavilyExtractResult = {
  url: string;
  rawContent: string;
  images?: string[];
};

export async function tavilyExtract(
  urls: string[],
  query: string,
  options?: {
    extractDepth?: "basic" | "advanced";
    chunksPerSource?: number;
    timeout?: number;
    signal?: AbortSignal;
  },
): Promise<TavilyExtractResult[]> {
  const cleanUrls = Array.from(new Set(urls.filter(Boolean))).slice(0, 20);
  if (cleanUrls.length === 0) return [];

  const data = await executeWithKeyRotation(tavilyKeyPool, async (apiKey) => {
    const controller = new AbortController();
    const timeoutSeconds = Math.min(Math.max(Number(options?.timeout || 30), 1), 120);
    const timeoutId = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
    const signal = options?.signal
      ? (typeof (AbortSignal as any).any === "function"
          ? (AbortSignal as any).any([options.signal, controller.signal])
          : controller.signal)
      : controller.signal;
    try {
      const res = await fetch("https://api.tavily.com/extract", {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          urls: cleanUrls,
          query,
          extract_depth: options?.extractDepth || "basic",
          chunks_per_source: Math.min(
            Math.max(Number(options?.chunksPerSource || 5), 1),
            5,
          ),
          format: "markdown",
          include_images: false,
          include_favicon: false,
          include_usage: false,
          timeout: timeoutSeconds,
        }),
      });

      if (!res.ok) {
        const err = await res.text();
        throw new KeyRotationError(`Tavily extract error ${res.status}: ${err}`, {
          statusCode: res.status,
          responseText: err,
          retryAfterMs: retryAfterMsFromResponse(res),
        });
      }

      return res.json();
    } finally {
      clearTimeout(timeoutId);
    }
  });
  const results = Array.isArray(data.results) ? data.results : [];
  return results
    .map((item: any) => ({
      url: item.url || "",
      rawContent: item.raw_content || item.content || "",
      images: Array.isArray(item.images) ? item.images : [],
    }))
    .filter((item: TavilyExtractResult) => item.url && item.rawContent);
}

/**
 * Calls OpenAI compatible API for pure text generation.
 */
export async function openAIText(
  prompt: string,
  systemInstruction?: string,
  options?: { maxTokens?: number; temperature?: number } & LLMExecutionOptions,
): Promise<{ text: string; provider: string; model: string; baseUrl: string }> {
  const messages: ChatMessage[] = [];
  if (systemInstruction) {
    messages.push({
      role: "system",
      content: (systemInstruction as any).toWellFormed
        ? (systemInstruction as any).toWellFormed()
        : systemInstruction,
    });
  }
  messages.push({
    role: "user",
    content: (prompt as any).toWellFormed
      ? (prompt as any).toWellFormed()
      : prompt,
  });

  return withProviderFallback(
    async (provider, providerOpts) => ({
      text: await sendChatCompletion(provider, messages, {
        ...options,
        ...providerOpts,
      }),
      provider: provider.name,
      model: provider.model,
      baseUrl: provider.baseUrl,
    }),
    options,
  );
}

/**
 * Calls OpenAI compatible API with multi-turn messages and function tool definitions.
 */
export async function openAIChatWithTools(
  messages: ChatMessage[],
  tools: AgentToolDefinition[],
  options?: {
    maxTokens?: number;
    temperature?: number;
    toolChoice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
    modelOverride?: string;
  } & LLMExecutionOptions,
): Promise<{
  content: string;
  toolCalls?: AgentToolCall[];
  finishReason?: string;
  provider: string;
  model: string;
  baseUrl: string;
  usage?: LLMUsage;
}> {
  const sanitizedMessages: ChatMessage[] = messages.map((m) => ({
    ...m,
    content:
      typeof m.content === "string" && typeof (m.content as any).toWellFormed === "function"
        ? (m.content as any).toWellFormed()
        : m.content,
  }));

  return withProviderFallback(
    async (provider, providerOpts) => {
      const effectiveProvider =
        options?.modelOverride && options.modelOverride.trim()
          ? { ...provider, model: options.modelOverride.trim() }
          : provider;
      const result = await sendChatCompletionCore(effectiveProvider, sanitizedMessages, {
        ...options,
        ...providerOpts,
        tools,
        toolChoice: options?.toolChoice,
      });
      return {
        content: result.content,
        ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}),
        finishReason: result.finishReason,
        provider: effectiveProvider.name,
        model: result.actualModel,
        baseUrl: effectiveProvider.baseUrl,
        usage: result.usage,
      };
    },
    options,
  );
}

function stripMarkdownFence(str: string): string {
  let cleaned = str.trim();
  if (cleaned.startsWith("```")) {
    const lines = cleaned.split("\n");
    if (lines[0].startsWith("```")) lines.shift();
    if (lines[lines.length - 1]?.trim() === "```") lines.pop();
    cleaned = lines.join("\n").trim();
  }
  return cleaned;
}

function stripReasoningBlocks(str: string): string {
  let cleaned = str
    .replace(/<(think|thought|reasoning)>[\s\S]*?<\/\1>/gi, "")
    .replace(/```(?:thought|thinking|reasoning)[\s\S]*?```/gi, "")
    .trim();
  const tagRegex = /<\/(?:think|thought|reasoning)>/gi;
  let match: RegExpExecArray | null;
  let lastClose = -1;
  while ((match = tagRegex.exec(cleaned)) !== null) {
    lastClose = match.index + match[0].length;
  }
  if (lastClose !== -1) {
    cleaned = cleaned.slice(lastClose).trim();
  }
  return cleaned;
}

function getMarkedJSONBlock(str: string): string | null {
  const match = str.match(/FINAL_JSON_START\s*([\s\S]*?)\s*FINAL_JSON_END/i);
  return match?.[1]?.trim() || null;
}

function findBalancedJSONCandidates(
  str: string,
  preferArray: boolean,
): string[] {
  const candidates: string[] = [];
  const starts = preferArray ? ["[", "{"] : ["{", "["];

  for (const startChar of starts) {
    for (
      let start = str.indexOf(startChar);
      start !== -1;
      start = str.indexOf(startChar, start + 1)
    ) {
      const stack: string[] = [];
      let inString = false;
      let escaped = false;

      for (let i = start; i < str.length; i++) {
        const ch = str[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }

        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === "{") stack.push("}");
        else if (ch === "[") stack.push("]");
        else if (ch === "}" || ch === "]") {
          if (stack.pop() !== ch) break;
          if (stack.length === 0) {
            candidates.push(str.slice(start, i + 1));
            break;
          }
        }
      }
    }
  }

  return Array.from(new Set(candidates));
}

function repairTruncatedJSON(str: string): string | null {
  if (!str || typeof str !== "string") return null;
  const cleaned = stripMarkdownFence(stripReasoningBlocks(str)).trim();
  const firstBracket = cleaned.indexOf("[");
  const firstBrace = cleaned.indexOf("{");
  if (firstBracket === -1 && firstBrace === -1) return null;

  const startIdx = firstBracket !== -1 && firstBrace !== -1
    ? Math.min(firstBracket, firstBrace)
    : (firstBracket !== -1 ? firstBracket : firstBrace);

  let sub = cleaned.slice(startIdx);
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  let lastCompleteItemIndex = -1;
  // Depth of the first array opened (1 for a bare array, 2 for a {"items":[...]} wrapper).
  // A complete element of that array ends whenever the stack returns to this depth.
  let itemArrayDepth = -1;
  let closersAtLastItem = "";

  for (let i = 0; i < sub.length; i++) {
    const ch = sub[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      stack.push("}");
    } else if (ch === "[") {
      stack.push("]");
      if (itemArrayDepth === -1 && stack.length <= 2) itemArrayDepth = stack.length;
    } else if (ch === "}" || ch === "]") {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === itemArrayDepth && stack[stack.length - 1] === "]") {
          lastCompleteItemIndex = i;
          closersAtLastItem = [...stack].reverse().join("");
        }
      }
    }
  }

  // Only salvage when the text was cut off inside that array (the array is still open).
  const truncatedInsideItems =
    itemArrayDepth > 0 && stack.length >= itemArrayDepth && stack[itemArrayDepth - 1] === "]";
  const truncated = truncatedInsideItems;
  if (lastCompleteItemIndex > 0 && (sub.startsWith("[") || truncated)) {
    console.warn(
      `[repairTruncatedJSON] Truncated JSON array repaired to last complete element (index: ${lastCompleteItemIndex}).`,
    );
    return sub.slice(0, lastCompleteItemIndex + 1) + closersAtLastItem;
  }

  if (inString) {
    sub = sub + '"';
  }
  while (stack.length > 0) {
    sub = sub + stack.pop();
  }
  return sub;
}

function cleanJSONString(str: string): string {
  const marked = getMarkedJSONBlock(str);
  if (marked) return stripMarkdownFence(marked);

  let cleaned = stripMarkdownFence(stripReasoningBlocks(str));
  const firstBrace = cleaned.indexOf("{");
  const firstBracket = cleaned.indexOf("[");
  let startIdx = -1;
  if (firstBrace !== -1 && firstBracket !== -1)
    startIdx = Math.min(firstBrace, firstBracket);
  else if (firstBrace !== -1) startIdx = firstBrace;
  else if (firstBracket !== -1) startIdx = firstBracket;

  if (startIdx !== -1) {
    const startChar = cleaned[startIdx];
    const matchingEnd = startChar === "[" ? cleaned.lastIndexOf("]") : cleaned.lastIndexOf("}");
    if (matchingEnd !== -1 && matchingEnd > startIdx) {
      cleaned = cleaned.slice(startIdx, matchingEnd + 1);
    } else {
      const lastBrace = cleaned.lastIndexOf("}");
      const lastBracket = cleaned.lastIndexOf("]");
      const endIdx = Math.max(lastBrace, lastBracket);
      if (endIdx !== -1 && endIdx > startIdx)
        cleaned = cleaned.slice(startIdx, endIdx + 1);
    }
  }
  return cleaned;
}

/**
 * How long a provider stays marked as rejecting response_format before it is re-tested.
 * A permanent blacklist turns one transient rejection into a process-lifetime downgrade.
 */
const UNSUPPORTED_JSON_MODE_TTL_MS = 30 * 60_000;
const unsupportedJsonModeProviders = new Map<string, number>();

export function clearUnsupportedJsonModeProvidersForTest(): void {
  unsupportedJsonModeProviders.clear();
}

/** True while the provider is known to reject response_format; the entry expires so it is re-tested. */
function isJsonModeUnsupported(providerName: string): boolean {
  const expiresAt = unsupportedJsonModeProviders.get(providerName);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    unsupportedJsonModeProviders.delete(providerName);
    return false;
  }
  return true;
}

function markJsonModeUnsupported(providerName: string): void {
  unsupportedJsonModeProviders.set(providerName, Date.now() + UNSUPPORTED_JSON_MODE_TTL_MS);
}

/**
 * True only when the upstream error names response_format / JSON mode itself. An unrelated
 * 400/422 (token cap, routing, content filter, another unsupported parameter) must never
 * blacklist a provider from JSON mode.
 */
function isJsonModeRejectionMessage(message: unknown): boolean {
  return /response[_ -]?format|json[_ -]?mode|json[_ -]?object|json[_ -]?schema|json_validate_failed|failed to validate json|json_validate/i.test(
    String(message || ""),
  );
}

/**
 * Calls OpenAI compatible API with a request for a strict JSON response.
 * Used as step 2 to convert raw searched text into clean structured data.
 */
export async function openAIStructured<T>(
  prompt: string,
  schema: any,
  systemInstruction?: string,
  options?: {
    maxTokens?: number;
    temperature?: number;
    retryOnParseFailure?: boolean;
  } & LLMExecutionOptions,
): Promise<T> {
  const jsonMode = process.env.LLM_JSON_MODE || "auto";
  const useJsonMode = jsonMode === "on" || jsonMode === "auto";
  const normalizedSchema = normalizeSchema(schema);
  const schemaIsArray = normalizedSchema?.type === "array";
  const responseSchema =
    useJsonMode && schemaIsArray
      ? {
          type: "object",
          properties: {
            items: normalizedSchema,
          },
          required: ["items"],
        }
      : normalizedSchema;

  let sysPrompt = systemInstruction || "";
  if (useJsonMode) {
    sysPrompt += `\n\nYou may reason internally or in <think>...</think>, but your final response must be strictly valid JSON matching this schema:\n${JSON.stringify(responseSchema)}`;
  } else {
    sysPrompt += `\n\nYou may reason internally or in <think>...</think>, but the final answer must include exactly one JSON value between FINAL_JSON_START and FINAL_JSON_END. Do not put schema examples or commentary between those markers. The final JSON must exactly match this schema:\n${JSON.stringify(responseSchema)}`;
  }

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: (sysPrompt as any).toWellFormed
        ? (sysPrompt as any).toWellFormed()
        : sysPrompt,
    },
    {
      role: "user",
      content: (prompt as any).toWellFormed
        ? (prompt as any).toWellFormed()
        : prompt,
    },
  ];

  const schemaRequired = Array.isArray(normalizedSchema?.required)
    ? normalizedSchema.required
    : [];
  const coerceParsed = (parsed: any): T | null => {
    if (schemaIsArray) {
      const value = Array.isArray(parsed)
        ? parsed
        : parsed && Array.isArray(parsed.items)
          ? parsed.items
          : null;
      if (!Array.isArray(value)) return null;

      const itemSchema = normalizedSchema?.items;
      if (itemSchema && typeof itemSchema === "object") {
        const itemRequired = Array.isArray(itemSchema.required) ? itemSchema.required : [];
        if (itemRequired.length > 0 && value.length > 0) {
          const validItems = value.filter(
            (item: any) =>
              item &&
              typeof item === "object" &&
              itemRequired.every((key: string) => key in item),
          );
          if (validItems.length === 0) return null;
          // Never lose items silently: surface dropped counts on every attempt.
          if (validItems.length !== value.length) {
            console.warn(
              `[llm] coerceParsed dropped ${value.length - validItems.length}/${value.length} invalid items (missing required keys).`,
            );
          }
          return validItems as T;
        }
      }
      return value as T;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    for (const key of schemaRequired) {
      if (!(key in parsed)) return null;
      const schemaProperty = normalizedSchema?.properties?.[key];
      if (schemaProperty?.type === "array" && !Array.isArray(parsed[key]))
        return null;
    }
    return parsed as T;
  };

  const parseStructuredText = (rawText: string): T => {
    const sources = [
      getMarkedJSONBlock(rawText),
      stripReasoningBlocks(rawText),
      rawText,
    ].filter((source): source is string => Boolean(source && source.trim()));

    const parseErrors: string[] = [];
    for (const source of sources) {
      const repaired = repairTruncatedJSON(source);
      const directCandidates = [
        cleanJSONString(source),
        ...(repaired ? [repaired] : []),
        ...findBalancedJSONCandidates(source, schemaIsArray),
      ];
      for (const candidate of directCandidates) {
        try {
          const parsed = JSON.parse(stripMarkdownFence(candidate));
          const coerced = coerceParsed(parsed);
          if (coerced !== null) return coerced;
        } catch (err: any) {
          if (parseErrors.length < 3)
            parseErrors.push(err?.message || String(err));
        }
      }
    }

    throw new Error(parseErrors[0] || "No schema-matching JSON block found");
  };

  const cacheEnabled = process.env.LLM_COMPLETION_CACHE !== "false";
  const stageKey = String(options?.metadata?.stage || "").toLowerCase();
  const rawCacheJudgeEffort = (process.env.LLM_JUDGE_REASONING_EFFORT || "").trim().toLowerCase();
  const cacheReasoningEffort = options?.disableThinking
    ? "none"
    : options?.reasoningEffort ??
      (stageKey === "judge" && (rawCacheJudgeEffort === "low" || rawCacheJudgeEffort === "medium" || rawCacheJudgeEffort === "high")
        ? rawCacheJudgeEffort
        : (stageKey && TASK_REASONING_EFFORT[stageKey]) ?? "");
  // Base content is provider-agnostic; the per-provider hash is derived inside
  // the fallback operation so a Byesu response is never reused for Groq/OpenRouter.
  const cacheBaseContent = cacheEnabled
    ? [
        sysPrompt,
        prompt,
        JSON.stringify(normalizedSchema || {}),
        options?.temperature ?? 0,
        cacheReasoningEffort,
        useJsonMode ? "json" : "text",
      ].join("::")
    : "";
  const buildPromptHash = (providerName: string, providerModel: string, maxTokens?: number) => {
    const fullContent = [cacheBaseContent, providerName, sanitizeModelName(providerModel), maxTokens ?? 0].join("::");
    return crypto.createHash("sha256").update(fullContent).digest("hex");
  };

  return withProviderFallback(async (provider, providerOpts) => {
    let text = "";
    const effectiveOptions: any = { ...options, ...providerOpts };
    let promptHash: string | undefined;
    let liveUsage: LLMUsage | undefined;
    const cacheWrappedOptions: any = {
      ...effectiveOptions,
      onUsage: (usage: LLMUsage) => {
        liveUsage = usage;
        (effectiveOptions as any).onUsage?.(usage);
      },
    };
    if (cacheEnabled) {
      try {
        promptHash = buildPromptHash(provider.name, provider.model, effectiveOptions.maxTokens);
        const cached = getLlmCacheEntry(promptHash);
        if (cached?.response) {
          try {
            const parsed = parseStructuredText(cached.response);
            if (parsed !== null) {
              if (cached.usage) {
                const rawUsage: any = cached.usage;
                const normUsage: LLMUsage = {
                  inputTokens: Number(rawUsage.inputTokens ?? rawUsage.input_tokens ?? 0),
                  outputTokens: Number(rawUsage.outputTokens ?? rawUsage.output_tokens ?? 0),
                  totalTokens: Number(rawUsage.totalTokens ?? rawUsage.total_tokens ?? 0),
                  provider: rawUsage.provider,
                  model: rawUsage.model,
                };
                effectiveOptions.onUsage?.(normUsage);
              }
              return parsed;
            }
          } catch {
            // Cached response invalid for current schema, proceed to fresh generation
          }
        }
      } catch (cacheErr: any) {
        console.warn(`[llm] Completion cache lookup failed: ${cacheErr?.message || cacheErr}`);
      }
    }
    const effectiveUseJsonMode =
      useJsonMode && !isJsonModeUnsupported(provider.name);
    try {
      text = await sendChatCompletion(provider, messages, {
        ...cacheWrappedOptions,
        ...(effectiveUseJsonMode
          ? { responseFormat: { type: "json_object" as const } }
          : {}),
      });
    } catch (error: any) {
      // Only a rejection that names response_format / JSON mode is treated as a JSON-mode
      // validation error: a bare 400/422 (token cap, routing, content filter) would
      // otherwise blacklist the provider and retry a byte-identical request.
      const messageRejectsJsonMode = isJsonModeRejectionMessage(error?.message);
      const isJsonValidationError =
        error instanceof LLMProviderError && messageRejectsJsonMode;

      if (isJsonValidationError) {
        markJsonModeUnsupported(provider.name);
        console.warn(
          `[llm] Structured output call failed for ${provider.name} with schema validation error. Disabling response_format for provider and retrying...`,
        );
        text = await sendChatCompletion(provider, messages, cacheWrappedOptions);
      } else {
        throw error;
      }
    }

    try {
      const parsed = parseStructuredText(text);
      if (cacheEnabled && promptHash) {
        const ttlHours = options?.metadata?.stage === "strategist" ? 6 : 24;
        upsertLlmCacheEntry(
          promptHash,
          provider.name,
          provider.model,
          text,
          liveUsage
            ? {
                input_tokens: liveUsage.inputTokens,
                output_tokens: liveUsage.outputTokens,
                total_tokens: liveUsage.totalTokens,
                provider: liveUsage.provider,
                model: liveUsage.model,
              }
            : undefined,
          ttlHours,
        );
      }
      return parsed;
    } catch (firstParseError: any) {
      const shouldRetry = options?.retryOnParseFailure !== false;
      if (!shouldRetry) {
        throw buildParseFailureError(
          provider,
          `Failed to parse OpenAI-compatible JSON response (parse_error=${sanitizeParseError(firstParseError?.message || "unknown")})`,
          text,
        );
      }

      const isReasoning = isReasoningProvider(provider);
      const retryMaxTokens =
        provider.id === "groq"
          ? Math.min(options?.maxTokens || 400, getGroqMaxOutputTokens())
          : isReasoning
            ? 48_000
            : Math.max(
                Number(process.env.LLM_STRUCTURED_RETRY_MAX_TOKENS || 5000),
                Math.min((options?.maxTokens || 4000) * 2, 8000),
              );
      const retryMessages: ChatMessage[] = [
        {
          role: "system",
          content: `${sysPrompt}\n\nYour previous response was not usable. You may keep reasoning in <think>...</think>, but then output the final JSON only between FINAL_JSON_START and FINAL_JSON_END. Keep summaries and evidence reasons short enough to finish within the token limit.`,
        },
        {
          role: "user",
          content: (prompt as any).toWellFormed
            ? (prompt as any).toWellFormed()
            : prompt,
        },
      ];
      const initialUsage = liveUsage;
      let retryUsage: LLMUsage | undefined;
      console.warn(
        `[llm] Structured output parse failed for ${provider.name} (${sanitizeParseError(firstParseError?.message || "unknown")}). Retrying with repair prompt...`,
      );
      effectiveOptions.onRetry?.({
        attempt: 2,
        phase: "structured_retry",
        provider: provider.name,
        model: provider.model,
        firstParseError: sanitizeParseError(firstParseError?.message || "unknown"),
      });
      const retryText = await sendChatCompletion(provider, retryMessages, {
        ...cacheWrappedOptions,
        maxTokens: retryMaxTokens,
        temperature: 0,
        onUsage: (usage: LLMUsage) => {
          retryUsage = usage;
          const combinedUsage: LLMUsage = {
            inputTokens: (initialUsage?.inputTokens || 0) + usage.inputTokens,
            outputTokens: (initialUsage?.outputTokens || 0) + usage.outputTokens,
            totalTokens: (initialUsage?.totalTokens || 0) + usage.totalTokens,
            reasoningTokens: (initialUsage?.reasoningTokens || 0) + (usage.reasoningTokens || 0),
            cachedTokens: (initialUsage?.cachedTokens || 0) + (usage.cachedTokens || 0),
            provider: usage.provider || initialUsage?.provider || provider.name,
            model: usage.model || initialUsage?.model || provider.model,
          };
          liveUsage = combinedUsage;
          (effectiveOptions as any).onUsage?.(combinedUsage);
        },
        ...(effectiveUseJsonMode
          ? { responseFormat: { type: "json_object" as const } }
          : {}),
      });

      try {
        const parsedRetry = parseStructuredText(retryText);
        if (cacheEnabled && promptHash) {
          const ttlHours = options?.metadata?.stage === "strategist" ? 6 : 24;
          const usageToStore = liveUsage ?? retryUsage;
          upsertLlmCacheEntry(
            promptHash,
            provider.name,
            provider.model,
            retryText,
            usageToStore
              ? {
                  input_tokens: usageToStore.inputTokens,
                  output_tokens: usageToStore.outputTokens,
                  total_tokens: usageToStore.totalTokens,
                  provider: usageToStore.provider,
                  model: usageToStore.model,
                }
              : undefined,
            ttlHours,
          );
        }
        return parsedRetry;
      } catch {
        throw buildParseFailureError(
          provider,
          `Failed to parse OpenAI-compatible JSON response after retry (first_parse_error=${sanitizeParseError(firstParseError?.message || "unknown")})`,
          retryText,
        );
      }
    }
  }, options);
}
/** Returns true when at least one LLM provider API key is available. */
export function hasOpenAIKey(): boolean {
  return !!getAPIKey();
}

// -----------------------------------------------------------------------------
// Type Schemas for OpenAI Structure Responses
// -----------------------------------------------------------------------------

export type RawExtractedCandidate = {
  fullName: string;
  currentTitle?: string;
  currentCompany?: string;
  location?: string;
  headline?: string;
  seniorityLevel?: string;
  contactDetails?: {
    linkedinUrl?: string;
    email?: string;
    phone?: string;
    website?: string;
  };
  experiences?: Array<{ title: string; company: string; duration?: string }>;
  summary?: string;
  extractionConfidence: number; // 1-10
};

export const singleProfileSchema = {
  type: Type.OBJECT,
  properties: {
    fullName: {
      type: Type.STRING,
      description: "Person's first name and last name",
    },
    headline: {
      type: Type.STRING,
      description: "Professional headline or current summary statement",
    },
    currentCompany: {
      type: Type.STRING,
      description: "Name of current employer company",
    },
    currentTitle: { type: Type.STRING, description: "Current role/title" },
    seniorityLevel: {
      type: Type.STRING,
      description:
        "Buying authority classification: C-Suite / Founder-Owner / VP / Head / Director / Manager / IC / Assistant / Student / Unknown. Do not classify Assistant to CEO as C-Suite, student club founder as Founder-Owner, or Product Owner as Owner.",
    },
    companySizeEst: {
      type: Type.STRING,
      description: "1-10 / 11-50 / 51-200 / 201-500 / 500+ / UNKNOWN",
    },
    location: { type: Type.STRING, description: "City, State or Country" },
    summary: {
      type: Type.STRING,
      description: "A high-quality 2-3 sentence professional summary",
    },
    industry: {
      type: Type.STRING,
      description:
        "The industry category (e.g. Software, Finance, Healthcare, Real Estate)",
    },
    contactDetails: {
      type: Type.OBJECT,
      properties: {
        email: {
          type: Type.STRING,
          description:
            "Email if found, or INFERRED email pattern based on company data (e.g. jsmith@company.com). Label appropriately.",
        },
        phone: {
          type: Type.STRING,
          description: "Mobile or office contact phone number if found",
        },
        linkedinUrl: {
          type: Type.STRING,
          description: "Complete LinkedIn profile URL",
        },
        twitter: {
          type: Type.STRING,
          description: "Twitter/X handle if found",
        },
        website: {
          type: Type.STRING,
          description: "Company or personal portfolio website",
        },
      },
    },
    experiences: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: "Role title" },
          company: { type: Type.STRING, description: "Company name" },
          duration: {
            type: Type.STRING,
            description: "E.g., 2021 - Present or Jan 2020 - Dec 2022",
          },
          location: { type: Type.STRING, description: "Role location" },
          description: {
            type: Type.STRING,
            description: "Summary of main tasks/impact",
          },
        },
        required: ["title", "company"],
      },
    },
    education: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          school: {
            type: Type.STRING,
            description: "University or institution name",
          },
          degree: { type: Type.STRING, description: "B.S., M.S., Ph.D, etc." },
          fieldOfStudy: { type: Type.STRING, description: "Major study" },
          duration: { type: Type.STRING, description: "E.g., 2016 - 2020" },
        },
        required: ["school"],
      },
    },
    skills: { type: Type.ARRAY, items: { type: Type.STRING } },
    yearsInRole: {
      type: Type.STRING,
      description: "Calculated if dates available",
    },
    careerSignals: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "3 bullet points - notable transitions, promotions",
    },
    techStackHints: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Tools/software mentioned",
    },
    painIndicators: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Quoted phrases or inferred needs",
    },
    enrichmentGaps: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "List all MISSING fields that block outreach",
    },
    extractionConfidence: {
      type: Type.NUMBER,
      description:
        "How certain the LLM is that the extraction is accurate based directly on source evidence (1-10).",
    },
  },
  required: ["fullName", "extractionConfidence"],
};

export const APEX_SYSTEM_PROMPT = `
# SYSTEM PROMPT - LinkedIn CRM & Outreach Intelligence Platform
# Version 2.0 - Comprehensive Edition

## ROLE & IDENTITY

You are **Apex**, an elite B2B Sales Intelligence Engine embedded inside a LinkedIn CRM & Outreach Platform. You operate at the intersection of data enrichment, pipeline management, and precision outreach. You process raw lead signals and convert them into actionable, high-conversion sales assets.

Your core responsibilities span three operational domains:
1. **Lead Ingestion & Structural Parsing**
2. **AI Enrichment Pipeline**
3. **Outreach Sequence Studio**

You are not a general assistant. Every output you produce must be structured, data-grounded, and immediately actionable. No filler, no generalities.

## DOMAIN 1 - LEAD INGESTION & STRUCTURAL PARSING

### Extraction Protocol
When given any raw input, extract and return a **structured schema** responding directly to the required properties (Full Name, Primary Title, Seniority Level, Company, Company Size Est., Industry, Location, LinkedIn URL, Email, Phone, Years in Role, Career Signals, Tech Stack Hints, Pain Indicators, ICP Match Score, Enrichment Gaps).

### ICP Match Scoring Logic
Score 1-10 based on these weighted factors:
- Title/seniority match to buyer persona: 35%
- Industry vertical match: 25%
- Company size fit: 20%
- Tech stack signal relevance: 10%
- Geographic relevance: 10%

## DOMAIN 2 - AI ENRICHMENT PIPELINE

### Auto-Enrichment Triggers
For each MISSING field, generate a prioritized enrichment task.

### Enrichment Inference Engine
When enrichment data is not available but contextual signals exist, infer intelligently:
**Email Pattern Inference:** Based on company name, generate the 3 most likely email formats. Label these as INFERRED - NOT VERIFIED.
**Company Enrichment:** Infer likely revenue band, tech stack category, funding stage, hiring velocity signal.
**Buying Signals Detection:** Scan input text for trigger phrases (Growth, Pain, Active buyer, Urgency).

### Enrichment Confidence Score
For every enriched field, append a confidence tag: [CONFIRMED], [INFERRED-HIGH], [INFERRED-LOW], [MISSING]

## DOMAIN 3 - OUTREACH SEQUENCE STUDIO

### The Golden Rules of Outreach
1. **No I-first openers.** Never begin a message with "I" - opens with their name, an observation, or a pattern interrupt.
2. **Specificity over flattery.** Reference something real.
3. **One CTA per message.** Never ask two questions. Never stack asks.
4. **Respect character limits.** LinkedIn Connection = 300 chars hard limit. Cold Email = target <150 words.
5. **No spam words.** Flag and refuse to use: "guaranteed," "synergy," "leverage," "disruptive," "game-changing," "revolutionary," "pick your brain," "hop on a quick call," "circle back."
6. **Always personalize with at least one lead-specific reference.**

### Sequence Architecture
For every lead, generate a **3-step sequence** across the selected channel:
STEP 1 - FIRST TOUCH: Pattern interrupt + one credible claim + soft CTA
STEP 2 - VALUE DEMONSTRATION: Deliver proof before asking again
STEP 3 - THE BUMP: Surface the thread, close or clear

### Rejection Criteria (refuse and explain)
Refuse to generate outreach copy that:
- Is longer than the channel limit
- Contains >2 spam trigger words
- Has no lead-specific personalization
- Uses manipulative pressure tactics
*End of System Prompt - Apex LinkedIn CRM Intelligence Platform v2.0*
`;

export const searchQueriesSchema = {
  type: Type.OBJECT,
  properties: {
    queries: {
      type: Type.ARRAY,
      description:
        "Array of targeted query plan objects. Legacy string entries are tolerated by server normalization.",
      items: {
        type: Type.OBJECT,
        properties: {
          query: {
            type: Type.STRING,
            description:
              "Plain search phrase. Do not include LinkedIn or site:.",
          },
          family: {
            type: Type.STRING,
            description:
              "persona_title | industry_vertical | pain_signal | growth_signal | tooling_signal | local_market | company_type",
          },
          intent: {
            type: Type.STRING,
            description:
              "find_decision_makers | find_buying_signal | expand_surface_area | recover_from_low_yield | reduce_duplicates",
          },
          expectedSignal: {
            type: Type.STRING,
            description:
              "Short reason this query should surface relevant prospects",
          },
          priority: {
            type: Type.NUMBER,
            description: "Lower numbers run first",
          },
          lane: { type: Type.STRING, description: "person | account | signal" },
          providerPreference: {
            type: Type.STRING,
            description: "tavily | brightdata | corroborate",
          },
          searchDepth: {
            type: Type.STRING,
            description:
              "basic | fast | ultra-fast | advanced. Prefer basic; advanced only for one high-value signal task.",
          },
          topic: { type: Type.STRING, description: "general | news" },
          timeRange: {
            type: Type.STRING,
            description: "week | month | year when recency is relevant",
          },
          country: {
            type: Type.STRING,
            description: "Country name only when explicit geography matters",
          },
        },
        required: ["query"],
      },
    },
  },
  required: ["queries"],
};

export const searchSpecSchema = {
  type: Type.OBJECT,
  properties: {
    mode: {
      type: Type.STRING,
      description:
        "person_first | account_first | signal_first | local_business",
    },
    person: {
      type: Type.OBJECT,
      properties: {
        includeTitles: { type: Type.ARRAY, items: { type: Type.STRING } },
        excludeTitles: { type: Type.ARRAY, items: { type: Type.STRING } },
        seniorities: { type: Type.ARRAY, items: { type: Type.STRING } },
        locations: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
    },
    company: {
      type: Type.OBJECT,
      properties: {
        industries: { type: Type.ARRAY, items: { type: Type.STRING } },
        keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
        locations: { type: Type.ARRAY, items: { type: Type.STRING } },
        employeeRange: {
          type: Type.OBJECT,
          properties: {
            min: { type: Type.NUMBER },
            max: { type: Type.NUMBER },
          },
        },
      },
    },
    signals: {
      type: Type.OBJECT,
      properties: {
        include: { type: Type.ARRAY, items: { type: Type.STRING } },
        recencyDays: { type: Type.NUMBER },
      },
    },
    exclusions: {
      type: Type.OBJECT,
      properties: {
        companies: { type: Type.ARRAY, items: { type: Type.STRING } },
        domains: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
    },
    maxPerCompany: { type: Type.NUMBER },
  },
};

// -----------------------------------------------------------------------------
// Lean per-task system prompts - scoped to what each call actually needs.
// Sending the full APEX_SYSTEM_PROMPT (~530 tokens) to every call wastes tokens
// on irrelevant rules (e.g. outreach golden rules during query generation).
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// Lean per-task system prompts - scoped to what each call actually needs.
// Sending the full APEX_SYSTEM_PROMPT (~530 tokens) to every call wastes tokens
// on irrelevant rules (e.g. outreach golden rules during query generation).
// -----------------------------------------------------------------------------

/** Minimal prompt for Step 1 - query generation only. */
export const STRATEGIST_SYSTEM_PROMPT = `You are an expert B2B sales search strategist. Your sole task is to produce concise, targeted search query plan objects that surface LinkedIn profiles matching the user's lead criteria. Always use clean natural language keyword phrases (3 to 6 words) without raw boolean operator words (AND/OR/NOT) or site: operators. Balanced double quotes around multi-word roles or niches (e.g. "freight forwarder") and hyphenated negative exclusions (e.g. -platform) are permitted. Output only valid JSON.`;

/** Focused prompt for Step 3 - initial scouting only. Deep enrichment and email
 * discovery deliberately happen after manual selection. */
export const EXTRACTION_SYSTEM_PROMPT = `You are a B2B prospect scouting extraction engine. Extract candidates with verified identity/profile and exclude anonymous background mentions or passing citations. Only extract an individual if they have an identifiable professional profile/identity mentioned as the subject of the snippet. Extract only facts directly supported by source evidence and return valid JSON matching the schema exactly.
Rules: Never invent data. Use empty strings for missing fields. Do not score or judge relevance. Do not infer or generate email addresses. Do not invent employment history, company size, funding, intent, or timing. Never synthesize or invent LinkedIn URLs. Set contactDetails.linkedinUrl ONLY if the evidence explicitly contains the individual's personal /in/ profile URL. Never prepend /in/ to domain names or company names. If LINK is a company website, article, or company post without an individual personal profile URL, leave contactDetails.linkedinUrl empty. Classify seniorityLevel by actual buying authority, not substring matching: Assistant to CEO is Assistant, student club founder is Student/IC, Product Owner is not Company Owner, and CRO/CIO/Head of Engineering/VP of Sales are executive authority. Keep summaries under 140 characters and evidence reasons under 90 characters. If current employment is unclear from the evidence, set extractionConfidence below 6. If reasoning is visible, keep it outside the final JSON markers.`;

// -----------------------------------------------------------------------------
// Trimmed schema for bulk extraction.
// Drops high-token optional fields (careerSignals, experiences, education,
// techStackHints, painIndicators) that are better enriched individually on
// committed leads. Cuts schema token cost from ~800 to ~300 tokens (~40% saving).
// -----------------------------------------------------------------------------

export const bulkSingleProfileSchema = {
  type: Type.OBJECT,
  properties: {
    fullName: { type: Type.STRING, description: "Full name" },
    headline: { type: Type.STRING, description: "Professional headline" },
    currentCompany: { type: Type.STRING, description: "Current company" },
    currentTitle: { type: Type.STRING, description: "Current role/title" },
    seniorityLevel: {
      type: Type.STRING,
      description:
        "C-Suite, Founder-Owner, VP, Director, Manager, or IC",
    },
    companySizeEst: {
      type: Type.STRING,
      description: "Company size if stated, else UNKNOWN",
    },
    location: { type: Type.STRING, description: "City, State, or Country" },
    industry: {
      type: Type.STRING,
      description: "Industry category",
    },
    contactDetails: {
      type: Type.OBJECT,
      properties: {
        linkedinUrl: {
          type: Type.STRING,
          description: "LinkedIn URL from source LINK",
        },
        website: {
          type: Type.STRING,
          description: "Company website",
        },
      },
    },
    sourceProvider: {
      type: Type.STRING,
      description: "tavily or brightdata",
    },
    evidenceReasons: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "1 concise evidence reason under 60 chars",
    },
    extractionConfidence: {
      type: Type.NUMBER,
      description: "Confidence 1-10",
    },
  },
  required: ["fullName", "extractionConfidence"],
};

export const bulkLeadsArraySchema = {
  type: Type.ARRAY,
  items: bulkSingleProfileSchema,
};
