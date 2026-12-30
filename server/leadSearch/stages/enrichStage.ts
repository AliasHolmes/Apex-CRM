import crypto from "node:crypto";
import {
  extractLinkedInUsername,
  normalizeLinkedInUrl,
  parseLinkedInEvidence,
} from "../../services/linkedinEvidence.js";
import {
  classifyBrightDataError,
  isBrightDataRetryableError,
  getTraceBrightDataStatus,
  BRIGHTDATA_SCRAPE_BATCH_MAX_URLS,
  isAuthwalledUrl,
  isBrightDataFreeTier,
  isBrightDataPro,
  isBrightDataDatasetEnabled,
  brightDataSearchDataset,
  brightDataGetPersonProfile,
} from "../../services/brightdata.js";
import { formatExperienceBlock } from "./extractStage.js";
import {
  getEnrichmentCacheEntriesBatch,
  getEnrichmentCacheEntry,
  upsertEnrichmentCacheEntry,
  getNegativeEnrichmentCacheEntriesBatch,
  getNegativeEnrichmentCacheEntry,
  upsertNegativeEnrichmentCacheEntry,
  recordProviderUsage,
} from "../../db.js";
import {
  deriveCompanyDomain,
  probeCompanySites,
  applySiteProbe,
  applySiteProbeSignals,
  parseSiteSignalsFromEvidenceBlock,
} from "../siteProbe.js";
import { lookupCompanyDomain } from "../companyDomainLookup.js";
import { verifyDecisionMakerFromEvidence } from "../verification.js";
import { evaluateDecisionMakerGate, classifyTitle } from "../titleTriage.js";
import type { FinalistCandidate } from "../finalistJudge.js";
import {
  isParkWithheldEnabled,
  MAX_PARKED_REINJECTIONS,
  MAX_PARKED_RECHECK_ATTEMPTS,
} from "./judgeStage.js";
import { createLeadEvidence } from "../evidence.js";
import { computeScoreBreakdown } from "../scoring.js";
import { incrementRejection, recordRejection, mapBrightDataRejection, type RejectionReason } from "../rejections.js";
import { runProviderQueue, type ProviderQueueTask } from "../providerQueue.js";
import { buildProfileDedupeKeys } from "../../../src/utils/leadDedupe.js";
import {
  effectiveScore as sharedEffectiveScore,
  incrementCounter,
  sleepWithAbort,
  evidenceQualityRank,
  boundedNumber,
} from "../sessionHelpers.js";
import { normalizeCompanyName } from "../signalStore.js";
import type { SessionContext, LeadQueryRunTracker, PipelinePorts } from "../pipelineTypes.js";
import type { EngineLead } from "../leadDomain.js";
import type { PostFilterLead } from "./verifyStage.js";
import type { EvidenceMeta } from "./extractStage.js";
import type { QueryRunStats } from "../strategist.js";
import type { ProspectContract } from "../prospectContract.js";
import { isAuthorityRelevant } from "../prospectContract.js";
import type { SearchSpec } from "../searchSpec.js";

export type EnrichmentTarget = {
  lead: any;
  evidenceMeta: EvidenceMeta;
  queryRun?: QueryRunStats;
  url: string;
  normalizedUrl: string;
  username: string;
  reserved: boolean;
  enriched: boolean;
  retryAttempts: number;
  highValue: boolean;
};

export type EnrichStageInput = {
  round: number;
  postFilterLeads: PostFilterLead[];
  rerankPoolTarget: number;
  candidateCeiling?: number;
  profileEnrichmentStage: string;
  profileMaxPerSearch: number;
  enrichmentCap: number;
  companyIntentEnabled?: boolean;
  companyIntentMaxPerSearch?: number;
  companyIntentConcurrency?: number;
  profileConcurrency: number;
  ttlDays: number;
  contract: ProspectContract;
  searchSpec?: SearchSpec;
  brightDataProviderDisabled: boolean;
  brightDataTransportRetryAfter: number;
  stats: any;
  leadQueryRuns:
    | LeadQueryRunTracker
    | WeakMap<Record<string, any>, QueryRunStats>;
  trackableBrightDataSearch: (
    query: string,
    options?: any,
    lane?: string,
  ) => Promise<any[]>;
  /**
   * Streaming seam (ADR-0012): invoked as each target's profile enrichment completes so
   * the caller can start judging before the whole enrichment phase finishes. The leads
   * arrive with their final profile evidence; site-probe signals are applied later and
   * gate admission at drain time, so judge verdicts are unaffected by the earlier start.
   */
  onTargetsReady?: (leads: EngineLead[]) => void;
};

export type EnrichStageOutput = {
  brightDataProviderDisabled: boolean;
  brightDataTransportRetryAfter: number;
};

export async function lookupPersonDatasetDossier(
  url: string,
  ports?: PipelinePorts,
  timeoutMs: number = 10_000,
): Promise<any | null> {
  if (!isBrightDataDatasetEnabled()) return null;
  const normalized = normalizeLinkedInUrl(url);
  const canonicalUrl = normalized ? `https://${normalized}` : url;
  // Keep the injected port when present; otherwise use the direct service.
  // The dataset gate above is the real off switch for this lane.
  const datasetSearchFn =
    ports?.brightDataSearchDataset ?? brightDataSearchDataset;
  try {
    const filter = {
      name: "url",
      operator: "=",
      value: canonicalUrl,
    };
    const datasetResult = await datasetSearchFn(
      "gd_l1viktl72bvl7bjuj0",
      filter,
      1,
      undefined,
      undefined,
      timeoutMs,
    );
    if (datasetResult?.hits && datasetResult.hits.length > 0) {
      return datasetResult.hits[0];
    }
  } catch (err) {
    console.warn(`[brightdata] Tier 2 dataset lookup failed for ${url}:`, err);
  }
  return null;
}

