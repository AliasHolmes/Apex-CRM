import { runLinkedInPostIntentEnrichment } from '../linkedinPostIntent.js';
import { runIntentEnrichment } from '../intentEnrichment.js';
import { selectDiversifiedLeads } from '../scoutScoring.js';
import { recordQueryPerformanceBatch } from '../../db.js';
import { hasTavilyKey } from '../../services/llm.js';
import {
  deriveContractDomainCluster,
  quantizeBriefToCentroid,
  centroidScopeKey,
  buildScopeKey,
} from '../adaptiveScheduler.js';
import { effectiveScore as sharedEffectiveScore, boundedNumber } from '../sessionHelpers.js';
import { normalizeDedupeValue, normalizeCompanyName } from '../../../src/utils/leadDedupe.js';
import type { SessionContext, LeadQueryRunTracker } from '../pipelineTypes.js';
import type { ProspectContract } from '../prospectContract.js';
import type { SearchSpec } from '../searchSpec.js';
import type { QueryRunStats } from '../strategist.js';

export type SelectStageInput = {
  contract: ProspectContract;
  searchSpec: SearchSpec;
  ttlDays: number;
  stats: any;
  leadQueryRuns: LeadQueryRunTracker | WeakMap<Record<string, any>, QueryRunStats>;
  trackableBrightDataSearch: (query: string, options?: any, lane?: string) => Promise<any[]>;
  companyIntentEnabled?: boolean;
  companyIntentMaxPerSearch?: number;
  companyIntentConcurrency?: number;
};

export type SelectStageOutput = {
  finalLeads: any[];
  leadsFound: number;
};

export function determineSelectionShortfall(
  qualifiedCount: number,
  targetLimit: number,
): boolean {
  return qualifiedCount < targetLimit;
}

export function shouldRunIntentEnrichment(isShortfall: boolean, forceShortfallEnrichment: boolean, qualifiedLeadsCount: number): boolean;
export function shouldRunIntentEnrichment(isShortfall: boolean, qualifiedLeadsCount: number, forceShortfallEnrichment?: boolean): boolean;
export function shouldRunIntentEnrichment(
  isShortfall: boolean,
  param2: boolean | number,
  param3: boolean | number = false,
): boolean {
  let forceShortfallEnrichment = false;
  let qualifiedLeadsCount = 0;
  if (typeof param2 === "boolean") {
    forceShortfallEnrichment = param2;
    qualifiedLeadsCount = typeof param3 === "number" ? param3 : 0;
  } else {
    qualifiedLeadsCount = typeof param2 === "number" ? param2 : 0;
    forceShortfallEnrichment = typeof param3 === "boolean" ? param3 : false;
  }
  return !isShortfall || forceShortfallEnrichment || qualifiedLeadsCount > 0;
}

export const INTENT_PRESCREEN_REGEX =
  /\b(?:hir(?:ing|ed|es)|recruit(?:ing|ment)|grow(?:ing|th)|expan(?:ding|sion)|open\s+roles?|vacanc(?:y|ies)|headcount|scaling|raised|funding|venture\s+backed|seed\s+round|series\s+[a-e]|subcontract(?:ing|or|ors)?|integrat(?:ion|ing)|migrat(?:ing|ion)|moderniz(?:ing|ation)|implement(?:ing|ation)|looking\s+for|seeking|rfp|procurement)\b/i;

export function hasPlausibleIntentEvidence(lead: Record<string, any>): boolean {
  if (!lead) return false;
  const rawText = [
    lead.headline,
    lead.currentTitle,
    lead.profile?.headline,
    lead.evidence?.evidenceBlock,
    lead.companyAttribution?.verbatimEvidenceQuote,
    ...(Array.isArray(lead.evidence?.snippets) ? lead.evidence.snippets : []),
  ]
    .filter(Boolean)
    .join(" ");
  // Strip common false-positive boilerplate ("former hiring manager", "seeking top talent")
  const text = rawText
    .replace(/\b(?:former|ex[- ]|previously|past)\s+(?:hiring|recruiting)\b/gi, " ")
    .replace(/\bseeking\s+(?:top\s+talent|new\s+opportunit(?:y|ies)|a\s+(?:new\s+)?role|employment|positions?|internships?)\b/gi, " ");
  return INTENT_PRESCREEN_REGEX.test(text);
}

