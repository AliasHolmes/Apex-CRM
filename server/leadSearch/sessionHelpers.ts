import {
  extractLinkedInUsername,
  normalizeLinkedInUrl,
  canonicalLinkedInIdentity,
} from "../services/linkedinEvidence.js";
import { getLeadScore, type EvidenceQuality, type LeadSourceProvider } from "./scoring.js";
import { isFlagEnabled } from "./featureFlags.js";
import { abortableSleep } from "../services/sleepUtils.js";
import { normalizeDedupeValue } from "../../src/utils/leadDedupe.js";

/**
 * Shared per-session helpers used across the discovery engine and stage
 * modules. Extracted from copy-pasted local closures so behavioral drift
 * between stages cannot recur.
 */

export type SessionEvidenceMeta = {
  evidenceBlock: string;
  evidenceQuality: EvidenceQuality;
  sourceProvider: LeadSourceProvider;
  sourceUrl: string;
  sourceQuery: string;
  sourceRound: number;
  sourceProviders?: string[];
  sourceCount?: number;
  lanes?: string[];
  corroborated?: boolean;
};

const normalizeDedupeValue = (value?: string) =>
  (value || "").trim().toLowerCase();

export function boundedNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.floor(parsed), min), max);
}

export function clampEnvInt(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = Number(process.env[name]);
  // A set-but-out-of-range value clamps to the nearest bound; only an unset or
  // non-numeric value falls back. Previously a below-min value silently fell
  // back while an above-max value clamped, which was inconsistent.
  return Number.isFinite(raw)
    ? Math.min(Math.max(Math.floor(raw), min), max)
    : fallback;
}

export function clampEnvFloat(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw)
    ? Math.min(Math.max(raw, min), max)
    : fallback;
}

/** Resolve a lead's effective score from its breakdown with legacy fallbacks. */
export function effectiveScore(lead: any): number {
  return getLeadScore(lead, 0);
}

/** Build weak fallback evidence when no retrieval evidence was recorded. */
export function buildFallbackEvidence(
  lead: any,
  promptQuery: string,
  round: number,
): SessionEvidenceMeta {
  const sourceUrl = lead?.contactDetails?.linkedinUrl || "";
  const evidenceBlock = [
    sourceUrl ? `LINK: ${sourceUrl}` : "",
    lead?.headline ? `HEADLINE: ${lead.headline}` : "",
    lead?.summary ? `SUMMARY: ${lead.summary}` : "",
    Array.isArray(lead?.evidenceReasons) ? lead.evidenceReasons.join("\n") : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    evidenceBlock,
    evidenceQuality: "weak",
    sourceProvider:
      lead?.sourceProvider === "brightdata_search" ||
      lead?.sourceProvider === "brightdata"
        ? "brightdata"
        : "tavily",
    sourceUrl,
    sourceQuery: promptQuery,
    sourceRound: round || 1,
    sourceProviders: [lead?.sourceProvider || "tavily"],
    sourceCount: 1,
    lanes: [lead?.discoveryLane || "person"],
    corroborated: false,
  };
}

/** Look up recorded evidence for a lead across all known URL key forms. */
export function findEvidenceForLead<E extends SessionEvidenceMeta>(
  lead: any,
  evidenceByUrl: Map<string, E>,
): E | undefined {
  const linkedinUrl =
    lead?.contactDetails?.linkedinUrl ||
    lead?.profile?.contactDetails?.linkedinUrl ||
    "";
  const fallbackUrl = lead?.sourceUrl || lead?.profile?.sourceUrl || "";
  const linkedinKey = canonicalLinkedInIdentity(linkedinUrl || fallbackUrl);
  const linkedinHandle = linkedinKey
    ? linkedinKey.slice("linkedin:".length)
    : (extractLinkedInUsername(linkedinUrl) || extractLinkedInUsername(fallbackUrl));

  const candidateKeys = [
    linkedinKey,
    linkedinHandle ? `linkedin.com/in/${linkedinHandle}` : "",
    normalizeLinkedInUrl(linkedinUrl),
    normalizeDedupeValue(linkedinUrl),
    linkedinUrl,
    normalizeLinkedInUrl(fallbackUrl),
    normalizeDedupeValue(fallbackUrl),
    fallbackUrl,
  ].filter(Boolean);

  for (const key of candidateKeys) {
    const found = evidenceByUrl.get(key);
    if (found) return found;
  }
  return undefined;
}