export async function executeEnrichStage(
  ctx: SessionContext,
  input: EnrichStageInput,
): Promise<EnrichStageOutput> {
  const {
    round,
    postFilterLeads,
    rerankPoolTarget,
    profileEnrichmentStage,
    profileMaxPerSearch,
    enrichmentCap,
    profileConcurrency,
    ttlDays,
    contract,
    searchSpec,
    stats,
    leadQueryRuns,
    trackableBrightDataSearch: _trackableBrightDataSearch,
    onTargetsReady,
  } = input;
  const authorityRelevant = isAuthorityRelevant(contract);

  let brightDataProviderDisabled = input.brightDataProviderDisabled;
  let brightDataTransportRetryAfter = input.brightDataTransportRetryAfter;
  const { config, state, ports, logEvent, recordTrace } = ctx;
  const { existingKeys, acceptedLeads, brightDataStats, debugLogs } = state;
  const urlRetryQueue = state.urlRetryQueue || new Set<string>();
  const { promptQuery, minScore } = config;

  const noteRejection = (reason: RejectionReason, queryRun?: QueryRunStats) => {
    recordRejection(stats, reason, queryRun);
  };

  const effectiveScore = sharedEffectiveScore;

  const addProfileKeys = (profile: any, existingKeysSet: Set<string>) => {
    buildProfileDedupeKeys(profile || {}).forEach((key) =>
      existingKeysSet.add(key),
    );
  };

  // Pre-register every candidate's queryRun AND stamp discoveryFamily/lane BEFORE
  // onTargetsReady fires for the streaming judge seam; otherwise judgeStage falls back
  // to [unattributed] and leadMapping stamps discoveryFamily="general".
  for (const row of postFilterLeads) {
    const qr = row?.evidenceMeta?.queryRun;
    if (row?.lead && qr) {
      if (!leadQueryRuns.get(row.lead)) leadQueryRuns.set(row.lead, qr);
      if ((!row.lead.discoveryFamily || row.lead.discoveryFamily === "general") && qr.family) {
        row.lead.discoveryFamily = qr.family;
      }
      if (!row.lead.discoveryLane && qr.lane) {
        row.lead.discoveryLane = qr.lane;
      }
    }
  }

  // 1. Post-Filter Bright Data Profile Enrichment (Deep Scrape)
  if (profileEnrichmentStage === "post_filter") {
    if (state.qualifiedLeads.length >= config.targetLimit) {
      logEvent(
        `Round ${round}: qualified leads (${state.qualifiedLeads.length}) already meet target limit (${config.targetLimit}); bypassing deep profile enrichment.`,
      );
    } else {
      let brightDataToolDegraded = false;
      const candidateRows = postFilterLeads.filter(
        ({ lead, evidenceMeta }) => {
        const score = effectiveScore(lead);
        const isBorderline = Boolean((lead as any)._borderlineEvidence);
        return (
          isBorderline ||
          evidenceMeta.evidenceQuality !== "good" ||
          (score >= minScore - 1 && score <= minScore + 1)
        );
      },
    );

    // Deficit-based sorting: allocate expensive paid scrapes to high-potential
    // leads with the widest evidence deficits (weak < partial < cache < good).
    candidateRows.sort((a, b) => {
      const qA = evidenceQualityRank(a.evidenceMeta.evidenceQuality);
      const qB = evidenceQualityRank(b.evidenceMeta.evidenceQuality);
      if (qA !== qB) return qA - qB;
      return effectiveScore(b.lead) - effectiveScore(a.lead);
    });

    const maxPerCompany = Math.max(1, Number(searchSpec?.maxPerCompany || 2));
    const acceptedCompanyCounts = new Map<string, number>();
    for (const lead of acceptedLeads || []) {
      const comp = normalizeCompanyName(
        lead?.company || lead?.currentCompany || lead?.companyName || "",
      );
      if (comp) {
        acceptedCompanyCounts.set(
          comp,
          (acceptedCompanyCounts.get(comp) || 0) + 1,
        );
      }
    }

    // Company soft-cap: skip candidates whose company is already saturated
    // unless the overall accepted pool is starved (<80% of rerankPoolTarget).
    const isPoolStarved = acceptedLeads.length < rerankPoolTarget * 0.8;
    const unconstrainedRows = isPoolStarved
      ? candidateRows
      : candidateRows.filter(({ lead }) => {
          const comp = normalizeCompanyName(
            lead?.company || lead?.currentCompany || lead?.companyName || "",
          );
          if (!comp) return true;
          return (acceptedCompanyCounts.get(comp) || 0) < maxPerCompany;
        });

    const selectedRows = unconstrainedRows.slice(0, profileMaxPerSearch);

    logEvent(
      `Round ${round}: ${selectedRows.length} leads selected for deep profile enrichment.`,
    );
    // Streaming seam: targets that will not be enriched are judge-ready immediately
    // (their evidence is already final). Enriched targets fire the hook as they complete.
    if (onTargetsReady) {
      const selectedSet = new Set<PostFilterLead>(selectedRows);
      const readyNow = postFilterLeads
        .filter((target) => !selectedSet.has(target))
        .map((target) => target.lead);
      if (readyNow.length > 0) onTargetsReady(readyNow);
    }
    recordTrace({
      phase: "enrichment",
      operation: "brightdata_profile_selection",
      status: selectedRows.length > 0 ? "started" : "skipped",
      provider: "brightdata",
      round,
      counts: { selectedForEnrichment: selectedRows.length },
      brightData: getTraceBrightDataStatus(),
    });

    const refreshLeadEvidence = (target: EnrichmentTarget) => {
      const { lead, evidenceMeta } = target;
      lead.decisionMakerVerification = verifyDecisionMakerFromEvidence({
        query: promptQuery,
        fullName: lead.fullName,
        currentTitle: lead.currentTitle,
        currentCompany: lead.currentCompany,
        headline: lead.headline,
        seniorityLevel: lead.seniorityLevel,
        evidenceText: evidenceMeta.evidenceBlock,
      });
      lead.evidence = createLeadEvidence({
        sourceUrl:
          evidenceMeta.sourceUrl || lead.contactDetails?.linkedinUrl || "",
        sourceProvider: evidenceMeta.sourceProvider,
        sourceQuery: evidenceMeta.sourceQuery,
        sourceRound: evidenceMeta.sourceRound,
        evidenceQuality: evidenceMeta.evidenceQuality,
        evidenceBlock: evidenceMeta.evidenceBlock,
        whyThisLead: lead.evidenceReasons[0],
      });
      lead.scoreBreakdown = computeScoreBreakdown(
        lead,
        evidenceMeta.evidenceQuality,
        evidenceMeta.sourceProvider,
        authorityRelevant ? lead.decisionMakerVerification : undefined,
        undefined,
        contract?.requirements,
        evidenceMeta.evidenceBlock,
      );
      lead.scoreOverride = lead.scoreBreakdown.finalScore;
      // Evidence changed, so the acceptance loop must re-derive the score
      // from the (possibly different) provider/quality inputs.
      lead._scoreCurrent = false;
    };

    const classifyAndRecordBrightDataFailure = (
      error: unknown,
      operation: string,
      url?: string,
    ) => {
      const classified = classifyBrightDataError(error);
      stats.brightDataFailures++;
      brightDataStats.failed++;
      incrementCounter(brightDataStats.failureReasons, classified.reasonCode);
      if (classified.reasonCode === "target_transient")
        brightDataStats.transientFailures++;
      if (classified.reasonCode === "transport_transient") {
        brightDataStats.transportFailures++;
        brightDataStats.processRestarts++;
        brightDataTransportRetryAfter = Date.now() + 5_000;
      }
      if (classified.providerDisabled) {
        brightDataStats.providerDisabled++;
        brightDataProviderDisabled = true;
      }
      if (
        classified.reasonCode === "target_transient" ||
        classified.reasonCode === "target_blocked"
      ) {
        brightDataToolDegraded = true;
      }
      debugLogs.push({
        timestamp: new Date().toISOString(),
        type: operation,
        url,
        reasonCode: classified.reasonCode,
        retryable: classified.retryable,
        providerDisabled: classified.providerDisabled,
        error: classified.message,
      });
      return classified;
    };

    const queueRetry = (target: EnrichmentTarget, reason: string) => {
      if (!target.highValue || brightDataProviderDisabled) return;
      if (isAuthwalledUrl(target.url)) return;
      if (urlRetryQueue.has(target.normalizedUrl)) return;
      urlRetryQueue.add(target.normalizedUrl);
      brightDataStats.profileRetryQueued++;
      debugLogs.push({
        timestamp: new Date().toISOString(),
        type: "brightdata_profile_retry",
        url: target.url,
        status: "queued",
        reason,
      });
    };

    const applyMarkdownToTarget = (
      target: EnrichmentTarget,
      markdown: string,
      source: "batch" | "retry",
    ) => {
      if (!markdown || markdown.trim().length === 0) {
        brightDataStats.emptyResponses++;
        brightDataStats.negativeCacheSkippedTransient++;
        queueRetry(target, "empty_body");
        debugLogs.push({
          timestamp: new Date().toISOString(),
          type: "brightdata_transient_skip_cache",
          url: target.url,
          reason: "empty_body",
        });
        return false;
      }

      const title =
        target.lead.currentTitle || target.lead.headline || "Untitled";
      const snippet = target.evidenceMeta.evidenceBlock;
      const parsed = parseLinkedInEvidence(markdown, {
        title,
        url: target.url,
        snippet,
      });
      debugLogs.push({
        timestamp: new Date().toISOString(),
        type:
          source === "batch" ? "brightdata_batch_parse" : "brightdata_parse",
        url: target.url,
        quality: parsed.quality,
        rejectionReason: parsed.rejectionReason,
        evidenceBlock: parsed.evidenceBlock,
      });

      if (parsed.quality === "good" || parsed.quality === "partial") {
        target.evidenceMeta.sourceProvider = "brightdata";
        target.evidenceMeta.evidenceQuality = parsed.quality;
        target.evidenceMeta.evidenceBlock = parsed.evidenceBlock;
        target.enriched = true;
        brightDataStats.profileScrapesSucceeded++;
        if (source === "retry") brightDataStats.profileRetrySucceeded++;
        upsertEnrichmentCacheEntry(
          {
            normalizedUrl: target.normalizedUrl,
            linkedinUsername: target.username,
            personName: parsed.personName,
            companyName: parsed.companyName,
            evidenceBlock: parsed.evidenceBlock,
            scrapeQuality: parsed.quality,
            sourceProvider: "brightdata",
          },
          ttlDays,
        );
        stats.cacheWrites++;
        refreshLeadEvidence(target);
        return true;
      }

      const mappedReason = mapBrightDataRejection(parsed.rejectionReason);
      incrementRejection(brightDataStats.rejectionReasons, mappedReason);
      noteRejection(mappedReason, target.queryRun);
      logEvent(
        `Bright Data scrape rejected for ${target.username}: ${parsed.rejectionReason || "low quality"}`,
      );

      upsertNegativeEnrichmentCacheEntry(
        {
          normalizedUrl: target.normalizedUrl,
          linkedinUsername: target.username,
          evidenceBlock: mappedReason,
          scrapeQuality: "bad",
          sourceProvider: "brightdata",
        },
        parsed.rejectionReason === "blocked_or_login_wall" ? 0.25 : undefined,
      );
      brightDataStats.negativeCacheWrites++;
      return false;
    };

    const applyDatasetDossierToTarget = (
      target: EnrichmentTarget,
      dossier: any,
    ) => {
      if (!dossier || dossier.error) return false;
      const hit = Array.isArray(dossier.data) ? dossier.data[0] : dossier;
      if (!hit || hit.error) return false;
      const fullName =
        hit.name ||
        `${hit.first_name || ""} ${hit.last_name || ""}`.trim();
      const currentTitle = hit.position || target.lead.currentTitle || "";
      const currentCompany =
        hit.current_company_name ||
        (typeof hit.current_company === "object"
          ? hit.current_company?.name
          : "") ||
        target.lead.currentCompany ||
        "";
      const experienceArray = Array.isArray(hit.experience)
        ? hit.experience
        : [];
      const aboutText = hit.about || "";

      if (!fullName && !currentTitle && !currentCompany && experienceArray.length === 0 && !aboutText) {
        return false;
      }

      const evidenceBlock = [
        `LINK: ${target.url}`,
        `TITLE: ${currentTitle} at ${currentCompany}`,
        `[BRIGHTDATA DOSSIER]`,
        aboutText ? `ABOUT: ${aboutText}` : "",
        formatExperienceBlock(experienceArray),
      ]
        .filter(Boolean)
        .join("\n");

      target.evidenceMeta.sourceProvider = "brightdata";
      target.evidenceMeta.evidenceQuality = "good";
      target.evidenceMeta.evidenceBlock = evidenceBlock;
      target.enriched = true;
      target.highValue = true;
      brightDataStats.profileScrapesSucceeded++;

      if (fullName && !target.lead.fullName) target.lead.fullName = fullName;
      if (currentTitle) target.lead.currentTitle = currentTitle;
      if (currentCompany) {
        target.lead.currentCompany = currentCompany;
        target.lead.company = currentCompany;
      }
      if (hit.city || hit.location)
        target.lead.location = hit.city || hit.location;
      if (experienceArray.length > 0)
        target.lead.experiences = experienceArray;
      if (aboutText) target.lead.about = aboutText;
      if (hit.current_company_website) {
        if (!target.lead.companyWebsite) target.lead.companyWebsite = hit.current_company_website;
        if (!target.lead.website) target.lead.website = hit.current_company_website;
        target.lead.contactDetails = target.lead.contactDetails || {};
        if (!target.lead.contactDetails.website) target.lead.contactDetails.website = hit.current_company_website;
      }

      upsertEnrichmentCacheEntry(
        {
          normalizedUrl: target.normalizedUrl,
          linkedinUsername: target.username,
          personName: fullName || target.lead.fullName,
          companyName: currentCompany,
          evidenceBlock,
          scrapeQuality: "good",
          sourceProvider: "brightdata",
        },
        ttlDays,
      );
      stats.cacheWrites++;
      refreshLeadEvidence(target);
      return true;
    };

    const targetsByUrl = new Map<string, EnrichmentTarget>();
    let reservedSlots = 0;

    // Batch cache lookups: one positive + one negative query for all targets
    // instead of two sequential gets per target (N+1 elimination).
    const candidateLookups = selectedRows
      .map(({ lead, evidenceMeta }) => {
        const rawUrl =
          evidenceMeta.sourceUrl || lead.contactDetails?.linkedinUrl;
        if (!rawUrl) return null;
        return {
          rawUrl,
          normalizedUrl: normalizeLinkedInUrl(rawUrl),
          username: extractLinkedInUsername(rawUrl),
        };
      })
      .filter((v): v is NonNullable<typeof v> =>
        Boolean(v && v.normalizedUrl && v.username),
      );
    const positiveCacheMap = getEnrichmentCacheEntriesBatch(
      candidateLookups.map(({ normalizedUrl, username }) => ({
        normalizedUrl,
        linkedinUsername: username,
      })),
    );
    const negativeCacheMap = getNegativeEnrichmentCacheEntriesBatch(
      candidateLookups.map(({ normalizedUrl, username }) => ({
        normalizedUrl,
        linkedinUsername: username,
      })),
    );

    for (const { lead, evidenceMeta, queryRun } of selectedRows) {
      const rawUrl = evidenceMeta.sourceUrl || lead.contactDetails?.linkedinUrl;
      if (!rawUrl) continue;
      const normalizedUrl = normalizeLinkedInUrl(rawUrl);
      const username = extractLinkedInUsername(rawUrl);
      if (!normalizedUrl || !username || targetsByUrl.has(normalizedUrl))
        continue;

      const positiveCache =
        positiveCacheMap.get(normalizedUrl) || positiveCacheMap.get(username);
      if (positiveCache) {
        stats.cacheHits++;
        brightDataStats.cacheHits++;
        evidenceMeta.sourceProvider = "cache";
        evidenceMeta.evidenceQuality =
          positiveCache.scrapeQuality === "good" ? "good" : "partial";
        evidenceMeta.evidenceBlock = positiveCache.evidenceBlock;
        const cachedTarget: EnrichmentTarget = {
          lead,
          evidenceMeta,
          queryRun,
          url: rawUrl,
          normalizedUrl,
          username,
          reserved: false,
          enriched: true,
          retryAttempts: 0,
          highValue: true,
        };
        refreshLeadEvidence(cachedTarget);
        if (onTargetsReady) onTargetsReady([lead]);
        continue;
      }

      const negativeCache =
        negativeCacheMap.get(normalizedUrl) || negativeCacheMap.get(username);
      if (negativeCache) {
        brightDataStats.negativeCacheHits++;
        const reason = negativeCache.evidenceBlock as RejectionReason;
        incrementRejection(brightDataStats.rejectionReasons, reason);
        noteRejection(reason, queryRun);
        continue;
      }

      if (reservedSlots >= enrichmentCap) break;
      const score = effectiveScore(lead);
      const target: EnrichmentTarget = {
        lead,
        evidenceMeta,
        queryRun,
        url: rawUrl,
        normalizedUrl,
        username,
        reserved: true,
        enriched: false,
        retryAttempts: 0,
        highValue: score >= minScore - 1,
      };
      reservedSlots++;
      stats.enriched++;
      targetsByUrl.set(normalizedUrl, target);
    }

    const uncachedTargets = Array.from(targetsByUrl.values());

    if (isBrightDataFreeTier()) {
      // Immediately ground authwalled profile targets (e.g. LinkedIn profiles) on snippet evidence
      for (const target of uncachedTargets) {
        if (isAuthwalledUrl(target.url)) {
          target.enriched = true;
          refreshLeadEvidence(target);
          if (onTargetsReady) onTargetsReady([target.lead]);
        }
      }
    } else {
      // Pro mode: Structured 3-Tier Profile Waterfall for authwalled targets
      const authwalledTargets = uncachedTargets.filter((t) =>
        isAuthwalledUrl(t.url),
      );

      const enrichConcurrency = Math.max(1, profileConcurrency || 3);
      let targetIdx = 0;
      const processTarget = async (target: any) => {
        // 1. If lead was already discovered via brightdata_dataset, it's already pre-enriched
        if (
          target.lead.sourceProvider === "brightdata" &&
          (target.lead._rawDossier ||
            target.evidenceMeta.evidenceQuality === "good")
        ) {
          target.enriched = true;
          target.highValue = true;
          refreshLeadEvidence(target);
          return;
        }

        // 2. Tier 2: Fast exact URL lookup in gd_l1viktl72bvl7bjuj0 (<1s)
        const canonicalUrl = target.normalizedUrl
          ? `https://${target.normalizedUrl}`
          : target.url;
        let enriched = false;
        try {
          const hit = await lookupPersonDatasetDossier(
            canonicalUrl,
            ctx.ports,
            10_000,
          );
          if (hit) {
            if (applyDatasetDossierToTarget(target, hit)) {
              enriched = true;
              recordProviderUsage("brightdata", 1);
              logEvent(
                `Round ${round}: Bright Data Pro Tier 2 dataset lookup enriched ${target.username || target.url}.`,
              );
            }
          }
        } catch (err) {
          console.warn(
            `[brightdata] Tier 2 dataset lookup failed for ${target.url}:`,
            err,
          );
        }

        // 3. Tier 3: Live Snapshot Collection (20-60s fallback for unindexed profiles)
        if (!enriched && target.highValue && !brightDataProviderDisabled) {
          try {
            logEvent(
              `Round ${round}: Bright Data Pro Tier 3 live snapshot triggering for ${target.username || target.url}...`,
            );
            const snapshotResult = await brightDataGetPersonProfile(
              target.url,
              120_000,
            );
            if (snapshotResult) {
              if (applyDatasetDossierToTarget(target, snapshotResult)) {
                enriched = true;
                recordProviderUsage("brightdata", 1);
                logEvent(
                  `Round ${round}: Bright Data Pro Tier 3 snapshot enriched ${target.username || target.url}.`,
                );
              }
            }
          } catch (err) {
            const classified = classifyBrightDataError(err);
            if (classified.providerDisabled) {
              brightDataProviderDisabled = true;
            }
            console.warn(
              `[brightdata] Tier 3 snapshot failed for ${target.url}:`,
              err,
            );
          }
        }

        // Fallback: If not enriched by Pro dataset/snapshot, ground on snippet evidence
        if (!enriched) {
          target.enriched = true;
          refreshLeadEvidence(target);
        }
      };

      const workers = Array.from(
        { length: Math.min(enrichConcurrency, authwalledTargets.length) },
        async () => {
          while (targetIdx < authwalledTargets.length) {
            if (state.abortController.signal.aborted) break;
            const target = authwalledTargets[targetIdx++];
            await processTarget(target);
            // Streaming seam: this target's profile evidence is final; fire per target.
            if (onTargetsReady) onTargetsReady([target.lead]);
          }
        }
      );
      await Promise.all(workers);
    }

    const publicTargetsToScrape = uncachedTargets.filter(
      (target) => !isAuthwalledUrl(target.url),
    );

    if (brightDataProviderDisabled) {
      brightDataStats.skipped += publicTargetsToScrape.length;
    }

    const batchSize = BRIGHTDATA_SCRAPE_BATCH_MAX_URLS;
    const batchList: EnrichmentTarget[][] = [];
    for (let i = 0; i < publicTargetsToScrape.length; i += batchSize) {
      batchList.push(publicTargetsToScrape.slice(i, i + batchSize));
    }

    const batchQueueTasks: ProviderQueueTask<void>[] = batchList.map((batchTargets, batchIndex) => ({
      id: `batch-${batchIndex + 1}`,
      run: async () => {
        if (brightDataProviderDisabled) return;
        if (
          brightDataTransportRetryAfter &&
          Date.now() < brightDataTransportRetryAfter
        )
          return;
        const batchUrls = batchTargets.map((target) => target.url);
        const started = Date.now();
        brightDataStats.attempted++;
        brightDataStats.profileScrapesAttempted += batchTargets.length;
        brightDataStats.batchScrapesAttempted++;
        try {
          const batchResults = await ports.scrapeBatchMarkdown(batchUrls);
          const resultByKey = new Map<string, string>();
          for (const item of batchResults) {
            const normalized = normalizeLinkedInUrl(item.url);
            const username = extractLinkedInUsername(item.url);
            if (normalized) resultByKey.set(normalized, item.content);
            if (username) resultByKey.set(`user:${username}`, item.content);
          }

          let successCount = 0;
          for (const target of batchTargets) {
            const markdown =
              resultByKey.get(target.normalizedUrl) ||
              resultByKey.get(`user:${target.username}`) ||
              "";
            if (markdown && applyMarkdownToTarget(target, markdown, "batch"))
              successCount++;
            if (!markdown) {
              brightDataStats.emptyResponses++;
              queueRetry(target, "batch_miss");
            }
          }

          if (successCount === batchTargets.length) {
            brightDataStats.batchScrapesSucceeded++;
            brightDataStats.succeeded++;
          } else if (successCount > 0) {
            brightDataStats.batchScrapesPartial++;
            brightDataStats.succeeded++;
            debugLogs.push({
              timestamp: new Date().toISOString(),
              type: "brightdata_batch_partial",
              urls: batchUrls,
              successCount,
              expectedCount: batchTargets.length,
            });
          } else {
            brightDataStats.batchScrapesFailed++;
            for (const target of batchTargets)
              queueRetry(target, "batch_no_successes");
          }

          debugLogs.push({
            timestamp: new Date().toISOString(),
            type: "brightdata_batch_scrape",
            urls: batchUrls,
            resultCount: batchResults.length,
            successCount,
          });
          recordTrace({
            phase: "enrichment",
            operation: "brightdata_batch_scrape",
            status: successCount > 0 ? "success" : "skipped",
            provider: "brightdata",
            round,
            latencyMs: Date.now() - started,
            counts: {
              requestedUrls: batchTargets.length,
              returnedUrls: batchResults.length,
              enrichedProfiles: successCount,
            },
            brightData: getTraceBrightDataStatus(),
          });
        } catch (error) {
          brightDataStats.batchScrapesFailed++;
          const classified = classifyAndRecordBrightDataFailure(
            error,
            "brightdata_batch_error",
          );
          recordTrace({
            phase: "enrichment",
            operation: "brightdata_batch_scrape",
            status: "error",
            provider: "brightdata",
            round,
            latencyMs: Date.now() - started,
            error: { message: `${classified.reasonCode}: ${classified.message}` },
            brightData: getTraceBrightDataStatus(),
          });
          if (classified.providerDisabled) {
            brightDataProviderDisabled = true;
          }
          for (const target of batchTargets) {
            if (isBrightDataRetryableError(classified)) {
              brightDataStats.negativeCacheSkippedTransient++;
              queueRetry(target, classified.reasonCode);
            } else if (classified.reasonCode === "target_blocked") {
              upsertNegativeEnrichmentCacheEntry(
                {
                  normalizedUrl: target.normalizedUrl,
                  linkedinUsername: target.username,
                  evidenceBlock: "brightdata_login_wall",
                  scrapeQuality: "bad",
                  sourceProvider: "brightdata",
                },
                0.25,
              );
              brightDataStats.negativeCacheWrites++;
            }
          }
        }
        // Streaming seam: this batch's profile work is done; its targets are judge-ready
        // (targets queued for retry fire again when the retry queue settles).
        if (onTargetsReady) onTargetsReady(batchTargets.map((target) => target.lead));
      },
    }));

    if (batchQueueTasks.length > 0 && !brightDataProviderDisabled) {
      await runProviderQueue(batchQueueTasks, {
        concurrency: profileConcurrency || 3,
        signal: state.abortController.signal,
      });
    }

    const retryMax = boundedNumber(process.env.BRIGHTDATA_PROFILE_RETRY_MAX, 2, 0, 3);
    const retryDelays = [3_000, 10_000, 20_000];
    // Evict already-enriched or authwalled URLs before creating retry tasks to prevent queue leaking
    for (const target of uncachedTargets) {
      if (urlRetryQueue.has(target.normalizedUrl)) {
        if (target.enriched || isAuthwalledUrl(target.url)) {
          urlRetryQueue.delete(target.normalizedUrl);
        }
      }
    }

    const retryTargets = uncachedTargets.filter(
      (target) =>
        urlRetryQueue.has(target.normalizedUrl) &&
        !target.enriched &&
        !isAuthwalledUrl(target.url),
    );

    const retryQueueTasks: ProviderQueueTask<void>[] = retryTargets.map((target, idx) => ({
      id: `retry-${idx + 1}-${target.normalizedUrl}`,
      run: async () => {
        try {
          if (brightDataProviderDisabled) return;
          for (
            let attempt = 0;
            attempt < retryMax && !target.enriched && !brightDataProviderDisabled;
            attempt++
          ) {
            if (
              brightDataTransportRetryAfter &&
              Date.now() < brightDataTransportRetryAfter
            ) {
              await sleepWithAbort(
                Math.max(0, brightDataTransportRetryAfter - Date.now()),
                state.abortController.signal,
              );
            }
            if (attempt > 0)
              await sleepWithAbort(
                retryDelays[Math.min(attempt - 1, retryDelays.length - 1)],
                state.abortController.signal,
              );
            const started = Date.now();
            target.retryAttempts++;
            brightDataStats.profileRetryAttempted++;
            brightDataStats.profileScrapesAttempted++;
            try {
              const markdown = await ports.scrapeMarkdown(target.url);
              debugLogs.push({
                timestamp: new Date().toISOString(),
                type: "brightdata_profile_retry",
                url: target.url,
                status: "success",
                attempt: attempt + 1,
                response: markdown
                  ? { length: markdown.length, preview: markdown.slice(0, 300) }
                  : null,
              });
              applyMarkdownToTarget(target, markdown || "", "retry");
              recordTrace({
                phase: "enrichment",
                operation: "brightdata_profile_retry",
                status: target.enriched ? "success" : "skipped",
                provider: "brightdata",
                round,
                latencyMs: Date.now() - started,
                counts: {
                  attempt: attempt + 1,
                  markdownChars: markdown?.length || 0,
                },
                brightData: { ...getTraceBrightDataStatus(), target: target.url },
              });
            } catch (error) {
              const classified = classifyAndRecordBrightDataFailure(
                error,
                "brightdata_profile_retry",
                target.url,
              );
              if (classified.retryable)
                brightDataStats.negativeCacheSkippedTransient++;
              recordTrace({
                phase: "enrichment",
                operation: "brightdata_profile_retry",
                status: "error",
                provider: "brightdata",
                round,
                latencyMs: Date.now() - started,
                error: {
                  message: `${classified.reasonCode}: ${classified.message}`,
                },
                brightData: { ...getTraceBrightDataStatus(), target: target.url },
              });
              if (classified.providerDisabled) {
                brightDataProviderDisabled = true;
                break;
              }
              if (!classified.retryable) break;
            }
          }
        } finally {
          urlRetryQueue.delete(target.normalizedUrl);
          // Streaming seam: retries are the last enrichment step for this target.
          if (onTargetsReady) onTargetsReady([target.lead]);
        }
      },
    }));

    if (retryQueueTasks.length > 0 && !brightDataProviderDisabled) {
      await runProviderQueue(retryQueueTasks, {
        concurrency: Math.max(1, Math.min(profileConcurrency || 2, 2)),
        signal: state.abortController.signal,
      });
    }

    if (brightDataProviderDisabled) {
      urlRetryQueue.clear();
    }

    const reservedButUnenriched = uncachedTargets.filter(
      (target) => target.reserved && !target.enriched,
    ).length;
    if (reservedButUnenriched > 0)
      stats.enriched = Math.max(0, stats.enriched - reservedButUnenriched);
    if (brightDataToolDegraded)
      logEvent(
        "Bright Data profile enrichment had target-level failures, but provider remains available for other Bright Data work.",
      );
    // Streaming seam: any target that never fired above (skipped before scraping) is
    // judge-ready now with its snippet evidence.
    if (onTargetsReady) {
      const remaining = uncachedTargets.filter((t) => !t.enriched);
      if (remaining.length > 0) onTargetsReady(remaining.map((t) => t.lead));
    }

    // 1b. Company Site Probe Fallback for candidates missing rich profile data
    const siteProbeEnabled = process.env.LEAD_SITE_PROBE_ENABLED !== "false";
    const siteProbeMax = boundedNumber(process.env.LEAD_SITE_PROBE_MAX_PER_ROUND, 25, 1, 50);
    stats.siteProbe = stats.siteProbe || {
      attempted: 0,
      succeeded: 0,
      cacheHits: 0,
      negativeHits: 0,
      skippedDisabled: 0,
      skippedCap: 0,
    };

    if (siteProbeEnabled && uncachedTargets.length > 0) {
      const probeCandidateTargets = uncachedTargets
        .filter((t) => {
          if (!t.enriched) return true;
          if (isAuthwalledUrl(t.url)) {
            const hasCompany = Boolean(t.lead.currentCompany || t.lead.company);
            const needsGrounding = !t.lead.siteSignals && !t.lead.evidence?.companyProbeApplied;
            return hasCompany && needsGrounding;
          }
          return false;
        })
        .sort((a, b) => {
          const highValDiff = (b.highValue ? 1 : 0) - (a.highValue ? 1 : 0);
          if (highValDiff !== 0) return highValDiff;
          return (
            computePersonaStrength(b.lead, contract) -
            computePersonaStrength(a.lead, contract)
          );
        });

      const maxDomainLookups = Math.max(
        0,
        Number(process.env.LEAD_COMPANY_DOMAIN_LOOKUP_MAX_PER_ROUND ?? 25),
      );
      let domainLookupsAttempted = 0;

      const targetDomainMeta = new Map<
        EnrichmentTarget,
        { domain: string; host: string }
      >();
      for (const target of probeCandidateTargets) {
        let domain = deriveCompanyDomain(target.lead);
        if (!domain && maxDomainLookups > 0 && domainLookupsAttempted < maxDomainLookups) {
          const pStrength = computePersonaStrength(target.lead, contract);
          if (pStrength >= 1) {
            const companyName = String(
              target.lead.currentCompany ||
                target.lead.company ||
                target.lead.profile?.currentCompany ||
                "",
            ).trim();
            if (companyName) {
              domainLookupsAttempted++;
              const firstLocReq = (contract?.requirements || []).find(
                (r) => r.scope === "person_location",
              );
              const locationAnchor = String(
                target.lead.location ||
                  target.lead.profile?.location ||
                  firstLocReq?.acceptableTerms?.[0] ||
                  "",
              ).trim();
              const lookupResult = await lookupCompanyDomain(
                companyName,
                locationAnchor,
                ctx,
                { signal: state.abortController.signal },
              );
              if (lookupResult) {
                domain = lookupResult.domain;
                target.lead.website = lookupResult.domain;
                target.lead.evidence = target.lead.evidence || {};
                target.lead.evidence.companyDomainProvenance = "tavily_lookup";
              }
            }
          }
        }
        if (domain) {
          targetDomainMeta.set(target, { domain, host: toHostKey(domain) });
        } else {
          target.lead.evidence = target.lead.evidence || {};
          target.lead.evidence.companyProbeOutcome = "no_domain";
        }
      }

      const domainLookups = Array.from(targetDomainMeta.values()).flatMap(
        (m) => [{ normalizedUrl: m.host }, { normalizedUrl: m.domain }],
      );
      const positiveSiteCacheMap = getEnrichmentCacheEntriesBatch(domainLookups);
      const negativeSiteCacheMap = getNegativeEnrichmentCacheEntriesBatch(
        domainLookups,
        new Date(),
        "site_probe",
      );

      const targetsToProbe: EnrichmentTarget[] = [];
      const probedUniqueHosts = new Set<string>();
      for (const target of probeCandidateTargets) {
        const meta = targetDomainMeta.get(target);
        if (!meta) continue;
        const { domain, host } = meta;

        // Check positive cache (host key written by applySiteProbe/groundCandidateWithSiteProbe, or legacy full domain)
        const posCache =
          positiveSiteCacheMap.get(host) || positiveSiteCacheMap.get(domain);
        if (posCache && posCache.evidenceBlock) {
          stats.siteProbe.cacheHits++;
          const signals = parseSiteSignalsFromEvidenceBlock(
            posCache.evidenceBlock,
          );
          signals.sourceUrl = domain;
          applySiteProbeSignals(target, signals, domain, refreshLeadEvidence);
          target.enriched = true;
          target.lead.evidence = target.lead.evidence || {};
          target.lead.evidence.companyProbeOutcome = "cached";
          continue;
        }

        // Check negative cache
        const negCache =
          negativeSiteCacheMap.get(host) || negativeSiteCacheMap.get(domain);
        if (negCache) {
          stats.siteProbe.negativeHits++;
          target.lead.evidence = target.lead.evidence || {};
          target.lead.evidence.companyProbeOutcome = "negative_cache";
          continue;
        }

        const domainKey = host || domain;
        if (!probedUniqueHosts.has(domainKey)) {
          if (probedUniqueHosts.size >= siteProbeMax) {
            stats.siteProbe.skippedCap++;
            target.lead.evidence = target.lead.evidence || {};
            target.lead.evidence.companyProbeOutcome = "probe_cap";
            continue;
          }
          probedUniqueHosts.add(domainKey);
          targetsToProbe.push(target);
        } else {
          targetsToProbe.push(target); // Same domain, already counted
        }
      }

      if (targetsToProbe.length > 0) {
        stats.siteProbe.attempted += targetsToProbe.length;
        const probeStarted = Date.now();
        try {
          const reserved = state.freeTierBudget.reserveTavilySearch("basic");
          if (!reserved) {
            logEvent(`Round ${round}: site probe skipped - Tavily budget exhausted.`);
            for (const target of targetsToProbe) {
              target.lead.evidence = target.lead.evidence || {};
              target.lead.evidence.companyProbeOutcome = "probe_cap";
            }
          } else {
            const domainOutcomes = new Map<string, "success" | "thin_text" | "probe_failed">();
            const probeResults = await probeCompanySites(targetsToProbe, {
              abortSignal: state.abortController.signal,
              onProviderUsage: (units) => {
                if (!config.creditReservationEnabled)
                  recordProviderUsage("tavily", units);
              },
              onDomainOutcome: (dom, outcome) => {
                domainOutcomes.set(dom, outcome);
              },
            });

            let probeSucceeded = 0;
            const persistedDomains = new Set<string>();
            const negativeCachedHosts = new Set<string>();
            for (const target of targetsToProbe) {
              const meta = targetDomainMeta.get(target);
              if (!meta) continue;
              const { domain, host } = meta;
              target.lead.evidence = target.lead.evidence || {};
              if (probeResults.has(domain)) {
                const signals = probeResults.get(domain)!;
                if (!persistedDomains.has(domain)) {
                  persistedDomains.add(domain);
                  applySiteProbe(target, signals, domain, refreshLeadEvidence);
                } else {
                  applySiteProbeSignals(target, signals, domain, refreshLeadEvidence);
                }
                probeSucceeded++;
                target.lead.evidence.companyProbeOutcome = "success";
              } else {
                const outcome = domainOutcomes.get(domain) || "probe_failed";
                target.lead.evidence.companyProbeOutcome = outcome;
                if (!negativeCachedHosts.has(host)) {
                  negativeCachedHosts.add(host);
                  upsertNegativeEnrichmentCacheEntry(
                    {
                      normalizedUrl: host,
                      scrapeQuality: "bad",
                      evidenceBlock:
                        outcome === "thin_text"
                          ? "site_probe_thin_text"
                          : "site_probe_no_signals",
                      sourceProvider: "site_probe",
                    },
                    24,
                  );
                }
              }
            }
            stats.siteProbe.succeeded += probeSucceeded;
            logEvent(
              `Round ${round}: company site probe enriched ${probeSucceeded}/${targetsToProbe.length} candidates with location/headcount.`,
            );
            recordTrace({
              phase: "enrichment",
              operation: "site_probe",
              status: probeSucceeded > 0 ? "success" : "skipped",
              provider: "tavily",
              round,
              latencyMs: Date.now() - probeStarted,
              counts: {
                attempted: targetsToProbe.length,
                succeeded: probeSucceeded,
              },
            });
          }
        } catch (err: any) {
          logEvent(
            `WARN: Company site probe failed in round ${round}: ${err.message || String(err)}`,
          );
          for (const target of targetsToProbe) {
            target.lead.evidence = target.lead.evidence || {};
            if (!target.lead.evidence.companyProbeOutcome) {
              target.lead.evidence.companyProbeOutcome = "probe_failed";
            }
          }
        }
      }

      // Re-entry processing for parked candidates using unused probe budget
      const unusedBudget = Math.max(0, siteProbeMax - probedUniqueHosts.size);
      await processParkedCandidates(ctx, unusedBudget, round);
    } else if (!siteProbeEnabled) {
      stats.siteProbe.skippedDisabled += uncachedTargets.filter(
        (t) => !t.enriched,
      ).length;
    }
  }
}

  // 2. Final Acceptance for candidates in this round
  const maxAcceptedCeiling = Math.max(input.candidateCeiling || 240, rerankPoolTarget);
  for (const { lead, queryRun } of postFilterLeads) {
    if (acceptedLeads.length >= maxAcceptedCeiling) break;
    const finalDecisionMaker =
      lead.decisionMakerVerification ||
      verifyDecisionMakerFromEvidence({
        query: promptQuery,
        fullName: lead.fullName,
        currentTitle: lead.currentTitle,
        currentCompany: lead.currentCompany,
        headline: lead.headline,
        seniorityLevel: lead.seniorityLevel,
        evidenceText: lead.evidence?.snippets?.join(" ") || "",
      });
    lead.decisionMakerVerification = finalDecisionMaker;
    const dmGate = authorityRelevant
      ? evaluateDecisionMakerGate({
          ignoredTitle: finalDecisionMaker.ignoredTitle,
          confidence: finalDecisionMaker.confidence,
          effectiveScore: sharedEffectiveScore(lead),
          minScore: minScore || 5,
        })
      : { pass: true };
    if (!dmGate.pass) {
      noteRejection("not_decision_maker", queryRun);
      continue;
    }
    // Recompute only when the score is stale (evidence changed during
    // enrichment). verifyStage already scored untouched leads, and
    // refreshLeadEvidence re-scored enriched ones with fresh inputs - so an
    // unconditional recompute here would triple the scoring work per lead.
    if (!lead._scoreCurrent) {
      lead.scoreBreakdown = computeScoreBreakdown(
        lead,
        lead.evidence?.evidenceQuality || "weak",
        lead.evidence?.sourceProvider === "cache"
          ? "cache"
          : lead.evidence?.sourceProvider === "brightdata"
            ? "brightdata"
            : "tavily",
        authorityRelevant ? finalDecisionMaker : undefined,
        undefined,
        contract?.requirements,
        lead.evidence?.evidenceBlock,
      );
      lead.scoreOverride = lead.scoreBreakdown.finalScore;
      lead._scoreCurrent = true;
    }
    const score = effectiveScore(lead);
    const passesScore =
      score >= minScore ||
      Boolean(lead._borderlineEvidence);
    if (!passesScore) {
      noteRejection("score_below_minimum", queryRun);
      continue;
    }

    lead.id = lead.id || `lead-${crypto.randomUUID()}`;
    if (queryRun) {
      queryRun.acceptedLeads++;
      leadQueryRuns.set(lead, queryRun);
      if ((!lead.discoveryFamily || lead.discoveryFamily === "general") && queryRun.family) {
        lead.discoveryFamily = queryRun.family;
      }
      if (!lead.discoveryLane && queryRun.lane) {
        lead.discoveryLane = queryRun.lane;
      }
    }
    addProfileKeys(lead, existingKeys);
    acceptedLeads.push(lead);
  }

  return {
    brightDataProviderDisabled,
    brightDataTransportRetryAfter,
  };
}

