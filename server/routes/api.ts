import { Router } from "express";
import crypto from "crypto";
import { attachDisconnectCleanup } from "../socketGuard.js";
import {
  LEAD_STAGE_SET as leadStages,
  REVIEW_STATUS_SET as reviewStatuses,
  NEXT_ACTION_SET as nextActions,
  type Lead,
} from "../../src/types.js";
import {
  serializeLeadsToCsv,
  EXPORT_PRESETS,
  type ExportPresetId,
} from "../../src/utils/csvExport.js";
import {
  readLeadsSummary,
  readLeadsStats,
  invalidateLeadsStatsCache,
  getLeadsETag,
  getLeadsDeleteCounter,
  bumpLeadsDeleteCounter,
  readLeadsStageSummary,
  readStoredLeadById,
  hasLeadStoreBeenInitialized,
  replaceStoredLeads,
  normalizeIncomingLeads,
  getLeadsDb,
  readSearchLogDigests,
  readSearchLogById,
  readMiningSessionById,
  readMiningSessionSummaryById,
  readMiningSessions,
  readMiningSessionCheckpoint,
  readMiningSessionTokenStats,
  readResumableMiningSessions,
  deleteMiningSession,
  deleteMiningSessions,
  clearResumableMiningSessions,
  upsertMiningSession,
  LeadNotFoundError,
  LeadRevisionConflictError,
  upsertLeadInExistingTransaction,
  upsertLeadWithIdentity,
  deleteLead,
  deleteLeadInExistingTransaction,
  upsertLeadsWithIdentity,
  transferLeadIdentities,
  insertLeadActivity,
  readLeadActivities,
  upsertOutreachDraft,
  readOutreachDrafts,
  readOutreachDraftsByLeadId,
  deleteOutreachDraft,
  readSavedSearches,
  getSavedSearchExcludeList,
  upsertSavedSearch,
  deleteSavedSearch,
  recordQueryPerformance,
  recordLeadOutcome,
  readProviderUsage,
  readEngineMetrics,
  listAccounts,
  getAccountById,
  getAccountFacts,
  readLeadsByAccountId,
  listIcpSpecs,
  readMatchScoresByIcp,
} from "../db.js";
import {
  hasOpenAIKey,
  hasTavilyKey,
  tavilySearch,
  openAIStructured,
  singleProfileSchema,
  APEX_SYSTEM_PROMPT,
  searchSpecSchema,
  openAIText,
  STRATEGIST_SYSTEM_PROMPT,
  getLLMProviderSummaries,
  getProviderHealthSummaries,
  isProviderSlotFree,
  getProviderActiveSlots,
  getProviderConcurrencyLimit,
  getTavilyKeyStatus,
  truncateProviderError,
} from "../services/llm.js";
import { buildOutboundPrompt } from "../services/outboundPrompt.js";
import {
  closeBrightDataClient,
  getBrightDataStatus,
  getBrightDataCapabilities,
  isBrightDataConfigured,
} from "../services/brightdata.js";
import { isLangfuseConfigured } from "../services/langfuse.js";
import {
  buildFallbackQueryPlan as buildScoutFallbackQueryPlan,
  buildFallbackSearchSpec,
  buildRetrievalTasks,
  buildSearchSpecPrompt,
  normalizeSearchSpec,
  applyRequestedDiscoveryMode,
  type DiscoveryMode,
} from "../leadSearch/searchSpec.js";
import {
  tavilyFreeTierCapabilities,
  isProviderCreditReservationEnabled,
} from "../leadSearch/freeTier.js";
import {
  resolveDiscoveryProviderMode,
  resolveBrightDataSearchMode,
} from "../leadSearch/discoveryRouting.js";
import { enrichLeadProfile, isPlaceholderProfileValue } from "../leadSearch/profileEnrichment.js";
import { deriveDomainCluster, buildScopeKey } from "../leadSearch/adaptiveScheduler.js";
import {
  discoveryEngine,
  SessionAlreadyActiveError,
} from "../leadSearch/discoveryEngine.js";
import { sessionStreamHub } from "../services/sessionStreamHub.js";
import { executeAgentBrainDiscovery } from "../leadSearch/agentBrainRunner.js";

const router = Router();

/**
 * Minimal fixed-window limiter for endpoints that spend money (LLM, Tavily, Bright Data).
 * This is a single-user local app, so the goal is not abuse prevention - it is to stop an
 * accidental retry loop (or any caller that gets past the host guard) from hammering paid
 * providers. Counts are per-route and in-memory, so they reset on restart.
 */
const paidRouteWindows = new Map<string, { count: number; resetAt: number }>();
// Default 120/min (2/sec sustained): generous for interactive and bulk use, but still far
// below a runaway retry loop, which fires at hundreds per second.
const paidRouteLimit = (routeKey: string, maxPerMinute = 120) => {
  const limit = Math.min(
    Math.max(Number(process.env.APEX_PAID_ROUTE_LIMIT_PER_MIN || maxPerMinute) || maxPerMinute, 1),
    600,
  );
  return (_req: any, res: any, next: any): any => {
    const now = Date.now();
    const entry = paidRouteWindows.get(routeKey);
    if (!entry || now >= entry.resetAt) {
      paidRouteWindows.set(routeKey, { count: 1, resetAt: now + 60_000 });
      return next();
    }
    if (entry.count >= limit) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      return res.status(429).json({
        apiVersion: 1,
        error: `Rate limit exceeded for ${routeKey} (${limit}/min). Retry in ${retryAfter}s.`,
        retryAfter,
      });
    }
    entry.count += 1;
    return next();
  };
};

let _llmHealthCache: { result: Record<string, any>; expiresAt: number } | null =
  null;
const LLM_HEALTH_CACHE_MS = 60_000;


const isSafeSessionId = (value: string) => /^[A-Za-z0-9_-]{8,80}$/.test(value);
const isSafeLeadId = (value: string) => /^[A-Za-z0-9_-]{1,128}$/.test(value);

const isPersistableLead = (lead: unknown): lead is Record<string, any> => {
  if (!lead || typeof lead !== "object" || Array.isArray(lead)) return false;
  const value = lead as Record<string, any>;
  return Boolean(
    isSafeLeadId(String(value.id || "")) &&
    value.profile &&
    typeof value.profile === "object" &&
    !Array.isArray(value.profile) &&
    typeof value.profile.fullName === "string" &&
    leadStages.has(value.stage) &&
    (value.reviewStatus === undefined ||
      reviewStatuses.has(value.reviewStatus)) &&
    (value.nextAction === undefined || nextActions.has(value.nextAction)),
  );
};

type LeadTransitionSnapshot = { stage?: unknown; reviewStatus?: unknown } | null | undefined;

/**
 * Classifies a lead's stage/review transition into the binary outcome the learning loop
 * consumes ({positive, negative} + a detail naming what happened). Returns outcome=null for
 * transitions that carry no feedback (for example moving to SEQUENCE ACTIVE).
 */
export function classifyLeadTransition(
  previous: LeadTransitionSnapshot,
  next: { stage?: unknown; reviewStatus?: unknown },
): {
  isNewReply: boolean;
  isNewRejection: boolean;
  isNewDirectVerification: boolean;
  isNewVerification: boolean;
  outcome: { type: "positive" | "negative"; detail: string } | null;
} {
  const prevStage = previous?.stage;
  const prevReview = previous?.reviewStatus;
  const isNewReply = next.stage === "REPLIED" && prevStage !== "REPLIED";
  const isNewKeep = next.reviewStatus === "KEEP" && prevReview !== "KEEP";
  const isNewConverted = next.stage === "CONVERTED" && prevStage !== "CONVERTED";
  const isNewMeeting = next.stage === "MEETING BOOKED" && prevStage !== "MEETING BOOKED";
  const isNewReject = next.reviewStatus === "REJECT" && prevReview !== "REJECT";
  const isNewLost = next.stage === "LOST" && prevStage !== "LOST";
  const isNewDirectVerification = isNewKeep || isNewConverted || isNewMeeting;
  const isNewRejection = isNewReject || isNewLost;
  const changed = prevStage !== next.stage || prevReview !== next.reviewStatus;

  let outcome: { type: "positive" | "negative"; detail: string } | null = null;
  if (changed) {
    if (isNewReply) outcome = { type: "positive", detail: "REPLIED" };
    else if (isNewConverted) outcome = { type: "positive", detail: "CONVERTED" };
    else if (isNewMeeting) outcome = { type: "positive", detail: "MEETING BOOKED" };
    else if (isNewKeep) outcome = { type: "positive", detail: "KEEP" };
    else if (isNewLost) outcome = { type: "negative", detail: "LOST" };
    else if (isNewReject) outcome = { type: "negative", detail: "REJECT" };
  }
  return {
    isNewReply,
    isNewRejection,
    isNewDirectVerification,
    isNewVerification: isNewDirectVerification || isNewReply,
    outcome,
  };
}

/**
 * Records binary outcome rows and query performance feedback for lead stage/review transitions.
 * Shared between single-lead updates (PATCH /leads/:id) and bulk updates (POST /leads/bulk).
 */
export function recordLeadTransitionFeedback(
  previousLead: LeadTransitionSnapshot,
  storedLead: Record<string, any>,
): void {
  const transition = classifyLeadTransition(previousLead, storedLead);
  const { isNewRejection, isNewVerification } = transition;
  let outcomeNewlyRecorded = false;
  if (transition.outcome) {
    try {
      outcomeNewlyRecorded = recordLeadOutcome(
        storedLead.id,
        transition.outcome.type,
        transition.outcome.detail,
        storedLead.discoveryScopeKey,
      );
    } catch (err) {
      console.warn("[lead-outcomes] Failed to record lead outcome:", err);
    }
  }

  if (outcomeNewlyRecorded && (isNewRejection || isNewVerification)) {
    // G5: read the producing arm from top-level fields (written by
    // leadMapping) with evidence/scout fallbacks, and pass domainCluster
    // so the feedback scope key matches the scheduler retrieval key.
    const family =
      storedLead.discoveryFamily ||
      storedLead.evidence?.discoveryFamily ||
      storedLead.scout?.family ||
      "general";
    const lane =
      storedLead.discoveryLane ||
      storedLead.evidence?.discoveryLane ||
      storedLead.scout?.lane ||
      "person";
    const provider =
      storedLead.evidence?.sourceProvider || storedLead.source || "tavily";
    try {
      const briefText = `${storedLead.profile?.currentTitle || storedLead.title || ""} ${storedLead.profile?.currentCompany || storedLead.company || ""} ${storedLead.profile?.industry || ""}`;
      const domainCluster = storedLead.domainCluster || deriveDomainCluster(briefText);
      const scopeKey = storedLead.discoveryScopeKey || buildScopeKey({
        domainCluster,
        family,
        lane,
        provider,
      });
      recordQueryPerformance({
        scopeKey,
        domainCluster,
        family,
        lane,
        provider,
        runs: 0,
        outcomeRuns: 1,
        qualifiedCandidates: isNewVerification ? 1 : 0,
        hardFailedCandidates: isNewRejection ? 1 : 0,
        rescuedCandidates: 0,
      });
    } catch (err) {
      console.warn(
        "[lead-review-feedback] Failed to record query performance feedback:",
        err,
      );
    }
  }
}

/**
 * Single source for the concurrent-session cap used by both start and resume. Defaults to 1
 * (one session at a time keeps the primary provider slots from being shared), matching
 * .env.example; clamped to 1-8.
 */
export function resolveMaxConcurrentSessions(): number {
  const configured = Number(process.env.APEX_MAX_CONCURRENT_SESSIONS);
  const value = Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 1;
  return Math.min(value, 8);
}

/**
 * Agent-brain runs are dispatched by this route instead of the discovery engine, so they
 * need their own live registry: without it a second POST for the same sessionId can run
 * concurrently and overwrite the first run's terminal row, and the concurrency cap only
 * sees pipeline sessions.
 */
const activeAgentBrainSessions = new Map<string, AbortController>();

function countActiveDiscoverySessions(): number {
  return discoveryEngine.getActiveCount() + activeAgentBrainSessions.size;
}