/** Increment a rejection/failure counter map by one. */
export function incrementCounter(
  counts: Record<string, number>,
  key: string,
): void {
  counts[key] = (counts[key] || 0) + 1;
}

const TRANSIENT_LLM_ERROR =
  /\b(rate.?limit|429|timeout|timed?\s*out|etimedout|econnreset|5\d\d)\b|fetch failed|socket hang up|bad gateway|service unavailable|overloaded/i;

/**
 * Errors that are structurally non-transient and must never be retried, even when the
 * message happens to contain a digit run that TRANSIENT_LLM_ERROR would otherwise match.
 *
 * A reasoning-model truncation embeds an arbitrary character count, so a count such as
 * "545" or "1500" satisfies the `5\d\d` HTTP-status heuristic. Retrying is pointless:
 * the token budget is unchanged, so the same provider truncates again on every attempt.
 * Checked first so the exclusion cannot be re-broken by rewording the count.
 */
const NON_TRANSIENT_LLM_ERROR = /chat completion truncated/i;

/** True when an LLM/provider error looks transient and worth retrying. */
export function isTransientLLMError(error: unknown): boolean {
  if (Boolean(error && (error as any).isStall === true)) return true;
  const message = error instanceof Error ? error.message : String(error || "");
  if (NON_TRANSIENT_LLM_ERROR.test(message)) return false;
  if (/stall(?:ed)?/i.test(message)) return true;
  return TRANSIENT_LLM_ERROR.test(message);
}

/**
 * Run an async task with bounded retries for transient failures only.
 * Parse/validation errors (non-transient) fail immediately. Abort-aware:
 * retries stop as soon as the signal fires.
 */
export async function runWithTransientRetry<T>(
  task: () => Promise<T>,
  options: {
    attempts?: number;
    baseDelayMs?: number;
    signal?: AbortSignal;
    onRetry?: (attempt: number, delayMs: number, error: unknown) => void;
  } = {},
): Promise<T> {
  const attempts = Math.max(1, Math.min(options.attempts ?? 1, 3));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 1500);
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      const isLastAttempt =
        attempt >= attempts ||
        !isTransientLLMError(error) ||
        options.signal?.aborted;
      if (isLastAttempt) throw error;
      let delayMs = baseDelayMs * attempt;
      if (isFlagEnabled.fullJitterRetry()) {
        delayMs = Math.floor(Math.random() * (baseDelayMs * Math.pow(2, attempt - 1)));
      }
      options.onRetry?.(attempt + 1, delayMs, error);
      await sleepWithAbort(delayMs, options.signal);
    }
  }
  throw lastError;
}

/** Abort-aware sleep that rejects immediately when the signal fires. */
export function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
  message = "Session cancelled",
): Promise<void> {
  return abortableSleep(ms, signal, message);
}

/**
 * Build a compact evidence map for a session checkpoint.
 *
 * Candidates can register up to four URL-form keys each in evidenceByUrl;
 * persisting all of them bloats checkpoint_json. This keeps ONE canonical key
 * per referenced candidate (preferring the "linkedin:<username>" form) and
 * only for leads actually being checkpointed, so restored sessions retain
 * exactly the evidence they need.
 */
export function buildCheckpointEvidence<E extends SessionEvidenceMeta>(
  evidenceByUrl: Map<string, E>,
  acceptedLeads: any[],
  cap = 100,
): Record<string, E> {
  const result: Record<string, E> = {};
  let included = 0;

  for (const lead of acceptedLeads) {
    if (included >= cap) break;
    const linkedinUrl =
      lead?.contactDetails?.linkedinUrl ||
      lead?.profile?.contactDetails?.linkedinUrl ||
      lead?.sourceUrl ||
      lead?.profile?.sourceUrl ||
      "";
    if (!linkedinUrl) continue;

    // Prefer canonical prefixed form, then normalized URL, then raw string -
    // mirroring the lookup order of findEvidenceForLead.
    const linkedinKey = canonicalLinkedInIdentity(linkedinUrl);
    const candidateKeys = [
      linkedinKey,
      normalizeLinkedInUrl(linkedinUrl),
      linkedinUrl,
    ].filter(Boolean);

    for (const key of candidateKeys) {
      const found = evidenceByUrl.get(key);
      if (found) {
        result[key] = found;
        included++;
        break;
      }
    }
  }
  return result;
}

/**
 * Compute the dynamic candidate threshold required for early stopping before
 * judging. When the judge is assumed or observed to reject a fraction of leads,
 * the collection engine must accumulate target / passRate candidates so final
 * fulfillment meets the user's requested limit.
 */
