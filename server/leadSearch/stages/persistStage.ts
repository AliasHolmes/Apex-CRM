import {
  upsertLeadsWithIdentity,
  upsertMiningSession,
  readSavedSearchById,
  markSavedSearchRun,
  updateSavedSearchExcludeList,
  upsertDiscoveredCompanies,
  computeRequirementsFingerprint,
} from "../../db.js";
import { canonicalLinkedInIdentity } from "../../services/linkedinEvidence.js";
import { annotateLeadsLinkedInLiveness } from "../linkedinLiveness.js";
import { mapCandidateToPersistedLead, stampDiscoveryContext } from "../leadMapping.js";
import { deriveContractDomainCluster } from "../adaptiveScheduler.js";
import type { SessionContext } from "../pipelineTypes.js";

export type PersistStageInput = {
  finalLeads: any[];
  leadsFound: number;
  rawResultsCount: number;
  generatedQueries: string[];
  stats: any;
  savedSearchId?: string;
  persistedLeadIds: Set<string>;
  sessionLogs: string[];
  safeInsertSearchLog: (log: any) => void;
};

export type PersistStageOutput = {
  result: any;
  persistedCount: number;
  persistenceStatus: "complete" | "partial" | "failed";
  mappedLeads: Record<string, any>[];
};

export async function executePersistStage(
  ctx: SessionContext,
  input: PersistStageInput,
): Promise<PersistStageOutput> {
  const {
    finalLeads,
    leadsFound,
    rawResultsCount,
    generatedQueries,
    stats,
    savedSearchId,
    persistedLeadIds,
    sessionLogs,
    safeInsertSearchLog,
  } = input;

  const { config, state, logEvent, recordTrace } = ctx;
  const { telemetry, debugLogs } = state;
  const { sessionId, promptQuery, targetLimit } = config;

  const now = new Date().toISOString();
  const livenessStats = await annotateLeadsLinkedInLiveness(finalLeads, {
    maxLeads: 20,
    signal: state.abortController?.signal,
    logEvent,
  });
  if (stats && livenessStats.checked > 0) {
    (stats as any).linkedinLiveness = livenessStats;
  }
  stampDiscoveryContext(finalLeads, {
    requirementsFingerprint: computeRequirementsFingerprint(config.contract?.requirements),
    domainCluster: deriveContractDomainCluster(config.contract, promptQuery),
  });
  const mappedLeads: Record<string, any>[] = finalLeads.map((p: any) =>
    mapCandidateToPersistedLead(p, p.id || `lead-${crypto.randomUUID()}`, now),
  );

  let persistence = { createdCount: 0, updatedCount: 0, duplicateCount: 0 };
  let persistedCount = persistedLeadIds.size;
  const persistStarted = Date.now();

  try {
    const writeResults = upsertLeadsWithIdentity(mappedLeads, { isEngineWrite: true });
    const persistedLeads = writeResults.map((result) => result.lead);
    for (let i = 0; i < finalLeads.length; i++) {
      const res = writeResults[i];
      if (res?.lead?.id) {
        finalLeads[i].id = res.lead.id;
        persistedLeadIds.add(res.lead.id);
      }
    }
    persistedCount = persistedLeadIds.size;
    persistence = {
      createdCount: writeResults.filter(
        (result) => result.disposition === "created",
      ).length,
      updatedCount: writeResults.filter(
        (result) => result.disposition === "updated",
      ).length,
      duplicateCount: writeResults.filter(
        (result) => result.disposition === "duplicate",
      ).length,
    };
    recordTrace({
      phase: "persistence",
      operation: "upsert_leads",
      status: "success",
      provider: "sqlite",
      latencyMs: Date.now() - persistStarted,
      counts: { leads: mappedLeads.length, ...persistence },
    });
    logEvent(
      `Successfully auto-persisted ${persistence.createdCount} new leads; ${persistence.duplicateCount} LinkedIn duplicates returned existing prospects.`,
    );
    mappedLeads.splice(0, mappedLeads.length, ...persistedLeads);

    if (ctx.state.signalStore) {
      try {
        const discovered = ctx.state.signalStore.getTopDiscoveredCompanies(25);
        if (discovered.length > 0) {
          upsertDiscoveredCompanies(discovered);
          logEvent(`Persisted ${discovered.length} discovered companies to cross-session knowledge graph.`);
        }
      } catch (err) {
        console.warn("Failed to persist discovered companies:", err);
      }
    }
  } catch (e: any) {
    console.error("Failed to auto-persist leads on backend:", e);
    recordTrace({
      phase: "persistence",
      operation: "upsert_leads",
      status: "error",
      provider: "sqlite",
      latencyMs: Date.now() - persistStarted,
      error: { message: e.message || String(e) },
    });
    logEvent(`Error auto-persisting leads on backend: ${e.message}`);
    if (persistedCount === 0) {
      throw new Error(
        `Failed to persist discovered leads: ${e.message || String(e)}`,
      );
    }
  }

  const persistenceStatus: "complete" | "partial" | "failed" =
    persistence.createdCount +
      persistence.updatedCount +
      persistence.duplicateCount >=
    mappedLeads.length
      ? "complete"
      : persistedCount > 0
        ? "partial"
        : "failed";

  if (
    mappedLeads.length < targetLimit &&
    stats.stopReason === "target_fulfilled_early"
  ) {
    stats.stopReason = "partial_fulfillment";
    logEvent(
      `Stop reason corrected: collection met early target threshold, but judging yielded ${mappedLeads.length}/${targetLimit} leads - recording partial_fulfillment.`,
    );
  }

  // B17: Add fulfillmentStatus field (separate from stopReason)
  stats.fulfillmentStatus = mappedLeads.length >= targetLimit ? "complete" : "partial";

  // G16: derive log/session status from persistence and fulfillment reality:
  // a failed persist is an error, and partial delivery (< targetLimit) is partial_success.
  const derivedStatus: "success" | "partial_success" | "error" =
    persistenceStatus === "failed" ? "error"
    : persistenceStatus === "partial" ? "partial_success"
    : mappedLeads.length >= targetLimit ? "success"
    : "partial_success";
  const telemetryStatus = derivedStatus === "partial_success" ? "success" : derivedStatus;
  telemetry.finish(telemetryStatus, stats);
  const traceSummary = telemetry.getSummary();
  const detailedLogsText = `${sessionLogs.join("\n")}\n\nSTATS_SUMMARY:\n${JSON.stringify(stats, null, 2)}`;
  safeInsertSearchLog({
    id: sessionId,
    timestamp: new Date().toISOString(),
    prompt: promptQuery,
    generatedQueries,
    status: derivedStatus as any,
    errorMessage: derivedStatus === "success" ? "" : `persistence ${persistenceStatus}`,
    rawResultsCount,
    leadsFound,
    detailedLogs: detailedLogsText,
    debugLogs: JSON.stringify(debugLogs),
    providerSummary: traceSummary.providerSummary,
    costSummary: traceSummary.costSummary,
    phaseTimeline: traceSummary.phaseTimeline,
    schemaVersion: (traceSummary as any).schemaVersion || 1,
  });

  const shortfall = Math.max(0, targetLimit - mappedLeads.length);
  const shortfallReason =
    mappedLeads.length < targetLimit
      ? `Found ${mappedLeads.length}/${targetLimit} verified matches after exhausting search queries.`
      : undefined;

  upsertMiningSession({
    id: sessionId,
    status: derivedStatus as any,
    completedAt: new Date().toISOString(),
    // A session that reached a terminal success/partial status is no longer "interrupted":
    // clear any stale error message carried from an earlier run of the same session
    // (server restarts write one via reconcileOrphanedMiningSessions). Without this the
    // completed row keeps the old "Session was active when server process stopped" text.
    errorMessage:
      derivedStatus === "success" || derivedStatus === "partial_success"
        ? null
        : `persistence ${persistenceStatus}`,
    // Merge the real persistence counts + shortfall into the persisted stats so
    // the client's "N duplicates skipped" / "N new, M refreshed" notices are live
    // (they previously read undefined on the job-mode stats blob).
    stats: {
      ...stats,
      persistedCount,
      persistenceStatus,
      createdCount: persistence.createdCount,
      updatedCount: persistence.updatedCount,
      duplicateCount: persistence.duplicateCount,
      shortfall,
      shortfallReason,
    },
    traceSummary,
  });

  if (typeof savedSearchId === "string" && readSavedSearchById(savedSearchId)) {
    markSavedSearchRun(savedSearchId);
    const returnedIdentities = mappedLeads.flatMap((lead) => {
      const url =
        lead?.profile?.contactDetails?.linkedinUrl || lead?.sourceUrl || "";
      const identityKey = canonicalLinkedInIdentity(url);
      return identityKey ? [identityKey] : [];
    });
    if (returnedIdentities.length > 0) {
      updateSavedSearchExcludeList(savedSearchId, returnedIdentities);
    }
  }

  const result = {
    apiVersion: 1,
    leads: mappedLeads,
    persistence,
    persistenceStatus,
    stats,
    traceSummary,
    sandboxMode: false,
    sessionId,
    total: mappedLeads.length,
    requestedLimit: targetLimit,
    shortfall,
    shortfallReason,
    stopReason: stats.stopReason,
    cancelled: false,
  };

  return {
    result,
    persistedCount,
    persistenceStatus,
    mappedLeads,
  };
}
