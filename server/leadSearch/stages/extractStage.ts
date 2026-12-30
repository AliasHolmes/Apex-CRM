import { runProviderQueue } from "../providerQueue.js";
import {
  reserveProviderUsage,
  recordProviderUsage,
  readExistingIdentityKeys,
  computeRequirementsFingerprint,
  getCandidateVerdict,
} from "../../db.js";
import { candidateVerdictKeyForUrl, isCacheableFingerprint } from "../candidateVerdicts.js";
import {
  chunkBrightDataBatchItems,
  scrapeBatchAsMarkdown,
  classifyBrightDataError,
  getTraceBrightDataStatus,
  isAuthwalledUrl,
} from "../../services/brightdata.js";
import {
  tavilyExtract,
  hasTavilyKey,
  openAIStructured,
  bulkLeadsArraySchema,
  EXTRACTION_SYSTEM_PROMPT,
  getPrimaryLLMModel,

  type LLMProviderAttempt,
  type LLMUsage,
} from "../../services/llm.js";
import { inferTavilyEvidenceQuality } from "../evidence.js";
import {
  extractLinkedInUsername,
  normalizeLinkedInUrl,
  toCanonicalLinkedInProfileUrl,
  canonicalLinkedInIdentity,
} from "../../services/linkedinEvidence.js";
import {
  chunkEvidenceBlocksByTokenBudget,
  estimateTokenCount,
  fitOutputTokenBudget,
} from "../llmBudget.js";
import { summarizeLLM } from "../telemetry.js";
import { recordRejection, type RejectionReason } from "../rejections.js";
import {
  unwrapRedirectUrl,
  getLinkedInHandle,
  isValidLinkedInHandle,
  checkHandleNameMismatch,
  normalizeDedupeValue,
} from "../../../src/utils/leadDedupe.js";
import { runWithTransientRetry, boundedNumber } from "../sessionHelpers.js";
import {
  looksLikeCompanyHint,
  companyEqualsLocation,
  cleanCompanyNameFromUrlOrTitle,
  extractCompanyHintDeterministic,
} from "../observations.js";
import { formatLatencySeconds } from "../terminalLog.js";
import type { SessionContext } from "../pipelineTypes.js";
import type { EvidenceQuality, LeadSourceProvider } from "../scoring.js";
import type { QueryRunStats } from "../strategist.js";

export const EXTRACT_PROMPT_VERSION = "v1.0.0";

export type EvidenceMeta = {
  evidenceBlock: string;
  evidenceQuality: EvidenceQuality;
  sourceProvider: LeadSourceProvider;
  sourceUrl: string;
  sourceQuery: string;
  sourceRound: number;
  queryRun?: QueryRunStats;
  corroboratingQueryRuns?: QueryRunStats[];
  sourceProviders?: string[];
  sourceCount?: number;
  lanes?: string[];
  corroborated?: boolean;
  ablatedRequirementId?: string;
  ablatedTerm?: string;
};