export const toHostKey = (rawDomain: string): string => {
  try {
    return new URL(
      rawDomain.startsWith("http") ? rawDomain : `https://${rawDomain}`,
    )
      .hostname.replace(/^www\./, "")
      .toLowerCase();
  } catch {
    return rawDomain
      .replace(/^https?:\/\/(www\.)?/i, "")
      .replace(/\/.*$/, "")
      .toLowerCase();
  }
};

export function computePersonaStrength(
  lead: Record<string, any>,
  contract?: ProspectContract,
): number {
  if (!lead || !contract) return 0;
  let strength = 0;

  // 1. Role match (+2)
  const roleReqs = (contract.requirements || []).filter(
    (r) => r.scope === "person_role",
  );
  const roleTerms = roleReqs.flatMap((r) => r.acceptableTerms || []).filter(Boolean);
  const titleText = [
    lead.currentTitle,
    lead.title,
    lead.headline,
    lead.profile?.currentTitle,
    lead.profile?.headline,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (titleText) {
    let roleMatched = false;
    if (roleTerms.length > 0) {
      roleMatched = roleTerms.some((term) => {
        const lowerTerm = term.toLowerCase().trim();
        if (!lowerTerm) return false;
        const regex = new RegExp(
          `\\b${lowerTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
          "i",
        );
        return regex.test(titleText);
      });
    }
    if (roleMatched) {
      strength += 2;
    } else {
      const triage = classifyTitle(
        lead.currentTitle || lead.title || lead.headline || "",
      );
      if (triage.isExecutive && !triage.isIC) {
        strength += 1;
      }
    }
  }

  // 2. Location match (+1)
  const locReqs = (contract.requirements || []).filter(
    (r) => r.scope === "person_location",
  );
  const locTerms = locReqs.flatMap((r) => r.acceptableTerms || []).filter(Boolean);

  const locText = [
    lead.location,
    lead.profile?.location,
    lead.headline,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (locText && locTerms.length > 0) {
    const locMatched = locTerms.some((term) => {
      const lowerTerm = term.toLowerCase().trim();
      if (!lowerTerm) return false;
      return locText.includes(lowerTerm);
    });
    if (locMatched) {
      strength += 1;
    }
  }

  return strength;
}

export async function processParkedCandidates(
  sessionCtx: SessionContext,
  siteProbeMaxRemaining: number,
  round: number,
): Promise<FinalistCandidate[]> {
  if (!isParkWithheldEnabled()) return [];
  const state = sessionCtx.state;
  if (!state.parkedCandidates || state.parkedCandidates.length === 0) return [];

  const maxReinjectedPerRound = boundedNumber(process.env.LEAD_MAX_REINJECTED_PER_ROUND, 6, 1, 12);
  let probeBudgetRemaining = Math.max(0, siteProbeMaxRemaining);
  const reInjected: FinalistCandidate[] = [];
  const survivingParked: typeof state.parkedCandidates = [];

  for (const parked of state.parkedCandidates) {
    if (reInjected.length >= maxReinjectedPerRound) {
      survivingParked.push(parked);
      continue;
    }

    state.parkedRecheckHistory = state.parkedRecheckHistory || {};
    const history = state.parkedRecheckHistory[parked.candidateKey] || {
      recheckAttempts: parked.recheckAttempts || 0,
      reInjections: 0,
    };

    if (history.reInjections >= MAX_PARKED_REINJECTIONS) {
      sessionCtx.logEvent(
        `Round ${round}: Dropping parked candidate ${parked.candidateKey}; reached re-injection limit (${history.reInjections}/${MAX_PARKED_REINJECTIONS}).`,
      );
      continue;
    }

    history.recheckAttempts = (history.recheckAttempts || 0) + 1;
    parked.recheckAttempts = history.recheckAttempts;
    state.parkedRecheckHistory[parked.candidateKey] = history;

    let newEvidenceBlock: string | null = null;
    let domain = deriveCompanyDomain(parked.candidate.lead);

    // If no domain, attempt domain lookup if budget allows
    if (!domain) {
      const companyName = String(
        parked.candidate.lead.currentCompany ||
          parked.candidate.lead.company ||
          "",
      ).trim();
      if (companyName) {
        const lookup = await lookupCompanyDomain(
          companyName,
          "",
          sessionCtx,
          { signal: state.abortController.signal },
        );
        if (lookup) {
          domain = lookup.domain;
          parked.candidate.lead.website = lookup.domain;
        }
      }
    }

    // 1. Site Probe Attempt (preserved with negative cache guard)
    if (domain) {
      const host = toHostKey(domain);
      const posCache =
        getEnrichmentCacheEntry({ normalizedUrl: host }) ||
        getEnrichmentCacheEntry({ normalizedUrl: domain });
      if (posCache && posCache.evidenceBlock) {
        newEvidenceBlock = posCache.evidenceBlock;
      } else if (probeBudgetRemaining > 0) {
        const negCache = getNegativeEnrichmentCacheEntry(
          { normalizedUrl: host },
          new Date(),
          "site_probe",
        );
        if (!negCache) {
          probeBudgetRemaining--;
          const dummyTarget = {
            url: domain,
            normalizedUrl: host,
            lead: parked.candidate.lead,
            highValue: true,
            enriched: false,
            reserved: false,
          };
          try {
            const results = await probeCompanySites([dummyTarget as any], {
              abortSignal: state.abortController.signal,
            });
            if (results.has(domain)) {
              const signals = results.get(domain)!;
              applySiteProbe(dummyTarget as any, signals, domain);
              newEvidenceBlock =
                parked.candidate.lead.evidence?.evidenceBlock || null;
            }
          } catch {
            // Safe ignore
          }
        }
      }
    }

    // 2. Profile Dossier Lookup (if domain probe failed or blocked/unprobeable)
    const hasDossier = (parked.candidate.evidence || []).some((e: any) =>
      String(e.id || "").startsWith("profile_dossier_reentry_"),
    );
    if (
      !newEvidenceBlock &&
      !hasDossier &&
      isBrightDataDatasetEnabled() &&
      (Boolean(sessionCtx.ports?.brightDataSearchDataset) || isBrightDataPro())
    ) {
      const candidateProfileUrl =
        parked.candidate.lead.contactDetails?.linkedinUrl ||
        parked.candidate.lead.sourceUrl ||
        parked.candidate.lead.url;
      if (candidateProfileUrl) {
        try {
          const hit = await lookupPersonDatasetDossier(
            candidateProfileUrl,
            sessionCtx.ports,
            10_000,
          );
          if (hit) {
            sessionCtx.logEvent(
              `Round ${round}: Dossier payload keys for ${candidateProfileUrl}: ${Object.keys(hit).join(", ")}`,
            );
            const currentTitle =
              hit.position || parked.candidate.lead.currentTitle || "";
            const currentCompany =
              hit.current_company_name ||
              (typeof hit.current_company === "object"
                ? hit.current_company?.name
                : "") ||
              parked.candidate.lead.currentCompany ||
              "";
            const experienceArray = Array.isArray(hit.experience)
              ? hit.experience
              : [];
            const aboutText = typeof hit.about === "string" ? hit.about : "";

            newEvidenceBlock = [
              `LINK: ${candidateProfileUrl}`,
              `TITLE: ${currentTitle} at ${currentCompany}`,
              `[BRIGHTDATA DOSSIER RE-ENTRY]`,
              aboutText ? `ABOUT: ${aboutText}` : "",
              experienceArray.length > 0
                ? formatExperienceBlock(experienceArray)
                : "",
            ]
              .filter(Boolean)
              .join("\n");

            if (currentCompany) {
              parked.candidate.lead.currentCompany = currentCompany;
              parked.candidate.lead.company = currentCompany;
            }
            if (currentTitle && !parked.candidate.lead.currentTitle) {
              parked.candidate.lead.currentTitle = currentTitle;
            }
          }
        } catch (err: any) {
          sessionCtx.logEvent(
            `Round ${round}: Parked candidate dossier lookup failed for ${candidateProfileUrl}: ${err.message || String(err)}`,
          );
        }
      }
    }

    if (newEvidenceBlock) {
      history.reInjections = (history.reInjections || 0) + 1;
      state.parkedRecheckHistory[parked.candidateKey] = history;

      parked.candidate.evidence.push({
        id: `profile_dossier_reentry_${round}_${Date.now()}`,
        text: newEvidenceBlock,
      });
      reInjected.push(parked.candidate);
      sessionCtx.logEvent(
        `Round ${round}: Parked candidate ${parked.candidateKey} acquired company/dossier evidence and re-enters judging (re-injection #${history.reInjections}).`,
      );
    } else if (parked.recheckAttempts < MAX_PARKED_RECHECK_ATTEMPTS) {
      survivingParked.push(parked);
    } else {
      sessionCtx.logEvent(
        `Round ${round}: Dropping parked candidate ${parked.candidateKey} after ${parked.recheckAttempts} failed re-check attempts.`,
      );
    }
  }

  state.parkedCandidates = survivingParked;
  state.reInjectedCandidates = reInjected;
  return reInjected;
}