export function computeEarlyStopThreshold(
  targetLimit: number,
  passRateAssumption = 0.7,
): number {
  const safeTarget = Math.max(1, Math.floor(targetLimit || 1));
  const safeRate = Math.min(
    Math.max(Number(passRateAssumption) || 0.7, 0.3),
    1.0,
  );
  return Math.ceil((safeTarget * 1.33) / safeRate);
}

/**
 * Map evidence quality to an ordinal rank for deficit-based sorting.
 * Lower ranks represent higher information deficits (weakest evidence first).
 */
export function evidenceQualityRank(quality?: string): number {
  switch (quality) {
    case "weak":
      return 0;
    case "partial":
      return 1;
    case "cache":
      return 2;
    case "good":
      return 3;
    default:
      return 1;
  }
}

/**
 * Dedupe keys for the qualified-lead set. LinkedIn profiles are keyed by canonical identity
 * (handle), so `https://www.linkedin.com/in/Jane-Doe/`, `linkedin.com/in/jane-doe?trk=x` and a
 * scheme-less copy all collapse to one key. Raw URL strings used to be keyed verbatim, which let
 * the same person qualify twice under different spellings.
 */
export function qualifiedLeadKeys(lead: any): string[] {
  if (!lead) return [];
  const keys: string[] = [];
  if (lead.id) keys.push(`id:${lead.id}`);
  const profileUrl =
    lead.contactDetails?.linkedinUrl ||
    lead.profile?.contactDetails?.linkedinUrl ||
    lead.sourceUrl ||
    "";
  const canonical = profileUrl ? canonicalLinkedInIdentity(String(profileUrl)) : "";
  if (canonical) keys.push(canonical);
  else if (profileUrl) keys.push(`url:${normalizeDedupeValue(String(profileUrl))}`);
  return keys;
}

/**
 * Decides whether to spend one extra round chasing intent corroboration after the candidate
 * target was already met. Corroboration must be rising versus the previous round: a flat count
 * means another round is not converting, so the session stops with what it has.
 */
export function shouldRunExtraIntentRound(input: {
  intentThresholdMet: boolean;
  extraRoundsRun: number;
  intentCorroboratedCount: number;
  previousIntentCorroboratedCount: number;
  round: number;
  maxRounds: number;
  acceptedCount: number;
  candidateCeiling: number;
}): boolean {
  return (
    !input.intentThresholdMet &&
    input.extraRoundsRun < 1 &&
    input.intentCorroboratedCount > input.previousIntentCorroboratedCount &&
    input.round < input.maxRounds &&
    input.acceptedCount < input.candidateCeiling
  );
}

/** Request-scoped inputs a resumed session must replay to behave like the original run. */
export type SessionRequestContext = {
  savedSearchId?: string;
  excludeList?: string[];
  discoveryMode?: string;
  discoveryProviderMode?: string;
  parentSessionId?: string;
  deltaBrief?: string;
};

const CHECKPOINT_EXCLUDE_LIST_CAP = 1_000;

export function requestContextFromOptions(options: {
  savedSearchId?: string;
  excludeList?: unknown[];
  discoveryMode?: string;
  discoveryProviderMode?: string;
  parentSessionId?: string;
  deltaBrief?: string;
}): SessionRequestContext {
  const context: SessionRequestContext = {};
  if (options.savedSearchId) context.savedSearchId = options.savedSearchId;
  if (Array.isArray(options.excludeList)) {
    // Capped so the checkpoint (rewritten every round) stays small; a saved search re-supplies
    // its own full exclusion list from SQLite on resume.
    const exclusions = options.excludeList
      .filter((item): item is string => typeof item === "string")
      .slice(0, CHECKPOINT_EXCLUDE_LIST_CAP);
    if (exclusions.length > 0) context.excludeList = exclusions;
  }
  if (options.discoveryMode) context.discoveryMode = options.discoveryMode;
  if (options.discoveryProviderMode) context.discoveryProviderMode = options.discoveryProviderMode;
  if (options.parentSessionId) context.parentSessionId = options.parentSessionId;
  if (options.deltaBrief) context.deltaBrief = options.deltaBrief;
  return context;
}

export function resumeOptionsFromCheckpoint(checkpoint: {
  requestContext?: SessionRequestContext;
}): SessionRequestContext {
  return { ...(checkpoint?.requestContext || {}) };
}