export function parseOptionalPositiveInt(val: unknown): number | undefined {
  if (val === undefined || val === null || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

export function parseBoundedLimit(val: unknown, defaultLimit: number, maxLimit: number): number {
  const parsed = parseOptionalPositiveInt(val);
  return parsed !== undefined ? Math.min(parsed, maxLimit) : defaultLimit;
}

router.get("/leads", (req, res): any => {
  try {
    const etag = getLeadsETag(req.query);
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");

    if (req.headers["if-none-match"] === etag) {
      return res.status(304).end();
    }

    const {
      stage,
      reviewStatus,
      nextAction,
      search,
      limit,
      offset,
      summaryOnly,
      updatedSince,
    } = req.query as Record<string, string | undefined>;
    const parsedLimit =
      limit !== undefined
        ? parseBoundedLimit(limit, 50, 5000)
        : undefined;
    const parsedOffset = parseOptionalPositiveInt(offset);
    const isSummary = summaryOnly === "true";
    const deltaSince =
      typeof updatedSince === "string" && updatedSince.trim()
        ? updatedSince.trim()
        : undefined;

    // Direct JSON assembly fast-path for the default unfiltered lead list
    if (
      !stage &&
      !reviewStatus &&
      !nextAction &&
      !search &&
      !isSummary &&
      parsedLimit === undefined &&
      parsedOffset === undefined
    ) {
      const db = getLeadsDb();
      // Delta path (ADR-0013): a client with a hydration high-water mark only needs the
      // rows that changed since, so a rehydrate after a mining round transfers a few KB
      // instead of the full ~24MB payload set.
      const rows = deltaSince
        ? (db
            .prepare(
              "SELECT payload FROM leads WHERE updated_at > ? ORDER BY created_at DESC, updated_at DESC",
            )
            .all(deltaSince) as { payload: string }[])
        : (db
            .prepare(
              "SELECT payload FROM leads ORDER BY created_at DESC, updated_at DESC",
            )
            .all() as { payload: string }[]);
      const total =
        (db.prepare("SELECT COUNT(*) as count FROM leads").get() as any)
          ?.count ?? rows.length;
      const stats = readLeadsStats();
      const initialized = hasLeadStoreBeenInitialized();
      const latestUpdatedAt =
        (db.prepare("SELECT MAX(updated_at) as m FROM leads").get() as any)?.m ||
        deltaSince ||
        "";
      const validPayloads: string[] = [];
      for (const r of rows) {
        const payloadStr = typeof r.payload === "string" ? r.payload.trim() : "";
        if (payloadStr.startsWith("{") && payloadStr.endsWith("}")) {
          validPayloads.push(payloadStr);
        } else if (payloadStr) {
          try {
            validPayloads.push(JSON.stringify(JSON.parse(payloadStr)));
          } catch {}
        }
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.send(
        `{${deltaSince ? '"delta":true,' : ""}"apiVersion":1,"leads":[${validPayloads
          .join(",")}],"total":${total},"latestUpdatedAt":${JSON.stringify(
          latestUpdatedAt,
        )},"deleteCounter":${getLeadsDeleteCounter()},"stats":${JSON.stringify(
          stats,
        )},"initialized":${initialized}}`,
      );
    }

    const result = readLeadsSummary({
      stage,
      reviewStatus,
      nextAction,
      search,
      limit: parsedLimit,
      offset: parsedOffset,
      summaryOnly: isSummary,
    });

    const stats = readLeadsStats();
    res.json({
      apiVersion: 1,
      leads: result.leads,
      total: result.total,
      stats,
      initialized: hasLeadStoreBeenInitialized(),
      deleteCounter: getLeadsDeleteCounter(),
    });
  } catch (error: any) {
    console.error("Failed to read leads from SQLite:", error);
    res.status(500).json({ error: "Failed to read leads" });
  }
});

router.get("/leads/export", (req, res): any => {
  try {
    const {
      preset = "outreach",
      stage,
      reviewStatus,
      nextAction,
      search,
      ids,
    } = req.query as Record<string, string | undefined>;

    const validPreset: ExportPresetId =
      preset &&
      Object.prototype.hasOwnProperty.call(EXPORT_PRESETS, preset)
        ? (preset as ExportPresetId)
        : "outreach";

    let leadsToExport: Lead[] = [];

    if (ids && typeof ids === "string" && ids.trim()) {
      const rawIds = ids.split(",").map((s) => s.trim()).filter(Boolean);
      const uniqueIds = Array.from(new Set(rawIds));
      const MAX_EXPORT_IDS = 10_000;
      if (uniqueIds.length > MAX_EXPORT_IDS) {
        return res.status(400).json({
          error: `Too many lead IDs requested for export (maximum is ${MAX_EXPORT_IDS}).`,
        });
      }
      if (uniqueIds.length > 0) {
        const db = getLeadsDb();
        const SQLITE_CHUNK_SIZE = 900;
        const leads: Lead[] = [];
        for (let i = 0; i < uniqueIds.length; i += SQLITE_CHUNK_SIZE) {
          const chunk = uniqueIds.slice(i, i + SQLITE_CHUNK_SIZE);
          const placeholders = chunk.map(() => "?").join(",");
          const rows = db
            .prepare(`SELECT payload FROM leads WHERE id IN (${placeholders})`)
            .all(...chunk) as { payload: string }[];
          for (const r of rows) {
            try {
              leads.push(JSON.parse(r.payload));
            } catch {
              // Ignore individual malformed records
            }
          }
        }
        leadsToExport = leads;
      }
    } else {
      // readLeadsSummary clamps a single page to 5,000 rows, so page through it
      // instead of silently truncating a larger export.
      const EXPORT_PAGE_SIZE = 5000;
      const EXPORT_MAX_ROWS = 10000;
      const collected: Lead[] = [];
      let total = 0;
      for (let offset = 0; offset < EXPORT_MAX_ROWS; offset += EXPORT_PAGE_SIZE) {
        const page = readLeadsSummary({
          stage,
          reviewStatus,
          nextAction,
          search,
          limit: EXPORT_PAGE_SIZE,
          offset,
          summaryOnly: false,
        });
        total = page.total;
        collected.push(...page.leads);
        if (page.leads.length < EXPORT_PAGE_SIZE) break;
      }
      leadsToExport = collected.slice(0, EXPORT_MAX_ROWS);
      if (total > leadsToExport.length) {
        res.setHeader("X-Export-Truncated", String(total - leadsToExport.length));
      }
    }

    const csv = serializeLeadsToCsv(leadsToExport, validPreset);
    const date = new Date().toISOString().slice(0, 10);
    const filename = `apex_crm_leads_${validPreset}_${date}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-cache, no-store");
    // UTF-8 BOM so Excel on Windows detects the encoding instead of mojibaking non-ASCII.
    return res.send(`\uFEFF${csv}`);
  } catch (error: any) {
    console.error("Failed to export leads:", error);
    return res.status(500).json({ error: "Failed to export leads" });
  }
});

router.get("/leads/stats", (req, res): any => {
  try {
    const etag = getLeadsETag({ route: "stats" });
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");

    if (req.headers["if-none-match"] === etag) {
      return res.status(304).end();
    }
    const stats = readLeadsStats();
    res.json({
      apiVersion: 1,
      ...stats,
    });
  } catch (error: any) {
    console.error("Failed to read leads stats from SQLite:", error);
    res.status(500).json({ error: "Failed to read leads stats" });
  }
});

router.put("/leads", (req, res): any => {
  if (!process.env.APEX_ALLOW_LEGACY_REPLACE) {
    return res.status(405).json({
      error:
        "Bulk lead replacement is disabled. Set APEX_ALLOW_LEGACY_REPLACE=true in .env to enable it.",
      code: "LEGACY_REPLACE_DISABLED",
    });
  }
  try {
    const leads = normalizeIncomingLeads(req.body?.leads);
    if (!leads || leads.length > 1_000 || !leads.every(isPersistableLead)) {
      return res
        .status(400)
        .json({ error: "Expected up to 1,000 valid lead records." });
    }

    replaceStoredLeads(leads);
    res.json({ apiVersion: 1, success: true, count: leads.length });
  } catch (error: any) {
    console.error("Failed to persist leads to SQLite:", error);
    res.status(500).json({ error: "Failed to persist leads" });
  }
});

router.patch("/leads/:id", (req, res): any => {
  try {
    if (!isSafeLeadId(req.params.id)) {
      return res.status(400).json({ error: "Invalid lead id." });
    }
    const previousLead = readStoredLeadById(req.params.id);
    const previousStage = previousLead?.stage;
    const lead = { ...(req.body?.lead || {}), id: req.params.id };
    if (!lead.createdAt) {
      lead.createdAt = previousLead?.createdAt || new Date().toISOString();
    }
    if (!isPersistableLead(lead)) {
      return res.status(400).json({ error: "Expected a valid lead object." });
    }

    const allowCreate = req.body?.allowCreate === true;
    // allowCreate only relaxes the "must already exist" rule. An existing lead always needs
    // its revision, otherwise a concurrent edit is silently overwritten.
    if (previousLead && !Number.isInteger(lead.revision)) {
      return res.status(400).json({
        apiVersion: 1,
        error: "Integer revision is required when updating an existing lead.",
        code: "REVISION_REQUIRED",
      });
    }

    const writeResult = upsertLeadWithIdentity(lead, {
      requireExisting: !allowCreate,
      forceOverwrite: true,
    });
    const storedLead = writeResult.lead;

    if (
      !allowCreate &&
      writeResult.disposition === "duplicate" &&
      storedLead.id !== req.params.id
    ) {
      return res.status(409).json({
        apiVersion: 1,
        error:
          "Another prospect already uses this email, LinkedIn URL, or identity.",
        code: "IDENTITY_CONFLICT",
        identityKey: writeResult.identityKey,
        conflictingLeadId: storedLead.id,
      });
    }

    if (
      writeResult.disposition !== "duplicate" &&
      storedLead.stage &&
      previousStage &&
      previousStage !== storedLead.stage
    ) {
      insertLeadActivity({
        leadId: storedLead.id,
        type: "stage_change",
        fromValue: previousStage,
        toValue: storedLead.stage,
        actor: "user",
        createdAt: new Date().toISOString(),
      });
    }

    // The drawer also renders review_status_change and note rows, but nothing ever wrote
    // them, so review decisions and notes edits left no audit trail. Same actor/createdAt
    // shape as the stage_change row above, and nothing is logged when the value is
    // unchanged.
    if (writeResult.disposition !== "duplicate" && previousLead) {
      const previousReviewStatus = previousLead.reviewStatus;
      if (
        storedLead.reviewStatus &&
        previousReviewStatus &&
        previousReviewStatus !== storedLead.reviewStatus
      ) {
        insertLeadActivity({
          leadId: storedLead.id,
          type: "review_status_change",
          fromValue: String(previousReviewStatus),
          toValue: String(storedLead.reviewStatus),
          actor: "user",
          createdAt: new Date().toISOString(),
        });
      }

      const previousNotes =
        typeof previousLead.notes === "string" ? previousLead.notes : "";
      const nextNotes =
        typeof storedLead.notes === "string" ? storedLead.notes : "";
      if (previousNotes !== nextNotes) {
        insertLeadActivity({
          leadId: storedLead.id,
          type: "note",
          fromValue: previousNotes,
          toValue: nextNotes,
          actor: "user",
          createdAt: new Date().toISOString(),
        });
      }
    }

    // G17: stage/review transitions write one binary outcome row and query performance feedback;
    // shared with POST /leads/bulk so both paths agree.
    recordLeadTransitionFeedback(previousLead, storedLead);

    res.json({
      apiVersion: 1,
      success: true,
      disposition: writeResult.disposition,
      lead: storedLead,
    });
  } catch (error: any) {
    if (error instanceof LeadNotFoundError) {
      return res
        .status(409)
        .json({
          apiVersion: 1,
          error: error.message,
          code: "LEAD_NO_LONGER_EXISTS",
        });
    }
    if (error instanceof LeadRevisionConflictError) {
      return res
        .status(409)
        .json({
          apiVersion: 1,
          error: error.message,
          code: "LEAD_REVISION_CONFLICT",
          lead: error.currentLead,
        });
    }
    console.error(`Failed to upsert lead ${req.params.id} to SQLite:`, error);
    res.status(500).json({ error: "Failed to upsert lead" });
  }
});

router.delete("/leads/:id", (req, res): any => {
  try {
    if (!isSafeLeadId(req.params.id)) {
      return res.status(400).json({ error: "Invalid lead id." });
    }
    deleteLead(req.params.id);
    res.json({ apiVersion: 1, success: true });
  } catch (error: any) {
    console.error(`Failed to delete lead ${req.params.id} from SQLite:`, error);
    res.status(500).json({ error: "Failed to delete lead" });
  }
});

router.get("/leads/:id/activities", (req, res): any => {
  try {
    if (!isSafeLeadId(req.params.id)) {
      return res.status(400).json({ error: "Invalid lead id." });
    }
    const limit = parseBoundedLimit(req.query.limit, 50, 500);
    const activities = readLeadActivities(req.params.id, limit);
    res.json({ apiVersion: 1, activities });
  } catch (error: any) {
    console.error(`Failed to read lead activities for ${req.params.id}:`, error);
    res
      .status(500)
      .json({ error: "Failed to read lead activities." });
  }
});

router.post("/leads/:id/merge", (req, res): any => {
  try {
    if (!isSafeLeadId(req.params.id)) {
      return res.status(400).json({ error: "Invalid winner lead id." });
    }
    const duplicateId =
      typeof req.body?.duplicateId === "string"
        ? req.body.duplicateId.trim()
        : "";
    if (!duplicateId || !isSafeLeadId(duplicateId)) {
      return res
        .status(400)
        .json({ error: "duplicateId must be a valid lead id string." });
    }
    if (req.params.id === duplicateId) {
      return res
        .status(400)
        .json({ error: "A lead cannot be merged into itself." });
    }

    const db = getLeadsDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const winner = readStoredLeadById(req.params.id);
      const duplicate = readStoredLeadById(duplicateId);

      if (!winner) {
        db.exec("ROLLBACK");
        return res.status(404).json({ error: "Winner lead not found." });
      }
      if (!duplicate) {
        db.exec("ROLLBACK");
        return res.status(404).json({ error: "Duplicate lead not found." });
      }

      // Merge strategy: keep winner's fields; fill blanks from duplicate.
      const mergeField = <T>(winVal: T, dupVal: T): T =>
        winVal === null || winVal === undefined || winVal === ""
          ? dupVal
          : winVal;

      const mergedProfile = {
        ...duplicate.profile, // Start with duplicate as base
        ...winner.profile, // Winner fields overwrite
        // Specifically fill in any blank profile fields from duplicate:
        headline: mergeField(
          winner.profile.headline,
          duplicate.profile.headline,
        ),
        summary: mergeField(winner.profile.summary, duplicate.profile.summary),
        location: mergeField(
          winner.profile.location,
          duplicate.profile.location,
        ),
        industry: mergeField(
          winner.profile.industry,
          duplicate.profile.industry,
        ),
        seniorityLevel: mergeField(
          winner.profile.seniorityLevel,
          duplicate.profile.seniorityLevel,
        ),
        companySizeEst: mergeField(
          winner.profile.companySizeEst,
          duplicate.profile.companySizeEst,
        ),
        contactDetails: {
          ...(duplicate.profile.contactDetails || {}),
          ...(winner.profile.contactDetails || {}),
          // If winner has no email but duplicate does, use duplicate's.
          email: mergeField(
            winner.profile.contactDetails?.email,
            duplicate.profile.contactDetails?.email,
          ),
          phone: mergeField(
            winner.profile.contactDetails?.phone,
            duplicate.profile.contactDetails?.phone,
          ),
          linkedinUrl: mergeField(
            winner.profile.contactDetails?.linkedinUrl,
            duplicate.profile.contactDetails?.linkedinUrl,
          ),
        },
        skills: Array.from(
          new Set([
            ...(winner.profile.skills || []),
            ...(duplicate.profile.skills || []),
          ]),
        ),
        experiences: winner.profile.experiences?.length
          ? winner.profile.experiences
          : duplicate.profile.experiences || [],
        education: winner.profile.education?.length
          ? winner.profile.education
          : duplicate.profile.education || [],
      };

      // Union tags, deduplicated.
      const mergedTags = Array.from(
        new Set([...(winner.tags || []), ...(duplicate.tags || [])]),
      );

      const mergedLead = {
        ...winner,
        profile: mergedProfile,
        tags: mergedTags,
        notes: winner.notes || duplicate.notes || "",
        lastEnrichedAt: winner.lastEnrichedAt || duplicate.lastEnrichedAt,
        companyAccount: winner.companyAccount || duplicate.companyAccount,
        evidence: winner.evidence || duplicate.evidence,
        reviewStatus:
          mergeField(winner.reviewStatus, duplicate.reviewStatus) ||
          "UNREVIEWED",
        nextAction:
          mergeField(winner.nextAction, duplicate.nextAction) || "NONE",
      };

      // Capture every identity either lead owns before the write. The upsert prunes
      // winner identities that are not derivable from the merged profile, which would
      // otherwise drop the duplicate's alternate LinkedIn URL / name+company key and let
      // a later re-import of the merged-away prospect create a fresh duplicate.
      const preMergeIdentityKeys = (
        db
          .prepare(
            "SELECT identity_key FROM lead_identities WHERE lead_id IN (?, ?)",
          )
          .all(winner.id, duplicateId) as { identity_key: string }[]
      ).map((row) => row.identity_key);

      // Transfer first so the upsert does not see the duplicate's keys as owned by
      // another prospect and report a "duplicate" disposition.
      transferLeadIdentities(db, duplicateId, winner.id);
      const mergedWrite = upsertLeadInExistingTransaction(db, mergedLead, {
        requireExisting: true,
        forceOverwrite: true,
      });
      if (
        mergedWrite.disposition === "duplicate" &&
        mergedWrite.lead.id !== winner.id
      ) {
        throw new Error(
          "Cannot merge because the winner LinkedIn identity belongs to another prospect.",
        );
      }
      const restoreIdentity = db.prepare(
        `INSERT INTO lead_identities (identity_key, lead_id, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(identity_key) DO UPDATE SET lead_id = excluded.lead_id`,
      );
      const restoredAt = new Date().toISOString();
      for (const identityKey of preMergeIdentityKeys) {
        restoreIdentity.run(identityKey, winner.id, restoredAt);
      }
      db.prepare("UPDATE outreach_drafts SET lead_id = ? WHERE lead_id = ?").run(winner.id, duplicateId);
      db.prepare("UPDATE lead_activities SET lead_id = ? WHERE lead_id = ?").run(winner.id, duplicateId);
      // Outcomes follow the surviving prospect. Where the winner already has the same outcome
      // type the duplicate's row would double-count one event, so it is dropped instead.
      db.prepare(
        "UPDATE lead_outcomes SET lead_id = ? WHERE lead_id = ? AND outcome_type NOT IN (SELECT outcome_type FROM lead_outcomes WHERE lead_id = ?)",
      ).run(winner.id, duplicateId, winner.id);
      db.prepare("DELETE FROM lead_outcomes WHERE lead_id = ?").run(duplicateId);
      db.prepare("DELETE FROM lead_identity_conflicts WHERE canonical_lead_id = ? OR duplicate_lead_id = ?").run(duplicateId, duplicateId);
      db.prepare("DELETE FROM leads WHERE id = ?").run(duplicateId);
      bumpLeadsDeleteCounter();

      // Log the merge activity.
      insertLeadActivity({
        leadId: winner.id,
        type: "merge",
        fromValue: duplicateId,
        toValue: winner.id,
        actor: "user",
        createdAt: new Date().toISOString(),
      });

      db.exec("COMMIT");

      invalidateLeadsStatsCache();

      const savedMerged = readStoredLeadById(winner.id);
      res.json({ apiVersion: 1, lead: savedMerged, deleted: duplicateId });
    } catch (innerError) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw innerError;
    }
  } catch (error: any) {
    if (error instanceof LeadNotFoundError) {
      return res.status(404).json({ apiVersion: 1, error: error.message, code: "LEAD_NOT_FOUND" });
    }
    console.error("Failed to merge leads:", error);
    res.status(500).json({ error: "Lead merge failed." });
  }
});

router.delete("/leads", (req, res): any => {
  try {
    const ids = req.body?.ids;
    if (
      !Array.isArray(ids) ||
      ids.length > 1_000 ||
      !ids.every((id) => typeof id === "string" && isSafeLeadId(id))
    ) {
      return res
        .status(400)
        .json({
          error: "Expected up to 1,000 valid lead ids in request body.",
        });
    }
    const db = getLeadsDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of ids) {
        deleteLeadInExistingTransaction(db, id);
      }
      db.exec("COMMIT");
      invalidateLeadsStatsCache();
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }
    res.json({ apiVersion: 1, success: true, count: ids.length });
  } catch (error: any) {
    console.error("Failed to bulk delete leads from SQLite:", error);
    res
      .status(500)
      .json({ error: "Failed to bulk delete leads" });
  }
});

router.post("/leads/bulk", (req, res): any => {
  try {
    const leads = normalizeIncomingLeads(req.body?.leads);
    if (!leads || leads.length > 1_000 || !leads.every(isPersistableLead)) {
      return res
        .status(400)
        .json({ error: "Expected up to 1,000 valid lead records." });
    }
    const perItemConflict = req.body?.perItemConflict !== false;
    const forceOverwrite = req.body?.forceOverwrite === true;
    // Callers that are updating leads they believe exist send requireExisting: true. Without
    // it a lead deleted by another tab is silently re-INSERTed as a new revision-1 record
    // instead of surfacing the LeadNotFoundError the 409 branch below reports.
    const requireExisting = req.body?.requireExisting === true;
    // Snapshot the pre-write stage/review state so activity and outcome rows describe the
    // real transition (not "from nothing") and only fire when something changed.
    const previousById = new Map<string, Record<string, any> | null>();
    for (const lead of leads) {
      previousById.set(String(lead.id), readStoredLeadById(String(lead.id)));
    }
    // Bulk endpoints are client-writable; an existing lead without an integer
    // revision would silently overwrite server state. Enforce revision-if-exists
    // (conflicts flow into the perItemConflict bucket) unless the caller explicitly
    // opts out with forceOverwrite: true.
    const writeResults = upsertLeadsWithIdentity(leads, {
      requireExisting,
      requireRevisionIfExists: true,
      perItemConflict,
      forceOverwrite,
    });
    const conflicts = writeResults
      .filter((result) => result.disposition === "conflict")
      .map((result) => ({
        incomingId: result.incomingLeadId,
        lead: result.lead,
      }));
    const duplicates = writeResults
      .filter((result) => result.disposition === "duplicate")
      .map((result) => ({
        incomingId: result.incomingLeadId,
        existingLeadId: result.lead.id,
        identityKey: result.identityKey,
        lead: result.lead,
      }));
    const createdCount = writeResults.filter(
      (result) => result.disposition === "created",
    ).length;
    const updatedCount = writeResults.filter(
      (result) => result.disposition === "updated",
    ).length;
    const committedLeads = writeResults
      .filter((result) => result.disposition === "created" || result.disposition === "updated")
      .map((result) => result.lead);

    for (const lead of committedLeads) {
      const previous = previousById.get(String(lead.id));
      if (!previous) continue; // newly created leads have no transition to record
      try {
        if (lead.stage && previous.stage !== lead.stage) {
          insertLeadActivity({
            leadId: lead.id,
            type: "stage_change",
            fromValue: previous.stage ? String(previous.stage) : "",
            toValue: lead.stage,
            actor: "user",
          });
        }
        recordLeadTransitionFeedback(previous, lead);
      } catch (err) {
        console.warn("[leads-bulk] Failed to record transition feedback:", err);
      }
    }

    res.json({
      apiVersion: 1,
      success: true,
      count: writeResults.length,
      leads: committedLeads,
      createdCount,
      updatedCount,
      duplicateCount: duplicates.length,
      duplicates,
      conflictCount: conflicts.length,
      conflicts,
    });
  } catch (error: any) {
    if (error instanceof LeadNotFoundError) {
      return res
        .status(409)
        .json({
          apiVersion: 1,
          error: error.message,
          code: "LEAD_NO_LONGER_EXISTS",
        });
    }
    if (error instanceof LeadRevisionConflictError) {
      return res
        .status(409)
        .json({
          apiVersion: 1,
          error: error.message,
          code: "LEAD_REVISION_CONFLICT",
          lead: error.currentLead,
        });
    }
    console.error("Failed to bulk upsert leads in SQLite:", error);
    res
      .status(500)
      .json({ error: "Failed to bulk upsert leads" });
  }
});

// Active Health check
router.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    hasKey: hasOpenAIKey(),
    hasTavilyKey: hasTavilyKey(),
    hasOAuth: false,
    hasGoogleClient: false,
    brightData: getBrightDataStatus(),
    providerCapabilities: {
      tavily: { ...tavilyFreeTierCapabilities(), configured: hasTavilyKey() },
      brightData: getBrightDataCapabilities(),
    },
  });
});

router.get("/key-rotation-status", (_req, res) => {
  res.json({
    tavily: getTavilyKeyStatus(),
    brightData: getBrightDataStatus().keyPool,
  });
});

router.get("/llm-health", paidRouteLimit("llm-health", 10), async (req, res) => {
  const configuredProviders = getLLMProviderSummaries();
  // Slot utilization makes provider saturation observable: a session whose
  // queue sums grow is starved of Byesu slots, not throttled by the provider.
  const healthSummaries = Object.fromEntries(
    Object.entries(getProviderHealthSummaries()).map(([id, health]) => [
      id,
      {
        ...health,
        activeSlots: getProviderActiveSlots(id),
        slotLimit: getProviderConcurrencyLimit(id),
      },
    ]),
  );
  const force = req.query.force === "true";

  if (!force && _llmHealthCache && Date.now() < _llmHealthCache.expiresAt) {
    return res.json({
      ..._llmHealthCache.result,
      cached: true,
      configuredProviders,
      healthSummaries,
    });
  }

  // Never spend a live probe on a provider slot a mining session may need: when ANY configured
  // primary (Byesu) is busy, report from tracked provider health instead.
  const configuredPrimaries = configuredProviders.filter(
    (p) => p.id === "primary" && p.configured,
  );
  const busyPrimary = configuredPrimaries.find((p) => !isProviderSlotFree(p.id));
  const primaryConfigured = busyPrimary || configuredPrimaries[0];

  if (!force && busyPrimary && primaryConfigured) {
    return res.json({
      mode: "direct-fallback",
      provider: primaryConfigured.name,
      model: primaryConfigured.model,
      ok: configuredPrimaries.some((p) => healthSummaries[p.id]?.status !== "out"),
      cached: false,
      configuredProviders,
      healthSummaries,
      note: "Reported from providerHealthState without live probe (provider busy)",
    });
  }

  try {
    // healthProbe: report status only - the probe must not move provider health (cooldowns,
    // OUT) or reach the failsafe tier. The timeout is a request to be quick; reasoning
    // providers apply their own minimum, so this stays a bounded, one-off call.
    const response = await openAIText("Reply with exactly ok", undefined, {
      timeoutMs: 20000,
      metadata: { healthProbe: true },
    });
    const isOk = response.text.trim().toLowerCase().includes("ok");
    const result: Record<string, any> = {
      mode: "direct-fallback",
      provider: response.provider,
      baseUrl: response.baseUrl,
      model: response.model,
      ok: isOk,
      cached: false,
      healthSummaries,
      ...(isOk ? {} : { error: `Unexpected response: ${response.text}` }),
    };
    _llmHealthCache = { result, expiresAt: Date.now() + LLM_HEALTH_CACHE_MS };
    res.json({ ...result, configuredProviders, healthSummaries });
  } catch (error: any) {
    _llmHealthCache = null; // Do not cache failures
    const message = error?.message || String(error);
    // A probe never queues: busy primaries reject immediately. That is "busy", not "down".
    if (/busy or unavailable/i.test(message)) {
          return res.json({
            mode: "direct-fallback",
            ok: configuredPrimaries.some((p) => healthSummaries[p.id]?.status !== "out"),
            busy: true,
            cached: false,
            configuredProviders,
            healthSummaries,
            note: "Providers are busy with other requests; reported from tracked provider health.",
          });
        }
        res.json({
          mode: "direct-fallback",
          configuredProviders,
          healthSummaries,
          ok: false,
          cached: false,
          error: truncateProviderError(message),
        });
  }
});

// Google OAuth is deprecated in favor of standalone primary LLM

// 1. Scrape Public URL / Name lookup via Search Grounding
router.post("/scrape-url", paidRouteLimit("scrape-url"), async (req, res): Promise<any> => {
  try {
    const rawUrlOrName = req.body?.urlOrName;
    if (typeof rawUrlOrName !== "string" || !rawUrlOrName.trim()) {
      return res
        .status(400)
        .json({ error: "urlOrName is required and must be a non-empty string." });
    }
    const urlOrName = rawUrlOrName.trim();
    if (urlOrName.length > 500) {
      return res
        .status(400)
        .json({ error: "urlOrName must be 500 characters or fewer." });
    }

    if (!hasOpenAIKey()) {
      return res
        .status(503)
        .json({
          error:
            "No LLM API key configured. Add BYESU_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY to your .env file to enable real scraping.",
        });
    }

    // Step 1: Tavily search for public LinkedIn-indexed evidence
    console.log(`[scrape-url] Searching Tavily for: ${urlOrName}`);

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const { text: rawText, sources } = await tavilySearch(
      `${urlOrName} LinkedIn`,
      { signal: abortController.signal }
    );

    if (!rawText || rawText.length < 50) {
      return res.status(422).json({
        apiVersion: 1,
        error: "Could not find sufficient public information about this person.",
      });
    }

    // Step 2: Structure the raw search result into CRM schema
    const structurePrompt = `You are a CRM data extraction engine. Convert the following raw professional profile research into a structured JSON object.

If a field is not found in the research, use an empty string - do NOT invent data.

Raw research data:
${rawText}`;

    const profile = await openAIStructured<any>(
      structurePrompt,
      singleProfileSchema,
      APEX_SYSTEM_PROMPT,
      { signal: abortController.signal },
    );

    if (!profile || !profile.fullName) {
      return res.status(422).json({
        apiVersion: 1,
        error: "Could not extract a valid profile from the search results.",
      });
    }

    res.json({
      profile,
      sourceLinks: sources.slice(0, 5),
      rawText,
      sandboxMode: false,
    });
  } catch (error: any) {
    if (
      error.statusCode === 422 ||
      error.status === 422 ||
      (typeof error.message === "string" &&
        (error.message.includes("Could not find sufficient public information") ||
          error.message.includes("Could not extract a valid profile")))
    ) {
      return res.status(422).json({
        apiVersion: 1,
        error: error.message,
      });
    }
    console.error("Error in /api/scrape-url:", error);
    res
      .status(500)
      .json({ error: "Failed to scrape this profile." });
  }
});

// 2. Extractor: Parse copy-pasted raw text or HTML block
router.post("/scrape-pasted", paidRouteLimit("scrape-pasted"), async (req, res): Promise<any> => {
  try {
    const rawPastedText = req.body?.pastedText;
    if (typeof rawPastedText !== "string" || rawPastedText.trim().length < 20) {
      return res
        .status(400)
        .json({
          error:
            "Please paste a larger LinkedIn profile text block (minimum 20 characters).",
        });
    }
    const pastedText = rawPastedText.trim();
    if (pastedText.length > 10000) {
      return res
        .status(400)
        .json({
          error:
            "Pasted text must be 10,000 characters or fewer.",
        });
    }

    if (!hasOpenAIKey()) {
      return res
        .status(503)
        .json({
          error:
            "No LLM API key configured. Add BYESU_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY to your .env file to enable AI extraction.",
        });
    }

    // Single structured call - no grounding needed, text is already provided
    console.log("[scrape-pasted] Extracting profile from pasted text...");
    const prompt = `You are a CRM data extraction engine. The user has copy-pasted raw text from a LinkedIn profile or professional bio.

Extract every piece of professional information you can find and map it to the JSON schema.
Do NOT invent any data - only use what is present in the text below.
For email: if not explicitly stated, infer the most likely format based on name + company (label as INFERRED).

Pasted text:
${pastedText}`;

    const profile = await openAIStructured<any>(
      prompt,
      singleProfileSchema,
      APEX_SYSTEM_PROMPT,
    );

    if (!profile || !profile.fullName) {
      return res.status(422).json({
        apiVersion: 1,
        error:
          "Could not extract a valid profile. Make sure the pasted text includes at least a name and job title.",
      });
    }

    res.json({ profile, sandboxMode: false });
  } catch (error: any) {
    if (
      error.statusCode === 422 ||
      error.status === 422 ||
      (typeof error.message === "string" &&
        error.message.includes("Could not extract a valid profile"))
    ) {
      return res.status(422).json({
        apiVersion: 1,
        error: error.message,
      });
    }
    console.error("Error in /api/scrape-pasted:", error);
    res
      .status(500)
      .json({
        error: "Failed to extract pasted profile data.",
      });
  }
});

// -----------------------------------------------------------------------------
// Search Logging & Mining Session Utilities
// -----------------------------------------------------------------------------

router.get("/search-logs", (req, res): any => {
  try {
    const { limit } = req.query as Record<string, string | undefined>;
    const parsedLimit =
      limit !== undefined ? Math.min(Math.max(Number(limit) || 1, 1), 500) : 30;
    const sessionById = new Map(
      readMiningSessions(parsedLimit).map((session) => [session.id, session]),
    );
    const logs = readSearchLogDigests(parsedLimit).map((log: any) => {
      const session = sessionById.get(log.id) || readMiningSessionSummaryById(log.id);
      const sessionTrace = (session?.traceSummary as any) || {};
      const providerSummary =
        sessionTrace.providerSummary && Object.keys(sessionTrace.providerSummary).length > 0
          ? sessionTrace.providerSummary
          : log.providerSummary && Object.keys(log.providerSummary).length > 0
            ? log.providerSummary
            : {};
      const costSummary =
        sessionTrace.costSummary && Object.keys(sessionTrace.costSummary).length > 0
          ? sessionTrace.costSummary
          : log.costSummary && Object.keys(log.costSummary).length > 0
            ? log.costSummary
            : {};
      const phaseTimeline =
        Array.isArray(sessionTrace.phaseTimeline) && sessionTrace.phaseTimeline.length > 0
          ? sessionTrace.phaseTimeline
          : Array.isArray(log.phaseTimeline) && log.phaseTimeline.length > 0
            ? log.phaseTimeline
            : [];
      const eventCount =
        sessionTrace.eventCount !== undefined && sessionTrace.eventCount !== null
          ? Number(sessionTrace.eventCount)
          : Array.isArray(log.traceEvents) && log.traceEvents.length > 0
            ? log.traceEvents.length
            : Array.isArray(phaseTimeline) && phaseTimeline.length > 0
              ? phaseTimeline.reduce((acc: number, p: any) => acc + Number(p.events || 0), 0)
              : 0;

      const existingCrmLeadsSkipped =
        typeof sessionTrace.existingCrmLeadsSkipped === "number"
          ? Number(sessionTrace.existingCrmLeadsSkipped)
          : typeof (session?.stats as any)?.existingCrmLeadsSkipped === "number"
            ? Number((session?.stats as any).existingCrmLeadsSkipped)
            : 0;

      const traceSummary = {
        sessionId: log.id,
        query: log.prompt,
        requested: session?.requestedLimit || 0,
        status: session?.status || log.status,
        startedAt: sessionTrace.startedAt || session?.startedAt || log.timestamp,
        endedAt: sessionTrace.endedAt || session?.completedAt,
        durationMs: sessionTrace.durationMs,
        stopReason: sessionTrace.stopReason,
        returned: log.leadsFound || 0,
        eventCount,
        providerSummary,
        costSummary,
        phaseTimeline,
        existingCrmLeadsSkipped,
        schemaVersion: sessionTrace.schemaVersion || log.schemaVersion || 1,
      };

      return {
        id: log.id,
        timestamp: log.timestamp,
        prompt: log.prompt,
        generatedQueries: log.generatedQueries,
        status: session?.status || log.status,
        errorMessage: session?.errorMessage || log.errorMessage,
        rawResultsCount: log.rawResultsCount,
        leadsFound: log.leadsFound,
        detailedLogs: undefined,
        debugLogs: undefined,
        traceEvents: [],
        traceSummary,
        providerSummary,
        costSummary,
        phaseTimeline,
      };
    });
    res.json({ apiVersion: 1, logs });
  } catch (error: any) {
    console.error("Failed to read search logs:", error);
    res.status(500).json({ error: "Failed to retrieve search logs." });
  }
});

router.get("/search-logs/:id", (req, res): any => {
  try {
    if (!isSafeSessionId(req.params.id)) {
      return res.status(400).json({ error: "Invalid session ID format." });
    }
    const log = readSearchLogById(req.params.id);
    if (!log) return res.status(404).json({ error: "Search log not found." });
    const session = readMiningSessionSummaryById(req.params.id) || readMiningSessionById(req.params.id);
    const sessionTrace = (session?.traceSummary as any) || {};
    const providerSummary =
      sessionTrace.providerSummary && Object.keys(sessionTrace.providerSummary).length > 0
        ? sessionTrace.providerSummary
        : log.providerSummary && Object.keys(log.providerSummary).length > 0
          ? log.providerSummary
          : {};
    const costSummary =
      sessionTrace.costSummary && Object.keys(sessionTrace.costSummary).length > 0
        ? sessionTrace.costSummary
        : log.costSummary && Object.keys(log.costSummary).length > 0
          ? log.costSummary
          : {};
    const phaseTimeline =
      Array.isArray(sessionTrace.phaseTimeline) && sessionTrace.phaseTimeline.length > 0
        ? sessionTrace.phaseTimeline
        : Array.isArray(log.phaseTimeline) && log.phaseTimeline.length > 0
          ? log.phaseTimeline
          : [];
    const eventCount =
      sessionTrace.eventCount !== undefined && sessionTrace.eventCount !== null
        ? Number(sessionTrace.eventCount)
        : Array.isArray(log.traceEvents) && log.traceEvents.length > 0
          ? log.traceEvents.length
          : Array.isArray(phaseTimeline) && phaseTimeline.length > 0
            ? phaseTimeline.reduce((acc: number, p: any) => acc + Number(p.events || 0), 0)
            : 0;

    const traceSummary = {
      sessionId: log.id,
      query: log.prompt,
      requested: session?.requestedLimit || 0,
      status: session?.status || log.status,
      startedAt: sessionTrace.startedAt || session?.startedAt || log.timestamp,
      endedAt: sessionTrace.endedAt || session?.completedAt,
      durationMs: sessionTrace.durationMs,
      stopReason: sessionTrace.stopReason,
      returned: log.leadsFound || 0,
      eventCount,
      providerSummary,
      costSummary,
      phaseTimeline,
      schemaVersion: sessionTrace.schemaVersion || log.schemaVersion || 1,
    };

    res.json({
      apiVersion: 1,
      log: {
        ...log,
        status: session?.status || log.status,
        errorMessage: session?.errorMessage || log.errorMessage,
        traceSummary,
        providerSummary,
        costSummary,
        phaseTimeline,
      },
    });
  } catch (error: any) {
    console.error("Failed to read search log:", error);
    res.status(500).json({ error: "Failed to retrieve search log." });
  }
});

router.get("/search-logs/:id/live", (req, res): any => {
  if (!isSafeSessionId(req.params.id)) {
    return res.status(400).json({ error: "Invalid sessionId." });
  }
  const logs = discoveryEngine.getLiveLogs(req.params.id) || [];
  const traceEvents = discoveryEngine.getLiveTrace(req.params.id) || [];
  res.json({
    apiVersion: 1,
    logs,
    traceEvents,
    session: readMiningSessionSummaryById(req.params.id),
  });
});

router.get("/mining-sessions/:sessionId/stream", (req, res): any => {
  const { sessionId } = req.params;
  if (!isSafeSessionId(sessionId)) {
    return res.status(400).json({ error: "Invalid sessionId." });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const writeBuffer: string[] = [];
  let isDraining = false;

  const flushBuffer = () => {
    while (writeBuffer.length > 0) {
      if (res.writableEnded || res.closed || res.destroyed || !res.socket?.writable) {
        writeBuffer.length = 0;
        return;
      }
      const nextChunk = writeBuffer.shift()!;
      try {
        const ok = res.write(nextChunk);
        if (!ok) {
          res.once("drain", flushBuffer);
          return;
        }
      } catch {
        writeBuffer.length = 0;
        return;
      }
    }
    isDraining = false;
  };

  const safeWrite = (chunk: string): boolean => {
    if (res.writableEnded || res.closed || res.destroyed || !res.socket?.writable) return false;
    try {
      if (isDraining) {
        if (writeBuffer.length < 200) {
          writeBuffer.push(chunk);
        }
        return false;
      }
      const ok = res.write(chunk);
      if (!ok) {
        isDraining = true;
        res.once("drain", flushBuffer);
      }
      return ok;
    } catch {
      return false;
    }
  };

  // Initial snapshot frame so late joiners catch up without polling.
  const logs = discoveryEngine.getLiveLogs(sessionId) || [];
  const traceEvents = discoveryEngine.getLiveTrace(sessionId) || [];
  safeWrite(
    `data: ${JSON.stringify({ logs, traceEvents, session: readMiningSessionSummaryById(sessionId) })}\n\n`,
  );

  let unsubscribe: (() => void) | null = null;
  const { doUnsubscribe } = attachDisconnectCleanup({
    req,
    res,
    onDrain: flushBuffer,
    onEmpty: () => {
      writeBuffer.length = 0;
    },
    onUnsubscribe: () => {
      if (unsubscribe) unsubscribe();
    },
  });

  // Hub fans out one poll interval + one DB read per session to all
  // subscribers, instead of each connection polling independently.
  unsubscribe = sessionStreamHub.subscribe(sessionId, (frame) => {
    if (res.writableEnded || res.closed) {
      doUnsubscribe();
      return;
    }
    if (
      frame.logs.length > 0 ||
      frame.traceEvents.length > 0 ||
      frame.session
    ) {
      safeWrite(`data: ${JSON.stringify(frame)}\n\n`);
    }
    const status = frame.session?.status;
    const isTerminated =
      (status && status !== "running" && status !== "cancellation_requested") ||
      (frame.session === null && frame.logs.some((log) => log.includes("Session not found")));
    if (isTerminated) {
      doUnsubscribe();
      safeWrite("event: end\ndata: {}\n\n");
      if (!res.writableEnded) {
        res.end();
      }
    }
  });
});

router.get("/mining-sessions", (req, res): any => {
  try {
    res.json({
      apiVersion: 1,
      sessions: readMiningSessions(Number(req.query.limit || 25)),
    });
  } catch (error: any) {
    console.error("Failed to read mining sessions:", error);
    res.status(500).json({ error: "Failed to retrieve mining sessions." });
  }
});

router.get("/mining-sessions/resumable", (_req, res): any => {
  try {
    res.json({ apiVersion: 1, sessions: readResumableMiningSessions() });
  } catch (error: any) {
    console.error("Failed to read resumable mining sessions:", error);
    res
      .status(500)
      .json({ error: "Failed to retrieve resumable mining sessions." });
  }
});

router.delete("/mining-sessions/resumable", (req, res): any => {
  try {
    const sessionIds = Array.isArray(req.body?.sessionIds)
      ? req.body.sessionIds.filter(
          (id: any) => typeof id === "string" && isSafeSessionId(id),
        )
      : [];
    if (sessionIds.length > 0) {
      const activeIds = sessionIds.filter(
        (id: string) =>
          discoveryEngine.isActive(id) || activeAgentBrainSessions.has(id),
      );
      if (activeIds.length > 0) {
        return res.status(409).json({
          error: `Cannot delete active mining sessions: ${activeIds.join(", ")}. Cancel them first.`,
          activeIds,
        });
      }
      const deletedCount = deleteMiningSessions(sessionIds);
      return res.json({ apiVersion: 1, success: true, deletedCount });
    }

    const isConfirmedSweep =
      req.body?.all === true || req.query.confirm === "all";
    if (!isConfirmedSweep) {
      return res.status(400).json({
        error:
          "Explicit confirmation ({ all: true } or ?confirm=all) or a non-empty sessionIds array is required to delete sessions.",
      });
    }

    const deletedCount = clearResumableMiningSessions();
    return res.json({ apiVersion: 1, success: true, deletedCount });
  } catch (error: any) {
    console.error("Failed to delete resumable mining sessions:", error);
    return res
      .status(500)
      .json({ error: "Failed to delete resumable mining sessions." });
  }
});

router.get("/mining-sessions/active", (_req, res): any => {
  try {
    const engineSessionIds = discoveryEngine.getActiveSessionIds();
    const agentBrainSessionIds = Array.from(activeAgentBrainSessions.keys());
    const activeSessionIds = Array.from(
      new Set([...engineSessionIds, ...agentBrainSessionIds]),
    );
    const sessionId = activeSessionIds.length > 0 ? activeSessionIds[0] : null;
    if (sessionId) {
      const activeSessions = activeSessionIds
        .map((id) => readMiningSessionSummaryById(id))
        .filter(Boolean);
      return res.json({
        apiVersion: 1,
        active: true,
        sessionId,
        session: activeSessions[0] || { id: sessionId, status: "running" },
        sessionIds: activeSessionIds,
        activeSessions,
      });
    }
    return res.json({ apiVersion: 1, active: false });
  } catch (error: any) {
    console.error("Failed to check active mining session:", error);
    return res
      .status(500)
      .json({ error: "Failed to check active mining session." });
  }
});

router.get("/mining-sessions/:sessionId", (req, res): any => {
  if (!isSafeSessionId(req.params.sessionId))
    return res.status(400).json({ error: "Invalid sessionId." });
  const session = req.query.full === "true"
    ? readMiningSessionById(req.params.sessionId)
    : readMiningSessionSummaryById(req.params.sessionId);
  if (!session)
    return res.status(404).json({ error: "Mining session not found." });
  res.json({ apiVersion: 1, session });
});

router.delete("/mining-sessions/:sessionId", (req, res): any => {
  const { sessionId } = req.params;
  if (!isSafeSessionId(sessionId))
    return res.status(400).json({ error: "Invalid sessionId." });

  if (discoveryEngine.isActive(sessionId) || activeAgentBrainSessions.has(sessionId)) {
    return res.status(409).json({
      error: `Cannot delete active mining session: ${sessionId}. Cancel it first before deleting.`,
      sessionId,
      active: true,
    });
  }

  try {
    const deleted = deleteMiningSession(sessionId);
    if (!deleted)
      return res.status(404).json({ error: "Mining session not found." });
    return res.json({ apiVersion: 1, success: true, sessionId });
  } catch (error: any) {
    console.error("Failed to delete mining session:", error);
    return res.status(500).json({ error: "Failed to delete mining session." });
  }
});

router.post("/mining-sessions/:sessionId/cancel", (req, res): any => {
  const { sessionId } = req.params;
  if (!isSafeSessionId(sessionId))
    return res.status(400).json({ error: "Invalid sessionId." });
  const isEngineActive = discoveryEngine.isActive(sessionId);
  const isAgentBrainActive = activeAgentBrainSessions.has(sessionId);
  if (!isEngineActive && !isAgentBrainActive)
    return res
      .status(404)
      .json({ error: "Mining session is not active.", sessionId });

  if (isEngineActive) {
    discoveryEngine.cancel(sessionId);
  }
  if (isAgentBrainActive) {
    const controller = activeAgentBrainSessions.get(sessionId);
    controller?.abort();
  }
  const cancellationRequestedAt = new Date().toISOString();
  discoveryEngine.addLog(
    sessionId,
    `[${cancellationRequestedAt}] Cancellation requested by local user.`,
  );
  const session = upsertMiningSession({
    id: sessionId,
    status: "cancellation_requested",
    cancellationRequestedAt,
  });
  res
    .status(202)
    .json({
      apiVersion: 1,
      success: true,
      sessionId,
      status: "cancellation_requested",
      session,
    });
});

router.post(
  "/mining-sessions/:sessionId/resume",
  paidRouteLimit("resume-session", 20),
  async (req, res): Promise<any> => {
    const { sessionId } = req.params;
    if (!isSafeSessionId(sessionId))
      return res.status(400).json({ error: "Invalid sessionId." });

    if (
      discoveryEngine.isActive(sessionId) ||
      activeAgentBrainSessions.has(sessionId)
    ) {
      return res
        .status(409)
        .json({ error: `Session is already active: ${sessionId}`, sessionId });
    }

    // Completed sessions have no resumable work. Resuming one replays a stale checkpoint
    // (when present) or reports "no checkpoint" instead of telling the caller it is done.
    const existingSession = readMiningSessionSummaryById(sessionId);
    if (
      existingSession &&
      (existingSession.status === "success" ||
        existingSession.status === "partial_success")
    ) {
      return res.status(409).json({
        error: `Session ${sessionId} already completed with status "${existingSession.status}". Start a new session instead.`,
        sessionId,
        status: existingSession.status,
      });
    }

    const maxConcurrent = resolveMaxConcurrentSessions();
    if (countActiveDiscoverySessions() >= maxConcurrent) {
      res.setHeader("Retry-After", "30");
      return res.status(503).json({
        apiVersion: 1,
        error: "Maximum concurrent mining sessions reached. Try again in 30 seconds.",
        retryAfter: 30,
      });
    }

    const checkpoint = readMiningSessionCheckpoint(sessionId);
    if (!checkpoint) {
      return res
        .status(404)
        .json({
          error: `No resumable checkpoint found for session: ${sessionId}`,
        });
    }

    const isAsyncMode =
      req.query.mode === "job" || req.headers["prefer"] === "respond-async";

    // Agent-harness sessions checkpoint a different shape (`agentHarnessState`, with no
    // top-level stage / promptQuery / targetLimit), which the discovery resume path cannot
    // read: it would pass `promptQuery: undefined` into executeDiscoverySession and throw
    // immediately. Route those checkpoints to the harness runner, which restores the saved
    // context (queries already issued, candidate URLs, persisted lead ids, counters) through
    // loadAgentHarnessContext instead of re-running the paid discovery pipeline.
    const harnessState = (checkpoint as any)?.agentHarnessState;
    if (harnessState && typeof harnessState === "object") {
      const sessionRow = readMiningSessionById(sessionId) as any;
      const abortController = new AbortController();
      activeAgentBrainSessions.set(sessionId, abortController);
      const agentBrainOptions = {
        sessionId,
        promptQuery:
          typeof harnessState.promptQuery === "string" && harnessState.promptQuery.trim()
            ? harnessState.promptQuery
            : String(sessionRow?.prompt || ""),
        requestedLimit:
          Number(harnessState.requestedLimit) ||
          Number(sessionRow?.requestedLimit || 25),
        stage: (harnessState.stage === "ENRICHED" ? "ENRICHED" : "SCRAPED") as
          | "SCRAPED"
          | "ENRICHED",
        reviewStatus: (harnessState.reviewStatus === "KEEP" ? "KEEP" : "UNREVIEWED") as
          | "UNREVIEWED"
          | "KEEP",
        nextAction: (harnessState.nextAction === "CONNECT" ? "CONNECT" : "NONE") as
          | "NONE"
          | "CONNECT",
        mode: "harness" as const,
        resumeFromCheckpoint: true,
        addExternalLog: (sid: string, line: string) =>
          discoveryEngine.addLog(sid, line),
        finalizeExternalSession: (sid: string) =>
          discoveryEngine.finalizeExternalSession(sid),
        onProgress: (evt: { phase: string; message: string }) => {
          discoveryEngine.addLog(
            sessionId,
            `[AgentBrain:${evt.phase}] ${evt.message}`,
          );
        },
        abortSignal: abortController.signal,
      };

      const markHarnessResumeFailure = (agentErr: any) => {
        console.error(`[agent-harness resume error] ${sessionId}:`, agentErr);
        discoveryEngine.addLog(
          sessionId,
          `[AgentBrain:error] ${agentErr?.message || "Agent Harness resume failed."}`,
        );
        try {
          upsertMiningSession({
            id: sessionId,
            status: "error",
            completedAt: new Date().toISOString(),
            errorMessage: agentErr?.message || "Agent Harness resume failed.",
          });
        } catch (dbError) {
          console.error(
            `[mining-session resume] Failed to record harness error for ${sessionId}:`,
            dbError,
          );
        }
      };

      if (isAsyncMode) {
        void executeAgentBrainDiscovery(agentBrainOptions)
          .catch(markHarnessResumeFailure)
          .finally(() => {
            activeAgentBrainSessions.delete(sessionId);
            discoveryEngine.finalizeExternalSession(sessionId);
          });

        return res.status(202).json({
          apiVersion: 1,
          status: "running",
          sessionId,
          streamUrl: `${req.baseUrl || "/api"}/mining-sessions/${sessionId}/stream`,
          message: "Resuming Agent Harness session from its checkpoint.",
        });
      }

      try {
        const agentResult = await executeAgentBrainDiscovery(agentBrainOptions);
        return res.status(200).json(agentResult);
      } catch (agentErr: any) {
        markHarnessResumeFailure(agentErr);
        return res.status(500).json({
          error: agentErr?.message || "Failed to resume Agent Harness session.",
        });
      } finally {
        activeAgentBrainSessions.delete(sessionId);
        discoveryEngine.finalizeExternalSession(sessionId);
      }
    }

    if (isAsyncMode) {
      discoveryEngine.resume(sessionId).catch((err) => {
        if (err instanceof SessionAlreadyActiveError) return;
        console.error(
          `[mining-session resume background error] ${sessionId}:`,
          err,
        );
      });

      // The engine's atomic claim decides; a lost race returns 409
      if (discoveryEngine.isActive(sessionId) || activeAgentBrainSessions.has(sessionId)) {
        return res.status(202).json({
          apiVersion: 1,
          status: "running",
          sessionId,
          streamUrl: `${req.baseUrl || "/api"}/mining-sessions/${sessionId}/stream`,
          resumedFromRound: checkpoint.round,
          message: `Resuming mining session from round ${checkpoint.round}.`,
        });
      }

      return res
        .status(409)
        .json({
          error: `A lead mining session with this sessionId is already active: ${sessionId}`,
          sessionId,
        });
    }

    try {
      const result = await discoveryEngine.resume(sessionId);
      return res.status(200).json(result);
    } catch (error: any) {
      // The engine's atomic claim is authoritative; the pre-check above is only
      // a fast path. A lost race here still maps to the same 409 contract.
      if (error instanceof SessionAlreadyActiveError) {
        return res
          .status(409)
          .json({
            error: `Session is already active: ${sessionId}`,
            sessionId,
          });
      }
      const cancelled =
        error.name === "AbortError" ||
        String(error.message || "").includes("cancelled");
      return res
        .status(cancelled ? 499 : 500)
        .json({
          error: cancelled
            ? "Mining session cancelled."
            : "Failed to resume lead mining session.",
          cancelled,
        });
    }
  },
);

router.get("/engine-metrics", (req, res): any => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), 100);
    res.json({ apiVersion: 1, metrics: readEngineMetrics(limit) });
  } catch (error: any) {
    console.error("Failed to read engine metrics:", error);
    res
      .status(500)
      .json({ error: "Failed to compute engine metrics." });
  }
});

router.get("/provider-capabilities", (_req, res): any => {
  try {
    const discoveryProviderMode = resolveDiscoveryProviderMode({
      brightDataConfigured: isBrightDataConfigured(),
      tavilyConfigured: hasTavilyKey(),
    });
    const brightDataSearchMode = resolveBrightDataSearchMode({
      discoveryMode: discoveryProviderMode,
    });
    res.json({
      apiVersion: 1,
      discoveryProviderMode,
      brightDataSearchMode,
      creditReservation: isProviderCreditReservationEnabled()
        ? "enabled"
        : "disabled",
      keyRotation: "preferred",
      tavily: {
        ...tavilyFreeTierCapabilities(),
        configured: hasTavilyKey(),
        usage: readProviderUsage("tavily"),
        keyPool: getTavilyKeyStatus(),
      },
      brightData: {
        ...getBrightDataCapabilities(),
        usage: readProviderUsage("brightdata"),
        status: getBrightDataStatus(),
        batchTool: getBrightDataStatus().batchTool,
      },
    });
  } catch (error: any) {
    console.error("Could not read provider capabilities:", error);
    res
      .status(500)
      .json({
        error: "Could not read provider capabilities.",
      });
  }
});

router.get("/saved-searches", (req, res): any => {
  try {
    res.json({
      apiVersion: 1,
      searches: readSavedSearches(Number(req.query.limit || 50)),
    });
  } catch (error: any) {
    console.error("Could not read saved searches:", error);
    res
      .status(500)
      .json({ error: "Could not read saved searches." });
  }
});

router.post("/saved-searches", (req, res): any => {
  try {
    const rawId = req.body?.id;
    if (rawId !== undefined && rawId !== null && (typeof rawId !== "string" || !isSafeLeadId(rawId))) {
      return res.status(400).json({ apiVersion: 1, error: "Invalid saved search ID format." });
    }
    const query = String(req.body?.query || "").trim();
    const name = String(req.body?.name || "").trim();
    if (!name || !query) {
      return res.status(400).json({
        apiVersion: 1,
        error: "A saved search needs a name and a query.",
      });
    }
    const spec = normalizeSearchSpec(req.body?.spec, query);
    const record = upsertSavedSearch({
      id: typeof rawId === "string" ? rawId : undefined,
      name,
      query,
      spec,
      mode: spec.mode,
      maxPerCompany: spec.maxPerCompany,
    });
    res.status(201).json({ apiVersion: 1, search: record });
  } catch (error: any) {
    console.error("Could not save search:", error);
    res.status(500).json({ apiVersion: 1, error: "Could not save search." });
  }
});

router.delete("/saved-searches/:id", (req, res): any => {
  try {
    if (!isSafeLeadId(req.params.id)) {
      return res.status(400).json({ error: "Invalid saved search ID format." });
    }
    res.json({ apiVersion: 1, deleted: deleteSavedSearch(req.params.id) > 0 });
  } catch (error: any) {
    console.error("Could not delete saved search:", error);
    res
      .status(500)
      .json({ error: "Could not delete saved search." });
  }
});

router.post("/lead-search/preview", paidRouteLimit("lead-search-preview"), async (req, res): Promise<any> => {
  const query = String(req.body?.query || "").trim();
  if (!query)
    return res
      .status(400)
      .json({ error: "Search criteria/query is required." });
  if (query.length > 2000)
    return res
      .status(400)
      .json({ error: "query must be a non-empty string of 2,000 characters or fewer." });
  const requestedMode = req.body?.discoveryMode as DiscoveryMode | undefined;
  let spec = normalizeSearchSpec(req.body?.searchSpec, query);
  if (!req.body?.searchSpec) {
    spec = buildFallbackSearchSpec(query, requestedMode);
    if (hasOpenAIKey()) {
      try {
        // The user's explicit mode choice wins over whatever mode the model picked.
        spec = applyRequestedDiscoveryMode(
          normalizeSearchSpec(
            await openAIStructured(
              buildSearchSpecPrompt(query),
              searchSpecSchema,
              STRATEGIST_SYSTEM_PROMPT,
              { maxTokens: 700, temperature: 0 },
            ),
            query,
          ),
          requestedMode,
        );
      } catch {
        // A deterministic preview still lets the user edit and run a search when LLM planning is unavailable.
      }
    }
  }
  const tasks = buildRetrievalTasks(
    buildScoutFallbackQueryPlan(query, spec),
    spec,
  );
  res.json({
    apiVersion: 1,
    spec,
    tasks,
    capabilities: {
      tavily: { ...tavilyFreeTierCapabilities(), configured: hasTavilyKey() },
      brightData: getBrightDataCapabilities(),
    },
  });
});

router.get("/mining-sessions/:sessionId/trace", (req, res): any => {
  try {
    if (!isSafeSessionId(req.params.sessionId)) {
      return res.status(400).json({ error: "Invalid session ID format." });
    }
    const log = readSearchLogById(req.params.sessionId);
    const session = readMiningSessionById(req.params.sessionId);
    if (!log && !session)
      return res.status(404).json({ error: "Mining session trace not found." });
    res.json({
      apiVersion: 1,
      session,
      sessionId: log?.id || session?.id,
      timestamp: log?.timestamp || session?.startedAt,
      prompt: log?.prompt || session?.prompt,
      status: session?.status || log?.status,
      errorMessage: session?.errorMessage || log?.errorMessage,
      rawResultsCount: log?.rawResultsCount || 0,
      leadsFound: log?.leadsFound || 0,
      detailedLogs: log?.detailedLogs || "",
      debugLogs: log?.debugLogs || "",
      traceEvents: log?.traceEvents || [],
      providerSummary: log?.providerSummary || {},
      costSummary: log?.costSummary || {},
      phaseTimeline: log?.phaseTimeline || [],
      schemaVersion: log?.schemaVersion || 1,
    });
  } catch (error: any) {
    console.error("Failed to read mining session trace:", error);
    res.status(500).json({ error: "Failed to retrieve mining session trace." });
  }
});

router.get("/mining-sessions/:sessionId/token-stats", (req, res): any => {
  try {
    const sessionId = req.params.sessionId;
    if (!sessionId || !isSafeSessionId(sessionId)) {
      return res.status(400).json({ error: "Invalid sessionId." });
    }
    const tokenStats = readMiningSessionTokenStats(sessionId);
    let langfuseHost =
      process.env.LANGFUSE_HOST ||
      process.env.LANGFUSE_BASE_URL ||
      process.env.LANGFUSE_BASEURL ||
      (process.env.LANGFUSE_PUBLIC_KEY ? "https://cloud.langfuse.com" : null);

    if (langfuseHost) {
      try {
        const parsedUrl = new URL(langfuseHost);
        parsedUrl.username = "";
        parsedUrl.password = "";
        langfuseHost = parsedUrl.toString().replace(/\/$/, "");
      } catch {}
    }

    const projectId = process.env.LANGFUSE_PROJECT_ID?.trim() || null;
    const langfuseDeepLink = langfuseHost && projectId
      ? `${langfuseHost.replace(/\/$/, "")}/project/${projectId}/traces?search=${encodeURIComponent(sessionId)}`
      : null;
    const langfuseSessionDeepLink = langfuseHost && projectId
      ? `${langfuseHost.replace(/\/$/, "")}/project/${projectId}/sessions/${encodeURIComponent(sessionId)}`
      : null;

    res.json({
      ...tokenStats,
      langfuseHost,
      langfuseDeepLink,
      langfuseSessionDeepLink,
      langfuseConfigured: isLangfuseConfigured(),
    });
  } catch (error: any) {
    console.error("Failed to read token stats:", error);
    res.status(500).json({ error: "Failed to retrieve token statistics." });
  }
});
// 3. Multi-Purpose: Discover qualified lists of LinkedIn-indexed leads
const findLeadsRateLimiterWindows = new Map<string, { count: number; resetAt: number }>();
const findLeadsRateLimiter = (req: any, res: any, next: any): any => {
  const ip = req.ip || req.connection?.remoteAddress || "unknown";
  const now = Date.now();
  const entry = findLeadsRateLimiterWindows.get(ip);
  if (!entry || now >= entry.resetAt) {
    findLeadsRateLimiterWindows.set(ip, { count: 1, resetAt: now + 60_000 });
    return next();
  }
  if (entry.count >= 3) {
    const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({
      error: `Rate limit exceeded. Max 3 requests per 60 seconds. Retry in ${retryAfter}s.`,
      retryAfter,
    });
  }
  entry.count += 1;
  return next();
};

router.post("/find-leads", findLeadsRateLimiter, async (req, res): Promise<any> => {
  const suppliedSessionId =
    typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
  if (suppliedSessionId && !isSafeSessionId(suppliedSessionId)) {
    return res.status(400).json({ error: "Invalid sessionId." });
  }

  const suppliedParentSessionId =
    typeof req.body?.parentSessionId === "string" ? req.body.parentSessionId.trim() : "";
  if (suppliedParentSessionId && !isSafeSessionId(suppliedParentSessionId)) {
    return res.status(400).json({ error: "Invalid parentSessionId." });
  }

  const promptQuery = String(req.body?.query || req.body?.deltaBrief || "").trim();
  if (!promptQuery || promptQuery.length > 2000) {
    return res.status(400).json({
      error: "query must be a non-empty string of 2,000 characters or fewer.",
    });
  }

  const savedSearchId =
    typeof req.body?.savedSearchId === "string" && req.body.savedSearchId.trim()
      ? req.body.savedSearchId.trim()
      : undefined;

  let mergedExcludeList: string[] | undefined = Array.isArray(
    req.body?.excludeList,
  )
    ? req.body.excludeList
        .filter((item: unknown): item is string => typeof item === "string")
        .slice(0, 5000)
    : undefined;

  if (savedSearchId) {
    const savedExclusions = getSavedSearchExcludeList(savedSearchId);
    if (savedExclusions.length > 0) {
      mergedExcludeList = Array.from(
        new Set([...(mergedExcludeList || []), ...savedExclusions]),
      ).slice(0, 5000);
    }
  }

  const requestedLimit = Math.min(
    Math.max(Number(req.body?.limit) || 5, 1),
    200,
  );

  const isAsyncMode =
    req.query.mode === "job" || req.headers["prefer"] === "respond-async";
  const targetSessionId = suppliedSessionId || `session-${crypto.randomUUID()}`;

  // Reject a second request for an id that is already live. Pipeline runs also claim
  // atomically inside the engine; this pre-check additionally covers agent-brain runs,
  // which the engine does not own, and prevents resetting a live run's session row.
  if (
    discoveryEngine.isActive(targetSessionId) ||
    activeAgentBrainSessions.has(targetSessionId)
  ) {
    return res.status(409).json({
      error: `A lead mining session with this sessionId is already active: ${targetSessionId}`,
      sessionId: targetSessionId,
    });
  }

  // Bound concurrent discovery runs. Every session drives paid Tavily / Bright Data / LLM
  // work, and distinct sessionIds previously allowed an unbounded number of parallel
  // pipelines. Reject with 503 (retryable) rather than queueing, so callers fail fast.
  const maxConcurrentSessions = resolveMaxConcurrentSessions();
  const activeSessionsBeforeStart = countActiveDiscoverySessions();
  if (activeSessionsBeforeStart >= maxConcurrentSessions) {
    res.setHeader("Retry-After", "30");
    return res.status(503).json({
      error: `Already running ${activeSessionsBeforeStart} discovery session(s) (limit ${maxConcurrentSessions}). Wait for one to finish, or raise APEX_MAX_CONCURRENT_SESSIONS.`,
      activeSessions: activeSessionsBeforeStart,
      limit: maxConcurrentSessions,
      retryAfter: 30,
    });
  }

  const isAgentBrain =
    req.body?.brain === "agent" ||
    req.body?.discoveryMode === "agent_brain" ||
    process.env.APEX_LLM_BRAIN === "agent";

  if (isAgentBrain) {
    // Create (or reset) the running row before dispatch so the UI/SSE stream always has a
    // session to attach to, even if the runner fails before its own terminal upsert.
    try {
      upsertMiningSession({
        id: targetSessionId,
        status: "running",
        prompt: promptQuery,
        requestedLimit,
        startedAt: new Date().toISOString(),
        completedAt: null,
        errorMessage: null,
        cancellationRequestedAt: null,
        checkpoint: null,
      });
    } catch (dbError) {
      console.error(
        `[find-leads] Failed to create running session ${targetSessionId}:`,
        dbError,
      );
      return res.status(500).json({ error: "Failed to create mining session." });
    }

    const abortController = new AbortController();
    activeAgentBrainSessions.set(targetSessionId, abortController);
    const agentProgress = (evt: { phase: string; message: string }) => {
      discoveryEngine.addLog(
        targetSessionId,
        `[AgentBrain:${evt.phase}] ${evt.message}`,
      );
    };

    const stringArrayOption = (val: unknown): string[] | undefined =>
      Array.isArray(val)
        ? val.map((v) => String(v || "").trim()).filter(Boolean)
        : undefined;
    const requestedStage =
      String(req.body?.stage || "").toUpperCase() === "ENRICHED"
        ? "ENRICHED"
        : "SCRAPED";
    const requestedMode = String(req.body?.agentMode || req.body?.mode || "").toLowerCase();
    const agentMode: "auto" | "harness" | "deterministic" =
      requestedMode === "harness"
        ? "harness"
        : requestedMode === "deterministic"
          ? "deterministic"
          : "auto";
    const parsedMaxTurns = parseOptionalPositiveInt(req.body?.maxTurns);
    const modelOverride =
      typeof req.body?.model === "string" && req.body.model.trim()
        ? req.body.model.trim()
        : undefined;
    const enableBrightDataPro =
      typeof req.body?.enableBrightDataPro === "boolean"
        ? req.body.enableBrightDataPro
        : undefined;
    const agentBrainOptions = {
      sessionId: targetSessionId,
      promptQuery,
      requestedLimit,
      stage: requestedStage as "SCRAPED" | "ENRICHED",
      enableBrightDataPro,
      geographicHubs: stringArrayOption(req.body?.geographicHubs),
      decisionMakerRoles: stringArrayOption(req.body?.decisionMakerRoles),
      keywords: stringArrayOption(req.body?.keywords),
      mode: agentMode,
      maxTurns: parsedMaxTurns,
      modelOverride,
      addExternalLog: (sid: string, line: string) => discoveryEngine.addLog(sid, line),
      finalizeExternalSession: (sid: string) => discoveryEngine.finalizeExternalSession(sid),
      onProgress: agentProgress,
      abortSignal: abortController.signal,
    };

    const markAgentBrainFailure = (agentErr: any) => {
      console.error(`[Agent Brain Error] ${targetSessionId}:`, agentErr);
      discoveryEngine.addLog(
        targetSessionId,
        `[AgentBrain:error] ${agentErr?.message || "Agent Brain discovery failed."}`,
      );
      try {
        upsertMiningSession({
          id: targetSessionId,
          status: "error",
          completedAt: new Date().toISOString(),
          errorMessage:
            agentErr?.message || "Agent Brain discovery failed.",
        });
      } catch (dbError) {
        console.error(
          `[find-leads] Failed to record agent-brain error for ${targetSessionId}:`,
          dbError,
        );
      }
    };

    if (isAsyncMode) {
      void executeAgentBrainDiscovery(agentBrainOptions)
        .catch(markAgentBrainFailure)
        .finally(() => {
          activeAgentBrainSessions.delete(targetSessionId);
          discoveryEngine.finalizeExternalSession(targetSessionId);
        });

      return res.status(202).json({
        apiVersion: 1,
        status: "running",
        sessionId: targetSessionId,
        streamUrl: `${req.baseUrl || "/api"}/mining-sessions/${targetSessionId}/stream`,
        message: "Agent Brain discovery accepted and executing in background.",
      });
    }

    try {
      const agentResult = await executeAgentBrainDiscovery(agentBrainOptions);
      return res.status(200).json(agentResult);
    } catch (agentErr: any) {
      markAgentBrainFailure(agentErr);
      return res
        .status(500)
        .json({ error: agentErr?.message || "Agent Brain discovery failed." });
    } finally {
      activeAgentBrainSessions.delete(targetSessionId);
      discoveryEngine.finalizeExternalSession(targetSessionId);
    }
  }

  if (isAsyncMode) {
    if (discoveryEngine.isActive(targetSessionId)) {
      return res.status(409).json({
        error: `A lead mining session with this sessionId is already active: ${targetSessionId}`,
        sessionId: targetSessionId,
      });
    }

    discoveryEngine
      .execute({
        sessionId: targetSessionId,
        promptQuery,
        requestedLimit,
        discoveryProviderMode: req.body?.discoveryProviderMode,
        discoveryMode: req.body?.discoveryMode,
        searchSpec: req.body?.searchSpec,
        excludeList: mergedExcludeList,
        savedSearchId,
        parentSessionId:
          typeof req.body?.parentSessionId === "string"
            ? req.body.parentSessionId.trim() || undefined
            : undefined,
        deltaBrief:
          typeof req.body?.deltaBrief === "string"
            ? req.body.deltaBrief.trim() || undefined
            : undefined,
        profileEnrichmentStage:
          typeof req.body?.profileEnrichmentStage === "string"
            ? req.body.profileEnrichmentStage.trim() || undefined
            : undefined,
      })
      .catch((err) => {
        if (err instanceof SessionAlreadyActiveError) return;
        console.error(`[find-leads background error] ${targetSessionId}:`, err);
      });

    // The engine's atomic claim decides; a lost race surfaces as an SSE
    // stream that ends immediately with the session's 409 state.
    if (discoveryEngine.isActive(targetSessionId)) {
      return res.status(202).json({
        apiVersion: 1,
        status: "running",
        sessionId: targetSessionId,
        streamUrl: `${req.baseUrl || "/api"}/mining-sessions/${targetSessionId}/stream`,
        message: "Discovery session accepted and executing in background.",
      });
    }
    return res
      .status(409)
      .json({
        error: `A lead mining session with this sessionId is already active: ${targetSessionId}`,
        sessionId: targetSessionId,
      });
  }

  try {
    const result = await discoveryEngine.execute({
      sessionId: targetSessionId,
      promptQuery,
      requestedLimit,
      discoveryProviderMode: req.body?.discoveryProviderMode,
      discoveryMode: req.body?.discoveryMode,
      searchSpec: req.body?.searchSpec,
      excludeList: mergedExcludeList,
      savedSearchId,
      parentSessionId:
        typeof req.body?.parentSessionId === "string"
          ? req.body.parentSessionId.trim() || undefined
          : undefined,
      deltaBrief:
        typeof req.body?.deltaBrief === "string"
          ? req.body.deltaBrief.trim() || undefined
          : undefined,
      profileEnrichmentStage:
        typeof req.body?.profileEnrichmentStage === "string"
          ? req.body.profileEnrichmentStage.trim() || undefined
          : undefined,
    });
    return res.status(200).json(result);
  } catch (error: any) {
    const cancelled =
      error.name === "AbortError" ||
      String(error.message || "").includes("cancelled");
    if (
      error instanceof SessionAlreadyActiveError ||
      error.message?.includes("already active")
    ) {
      return res
        .status(409)
        .json({ error: error.message, sessionId: targetSessionId });
    }
    if (error.message?.includes("must be a non-empty string")) {
      return res.status(400).json({ error: error.message });
    }
    console.error("Failed to locate leads:", error);
    return res
      .status(cancelled ? 499 : 500)
      .json({
        error: cancelled ? "Lead search cancelled." : "Failed to locate leads.",
        cancelled,
      });
  } finally {
    await closeBrightDataClient({
      onlyIfIdle: true,
      onlyIfUnhealthy: true,
      reason: "find-leads-complete",
    });
  }
});

router.post("/leads/:id/enrich-profile", paidRouteLimit("enrich-profile"), async (req, res): Promise<any> => {
  try {
    if (!isSafeLeadId(req.params.id)) {
      return res.status(400).json({ error: "Invalid lead id." });
    }
    const lead = readStoredLeadById(req.params.id);
    if (!lead) {
      return res.status(404).json({ error: "Lead not found." });
    }

    const enrichRes = await enrichLeadProfile(lead, {
      force: req.body?.forceRefresh === true,
    });
    const currentLead = enrichRes.lead;
    const profileEnrichment = enrichRes.result;

    const latestLead = readStoredLeadById(req.params.id);
    if (!latestLead) throw new LeadNotFoundError(req.params.id);
    let storedLead = latestLead;
    if (
      profileEnrichment.status !== "error" &&
      profileEnrichment.updatedFields.length > 0
    ) {
      const latestProfile = latestLead.profile || {};
      const enrichedProfile = currentLead.profile || {};
      const mergedLead = {
        ...latestLead,
        title:
          !latestLead.title || isPlaceholderProfileValue(latestLead.title)
            ? enrichedProfile.currentTitle || latestLead.title
            : latestLead.title,
        profile: {
          ...latestProfile,
          fullName:
            !latestProfile.fullName || isPlaceholderProfileValue(latestProfile.fullName)
              ? enrichedProfile.fullName || latestProfile.fullName
              : latestProfile.fullName,
          currentTitle:
            !latestProfile.currentTitle || isPlaceholderProfileValue(latestProfile.currentTitle)
              ? enrichedProfile.currentTitle || latestProfile.currentTitle
              : latestProfile.currentTitle,
          currentCompany:
            !latestProfile.currentCompany || isPlaceholderProfileValue(latestProfile.currentCompany)
              ? enrichedProfile.currentCompany || latestProfile.currentCompany
              : latestProfile.currentCompany,
          headline:
            !latestProfile.headline || isPlaceholderProfileValue(latestProfile.headline)
              ? enrichedProfile.headline || latestProfile.headline
              : latestProfile.headline,
          location:
            !latestProfile.location || isPlaceholderProfileValue(latestProfile.location)
              ? enrichedProfile.location || latestProfile.location
              : latestProfile.location,
          industry:
            !latestProfile.industry || isPlaceholderProfileValue(latestProfile.industry)
              ? enrichedProfile.industry || latestProfile.industry
              : latestProfile.industry,
          contactDetails: {
            ...(enrichedProfile.contactDetails || {}),
            ...(latestProfile.contactDetails || {}),
            email:
              latestProfile.contactDetails?.email ||
              enrichedProfile.contactDetails?.email,
          },
        },
        decisionMakerVerification: currentLead.decisionMakerVerification,
        evidence: currentLead.evidence,
        scoreBreakdown: currentLead.scoreBreakdown,
        scoreOverride: currentLead.scoreOverride,
        lastEnrichedAt: currentLead.lastEnrichedAt,
      };
      storedLead = upsertLeadWithIdentity(mergedLead, {
        requireExisting: true,
      }).lead;
    }

    if (profileEnrichment.status === "error") {
      return res.status(502).json({
        error: profileEnrichment.error || "Profile enrichment provider failed.",
        lead: latestLead,
        profileEnrichment,
        sandboxMode: false,
      });
    }

    res.json({
      lead: storedLead,
      profileEnrichment,
      sandboxMode: false,
    });
  } catch (error: any) {
    if (error instanceof LeadNotFoundError) {
      return res
        .status(409)
        .json({ error: error.message, code: "LEAD_NO_LONGER_EXISTS" });
    }
    if (error instanceof LeadRevisionConflictError) {
      return res
        .status(409)
        .json({
          error: error.message,
          code: "LEAD_REVISION_CONFLICT",
          lead: error.currentLead,
        });
    }
    console.error("Error in /api/leads/:id/enrich-profile:", error);
    res
      .status(500)
      .json({ error: "Profile enrichment failed." });
  }
});
// -- Outreach Draft Endpoints -------------------------------------------------

router.get("/outreach-drafts", (req, res): any => {
  try {
    const limit = parseBoundedLimit(req.query.limit, 50, 200);
    res.json({ apiVersion: 1, drafts: readOutreachDrafts(limit) });
  } catch (error: any) {
    console.error("Failed to read outreach drafts:", error);
    res
      .status(500)
      .json({ error: "Failed to read outreach drafts." });
  }
});

router.post("/outreach-drafts", (req, res): any => {
  try {
    const {
      id,
      leadId,
      leadName,
      companyName,
      tone,
      medium,
      sequenceStep,
      wordCount,
      body,
    } = req.body || {};
    if (
      typeof id !== "string" ||
      !id.trim() ||
      typeof leadId !== "string" ||
      !leadId.trim() ||
      typeof leadName !== "string" ||
      !leadName.trim() ||
      typeof body !== "string" ||
      !body.trim()
    ) {
      return res
        .status(400)
        .json({
          error: "id, leadId, leadName, and body are required strings.",
        });
    }
    if (!isSafeLeadId(id) || !isSafeLeadId(leadId)) {
      return res.status(400).json({ error: "Invalid id or leadId format." });
    }
    if (leadName.trim().length > 200) {
      return res.status(400).json({ error: "leadName must be 200 characters or fewer." });
    }
    if (typeof companyName === "string" && companyName.trim().length > 200) {
      return res.status(400).json({ error: "companyName must be 200 characters or fewer." });
    }
    if (typeof tone === "string" && tone.trim().length > 100) {
      return res.status(400).json({ error: "tone must be 100 characters or fewer." });
    }
    if (typeof medium === "string" && medium.trim().length > 100) {
      return res.status(400).json({ error: "medium must be 100 characters or fewer." });
    }
    if (typeof sequenceStep === "string" && sequenceStep.trim().length > 100) {
      return res.status(400).json({ error: "sequenceStep must be 100 characters or fewer." });
    }
    if (body.trim().length > 50_000) {
      return res.status(400).json({ error: "body must be 50,000 characters or fewer." });
    }

    const rawWordCount = Number(wordCount);
    const sanitizedWordCount =
      Number.isFinite(rawWordCount) && rawWordCount >= 0
        ? Math.floor(rawWordCount)
        : 0;

    const draft = upsertOutreachDraft({
      id: id.trim(),
      leadId: leadId.trim(),
      leadName: leadName.trim().slice(0, 200),
      companyName:
        typeof companyName === "string" ? companyName.trim().slice(0, 200) : undefined,
      tone: String(tone || "neutral").trim().slice(0, 100),
      medium: String(medium || "email").trim().slice(0, 100),
      sequenceStep: String(sequenceStep || "Step 1").trim().slice(0, 100),
      wordCount: sanitizedWordCount,
      body: body.trim().slice(0, 50_000),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    res.json({ apiVersion: 1, draft });
  } catch (error: any) {
    console.error("Failed to save outreach draft:", error);
    res
      .status(500)
      .json({ error: "Failed to save outreach draft." });
  }
});

router.delete("/outreach-drafts/:id", (req, res): any => {
  try {
    if (!isSafeLeadId(req.params.id)) {
      return res.status(400).json({ error: "Invalid draft id." });
    }
    deleteOutreachDraft(req.params.id);
    res.json({ apiVersion: 1, success: true });
  } catch (error: any) {
    console.error("Failed to delete outreach draft:", error);
    res
      .status(500)
      .json({ error: "Failed to delete outreach draft." });
  }
});

router.post("/generate-outbound", paidRouteLimit("generate-outbound"), async (req, res): Promise<any> => {
  try {
    const {
      leadId,
      profile,
      tone,
      pitchType,
      valueProposition,
      senderName,
      senderCompany,
      sequenceStep,
      customInstruction,
      companyAccount,
      buyingSignals,
      buyingSignalsDetected,
      evidence,
      qualification,
      postIntentEvidence,
      companyIntentEvidence,
      notes,
    } = req.body || {};

    if (
      !profile ||
      typeof profile !== "object" ||
      typeof profile.fullName !== "string" ||
      !profile.fullName.trim()
    ) {
      return res
        .status(400)
        .json({ error: "profile.fullName is required and must be a non-empty string." });
    }

    if (profile.fullName.trim().length > 200) {
      return res
        .status(400)
        .json({ error: "profile.fullName must be 200 characters or fewer." });
    }

    if (leadId !== undefined && leadId !== null && leadId !== "") {
      if (typeof leadId !== "string" || !isSafeLeadId(leadId)) {
        return res.status(400).json({ error: "Invalid leadId format." });
      }
    }

    if (!hasOpenAIKey()) {
      return res
        .status(503)
        .json({
          error:
            "No LLM API key configured. Add BYESU_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY to your .env file to enable AI outreach generation.",
        });
    }

    console.log(
      `[generate-outbound] Generating outreach for: ${profile.fullName} (step: ${sequenceStep || "Step 1"})`,
    );
    // Load multi-touch thread context if leadId is available
    const priorDrafts =
      leadId && typeof leadId === "string"
        ? readOutreachDraftsByLeadId(leadId)
        : [];
    const priorDraftSummary =
      priorDrafts.length > 0
        ? priorDrafts
            .map(
              (d: any) =>
                `[${d.sequenceStep || "Earlier Touch"} (${d.medium || "Outreach"})]:\n"${d.body.slice(0, 300)}"`,
            )
            .join("\n\n")
        : "No prior sequence touchpoints recorded.";

    // Load few-shot style exemplars from recent approved drafts
    const recentDrafts = readOutreachDrafts(3);
    const styleExemplars =
      recentDrafts.length > 0
        ? recentDrafts
            .map(
              (d: any) =>
                `[Example Style - ${d.medium} - ${d.tone}]:\n"${d.body.slice(0, 250)}..."`,
            )
            .join("\n\n")
        : "";

    const prompt = buildOutboundPrompt({
      leadId,
      profile,
      tone,
      pitchType,
      valueProposition,
      senderName,
      senderCompany,
      sequenceStep,
      customInstruction,
      companyAccount,
      buyingSignals,
      buyingSignalsDetected,
      evidence,
      qualification,
      postIntentEvidence,
      companyIntentEvidence,
      notes,
      priorDraftSummary,
      styleExemplars,
    });

    const { text: rawText } = await openAIText(prompt, APEX_SYSTEM_PROMPT, {
      metadata: { isInteractive: true, priority: "high" },
    });

    if (!rawText) {
      throw new Error("Failed to generate outreach copy.");
    }

    const text = rawText
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<\/p\s*>/gi, "\n\n")
      .replace(/<[^>]+>/g, "")
      .trim();

    res.json({ text, sandboxMode: false });
  } catch (error: any) {
    console.error("Error generating outbound copy:", error);
    res
      .status(500)
      .json({
        error: "Outreach template calculation failed.",
      });
  }
});

export const COPILOT_STOP_WORDS = new Set([
  "a", "about", "all", "an", "and", "any", "anybody", "anyone", "are", "as", "at", "be", "been",
  "best", "by", "can", "contact", "contacts", "could", "did", "do", "does", "find", "for",
  "from", "get", "give", "good", "had", "has", "have", "help", "how", "i", "in", "is", "it",
  "lead", "leads", "list", "look", "looking", "me", "my", "need", "of", "on", "or", "our",
  "out", "pipeline", "prospect", "prospects", "reach", "recommend", "search", "show",
  "somebody", "someone", "status", "suggest", "suggests", "tell", "that", "the", "these", "this", "those", "to", "today", "top", "up",
  "us", "want", "was", "were", "what", "when", "where", "which", "who", "why", "will", "with", "would",
]);

// -----------------------------------------------------------------------------
// Conversational CRM Copilot
// -----------------------------------------------------------------------------
router.post("/chat", paidRouteLimit("chat"), async (req, res): Promise<any> => {
  try {
    const query =
      typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query) return res.status(400).json({ error: "Query is required" });
    if (query.length > 2_000)
      return res
        .status(400)
        .json({ error: "Query must be 2,000 characters or fewer." });

    if (!hasOpenAIKey()) {
      return res
        .status(503)
        .json({
          error:
            "No LLM API key configured. Add BYESU_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY to your .env file to enable the AI Copilot.",
        });
    }

    // The database is canonical. Do not accept a browser-provided lead dump,
    // and omit contact details/notes from the model context by default.
    const { count: totalLeads, stageCounts } = readLeadsStageSummary();
    const stageSummary = Object.entries(stageCounts)
      .map(([stage, count]) => `- ${stage}: ${count}`)
      .join("\n");

    const topLeads = readLeadsSummary({ limit: 50, orderBy: "score" }).leads;
    const leadsContext =
      topLeads.length === 0
        ? "The CRM pipeline is currently empty."
        : topLeads
            .slice()
            .sort(
              (a, b) =>
                Number(b.compositeScore ?? b.score ?? 0) -
                Number(a.compositeScore ?? a.score ?? 0),
            )
            .map(
              (l: any, i: number) =>
                `${i + 1}. ${l.profile?.fullName || l.fullName || "Unknown"} - ${l.profile?.currentTitle || l.title || "Unknown"} at ${l.profile?.currentCompany || l.company || "Unknown"} | Stage: ${l.stage || "Unknown"} | Fit: ${l.fitScore ?? "?"}/10 | Intent: ${l.intentScore ?? "?"}/10`,
            )
            .join("\n");

    // Augment with search-relevant leads for the user query
    let searchContext = "";
    try {
      const STOP_WORDS = COPILOT_STOP_WORDS;
      const searchTokens = query
        .replace(/[^\p{L}\p{N}\s_@.-]/gu, " ")
        .split(/\s+/)
        .filter((w: string) => w.length > 1 && !STOP_WORDS.has(w.toLowerCase()));

      if (searchTokens.length > 0) {
        const searchQuery = searchTokens.slice(0, 6).join(" ");
        const searchRes = readLeadsSummary({ search: searchQuery, limit: 15 });
        if (searchRes.leads && searchRes.leads.length > 0) {
          const searchFormatted = searchRes.leads
            .map(
              (l: any, i: number) =>
                `${i + 1}. ${l.profile?.fullName || l.fullName || "Unknown"} - ${l.profile?.currentTitle || l.title || "Unknown"} at ${l.profile?.currentCompany || l.company || "Unknown"} | Stage: ${l.stage || "Unknown"} | Fit: ${l.fitScore ?? "?"}/10 | Intent: ${l.intentScore ?? "?"}/10`,
            )
            .join("\n");
          searchContext = `\n\n### Search-Relevant Prospects for Current Query:\n${searchFormatted}`;
        }
      }
    } catch (searchError) {
      console.warn("[Copilot Chat] Search augmentation fallback:", searchError);
    }

    const systemPrompt = `${APEX_SYSTEM_PROMPT}

## Current CRM Pipeline Context
Total Leads: ${totalLeads}

### Pipeline Stage Breakdown:
${stageSummary}

### Active Leads List (Showing top 50 by qualification):
${leadsContext}${searchContext}

Answer the user's question about their CRM pipeline, leads, outreach strategy, or any sales-related query. Be direct, concise, and actionable. Format responses in markdown.`;

    const { text: reply } = await openAIText(query, systemPrompt, {
      metadata: { isInteractive: true, priority: "high" },
    });

    res.json({
      text: reply || "I could not generate a response. Please try again.",
    });
  } catch (error: any) {
    console.error("Error in Copilot Chat:", error);
    res.status(500).json({ error: "Chat generation failed." });
  }
});

// =============================================================================
// Schema v32: Additive Account-First Entity Graph & Match Scores Endpoints
// =============================================================================

const parseSafeRouteLimit = (raw: unknown, fallback: number, max: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : fallback;
};

router.get("/accounts", (req, res) => {
  try {
    const accounts = listAccounts({
      businessModel: typeof req.query.businessModel === "string" ? req.query.businessModel : undefined,
      hqCountry: typeof req.query.country === "string" ? req.query.country : undefined,
      orgStatus: typeof req.query.orgStatus === "string" ? req.query.orgStatus : undefined,
      limit: parseSafeRouteLimit(req.query.limit, 100, 500),
    });
    res.json({ apiVersion: 1, accounts, count: accounts.length });
  } catch (error: any) {
    console.error("GET /api/accounts failed:", error);
    res.status(500).json({ apiVersion: 1, error: "Failed to list accounts." });
  }
});

router.get("/accounts/:accountId", (req, res) => {
  let accountId = "";
  try {
    accountId = decodeURIComponent(String(req.params.accountId || ""));
  } catch {
    return res.status(400).json({ apiVersion: 1, error: "Malformed accountId." });
  }
  try {
    const account = getAccountById(accountId);
    if (!account) {
      return res.status(404).json({ apiVersion: 1, error: "Account not found." });
    }
    const facts = getAccountFacts(account.accountId);
    const leads = readLeadsByAccountId(account.accountId, 50);
    res.json({ apiVersion: 1, account, facts, leads });
  } catch (error: any) {
    console.error("GET /api/accounts/:accountId failed:", error);
    res.status(500).json({ apiVersion: 1, error: "Failed to load account." });
  }
});

router.get("/icp-specs", (req, res) => {
  try {
    const specs = listIcpSpecs(parseSafeRouteLimit(req.query.limit, 50, 200));
    res.json({ apiVersion: 1, icpSpecs: specs, count: specs.length });
  } catch (error: any) {
    console.error("GET /api/icp-specs failed:", error);
    res.status(500).json({ apiVersion: 1, error: "Failed to list ICP specs." });
  }
});

router.get("/icp-specs/:icpId/matches", (req, res) => {
  try {
    const icpId = String(req.params.icpId || "");
    const matches = readMatchScoresByIcp(icpId, parseSafeRouteLimit(req.query.limit, 200, 1000));
    res.json({ apiVersion: 1, icpId, matches, count: matches.length });
  } catch (error: any) {
    console.error("GET /api/icp-specs/:icpId/matches failed:", error);
    res.status(500).json({ apiVersion: 1, error: "Failed to load ICP matches." });
  }
});

export default router;