export async function executeSelectStage(
  ctx: SessionContext,
  input: SelectStageInput
): Promise<SelectStageOutput> {
  const {
    contract,
    searchSpec,
    ttlDays,
    stats,
    leadQueryRuns,
    trackableBrightDataSearch,
    companyIntentEnabled,
    companyIntentMaxPerSearch,
    companyIntentConcurrency,
  } = input;
  const { config, state, ports, logEvent, recordTrace } = ctx;
  const { qualifiedLeads } = state;
  const { targetLimit, maxRounds, linkedinPostIntentEnabled } = config;

  const stageStartedAt = Date.now();
  recordTrace({
    phase: "selection",
    operation: "stage_start",
    status: "info",
    counts: { qualifiedLeads: qualifiedLeads.length, targetLimit },
    metadata: { stage: "select" },
  });

  const isShortfall = determineSelectionShortfall(qualifiedLeads.length, targetLimit);
  const rawShortfallEnv = (process.env.ENRICH_SHORTFALL_LEADS || "").trim().toLowerCase();
  const forceShortfallEnrichment = rawShortfallEnv === "true";
  const skipShortfallEnrichment = rawShortfallEnv === "false";
  const shouldRunIntent =
    isShortfall && skipShortfallEnrichment
      ? false
      : shouldRunIntentEnrichment(isShortfall, forceShortfallEnrichment, qualifiedLeads.length);

  if (isShortfall) {
    logEvent(
      shouldRunIntent
        ? `Shortfall detected (${qualifiedLeads.length} < ${targetLimit}): all candidates guaranteed selection; proceeding with intent enrichment on available qualified leads.`
        : `Shortfall detected (${qualifiedLeads.length} < ${targetLimit}): ENRICH_SHORTFALL_LEADS=false; skipping optional Phase 4/5 intent enrichment.`,
    );
  }

  // 1. Run Phase 4 & Phase 5 on top qualified candidates (before selection)
  //    Cap intent enrichment to top ceil(targetLimit * 1.5) candidates by effectiveScore to limit cost.
  const intentPool = [...qualifiedLeads]
    .sort((a, b) => sharedEffectiveScore(b) - sharedEffectiveScore(a))
    .slice(0, Math.min(qualifiedLeads.length, Math.ceil(targetLimit * 1.5)));

  for (const candidate of intentPool) {
    if (!hasPlausibleIntentEvidence(candidate)) {
      candidate.intentEnrichmentState = "enriched_none";
      candidate.intentQuality = "none";
    }
  }

  // Phase 4: Targeted Company Intent Probing on intent pool
  const leadsNeedingIntent = intentPool.filter((l) => {
    if (l.companyIntentEvidence || l._autoFailed || l.judgmentInsight?.status === "hard_fail") return false;
    if (!hasPlausibleIntentEvidence(l)) {
      l.intentEnrichmentState = "enriched_none";
      l.intentQuality = "none";
      return false;
    }
    const company = String(l.currentCompany || l.company || l.profile?.currentCompany || l.companyName || "").trim();
    if (!company || company.length < 2) return false;
    const title = String(l.currentTitle || l.headline || l.jobTitle || l.profile?.currentTitle || l.profile?.headline || "").trim();
    if (!title || title.length < 2) return false;
    return true;
  });
  const dynamicIntentDefault = Math.max(6, Math.ceil(targetLimit * 0.75));
  const effectiveIntentCap = Math.min(
    leadsNeedingIntent.length,
    companyIntentMaxPerSearch && companyIntentMaxPerSearch > 0
      ? companyIntentMaxPerSearch
      : dynamicIntentDefault,
  );
  const effectiveIntentConcurrency = Math.max(1, companyIntentConcurrency || 1);
  const makePhaseController = (envName: string, defaultMs: number) => {
    const controller = new AbortController();
    const timeoutMs = boundedNumber(process.env[envName], defaultMs, 5_000, 180_000);
    const parentSignal = state.abortController.signal;
    const onParentAbort = () => controller.abort();
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      controller.abort();
      logEvent(`[${envName}] Phase wall-clock cap reached (${timeoutMs}ms); proceeding with partial enrichment.`);
    }, timeoutMs);
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        parentSignal.removeEventListener("abort", onParentAbort);
      },
    };
  };

  if (
    companyIntentEnabled &&
    shouldRunIntent
  ) {
    if (leadsNeedingIntent.length > 0 && effectiveIntentCap > 0) {
      logEvent(`Phase 4: Targeted company intent probing starting. Pool: ${leadsNeedingIntent.length} finalist leads.`);
      const phase4 = makePhaseController("PHASE4_TIMEOUT_MS", 45_000);
      let phase4GoogleChallenges = 0;
      const qualifiedMap = new Map<string, any>(
        leadsNeedingIntent.map((l, idx) => [l.id || `lead-${idx}`, l]),
      );
      try {
        const companyIntentStats = await runIntentEnrichment({
          qualifiedLeads: qualifiedMap,
          contract,
          companyIntentMaxPerSearch: effectiveIntentCap,
          companyIntentConcurrency: effectiveIntentConcurrency,
          ttlDays,
          brightDataSearch: async (q) => {
            if (phase4.signal.aborted) return [];
            const useBing = phase4GoogleChallenges >= 2;
            try {
              return await trackableBrightDataSearch(
                q,
                {
                  timeoutMs: 10_000,
                  signal: phase4.signal,
                  ...(useBing ? { engine: "bing" } : {}),
                  onBingFallback: () => {
                    phase4GoogleChallenges++;
                  },
                },
                "phase_4_company_website",
              );
            } catch (err: any) {
              if (/timed?\s*out|challenge|blocked/i.test(String(err?.message || ""))) {
                phase4GoogleChallenges++;
              }
              throw err;
            }
          },
          tavilySearchFallback: hasTavilyKey()
            ? async (q) =>
                phase4.signal.aborted
                  ? []
                  : (
                      await ports.tavilySearch(q, {
                        maxResults: 5,
                        searchDepth: "basic",
                        includeRawContent: false,
                        signal: phase4.signal,
                      })
                    ).items
            : undefined,
          sessionAbortSignal: phase4.signal,
          logEvent,
          recordTrace,
        });
        if (stats) {
          (stats as any).companyIntent = companyIntentStats;
        }
      } catch (err: any) {
        if (state.abortController.signal.aborted) throw err;
        if (phase4.signal.aborted || err?.name === "AbortError") {
          logEvent("[PHASE4_TIMEOUT_MS] Partial Phase 4 enrichment retained; continuing to Phase 5 / selection.");
          if (stats) {
            (stats as any).companyIntent = {
              attempted: leadsNeedingIntent.length,
              cacheHits: 0,
              noSite: 0,
              noSignal: 0,
              succeeded: 0,
              failed: 0,
              companiesDeduped: 0,
              timedOut: true,
            };
          }
        } else {
          throw err;
        }
      } finally {
        phase4.cleanup();
      }
    } else if (stats) {
      (stats as any).companyIntent = {
        attempted: 0,
        cacheHits: 0,
        noSite: 0,
        noSignal: 0,
        succeeded: 0,
        failed: 0,
        companiesDeduped: 0,
      };
    }
  }

  // Phase 5: Targeted LinkedIn Post Intent Enrichment on intent pool
  const leadsNeedingPostIntent = intentPool.filter((l) => {
    if (l._autoFailed || l.judgmentInsight?.status === "hard_fail") return false;
    if (!hasPlausibleIntentEvidence(l)) {
      l.intentEnrichmentState = "enriched_none";
      l.intentQuality = "none";
      return false;
    }
    return true;
  });

  if (linkedinPostIntentEnabled && shouldRunIntent && leadsNeedingPostIntent.length > 0) {
    logEvent(`Phase 5: Targeted LinkedIn post intent enrichment starting. Pool: ${leadsNeedingPostIntent.length} finalist candidates.`);
    const phase5 = makePhaseController("PHASE5_TIMEOUT_MS", 45_000);
    let phase5GoogleChallenges = 0;
    const qualifiedMap = new Map<string, any>(leadsNeedingPostIntent.map((l: any, idx: number) => [l.id || `lead-${idx}`, l]));
    const postIntentConcurrency = boundedNumber(process.env.LINKEDIN_POST_INTENT_CONCURRENCY, 4, 1, 8);
    try {
      const postIntentStats = await runLinkedInPostIntentEnrichment({
        qualifiedLeads: qualifiedMap,
        contract,
        brightDataSearch: async (q, opts) => {
          if (phase5.signal.aborted) return [];
          const useBing = phase5GoogleChallenges >= 2;
          try {
            return await trackableBrightDataSearch(
              q,
              {
                ...opts,
                timeoutMs: opts?.timeoutMs ?? 10_000,
                signal: opts?.signal ?? phase5.signal,
                ...(useBing && !opts?.engine ? { engine: "bing" } : {}),
                onBingFallback: (evt: any) => {
                  phase5GoogleChallenges++;
                  opts?.onBingFallback?.(evt);
                },
              },
              "phase_5_post_intent",
            );
          } catch (err: any) {
            if (/timed?\s*out|challenge|blocked/i.test(String(err?.message || ""))) {
              phase5GoogleChallenges++;
            }
            throw err;
          }
        },
        tavilySearchFallback: hasTavilyKey()
          ? (q, opts) =>
              phase5.signal.aborted
                ? Promise.resolve({ items: [] })
                : ports.tavilySearch(q, { ...opts, signal: opts?.signal ?? phase5.signal })
          : undefined,
        targetLimit,
        maxLeads: Math.min(boundedNumber(process.env.LINKEDIN_POST_INTENT_MAX_LEADS, 20, 1, 200), leadsNeedingPostIntent.length),
        concurrency: postIntentConcurrency, // concurrent SERP retrieval; Phase B LLM batching remains sequential
        ttlDays,
        sessionAbortSignal: phase5.signal,
        sessionId: config.sessionId,
        logEvent,
        recordTrace,
      });
      (stats as any).linkedinPostIntent = postIntentStats;
      logEvent(`Phase 5 complete: ${postIntentStats.succeeded} enriched, ${postIntentStats.cacheHits} cache hits, ${postIntentStats.noResults} no-results, ${postIntentStats.llmSkipped} skipped, ${postIntentStats.failed} failed.`);
    } catch (err: any) {
      if (state.abortController.signal.aborted) throw err;
      if (phase5.signal.aborted || err?.name === "AbortError") {
        logEvent("[PHASE5_TIMEOUT_MS] Partial Phase 5 enrichment retained; continuing to selection/persistence.");
        if (stats) {
          (stats as any).linkedinPostIntent = {
            attempted: leadsNeedingPostIntent.length,
            cacheHits: 0,
            noResults: 0,
            llmSkipped: 0,
            succeeded: 0,
            failed: 0,
            timedOut: true,
          };
        }
      } else {
        throw err;
      }
    } finally {
      phase5.cleanup();
    }
  }

  // 2. Clean self-name-as-company noise and collapse same-company truncated-surname
  //    near-duplicates (e.g. "Nick Konsta" vs "Nick Konstantinidis" at "Buzzlead")
  //    before Pareto/MMR selection.
  const sanitizedPool = sanitizeAndCollapseNearDuplicates(qualifiedLeads);

  // NOW run selection with fully enriched scores (all 4 Pareto dimensions active)
  const finalLeads = selectDiversifiedLeads(sanitizedPool, targetLimit, searchSpec.maxPerCompany);

  const finalLeadIds = new Set(
    finalLeads.map((l) => l.id || l.url || l.contactDetails?.linkedinUrl || l.fullName),
  );
  const droppedFromSelection = qualifiedLeads.filter(
    (l) => !finalLeadIds.has(l.id || l.url || l.contactDetails?.linkedinUrl || l.fullName),
  );

  for (const dropped of droppedFromSelection) {
    const comp = dropped.currentCompany || dropped.company;
    const sameCompanyCount = finalLeads.filter(
      (f) => (f.currentCompany || f.company) === comp,
    ).length;
    const isCompanyCap = sameCompanyCount >= (searchSpec.maxPerCompany || 2);
    const reasonCode = isCompanyCap ? "per_company_cap_exceeded" : "pareto_skyline_cut";
    const reasonDetails = isCompanyCap
      ? `Per-company cap (${searchSpec.maxPerCompany || 2}) exceeded for ${comp}`
      : `Candidate dropped in Pareto multi-objective ranking or MMR diversification`;

    recordTrace({
      phase: "selection",
      operation: "candidate_dropped",
      status: "info",
      metadata: {
        stage: "select",
        candidateId: dropped.id || dropped.url || dropped.contactDetails?.linkedinUrl,
        candidateName: dropped.fullName,
        company: comp,
        reasonCode,
        reasonDetails,
      },
    });
  }

  // Final rank-order by post-enrichment score
  finalLeads.sort((a, b) => {
    const scoreA = sharedEffectiveScore(a);
    const scoreB = sharedEffectiveScore(b);
    return scoreB - scoreA;
  });

  for (const lead of qualifiedLeads) {
    const queryRun = leadQueryRuns.get(lead);
    if (!queryRun) continue;
    if (lead.qualification?.verdict === 'rescued') queryRun.rescuedFinalists++;
    else queryRun.qualifiedFinalists++;
  }
  for (const lead of finalLeads) {
    const queryRun = leadQueryRuns.get(lead);
    if (queryRun) queryRun.returnedFinalists++;
    // Credit corroborating query runs proportionally
    const corrobRuns = (lead as any)._corroboratingQueryRuns as QueryRunStats[] | undefined;
    if (corrobRuns) {
      for (const cRun of corrobRuns) {
        if (cRun) cRun.returnedFinalists = (cRun.returnedFinalists || 0) + 0.5;
      }
    }
  }

  const briefText = contract.brief || (ctx.config as any)?.promptQuery || '';
  const useCentroid = process.env.LEAD_ADAPTIVE_CENTROID_ENABLED === 'true';
  const domainCluster = useCentroid
    ? quantizeBriefToCentroid(contract || briefText)
    : deriveContractDomainCluster(contract, briefText);

  const perfUpdates = stats.queryRuns.map((run: any) => {
    const family = run.family || 'general';
    const lane = run.lane || 'person';
    const provider = run.providerPreference || 'tavily';
    const scopeKey = useCentroid
      ? centroidScopeKey({ family, lane, providerPreference: provider }, domainCluster)
      : buildScopeKey({ domainCluster, family, lane, provider });
    // Record per-run fail counts rather than repeating merged scope totals on every
    // run, avoiding N-way inflation when recordQueryPerformanceBatch merges additively.
    const perRunCounts = run.requirementFailCounts;
    const failDigest =
      perRunCounts && Object.keys(perRunCounts).length > 0
        ? JSON.stringify(perRunCounts)
        : undefined;
    return {
      ...(scopeKey ? { scopeKey } : {}),
      domainCluster,
      family,
      lane,
      provider,
      runs: 1,
      outcomeRuns: run.judgedCandidates > 0 ? 1 : 0,
      rawCandidates: run.rawCandidates || 0,
      uniqueCandidates: run.uniqueCandidates || 0,
      extractedCandidates: run.extractedLeads || 0,
      acceptedCandidates: run.acceptedLeads || 0,
      // Count actual CRM duplicates only; non-/in/ rejections and open-web
      // signal/account pages must not inflate duplicate_candidates.
      duplicateCandidates: run.rejectionReasons?.duplicate_existing_lead || 0,
      searchLatencyMs: run.searchLatencyMs || 0,
      providerUnits: run.providerUnits || 0,
      qualifiedCandidates: run.qualifiedFinalists,
      rescuedCandidates: run.rescuedFinalists,
      returnedCandidates: Math.round(run.returnedFinalists || 0),
      judgedCandidates: run.judgedCandidates || 0,
      hardFailedCandidates: run.hardFailedCandidates || 0,
      unknownCandidates: run.unknownCandidates || 0,
      requirementFailDigest: failDigest,
    };
  });
  recordQueryPerformanceBatch(perfUpdates);

  const leadsFound = finalLeads.length;
  stats.returned = leadsFound;

  if (leadsFound >= targetLimit) {
    stats.stopReason = 'target_reached';
  } else if (stats.stopReason === 'not_started') {
    stats.stopReason = stats.rounds >= maxRounds ? 'max_rounds' : 'exhausted';
  }

  logEvent(`Session complete: returned ${leadsFound}/${targetLimit}. Stop reason: ${stats.stopReason}. Stats: ${JSON.stringify(stats)}`);

  recordTrace({
    phase: "selection",
    operation: "stage_complete",
    status: "success",
    latencyMs: Date.now() - stageStartedAt,
    counts: {
      qualifiedLeads: qualifiedLeads.length,
      finalLeads: finalLeads.length,
      droppedCandidates: droppedFromSelection.length,
    },
    metadata: {
      stage: "select",
      stopReason: stats.stopReason,
    },
  });

  return {
    finalLeads,
    leadsFound
  };
}