export function cleanSnippetNoise(text?: string): string {
  if (!text || typeof text !== "string") return "";
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z0-9]+;/gi, " ")
    .replace(/\b(?:Cookie\s+Settings|Accept\s+All|Privacy\s+Policy|Terms\s+of\s+Service|Skip\s+to\s+content|All\s+rights\s+reserved)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripLinkedInPostComments(text: string): string {
  if (!text) return "";
  return text
    .replace(/\b\d+\s+comments?\b[\s\S]*$/i, "")
    .replace(/\bLike\s+Reply\s+\d+\s+Reaction[\s\S]*$/i, "")
    .replace(/\*?\s*Report this comment[\s\S]*$/i, "")
    .trim();
}

export function buildCleanEvidence(item: any): string {
  const url = item?.url || "";
  const title = cleanSnippetNoise(item?.title || "Untitled result");
  const rawSnippet = item?.content || item?.raw_content || "";
  let cleaned = cleanSnippetNoise(rawSnippet);
  if (/linkedin\.com\/(?:posts|feed\/update)\//i.test(String(url))) {
    cleaned = stripLinkedInPostComments(cleaned);
  }
  const configuredSnippetMax = Number(
    process.env.LEAD_EXTRACTION_SNIPPET_MAX_CHARS || 0,
  );
  const maxChars =
    configuredSnippetMax > 0
      ? configuredSnippetMax
      : item?._evidenceUpgraded
        ? 3200
        : 1500;
  const snippet = cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}...` : cleaned;
  const providerLabel = String(item?.sourceProvider || "").startsWith("brightdata")
    ? "[BRIGHTDATA SNIPPET]"
    : "[TAVILY SNIPPET]";
  return [
    `LINK: ${url}`,
    `TITLE: ${title}`,
    providerLabel,
    snippet,
  ].filter(Boolean).join("\n");
}

export function formatExperienceBlock(experiences: any[]): string {
  if (!Array.isArray(experiences) || experiences.length === 0) return "";
  const lines: string[] = ["EXPERIENCE:"];
  const sorted = [...experiences].sort((a, b) => {
    const aCurrent = /present|current/i.test(String(a?.duration || a?.dates || "")) ? 1 : 0;
    const bCurrent = /present|current/i.test(String(b?.duration || b?.dates || "")) ? 1 : 0;
    if (aCurrent !== bCurrent) return bCurrent - aCurrent;
    const aDesc = String(a?.summary || a?.description || "").length > 0 ? 1 : 0;
    const bDesc = String(b?.summary || b?.description || "").length > 0 ? 1 : 0;
    return bDesc - aDesc;
  });
  for (const exp of sorted.slice(0, 10)) {
    const title = exp.title || exp.position || "";
    const company = exp.company || exp.company_name || "";
    const duration = exp.duration || exp.dates || "";
    const summary = exp.summary || exp.description || "";
    lines.push(
      `- ${title} at ${company}${duration ? ` (${duration})` : ""}${summary ? `: ${summary}` : ""}`,
    );
  }
  return lines.join("\n");
}

export interface DeterministicParsedProfile {
  fullName: string;
  currentTitle: string;
  headline: string;
  currentCompany: string;
  location?: string;
  extractionConfidence: number;
}

// Search engines separate name, headline and company with spaced dashes. Pipes and
// middots appear INSIDE headlines ("Founder | AI Automation | Speaker"), so they
// are never field separators.
const SERP_DASH_SEPARATOR = /\s+[-\u2013\u2014]\s+/;
const ROLE_WORD_REGEX =
  /\b(?:founder|co-founder|owner|ceo|cto|cfo|coo|cmo|cro|chief|president|director|head|vp|vice president|manager|lead|partner|principal|engineer|developer|designer|consultant|specialist|advisor|analyst|architect|officer|executive|recruiter|associate|assistant|intern|student|coach|strategist|marketer|scientist|researcher|editor|writer|producer)\b/i;
const PLACE_LIKE_REGEX = /^[A-Z][A-Za-z.' -]+(?:,\s*[A-Z][A-Za-z.' -]+){1,3}$/;

const UK_POSTCODE_RE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
const VALID_ISO2_LOCATION_RE = /^(?:US|UK|GB|AU|CA|DE|FR|NL|IE|NZ|IN|SG|EU)$/i;
const DANGLING_LOCATION_TAIL_RE =
  /\b(?:focused on|specializing in|helping|and|for|with|in|of|at|the|to|from)\s*$/i;

export function isValidLocationFragment(raw: string): boolean {
  const s = String(raw || "").trim().replace(/[.,;:]+$/, "").trim();
  if (!s) return false;
  if (UK_POSTCODE_RE.test(s)) return false;
  if (s.length < 3 && !VALID_ISO2_LOCATION_RE.test(s)) return false;
  if (DANGLING_LOCATION_TAIL_RE.test(s)) return false;
  return true;
}

export function extractSerpLocation(snippet: string): string | undefined {
  if (!snippet) return undefined;
  const explicit = snippet.match(
    /(?:[Ll]ocation:\s*|\b[Bb]ased in\s+)([A-Z][A-Za-z.' -]{1,38}(?:,\s*[A-Z][A-Za-z.' -]{1,38}){0,2})(?![0-9])/,
  );
  if (explicit?.[1]) {
    const candidate = explicit[1].trim().replace(/[\s\-.,;:]+$/, "");
    if (isValidLocationFragment(candidate)) return candidate;
    return undefined;
  }
  const leading = snippet.split(/\s*[\u00b7\u2022|]\s*|\.\s+/)[0]?.trim() || "";
  if (leading.length <= 60 && PLACE_LIKE_REGEX.test(leading) && isValidLocationFragment(leading)) {
    return leading;
  }
  return undefined;
}

/**
 * Deterministically parses LinkedIn profile search results without an LLM.
 * Returns null whenever the title shape is ambiguous so the LLM extractor reads the snippet.
 */
export function parseDeterministicLinkedInProfile(
  item: any,
): DeterministicParsedProfile | null {
  const url = String(item?.url || "").trim();
  if (!/linkedin\.com\/in\/[^/?#]+/i.test(url)) return null;

  const rawTitle = cleanSnippetNoise(item?.title || "");
  if (!rawTitle) return null;
  const withoutLinkedIn = rawTitle
    .replace(/(?:\s+[-\u2013\u2014]|\s*[|\u00b7\u2022])\s*LinkedIn.*$/i, "")
    .trim();
  if (!withoutLinkedIn) return null;

  const parts = withoutLinkedIn
    .split(SERP_DASH_SEPARATOR)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;

  const fullName = parts[0];
  let headline = "";
  let currentCompany = "";
  if (parts.length >= 3) {
    headline = parts.slice(1, -1).join(" - ");
    const rawCompanyPart = parts[parts.length - 1];
    const pipeParts = rawCompanyPart.split(/\s*[|\u00b7\u2022]\s*/);
    if (pipeParts.length > 1 && looksLikeCompanyHint(pipeParts[0])) {
      currentCompany = pipeParts[0].trim();
    } else {
      currentCompany = rawCompanyPart.trim();
    }
  } else {
    const second = parts[1];
    const atSplit = second.split(/\s+(?:at|@)\s+/i);
    if (atSplit.length >= 2) {
      headline = atSplit[0].trim();
      currentCompany = atSplit.slice(1).join(" at ").trim();
    } else if (ROLE_WORD_REGEX.test(second)) {
      headline = second;
    } else {
      // "Jane Doe - Acme Corp": the second field is usually the employer, not a title.
      // P4: parse "Name - Company" without LLM only when snippet confirms an associated role word near the name; otherwise defer to LLM, preserving commit 739cece safeguards and tests.
      const snippet = cleanSnippetNoise(item?.content || item?.raw_content || "");
      const roleMatch = snippet.match(ROLE_WORD_REGEX);
      if (roleMatch && snippet.toLowerCase().includes(fullName.toLowerCase())) {
        currentCompany = second;
        headline = roleMatch[0];
      } else {
        return null;
      }
    }
  }
  const currentTitle = headline.split(/\s*[|\u00b7\u2022]\s*/)[0].trim();

  if (fullName.length < 2 || fullName.length > 50) return null;
  if (/\b(?:company|inc|llc|ltd|gmbh|jobs?|hiring|posts?|profile|updates?)\b/i.test(fullName)) return null;
  if (/\d/.test(fullName)) return null;
  const nameWords = fullName.split(/\s+/).filter(Boolean);
  if (nameWords.length < 1 || nameWords.length > 5) return null;
  if (!currentTitle || currentTitle.length < 2 || currentTitle.length > 80) return null;
  if (currentCompany.length > 80) currentCompany = currentCompany.slice(0, 80).trim();

  const location = extractSerpLocation(cleanSnippetNoise(item?.content || item?.raw_content || ""));

  if (currentCompany) {
    currentCompany = cleanCompanyNameFromUrlOrTitle(currentCompany, headline);
  }

  // Validate company name: slogans, trailing ellipses, marketing taglines, or municipal locations must not leak into company field
  if (currentCompany && (!looksLikeCompanyHint(currentCompany) || companyEqualsLocation(currentCompany, location))) {
    const atMatch = headline.match(/\s+(?:at|@)\s+([^|\n-]+)/i);
    if (atMatch && looksLikeCompanyHint(atMatch[1]) && !companyEqualsLocation(atMatch[1], location)) {
      currentCompany = atMatch[1].trim();
    } else {
      // Slogans, location names, or invalid company hints must not be deterministically parsed. Defer to LLM extraction.
      return null;
    }
  }

  return {
    fullName,
    currentTitle,
    headline: headline.slice(0, 160),
    currentCompany,
    location,
    extractionConfidence: parts.length >= 3 ? 8 : 6,
  };
}

// --- Corporate and Personal Identity Disambiguation Helpers ---

export const CORPORATE_ENTITY_WORDS_RE =
  /\b(?:corp|corporation|inc|incorporated|llc|llp|ltd|limited|gmbh|plc|group|holdings|co|company|technologies|solutions|agency|studios?|partners?|associates|consulting|ventures|enterprises)\b/i;

export const ORG_PAGE_HEADLINE_RE =
  /\b(?:official\s+linkedin\s+page|company\s+page|organization|overview|about\s+us|headquarters)\b/i;

export const PERSONAL_ROLE_RE =
  /\b(owner|founder|co-founder|cofounder|consultant|proprietor|principal|freelance|freelancer|coach|advisor|practitioner)\b/i;

/**
 * Determines whether a lead has authentic personal identity evidence to protect
 * a LinkedIn profile handle from being cleared when handleClean === companyClean.
 */
export function isPersonalIdentityLead(
  lead: {
    fullName?: string;
    headline?: string;
    currentTitle?: string;
    currentCompany?: string;
    company?: string;
  } | Record<string, any>,
  handleClean: string,
  companyClean: string
): boolean {
  if (!lead || !handleClean) return false;

  const rawName = String(lead.fullName || "").trim();
  const nameClean = rawName.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!nameClean) return false;

  const roleText = String(lead.headline || lead.currentTitle || "").trim();
  const hasPersonalRole = PERSONAL_ROLE_RE.test(roleText);
  const hasOrgHeadline = ORG_PAGE_HEADLINE_RE.test(roleText);
  const hasCorporateEntitySuffix = CORPORATE_ENTITY_WORDS_RE.test(rawName);

  // If the extracted name contains corporate suffixes (e.g. "Acme Corp")
  // or headline explicitly indicates an organization page, it is not a personal identity.
  if (hasCorporateEntitySuffix || hasOrgHeadline) {
    return false;
  }

  const nameWords = rawName.split(/\s+/).filter(Boolean);
  const isMultiWordName = nameWords.length >= 2;
  const handleMatchesName = handleClean.includes(nameClean) || nameClean.includes(handleClean);

  // When handle matches company name (handleClean === companyClean):
  // It can only be a personal identity if the entity is a sole proprietor / solo founder
  // whose personal name matches the handle.
  if (handleClean === companyClean) {
    if (handleMatchesName) {
      return hasPersonalRole || isMultiWordName;
    }
    // Company handle attached to an employee (e.g. John Doe with handle "acmecorp")
    return false;
  }

  // When handleClean !== companyClean:
  if (handleMatchesName || hasPersonalRole) {
    return true;
  }

  if (nameClean !== companyClean && isMultiWordName) {
    return true;
  }

  return false;
}

/**
 * Evaluates whether a lead's effective LinkedIn handle represents a corporate organization
 * profile (or an attached company handle) rather than a genuine personal profile.
 */
export function isCompanyProfileLead(
  lead: {
    fullName?: string;
    headline?: string;
    currentTitle?: string;
    currentCompany?: string;
    company?: string;
    contactDetails?: { linkedinUrl?: string; website?: string };
  } | Record<string, any>,
  effectiveHandle?: string,
  rawComp?: string
): boolean {
  if (!lead) return false;
  const handle = effectiveHandle || (lead.contactDetails?.linkedinUrl ? getLinkedInHandle(lead.contactDetails.linkedinUrl) : "");
  if (!handle) return false;

  const resolvedComp = rawComp !== undefined
    ? rawComp
    : (lead.currentCompany ? cleanCompanyNameFromUrlOrTitle(lead.currentCompany, lead.headline || lead.currentTitle) : "");

  const companyClean = resolvedComp.toLowerCase().replace(/[^a-z0-9]/g, "");
  const handleClean = handle.toLowerCase().replace(/[^a-z0-9]/g, "");

  // Catch brand/company pages whose LinkedIn URL carries a trailing hex/numeric ID
  // (e.g. fullName="Cosmic Sync Ai", company="Cosmic Sync AI Agency", handle="cosmic-sync-ai-8a0475383").
  const fullName = String(lead.fullName || "").trim();
  if (fullName && resolvedComp) {
    const hasBrandToken = /\b(?:ai|agency|agencies|labs|solutions|digital|systems|studio|studios|media|consulting|group|inc|llc|ltd|corp|tech|automation)\b/i.test(fullName);
    if (hasBrandToken) {
      const nameWords = fullName.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 2);
      const compWords = new Set(resolvedComp.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 2));
      const shared = nameWords.filter((w) => compWords.has(w)).length;
      if (nameWords.length >= 2 && shared >= 2 && shared >= nameWords.length - 1) {
        return true;
      }
    }
  }

  if (companyClean.length < 3 || handleClean !== companyClean) {
    return false;
  }

  const isPersonal = isPersonalIdentityLead(lead, handleClean, companyClean);
  return !isPersonal;
}

export type ExtractStageInput = {
  round: number;
  candidateItems: any[];
  rerankPoolTarget: number;
  candidateCeiling?: number;
  brightDataReady: boolean;
  brightDataProviderDisabled: boolean;
  tavilyCapabilities: any;
  brightDataCapabilities: any;
  consecutiveFailedExtractionRounds: number;
  failedExtractionRoundsBeforeStop: number;
  evidenceByUrl?: Map<string, EvidenceMeta>;
  stats: any;
};

export type ExtractStageOutput = {
  extractedProfiles: any[];
  evidenceByUrl: Map<string, EvidenceMeta>;
  consecutiveFailedExtractionRounds: number;
  brightDataProviderDisabled: boolean;
  stopReason?: string;
};

export async function executeExtractStage(
  ctx: SessionContext,
  input: ExtractStageInput,
): Promise<ExtractStageOutput> {
  const {
    round,
    candidateItems,
    rerankPoolTarget,
    brightDataReady,
    tavilyCapabilities,
    brightDataCapabilities: _brightDataCapabilities,
    failedExtractionRoundsBeforeStop,
    stats,
  } = input;

  let brightDataProviderDisabled = input.brightDataProviderDisabled;
  let consecutiveFailedExtractionRounds =
    input.consecutiveFailedExtractionRounds;
  const { config, state, logEvent, recordTrace } = ctx;
  const { freeTierBudget, seenCandidateKeys, llmCircuitBreaker } = state;
  const { creditReservationEnabled } = config;
  const evidenceByUrl = input.evidenceByUrl || new Map<string, EvidenceMeta>();

  const noteRejection = (reason: RejectionReason, queryRun?: QueryRunStats) => {
    recordRejection(stats, reason, queryRun);
  };

  // 0. Stage 2.5: FAST DETERMINISTIC PRE-FILTER GATE (0ms - No LLM)
  const existingCrmKeys = state.existingKeys || readExistingIdentityKeys();
  const reqFingerprint = computeRequirementsFingerprint(config.contract?.requirements);
  const requiresPerson =
    config.contract?.requirements.some((r: any) => r.scope === "person_role") ?? true;

  const preFilteredItems: any[] = [];
  let skippedDuplicates = 0;
  let skippedMissingLinkedIn = 0;

  for (const item of candidateItems) {
    const rawUrl = String(item.url || "").trim();
    const queryRun = item._queryRun as QueryRunStats | undefined;
    const unwrapped = unwrapRedirectUrl(rawUrl);
    const effectiveUrl = unwrapped || rawUrl;
    const normUrl = normalizeDedupeValue(effectiveUrl);

    // a) Check CRM duplicate identities
    const identityKey =
      canonicalLinkedInIdentity(effectiveUrl) ||
      canonicalLinkedInIdentity(rawUrl);
    const handle = getLinkedInHandle(effectiveUrl);
    const handleKey = identityKey || canonicalLinkedInIdentity(handle);

    const isDuplicate =
      (identityKey && existingCrmKeys.has(identityKey)) ||
      (handleKey && existingCrmKeys.has(handleKey)) ||
      (normUrl && existingCrmKeys.has(`url:${normUrl}`));

    if (isDuplicate) {
      skippedDuplicates++;
      stats.existingCrmLeadsSkipped = (stats.existingCrmLeadsSkipped || 0) + 1;
      noteRejection("duplicate_existing_lead", queryRun);
      recordTrace({
        phase: "extraction",
        operation: "candidate_dropped",
        status: "info",
        round,
        metadata: {
          stage: "extract",
          subStage: "pre_filter",
          candidateId: effectiveUrl,
          reasonCode: "crm_duplicate",
          reasonDetails: "Candidate identity key already exists in CRM database",
        },
      });
      continue;
    }

    // b) Check candidate verdict cache (cross-session negative memory)
    const candidateIdentity =
      candidateVerdictKeyForUrl(effectiveUrl) || candidateVerdictKeyForUrl(rawUrl);
    if (candidateIdentity && isCacheableFingerprint(reqFingerprint)) {
      const cachedVerdict = getCandidateVerdict(candidateIdentity, reqFingerprint);
      if (cachedVerdict?.verdict === "hard_fail") {
        stats.cachedDisqualifications = (stats.cachedDisqualifications || 0) + 1;
        noteRejection("cached_disqualification", queryRun);
        recordTrace({
          phase: "extraction",
          operation: "candidate_dropped",
          status: "info",
          round,
          metadata: {
            stage: "extract",
            subStage: "pre_filter",
            candidateId: candidateIdentity,
            reasonCode: "cached_disqualification",
            reasonDetails: `Candidate failed in prior session under same contract requirements: ${cachedVerdict.reason || "hard_fail"}`,
          },
        });
        continue;
      }
    }

    // c) Check LinkedIn profile requirement
    const isNonProfileLinkedInPath =
      /linkedin\.com\/(?:posts|pulse|feed\/update|activity|jobs|company)\//i.test(effectiveUrl);
    const isExplicitLinkedInProfile =
      !isNonProfileLinkedInPath &&
      Boolean(
        /linkedin\.com\/in\/[^/?#]+/i.test(effectiveUrl) ||
          (handle && isValidLinkedInHandle(handle)),
      );

    // If item is from a signal lane and has no LinkedIn URL, route company signal to signalStore if available
    const isSignalLane = item._queryLane === "signal" || item.lane === "signal";
    if (!isExplicitLinkedInProfile && isSignalLane) {
      if (state.signalStore) {
        const obs = {
          title: item.title || "",
          content: String(item.content || item.raw_content || ""),
          url: effectiveUrl,
          raw: item,
        };
        const companyHint = extractCompanyHintDeterministic(obs as any);
        if (companyHint && looksLikeCompanyHint(companyHint)) {
          state.signalStore.addCompanySignal(companyHint, {
            query: item._sourceQuery || "",
            url: effectiveUrl,
            confidence: 0.7,
            round,
          });
        }
      }
      skippedMissingLinkedIn++;
      noteRejection("missing_linkedin_profile", queryRun);
      recordTrace({
        phase: "extraction",
        operation: "candidate_dropped",
        status: "info",
        round,
        metadata: {
          stage: "extract",
          subStage: "pre_filter",
          candidateId: effectiveUrl,
          reasonCode: "missing_linkedin_url",
          reasonDetails: "Signal lane item lacked a LinkedIn personal profile URL",
        },
      });
      continue;
    }

    // If contract requires person profile, reject items with no LinkedIn URL
    if (requiresPerson && !isExplicitLinkedInProfile) {
      // Check if snippet contains an explicit linkedin.com/in/ URL
      const snippet = String(item.content || item.raw_content || "");
      const snippetLinkedIn = snippet.match(/https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/in\/[a-zA-Z0-9_\u0080-\uffff-]+/i);
      if (snippetLinkedIn?.[0]) {
        const rescuedUrl = snippetLinkedIn[0];
        const rescuedIdentity = canonicalLinkedInIdentity(rescuedUrl);
        const rescuedHandle = getLinkedInHandle(rescuedUrl);
        const rescuedHandleKey = rescuedIdentity || canonicalLinkedInIdentity(rescuedHandle);
        const rescuedNorm = normalizeDedupeValue(rescuedUrl);

        const isRescuedDuplicate = Boolean(
          (rescuedIdentity && existingCrmKeys.has(rescuedIdentity)) ||
          (rescuedHandleKey && existingCrmKeys.has(rescuedHandleKey)) ||
          (rescuedNorm && existingCrmKeys.has(`url:${rescuedNorm}`)),
        );

        if (isRescuedDuplicate) {
          skippedDuplicates++;
          stats.existingCrmLeadsSkipped = (stats.existingCrmLeadsSkipped || 0) + 1;
          noteRejection("duplicate_existing_lead", queryRun);
          recordTrace({
            phase: "extraction",
            operation: "candidate_dropped",
            status: "info",
            round,
            metadata: {
              stage: "extract",
              subStage: "pre_filter",
              candidateId: rescuedUrl,
              reasonCode: "crm_duplicate",
              reasonDetails: "Rescued LinkedIn profile already exists in CRM database",
            },
          });
          continue;
        }

        item.url = rescuedUrl;
      } else {
        // Dual-Channel Ingestion: Capture company evidence from non-person search results rather than losing the intelligence
        if (state.signalStore) {
          const obs = {
            title: item.title || "",
            content: snippet,
            url: effectiveUrl,
            raw: item,
          };
          const companyHint = extractCompanyHintDeterministic(obs as any);
          if (companyHint && looksLikeCompanyHint(companyHint)) {
            state.signalStore.addCompanySignal(companyHint, {
              query: item._sourceQuery || "",
              url: effectiveUrl,
              confidence: 0.65,
              round,
            });
          }
        }
        skippedMissingLinkedIn++;
        noteRejection("missing_linkedin_profile", queryRun);
        recordTrace({
          phase: "extraction",
          operation: "candidate_dropped",
          status: "info",
          round,
          metadata: {
            stage: "extract",
            subStage: "pre_filter",
            candidateId: effectiveUrl,
            reasonCode: "missing_linkedin_url",
            reasonDetails: "Item content did not contain a valid LinkedIn profile URL",
          },
        });
        continue;
      }
    }

    preFilteredItems.push(item);
  }

  if (skippedDuplicates > 0 || skippedMissingLinkedIn > 0) {
    logEvent(
      `Round ${round} Pre-Filter Gate: Filtered out ${skippedDuplicates} CRM duplicate(s) and ${skippedMissingLinkedIn} non-LinkedIn profile(s) in 0ms. Retained ${preFilteredItems.length}/${candidateItems.length} candidate(s).`,
    );
  }

  if (preFilteredItems.length === 0) {
    logEvent(
      `Round ${round}: No viable candidates remained after Pre-Filter Gate. Skipping extraction LLM.`,
    );
    return {
      extractedProfiles: [],
      evidenceByUrl,
      consecutiveFailedExtractionRounds: 0,
      brightDataProviderDisabled,
    };
  }

  // Separate pre-filtered items into dataset-derived dossiers vs standard SERP candidates
  const datasetCandidateItems = preFilteredItems.filter(
    (item: any) =>
      item.sourceProvider === "brightdata_dataset" ||
      item.raw?.sourceProvider === "brightdata_dataset",
  );
  const nonDatasetCandidateItems = preFilteredItems.filter(
    (item: any) =>
      item.sourceProvider !== "brightdata_dataset" &&
      item.raw?.sourceProvider !== "brightdata_dataset",
  );

  const datasetExtractedProfiles: any[] = [];
  for (const item of datasetCandidateItems) {
    const hit = item.raw || {};
    const fullName =
      hit.name ||
      `${hit.first_name || ""} ${hit.last_name || ""}`.trim() ||
      item.title?.split(" - ")[0]?.split(" at ")[0]?.trim() ||
      "Unknown";
    const currentTitle = hit.position || "";
    const rawCompany =
      hit.current_company_name ||
      (typeof hit.current_company === "object"
        ? hit.current_company?.name
        : "") ||
      "";
    const canonicalUrl = item.url;
    const location = hit.city || hit.location || "";
    let currentCompany = cleanCompanyNameFromUrlOrTitle(rawCompany, hit.about || currentTitle);
    if (companyEqualsLocation(currentCompany, location)) {
      currentCompany = "";
    }
    const normalizedUrl =
      item._normalizedUrl || normalizeLinkedInUrl(canonicalUrl);
    const username =
      item._linkedinUsername || extractLinkedInUsername(canonicalUrl);
    const queryRun = item._queryRun as QueryRunStats | undefined;

    const experienceArray = Array.isArray(hit.experience) ? hit.experience : [];
    const aboutText = hit.about || "";

    const evidenceBlock = [
      `LINK: ${canonicalUrl}`,
      `TITLE: ${currentTitle} at ${currentCompany}`,
      `[BRIGHTDATA DOSSIER]`,
      aboutText ? `ABOUT: ${aboutText}` : "",
      formatExperienceBlock(experienceArray),
    ]
      .filter(Boolean)
      .join("\n");

    const evidenceMeta: EvidenceMeta = {
      evidenceBlock,
      evidenceQuality: "good",
      sourceProvider: "brightdata",
      sourceUrl: canonicalUrl,
      sourceQuery: item._sourceQuery || "",
      sourceRound: item._sourceRound || round,
      queryRun,
      sourceProviders: Array.isArray(item._sourceProviders)
        ? item._sourceProviders
        : ["brightdata"],
      sourceCount: Number(item._sourceCount || 1),
      lanes: Array.isArray(item._lanes)
        ? item._lanes
        : [item._queryLane || "person"],
      corroborated: Boolean(item._corroborated),
      corroboratingQueryRuns: Array.isArray(item._corroboratingQueryRuns)
        ? item._corroboratingQueryRuns
        : undefined,
      ablatedRequirementId:
        item._ablatedRequirementId || item.ablatedRequirementId,
      ablatedTerm: item._ablatedTerm || item.ablatedTerm,
    };

    const primaryKey = normalizedUrl || normalizeDedupeValue(canonicalUrl);
    if (primaryKey) evidenceByUrl.set(primaryKey, evidenceMeta);
    if (canonicalUrl && canonicalUrl !== primaryKey)
      evidenceByUrl.set(canonicalUrl, evidenceMeta);
    const linkedinKey = canonicalLinkedInIdentity(username || canonicalUrl);
    if (linkedinKey) {
      evidenceByUrl.set(linkedinKey, evidenceMeta);
      evidenceByUrl.set(`linkedin.com/in/${linkedinKey.slice("linkedin:".length)}`, evidenceMeta);
    }
    if (queryRun) queryRun.evidenceBlocks++;

    const handleCheck = checkHandleNameMismatch(fullName, canonicalUrl);
    const evidenceReasons = [
      `Verified profile dossier via Bright Data dataset: ${currentTitle} at ${currentCompany || "unspecified company"}`,
    ];
    if (handleCheck.mismatch && handleCheck.reason) {
      evidenceReasons.push(`[Identity Warning] ${handleCheck.reason}`);
    }

    datasetExtractedProfiles.push({
      id: `lead-${crypto.randomUUID()}`,
      fullName,
      currentTitle,
      currentCompany,
      company: currentCompany,
      headline: currentTitle,
      location,
      contactDetails: {
        linkedinUrl: normalizedUrl ? `https://${normalizedUrl}` : canonicalUrl,
        website: hit.current_company_website || "",
      },
      extractionConfidence: handleCheck.mismatch ? 7 : 10,
      sourceProvider: "brightdata",
      sourceRound: round,
      evidenceReasons,
      experiences: experienceArray,
      about: aboutText,
      _rawDossier: hit,
    });
  }

  // Parse standard LinkedIn SERP items deterministically in 0ms (no LLM required)
  const deterministicExtractedProfiles: any[] = [];
  const standardCandidateItems: any[] = [];

  for (const item of nonDatasetCandidateItems) {
    const parsed = parseDeterministicLinkedInProfile(item);
    if (parsed) {
      const canonicalUrl = item.url;
      const normalizedUrl =
        item._normalizedUrl || normalizeLinkedInUrl(canonicalUrl);
      const username =
        item._linkedinUsername || extractLinkedInUsername(canonicalUrl);
      const queryRun = item._queryRun as QueryRunStats | undefined;

      const evidenceBlock = buildCleanEvidence(item);
      const evidenceMeta: EvidenceMeta = {
        evidenceBlock,
        evidenceQuality: inferTavilyEvidenceQuality(item),
        sourceProvider: item.sourceProvider || "tavily",
        sourceUrl: canonicalUrl,
        sourceQuery: item._sourceQuery || "",
        sourceRound: item._sourceRound || round,
        queryRun,
        sourceProviders: Array.isArray(item._sourceProviders)
          ? item._sourceProviders
          : [item.sourceProvider || "tavily"],
        sourceCount: Number(item._sourceCount || 1),
        lanes: Array.isArray(item._lanes)
          ? item._lanes
          : [item._queryLane || "person"],
        corroborated: Boolean(item._corroborated),
        corroboratingQueryRuns: Array.isArray(item._corroboratingQueryRuns)
          ? item._corroboratingQueryRuns
          : undefined,
        ablatedRequirementId:
          item._ablatedRequirementId || item.ablatedRequirementId,
        ablatedTerm: item._ablatedTerm || item.ablatedTerm,
      };

      const primaryKey = normalizedUrl || normalizeDedupeValue(canonicalUrl);
      if (primaryKey) evidenceByUrl.set(primaryKey, evidenceMeta);
      if (canonicalUrl && canonicalUrl !== primaryKey)
        evidenceByUrl.set(canonicalUrl, evidenceMeta);
      const linkedinKey = canonicalLinkedInIdentity(username || canonicalUrl);
      if (linkedinKey) {
        evidenceByUrl.set(linkedinKey, evidenceMeta);
        evidenceByUrl.set(`linkedin.com/in/${linkedinKey.slice("linkedin:".length)}`, evidenceMeta);
      }
      if (queryRun) queryRun.evidenceBlocks++;

      deterministicExtractedProfiles.push({
        id: `lead-${crypto.randomUUID()}`,
        fullName: parsed.fullName,
        currentTitle: parsed.currentTitle,
        currentCompany: parsed.currentCompany,
        company: parsed.currentCompany,
        headline: parsed.headline || parsed.currentTitle,
        location: parsed.location || "",
        contactDetails: {
          linkedinUrl: normalizedUrl ? `https://${normalizedUrl}` : canonicalUrl,
          website: "",
        },
        extractionConfidence: parsed.extractionConfidence,
        sourceProvider: item.sourceProvider || "tavily",
        sourceRound: round,
        evidenceReasons: [
          `Deterministically parsed profile: ${parsed.fullName}, ${parsed.currentTitle}${parsed.currentCompany ? ` at ${parsed.currentCompany}` : ""}`,
        ],
        _extractedDeterministically: true,
      });
    } else {
      standardCandidateItems.push(item);
    }
  }

  if (datasetExtractedProfiles.length > 0 || deterministicExtractedProfiles.length > 0) {
    recordTrace({
      phase: "extraction",
      operation: "deterministic_profile_extract",
      status: "success",
      provider: "system",
      round,
      latencyMs: 0,
      counts: {
        datasetProfiles: datasetExtractedProfiles.length,
        deterministicSerpProfiles: deterministicExtractedProfiles.length,
        total: datasetExtractedProfiles.length + deterministicExtractedProfiles.length,
      },
      metadata: {
        stage: "extract",
        datasetCount: datasetExtractedProfiles.length,
        serpCount: deterministicExtractedProfiles.length,
      },
    });
  }

  if (deterministicExtractedProfiles.length > 0) {
    logEvent(
      `Round ${round}: Deterministically parsed ${deterministicExtractedProfiles.length}/${nonDatasetCandidateItems.length} LinkedIn profile(s) in 0ms without invoking LLM.`,
    );
  }

  if (
    standardCandidateItems.length === 0 &&
    (datasetExtractedProfiles.length > 0 || deterministicExtractedProfiles.length > 0)
  ) {
    logEvent(
      `Round ${round}: All candidate(s) resolved deterministically (${datasetExtractedProfiles.length} dataset, ${deterministicExtractedProfiles.length} SERP). Skipping extraction LLM.`,
    );
    return {
      extractedProfiles: [
        ...datasetExtractedProfiles,
        ...deterministicExtractedProfiles,
      ],
      evidenceByUrl,
      consecutiveFailedExtractionRounds: 0,
      brightDataProviderDisabled,
    };
  }

  const activeCandidateItems = standardCandidateItems;

  // 1. Thin page evidence upgrades via Bright Data rapid tool or Tavily Extract fallback
  const upgradeTargets = activeCandidateItems.filter((item: any) => {
    const url = String(item.url || "");
    return (
      url &&
      !isAuthwalledUrl(url) &&
      String(item.content || item.raw_content || "").length < 420
    );
  });
  const maxUpgradeUrls = Math.min(
    upgradeTargets.length,
    Math.max(
      1,
      Math.floor(Number(process.env.BRIGHTDATA_EVIDENCE_UPGRADE_MAX_URLS) || 8),
    ),
  );
  let remainingForTavilyExtract = upgradeTargets.slice(0, maxUpgradeUrls);

  if (
    remainingForTavilyExtract.length > 0 &&
    brightDataReady &&
    !brightDataProviderDisabled
  ) {
    const bdUpgradeStarted = Date.now();
    const targets = remainingForTavilyExtract.slice();
    const upgradeUrls = targets
      .map((item: any) => String(item.url || ""))
      .filter(Boolean);
    remainingForTavilyExtract = [];
    let upgraded = 0;
    let batchRequests = 0;
    let attemptedUpgradeTargets = 0;
    // Honor the reservation result: when the budget accepts fewer URLs, scrape
    // only that many and hand the rest back to the Tavily lane.
    const reservedScrapes = freeTierBudget.reserveBrightDataScrape(upgradeUrls.length);
    if (!creditReservationEnabled)
      recordProviderUsage("brightdata", upgradeUrls.length);
    let reservedRemaining = reservedScrapes;
    const reservedTargets = targets.filter((item: any) => {
      if (!String(item.url || "") || reservedRemaining <= 0) return false;
      reservedRemaining--;
      return true;
    });
    remainingForTavilyExtract.push(
      ...targets.filter((item: any) => !reservedTargets.includes(item)),
    );
    try {
      for (const batchTargets of chunkBrightDataBatchItems(reservedTargets)) {
        if (brightDataProviderDisabled) break;
        attemptedUpgradeTargets += batchTargets.length;
        batchRequests++;
        try {
          const batchUrls = batchTargets
            .map((item: any) => String(item.url || ""))
            .filter(Boolean);
          // Thread cancellation through: without it a cancelled session finishes every
          // remaining batch scrape and pays for results that are then discarded.
          const batchResults = await scrapeBatchAsMarkdown(
            batchUrls,
            undefined,
            state.abortController.signal,
          );
          const contentByUrl = new Map(
            batchResults.map((r) => [normalizeDedupeValue(r.url), r.content]),
          );
          for (const item of batchTargets) {
            const markdown = contentByUrl.get(
              normalizeDedupeValue(String(item.url || "")),
            );
            if (markdown && markdown.trim().length > 80) {
              item.raw_content = [item.raw_content, markdown]
                .filter(Boolean)
                .join("\n");
              item.content = [item.content, markdown.slice(0, 1800)]
                .filter(Boolean)
                .join("\n");
              item._evidenceUpgraded = true;
              upgraded++;
              stats.scout.brightDataEvidenceUpgrades =
                (stats.scout.brightDataEvidenceUpgrades || 0) + 1;
            } else {
              remainingForTavilyExtract.push(item);
            }
          }
        } catch (error: any) {
          const classified = classifyBrightDataError(error);
          if (classified.providerDisabled) {
            brightDataProviderDisabled = true;
            state.brightDataStats.providerDisabled++;
          }
          remainingForTavilyExtract.push(...batchTargets);
        }
      }
      if (attemptedUpgradeTargets < reservedTargets.length) {
        remainingForTavilyExtract.push(
          ...reservedTargets.slice(attemptedUpgradeTargets),
        );
      }
    } catch (error: any) {
      const classified = classifyBrightDataError(error);
      if (classified.providerDisabled) {
        brightDataProviderDisabled = true;
        state.brightDataStats.providerDisabled++;
      }
      // Only targets that were never attempted: reserving all of them would
      // re-queue already-upgraded items into the Tavily lane.
      remainingForTavilyExtract.push(
        ...reservedTargets.slice(attemptedUpgradeTargets),
      );
    }
    recordTrace({
      phase: "search",
      operation: "brightdata_batch_evidence_upgrade",
      status: upgraded > 0 ? "success" : "skipped",
      provider: "brightdata",
      round,
      latencyMs: Date.now() - bdUpgradeStarted,
      counts: {
        requestedUrls: upgradeUrls.length,
        batchRequests,
        upgradedUrls: upgraded,
        fallbackToTavily: remainingForTavilyExtract.length,
      },
      brightData: getTraceBrightDataStatus(),
    });
    if (upgraded > 0)
      logEvent(
        `Round ${round}: Bright Data batch-upgraded evidence for ${upgraded}/${upgradeUrls.length} thin pages.`,
      );
  }

  // Deduplicate URLs for Tavily extract to avoid redundant queries in one round (F7)
  const seenExtractUrls = new Set<string>();
  remainingForTavilyExtract = remainingForTavilyExtract.filter((item: any) => {
    const norm = normalizeDedupeValue(String(item?.url || ""));
    if (!norm || seenExtractUrls.has(norm)) return false;
    seenExtractUrls.add(norm);
    return true;
  });

  const acceptedUpgradeCount = freeTierBudget.reserveTavilyExtract(
    remainingForTavilyExtract.length,
  );
  if (acceptedUpgradeCount > 0 && hasTavilyKey()) {
    const upgradeUrls = remainingForTavilyExtract
      .slice(0, acceptedUpgradeCount)
      .map((item: any) => String(item.url));
    const upgradeCredits = Math.ceil(upgradeUrls.length / 5);
    if (creditReservationEnabled) {
      const monthlyReservation = reserveProviderUsage(
        "tavily",
        upgradeCredits,
        tavilyCapabilities.monthlyLimit,
      );
      if (!monthlyReservation.allowed) {
        logEvent(
          `Round ${round}: skipped Tavily extract after local monthly reservation.`,
        );
      } else {
        try {
          const extractedPages = await tavilyExtract(
            upgradeUrls,
            config.promptQuery,
            {
              extractDepth: "basic",
              chunksPerSource: 1,
              signal: state.abortController.signal,
            },
          );
          const contentByUrl = new Map(
            extractedPages.map((page) => [
              normalizeDedupeValue(page.url),
              page.rawContent,
            ]),
          );
          for (const item of remainingForTavilyExtract.slice(
            0,
            acceptedUpgradeCount,
          )) {
            const extracted = contentByUrl.get(normalizeDedupeValue(item.url));
            if (extracted) {
              item.raw_content = [item.raw_content, extracted]
                .filter(Boolean)
                .join("\n");
              item.content = [item.content, extracted.slice(0, 1800)]
                .filter(Boolean)
                .join("\n");
              item._evidenceUpgraded = true;
            }
          }
          stats.scout.lightweightEvidenceUpgrades += extractedPages.length;
          recordTrace({
            phase: "search",
            operation: "tavily_lightweight_extract",
            status: "success",
            provider: "tavily",
            round,
            counts: {
              requestedUrls: upgradeUrls.length,
              extractedUrls: extractedPages.length,
            },
            tavily: { searchDepth: "basic" },
          });
        } catch (error: any) {
          logEvent(
            `WARN: Lightweight Tavily evidence extraction failed: ${error.message || String(error)}`,
          );
          recordTrace({
            phase: "search",
            operation: "tavily_lightweight_extract",
            status: "error",
            provider: "tavily",
            round,
            error: { message: error.message || String(error) },
          });
        }
      }
    } else {
      recordProviderUsage("tavily", upgradeCredits);
      try {
        const extractedPages = await tavilyExtract(
          upgradeUrls,
          config.promptQuery,
          {
            extractDepth: "basic",
            chunksPerSource: 1,
            signal: state.abortController.signal,
          },
        );
        const contentByUrl = new Map(
          extractedPages.map((page) => [
            normalizeDedupeValue(page.url),
            page.rawContent,
          ]),
        );
        for (const item of remainingForTavilyExtract.slice(
          0,
          acceptedUpgradeCount,
        )) {
          const extracted = contentByUrl.get(normalizeDedupeValue(item.url));
          if (extracted) {
            item.raw_content = [item.raw_content, extracted]
              .filter(Boolean)
              .join("\n");
            item.content = [item.content, extracted.slice(0, 1800)]
              .filter(Boolean)
              .join("\n");
          }
        }
        stats.scout.lightweightEvidenceUpgrades += extractedPages.length;
        recordTrace({
          phase: "search",
          operation: "tavily_lightweight_extract",
          status: "success",
          provider: "tavily",
          round,
          counts: {
            requestedUrls: upgradeUrls.length,
            extractedUrls: extractedPages.length,
          },
          tavily: { searchDepth: "basic" },
        });
      } catch (error: any) {
        logEvent(
          `WARN: Lightweight Tavily evidence extraction failed: ${error.message || String(error)}`,
        );
        recordTrace({
          phase: "search",
          operation: "tavily_lightweight_extract",
          status: "error",
          provider: "tavily",
          round,
          error: { message: error.message || String(error) },
        });
      }
    }
  }

  // 2. Format evidence blocks
  let evidenceBlocks: string[] = [];

  for (const item of activeCandidateItems) {
    const url = item.url || "";
    const normalizedUrl = item._normalizedUrl || normalizeLinkedInUrl(url);
    const username = item._linkedinUsername || extractLinkedInUsername(url);
    const queryRun = item._queryRun as QueryRunStats | undefined;

    const sourceProvider: LeadSourceProvider =
      item.sourceProvider === "brightdata_search" ? "brightdata" : "tavily";
    const evidenceBlock = buildCleanEvidence(item);
    const evidenceQuality = inferTavilyEvidenceQuality(item);

    const evidenceMeta: EvidenceMeta = {
      evidenceBlock,
      evidenceQuality,
      sourceProvider,
      sourceUrl: url,
      sourceQuery: item._sourceQuery || "",
      sourceRound: item._sourceRound || round,
      queryRun,
      corroboratingQueryRuns: Array.isArray(item._corroboratingQueryRuns)
        ? item._corroboratingQueryRuns
        : undefined,
      sourceProviders: Array.isArray(item._sourceProviders)
        ? item._sourceProviders
        : [sourceProvider],
      sourceCount: Number(item._sourceCount || 1),
      lanes: Array.isArray(item._lanes)
        ? item._lanes
        : [item._queryLane || "person"],
      corroborated: Boolean(item._corroborated),
      ablatedRequirementId: item._ablatedRequirementId || item.ablatedRequirementId,
      ablatedTerm: item._ablatedTerm || item.ablatedTerm,
    };
    const primaryKey = normalizedUrl || normalizeDedupeValue(url);
    if (primaryKey) evidenceByUrl.set(primaryKey, evidenceMeta);
    if (url && url !== primaryKey) evidenceByUrl.set(url, evidenceMeta);
    const linkedinKey = canonicalLinkedInIdentity(username || url);
    if (linkedinKey) {
      evidenceByUrl.set(linkedinKey, evidenceMeta);
      evidenceByUrl.set(`linkedin.com/in/${linkedinKey.slice("linkedin:".length)}`, evidenceMeta);
    }
    if (queryRun) queryRun.evidenceBlocks++;
    evidenceBlocks.push(
      `--- PROFILE CANDIDATE ---\nSOURCE_PROVIDER: ${sourceProvider}\nLINK: ${normalizedUrl ? `https://${normalizedUrl}` : url}\n${evidenceBlock}\n\n`,
    );
  }

  // 3. Adaptive extraction evidence slicing
  const targetCeiling = Math.max(
    input.candidateCeiling || rerankPoolTarget,
    rerankPoolTarget,
  );
  const qualifiedCount = Array.isArray(state.qualifiedLeads)
    ? state.qualifiedLeads.length
    : 0;
  const remainingToTarget = Math.max(0, config.targetLimit - qualifiedCount);
  const isLateRoundDiet =
    round >= 2 &&
    (remainingToTarget <= 5 || qualifiedCount >= config.targetLimit);

  const neededPoolRemaining = isLateRoundDiet
    ? Math.max(4, Math.ceil(remainingToTarget * 1.5))
    : Math.max(15, targetCeiling - state.acceptedLeads.length);

  const neededEvidenceBlocks = isLateRoundDiet
    ? Math.max(6, Math.ceil(neededPoolRemaining * 1.8))
    : Math.max(16, Math.ceil(neededPoolRemaining * 1.8));

  if (evidenceBlocks.length > neededEvidenceBlocks) {
    logEvent(
      `Round ${round}: capped extraction evidence to top ${neededEvidenceBlocks}/${evidenceBlocks.length} blocks (${isLateRoundDiet ? `late-round diet: target needed ${remainingToTarget}` : `pool needed: ${neededPoolRemaining}`}).`,
    );
    const trimmedItems = activeCandidateItems.slice(neededEvidenceBlocks);
    for (const item of trimmedItems) {
      if (Array.isArray((item as any)._candidateKeys)) {
        for (const k of (item as any)._candidateKeys) {
          seenCandidateKeys.delete(k);
        }
      }
      const url = item.url || "";
      const normalizedUrl = item._normalizedUrl || normalizeLinkedInUrl(url);
      const linkedinKey = canonicalLinkedInIdentity(url || normalizedUrl);
      if (normalizedUrl) {
        seenCandidateKeys.delete(normalizedUrl);
        seenCandidateKeys.delete(`url:${normalizedUrl}`);
      }
      if (linkedinKey) {
        seenCandidateKeys.delete(linkedinKey);
        seenCandidateKeys.delete(linkedinKey.slice("linkedin:".length));
      }
      if (url) seenCandidateKeys.delete(url);
    }
    evidenceBlocks = evidenceBlocks.slice(0, neededEvidenceBlocks);
  }

  // 4. Token budget calculation and chunking
  const extractionChunkChars = boundedNumber(process.env.LEAD_EXTRACTION_CHUNK_CHARS, 8000, 1800, 16000);
  const configuredExtractionMaxTokens = boundedNumber(process.env.LEAD_EXTRACTION_MAX_TOKENS, 8000, 800, 16000);
  const providerTokenBudget = boundedNumber(process.env.LLM_PROVIDER_TOKEN_BUDGET, 64000, 4000, 250_000);
  const tokenSafetyMargin = boundedNumber(process.env.LLM_TOKEN_SAFETY_MARGIN, 400, 200, 2000);
  const extractionPromptPrefix = `Extract all distinct individuals and their professional profiles from the source-labeled evidence blocks below.

Rules:
- Extract every person who has a full name and an associated role, title, company, or headline.
- Do not invent data. Use empty strings for missing fields.
- Set contactDetails.linkedinUrl to the candidate's canonical LinkedIn profile URL from LINK or the snippet (e.g. https://linkedin.com/in/username). Never synthesize, invent, or guess a LinkedIn profile URL from a LinkedIn post, pulse, feed, or redirect URL; only use an explicit /in/ profile URL present in LINK or the snippet. If LINK is a company website, article, or LinkedIn post without an explicit personal /in/ profile URL, leave contactDetails.linkedinUrl empty.
- If LINK is not a LinkedIn URL or is missing, leave contactDetails.linkedinUrl empty.
- Preserve SOURCE_PROVIDER as sourceProvider.
- Add evidenceReasons as 1 short factual summary of the person's role/company from the snippet.
- Do not filter out individuals or evaluate subjective criteria; extract all visible professional entities faithfully.

Evidence:
`;
  const structuredPromptOverheadTokens =
    estimateTokenCount(extractionPromptPrefix) +
    estimateTokenCount(EXTRACTION_SYSTEM_PROMPT) +
    estimateTokenCount(JSON.stringify(bulkLeadsArraySchema)) +
    500;
  const evidenceTokenBudget = Math.max(
    1500,
    Math.min(
      Math.floor(extractionChunkChars / 4),
      providerTokenBudget -
        configuredExtractionMaxTokens -
        tokenSafetyMargin -
        structuredPromptOverheadTokens,
    ),
  );
  const maxBlocksPerChunk = boundedNumber(process.env.LEAD_EXTRACTION_MAX_BLOCKS_PER_CHUNK, 3, 2, 6);
  const chunks = chunkEvidenceBlocksByTokenBudget(
    evidenceBlocks,
    evidenceTokenBudget,
    maxBlocksPerChunk,
  );
  logEvent(
    `Round ${round}: extracting ${chunks.length} token-budgeted evidence batches (max evidence tokens: ${evidenceTokenBudget}, max candidates/batch: ${maxBlocksPerChunk}).`,
  );
  recordTrace({
    phase: "extraction",
    operation: "chunk_evidence",
    status: "info",
    provider: "system",
    round,
    counts: { chunks: chunks.length, evidenceBlocks: evidenceBlocks.length },
    metadata: {
      evidenceTokenBudget,
      providerTokenBudget,
      configuredMaxOutputTokens: configuredExtractionMaxTokens,
    },
  });

  let extractionFailuresThisRound = 0;
  let roundExtractedOutputTokens = 0;
  const roundExtractionMaxOutputTokens = boundedNumber(
    process.env.LEAD_EXTRACTION_ROUND_MAX_TOKENS,
    250_000,
    8000,
    1_000_000,
  );
  const extractionTasks = chunks.map((chunk, idx) => async () => {
    const chunkIndex = idx + 1;
    if (roundExtractedOutputTokens >= roundExtractionMaxOutputTokens) {
      logEvent(
        `Round ${round}: extraction chunk ${chunkIndex}/${chunks.length} skipped; reached round output token ceiling (${roundExtractedOutputTokens.toLocaleString()} >= ${roundExtractionMaxOutputTokens.toLocaleString()}).`,
      );
      return [];
    }
    const extractionStarted = Date.now();
    const prompt = `${extractionPromptPrefix}${chunk}`;
    const extractionProviderAttempts: LLMProviderAttempt[] = [];
    let extractionUsage: LLMUsage | undefined;
    const estimatedStructuredInputTokens =
      estimateTokenCount(prompt) +
      estimateTokenCount(EXTRACTION_SYSTEM_PROMPT) +
      estimateTokenCount(JSON.stringify(bulkLeadsArraySchema)) +
      500;
    const outputTokenBudget = fitOutputTokenBudget({
      configuredMaxTokens: configuredExtractionMaxTokens,
      estimatedInputTokens: estimatedStructuredInputTokens,
      totalTokenBudget: providerTokenBudget,
      safetyTokens: tokenSafetyMargin,
      minimumOutputTokens: 800,
    });
    try {
      const chunkRetryMax = Math.min(
        Math.max(Number(process.env.LEAD_EXTRACTION_CHUNK_RETRIES ?? 1), 0),
        2,
      );
      const extractionTimeoutMs = Math.max(
        30_000,
      
        Number(process.env.LLM_EXTRACTION_TIMEOUT_MS || 120_000),
      );
      const extracted = await runWithTransientRetry(
        () =>
          openAIStructured<any[]>(
            prompt,
            bulkLeadsArraySchema,
            EXTRACTION_SYSTEM_PROMPT,
            {
              maxTokens: outputTokenBudget,
              temperature: 0.0,
              circuitBreaker: llmCircuitBreaker,
              signal: state.abortController.signal,
              // Inherits TASK_REASONING_EFFORT["extraction"] ("low") for fast, deterministic parsing.
              // No routingTier here: extraction is engine work and stays on the primary provider (Byesu).
              // A "fast" tier without a provider order is inert anyway.
              timeoutMs: extractionTimeoutMs,
              metadata: {
                stage: "extraction",
                chunkIndex,
                chunkTotal: chunks.length,
                chunkSize: chunk.length,
                blockCount:
                  (chunk.match(/--- PROFILE CANDIDATE ---/g) || []).length || 1,
                sessionId: config.sessionId,
              },
              onProviderAttempt: (attempt) =>
                extractionProviderAttempts.push(attempt),
              onUsage: (usage) => {
                extractionUsage = usage;
              },
            },
          ),
        {
          attempts: chunkRetryMax + 1,
          baseDelayMs: 1500,
          signal: state.abortController.signal,
          onRetry: (nextAttempt, delayMs, error) => {
            logEvent(
              `Round ${round}, chunk ${chunkIndex}: transient LLM error (${error instanceof Error ? error.message : String(error)}); retry ${nextAttempt} in ${delayMs}ms.`,
            );
            recordTrace({
              phase: "extraction",
              operation: "llm_extract_chunk_retry",
              status: "info",
              provider: "llm",
              round,
              chunk: {
                index: chunkIndex,
                total: chunks.length,
                inputChars: chunk.length,
              },
              metadata: { nextAttempt, delayMs },
            });
          },
        },
      );
      const rawExtractedLeads = Array.isArray(extracted) ? extracted : [];
      const extractedLeads = rawExtractedLeads.filter(
        (lead): lead is Record<string, any> => !!lead && typeof lead === "object",
      );
      for (const lead of extractedLeads) {
        const url = lead.contactDetails?.linkedinUrl || lead.sourceUrl || "";
        const linkedinKey = canonicalLinkedInIdentity(url);
        const normalized = normalizeLinkedInUrl(url);
        if (linkedinKey) {
          seenCandidateKeys.add(linkedinKey);
          seenCandidateKeys.add(linkedinKey.slice("linkedin:".length));
        }
        if (normalized) seenCandidateKeys.add(normalized);
      }
      const successfulAttempt = extractionProviderAttempts.find(
        (a) => a.status === "success",
      );
      const resolvedModel =
        extractionUsage?.model ||
        successfulAttempt?.actualModel ||
        successfulAttempt?.model ||
        getPrimaryLLMModel();
      const latency = Date.now() - extractionStarted;
      const tokens = extractionUsage?.totalTokens;
      if (extractionUsage?.outputTokens) {
        roundExtractedOutputTokens += extractionUsage.outputTokens;
      }
      logEvent(
        `[LLM 200 OK] ${successfulAttempt?.provider || "LLM"} \u00b7 model: ${resolvedModel} \u00b7 ${formatLatencySeconds(latency)}${tokens ? ` \u00b7 ${tokens.toLocaleString()} tok` : ""} [Extraction Chunk ${chunkIndex}/${chunks.length}: ${extractedLeads.length} leads]`,
      );

      const verboseDebugLogs =
        process.env.LEAD_SEARCH_VERBOSE_DEBUG_LOGS === "true";
      const debugLogCap = verboseDebugLogs ? 500 : 100;
      if (state.debugLogs.length >= debugLogCap) {
        state.debugLogs.splice(0, state.debugLogs.length - (debugLogCap - 1));
      }
      state.debugLogs.push(
        verboseDebugLogs
          ? {
              timestamp: new Date().toISOString(),
              type: "llm_request",
              label: `extraction_round_${round}_chunk_${chunkIndex}`,
              model: resolvedModel,
              prompt,
              systemInstruction: EXTRACTION_SYSTEM_PROMPT,
              response: JSON.parse(JSON.stringify(extractedLeads)),
            }
          : {
              timestamp: new Date().toISOString(),
              type: "llm_request",
              label: `extraction_round_${round}_chunk_${chunkIndex}`,
              model: resolvedModel,
              promptLength: prompt.length,
              promptPreview: prompt.slice(0, 400),
              extractedCount: extractedLeads.length,
              response: extractedLeads.map((l: any) => ({
                fullName: l.fullName,
                currentTitle: l.currentTitle,
                currentCompany: l.currentCompany,
                sourceUrl: l.sourceUrl,
              })),
            },
      );
      recordTrace({
        phase: "extraction",
        operation: "llm_extract_chunk",
        status: "success",
        provider: "llm",
        model: resolvedModel,
        round,
        chunk: {
          index: chunkIndex,
          total: chunks.length,
          inputChars: chunk.length,
        },
        latencyMs: latency,
        counts: { extractedProfiles: extractedLeads.length },
        promptVersion: EXTRACT_PROMPT_VERSION,
        llm: summarizeLLM(
          "extraction",
          prompt,
          extractedLeads,
          latency,
          0,
          extractionProviderAttempts,
          extractionUsage,
          EXTRACT_PROMPT_VERSION,
        ),
        metadata: {
          promptVersion: EXTRACT_PROMPT_VERSION,
          estimatedStructuredInputTokens,
          outputTokenBudget,
          providerTokenBudget,
        },
      });
      if (extractedLeads.length === 0) {
        // Empty 200 OK array means the chunk held no qualifying profiles, not an LLM outage.
        // Only thrown errors in catch() below increment extractionFailuresThisRound.
        noteRejection("llm_extraction_empty");
      }
      return extractedLeads;
    } catch (e: any) {
      extractionFailuresThisRound++;
      const failedAttempt = extractionProviderAttempts[extractionProviderAttempts.length - 1];
      const failedModel = failedAttempt?.actualModel || failedAttempt?.model;
      recordTrace({
        phase: "extraction",
        operation: "llm_extract_chunk",
        status: "error",
        provider: "llm",
        model: failedModel,
        round,
        chunk: {
          index: chunkIndex,
          total: chunks.length,
          inputChars: chunk.length,
        },
        latencyMs: Date.now() - extractionStarted,
        error: { message: e.message || String(e) },
        promptVersion: EXTRACT_PROMPT_VERSION,
        llm: summarizeLLM(
          "extraction",
          prompt,
          "",
          Date.now() - extractionStarted,
          0,
          extractionProviderAttempts,
          extractionUsage,
          EXTRACT_PROMPT_VERSION,
        ),
        metadata: {
          promptVersion: EXTRACT_PROMPT_VERSION,
          estimatedStructuredInputTokens,
          outputTokenBudget,
          providerTokenBudget,
        },
      });
      logEvent(
        `[LLM ERROR] Extraction chunk ${chunkIndex}/${chunks.length} failed: ${e.message}`,
      );
      state.debugLogs.push({
        timestamp: new Date().toISOString(),
        type: "llm_error",
        label: `extraction_round_${round}_chunk_${chunkIndex}`,
        prompt,
        error: e.message,
      });
      return [];
    }
  });

  // Ceiling of 8 matches the primary provider slot count: provider slots bound real
  // concurrency, so a lower code ceiling would idle slots during extraction waves.
  // Defaults to 4 for parallel micro-chunk execution.
  const extractionConcurrency = Math.max(
    Math.min(
      Math.max(
        Number(
          config.extractionConcurrency ||
            process.env.LEAD_EXTRACTION_CONCURRENCY || 8,
        ),
        1,
      ),
      8,
    ),
    1,
  );
  const extractionResults = await runProviderQueue(
    extractionTasks.map((run, index) => ({
      id: `${config.sessionId}:extraction:r${round}:chunk${index + 1}`,
      priority: extractionTasks.length - index,
      run,
    })),
    {
      concurrency: extractionConcurrency,
      signal: state.abortController.signal,
    },
  );

  if (
    chunks.length > 0 &&
    extractionFailuresThisRound === chunks.length &&
    deterministicExtractedProfiles.length === 0 &&
    datasetExtractedProfiles.length === 0
  ) {
    consecutiveFailedExtractionRounds++;
  } else if (
    (chunks.length > 0 && extractionFailuresThisRound < chunks.length) ||
    deterministicExtractedProfiles.length > 0 ||
    datasetExtractedProfiles.length > 0
  ) {
    consecutiveFailedExtractionRounds = 0;
  }

  if (consecutiveFailedExtractionRounds >= failedExtractionRoundsBeforeStop) {
    logEvent(
      `Stopping after ${consecutiveFailedExtractionRounds} consecutive rounds where every LLM extraction batch failed.`,
    );
    recordTrace({
      phase: "extraction",
      operation: "llm_circuit_breaker_stop",
      status: "error",
      provider: "system",
      round,
      error: {
        message: `All LLM providers failed for ${consecutiveFailedExtractionRounds} consecutive extraction rounds.`,
      },
    });
    return {
      extractedProfiles: [
        ...datasetExtractedProfiles,
        ...deterministicExtractedProfiles,
      ],
      evidenceByUrl,
      consecutiveFailedExtractionRounds,
      brightDataProviderDisabled,
      stopReason: "llm_unavailable",
    };
  }

  const standardProfiles = extractionResults
    .flat()
    .filter((lead): lead is Record<string, any> => !!lead && typeof lead === "object")
    .map((lead: any) => {
    if (lead?.contactDetails?.linkedinUrl) {
      const unwrapped = unwrapRedirectUrl(lead.contactDetails.linkedinUrl);
      const canonical = toCanonicalLinkedInProfileUrl(unwrapped);
      if (canonical) {
        lead.contactDetails.linkedinUrl = canonical;
      }
      const handle = getLinkedInHandle(lead.contactDetails.linkedinUrl);
      const rawMatch = lead.contactDetails.linkedinUrl.match(/linkedin\.com\/in\/([^/?#]+)/i);
      const rawSegment = rawMatch?.[1] ? decodeURIComponent(rawMatch[1]).replace(/[.,;:)\]]+$/, "").trim().toLowerCase() : "";
      const effectiveHandle = handle || rawSegment;
      const rawComp = lead.currentCompany ? cleanCompanyNameFromUrlOrTitle(lead.currentCompany, lead.headline || lead.currentTitle) : "";
      const isDomainHandle = !isValidLinkedInHandle(effectiveHandle) || /\.(?:com|org|net|io|ai|co|app|tech|dev|edu|gov|xyz|biz|info|de|uk|ca|fr|in|me|online|site)$/i.test(effectiveHandle);
      const isCompanyHandle = isCompanyProfileLead(lead, effectiveHandle, rawComp);

      if (isDomainHandle || isCompanyHandle) {
        if (isDomainHandle && !lead.contactDetails.website && /\.(?:com|org|net|io|ai|co|app|tech|dev|edu|gov|xyz|biz|info|de|uk|ca|fr|in|me|online|site)$/i.test(effectiveHandle)) {
          lead.contactDetails.website = `https://${effectiveHandle}`;
        }
        lead.contactDetails.linkedinUrl = "";
      } else {
        const handleCheck = checkHandleNameMismatch(lead.fullName, lead.contactDetails.linkedinUrl);
        if (handleCheck.mismatch && handleCheck.reason) {
          if (!Array.isArray(lead.evidenceReasons)) lead.evidenceReasons = [];
          lead.evidenceReasons.push(`[Identity Warning] ${handleCheck.reason}`);
        }
      }
    }
    if (lead?.currentCompany) {
      lead.currentCompany = cleanCompanyNameFromUrlOrTitle(lead.currentCompany, lead.headline || lead.currentTitle);
      // Cross-company binding: if currentTitle explicitly says "Co-founder at Botify AI Agency"
      // and currentCompany shares zero tokens with it (e.g. past employer "Playtech"), prefer the title's firm.
      const titleForCompany = String(lead.currentTitle || "").trim();
      const titleAtMatch = titleForCompany.match(
        /\b(?:co-?founder|founder|owner|ceo|managing\s+director|president)\s+(?:at|@|of)\s+([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Za-z0-9&.'-]+){0,4})/,
      );
      if (titleAtMatch?.[1]) {
        const titleFirm = cleanCompanyNameFromUrlOrTitle(
          titleAtMatch[1].replace(/\s*[-|,;].*$/, "").trim(),
          titleForCompany,
        );
        if (titleFirm && titleFirm.length >= 3) {
          const curToks = lead.currentCompany.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t: string) => t.length >= 3 && !/^(?:the|inc|llc|ltd|pty|corp|group|company|agency|studio|ai)$/.test(t));
          const tfLower = titleFirm.toLowerCase();
          const hasOverlap = curToks.length > 0 && curToks.some((t: string) => tfLower.includes(t));
          const isNonCompanyAt =
            /^(?:stealth|stealth mode|remote|freelance|independent|self[- ]employed|san francisco|new york|los angeles|austin|chicago|boston|miami|seattle|denver|atlanta|dallas|houston|london|manchester|toronto|vancouver|sydney|melbourne|brisbane|berlin|munich|dublin|singapore|dubai|paris|amsterdam|united states|united kingdom|usa|uk|canada|australia|germany|india|europe)$/i.test(
              titleFirm,
            );
          if (!hasOverlap && !isNonCompanyAt) {
            lead.currentCompany = titleFirm;
          }
        }
      }
      lead.company = lead.currentCompany;
      if (companyEqualsLocation(lead.currentCompany, lead.location)) {
        lead.currentCompany = "";
        lead.company = "";
      }
    }
    return lead;
  });
  const extractedProfiles = [
    ...datasetExtractedProfiles,
    ...deterministicExtractedProfiles,
    ...standardProfiles,
  ].map((lead: any) => {
    if (lead?.contactDetails?.linkedinUrl) {
      const handle = getLinkedInHandle(lead.contactDetails.linkedinUrl);
      const rawMatch = lead.contactDetails.linkedinUrl.match(/linkedin\.com\/in\/([^/?#]+)/i);
      const rawSegment = rawMatch?.[1] ? decodeURIComponent(rawMatch[1]).replace(/[.,;:)\]]+$/, "").trim().toLowerCase() : "";
      const effectiveHandle = handle || rawSegment;
      const rawComp = lead.currentCompany ? cleanCompanyNameFromUrlOrTitle(lead.currentCompany, lead.headline || lead.currentTitle) : "";
      const isDomainHandle = !isValidLinkedInHandle(effectiveHandle) || /\.(?:com|org|net|io|ai|co|app|tech|dev|edu|gov|xyz|biz|info|de|uk|ca|fr|in|me|online|site)$/i.test(effectiveHandle);
      const isCompanyHandle = isCompanyProfileLead(lead, effectiveHandle, rawComp);

      if (isDomainHandle || isCompanyHandle) {
        if (isDomainHandle && !lead.contactDetails.website && /\.(?:com|org|net|io|ai|co|app|tech|dev|edu|gov|xyz|biz|info|de|uk|ca|fr|in|me|online|site)$/i.test(effectiveHandle)) {
          lead.contactDetails.website = `https://${effectiveHandle}`;
        }
        lead.contactDetails.linkedinUrl = "";
      }
    }
    return lead;
  });
  return {
    extractedProfiles,
    evidenceByUrl,
    consecutiveFailedExtractionRounds,
    brightDataProviderDisabled,
  };
}