/**
 * Strips self-name-as-company placeholders (without dropping valid executives)
 * and collapses same-company near-duplicate person entries where first names
 * match and one surname is a 4+-char prefix of the other (e.g. "Nick Konsta"
 * vs "Nick Konstantinidis" at "Buzzlead").
 */
export function sanitizeAndCollapseNearDuplicates(leads: any[]): any[] {
  if (!Array.isArray(leads) || leads.length === 0) return [];
  for (const lead of leads) {
    if (!lead) continue;
    const normName = normalizeDedupeValue(lead.fullName || lead.profile?.fullName);
    const compField = lead.currentCompany ?? lead.company;
    const normComp = normalizeDedupeValue(compField);
    if (normName && normComp && normName === normComp) {
      if (lead.currentCompany) lead.currentCompany = "";
      if (lead.company) lead.company = "";
    }
  }
  const rankKeepPreference = (l: any): number => {
    const verdictBonus = l?.judgmentInsight?.status === "qualified" ? 100 : 0;
    const locBonus = String(l?.location || "").trim() ? 20 : 0;
    const nameLen = String(l?.fullName || "").trim().length;
    return verdictBonus + locBonus + sharedEffectiveScore(l) + Math.min(nameLen, 40) * 0.01;
  };
  const kept: any[] = [];
  for (const cand of leads) {
    if (!cand) continue;
    const nameTokens = normalizeDedupeValue(cand.fullName || cand.profile?.fullName)
      .split(/\s+/)
      .filter(Boolean);
    const normComp = normalizeCompanyName(cand.currentCompany || cand.company || cand.profile?.currentCompany);
    if (nameTokens.length < 2 || !normComp) {
      kept.push(cand);
      continue;
    }
    const first = nameTokens[0];
    const last = nameTokens[nameTokens.length - 1];
    const matchIdx = kept.findIndex((existing) => {
      const exComp = normalizeCompanyName(existing.currentCompany || existing.company || existing.profile?.currentCompany);
      if (!exComp || exComp !== normComp) return false;
      const exTokens = normalizeDedupeValue(existing.fullName || existing.profile?.fullName)
        .split(/\s+/)
        .filter(Boolean);
      if (exTokens.length < 2 || exTokens[0] !== first) return false;
      const exLast = exTokens[exTokens.length - 1];
      if (exLast === last) return true;
      const shorter = last.length <= exLast.length ? last : exLast;
      const longer = last.length <= exLast.length ? exLast : last;
      return shorter.length >= 4 && longer.startsWith(shorter);
    });
    if (matchIdx === -1) {
      kept.push(cand);
    } else if (rankKeepPreference(cand) > rankKeepPreference(kept[matchIdx])) {
      kept[matchIdx] = cand;
    }
  }
  return kept;
}
