/**
 * Hybrid Engine Coordinator (Account-First + Classic Backstop).
 *
 * Bridges the strengths of both discovery engines without undermining either:
 *   1. Account-First runs first for 0ms SQL reuse of verified orgs, up-front
 *      business-model filtering, zero-thinking Fact-Card ingest, and brief-relative
 *      match_scores.
 *   2. Classic handles shortfalls (solo founders, stealth/LinkedIn-only leads,
 *      novel geos/niches), multi-turn contract deltas, and checkpoint resumes.
 *   3. Classic's newly persisted winners feed BACK into accounts, account_facts,
 *      leads.account_id, and match_scores so future Account-First runs compound.
 */
import {
  getAccountByCanonicalName,
  getAccountByDomain,
  getAccountFacts,
  getLeadsDb,
  linkLeadAccountId,
  upsertAccount,
  upsertAccountFacts,
  upsertMatchScoresBatch,
  type StoredAccount,
} from "../../db.js";
import { canonicalLinkedInIdentity } from "../../services/linkedinEvidence.js";
import { normalizeCompanyName } from "../../../src/utils/leadDedupe.js";
import { isFlagEnabled } from "../featureFlags.js";
import {
  extractRootDomain,
  inferCountryFromLocationOrLinkedIn,
  KNOWN_TOOL_KEYS,
  normalizeBusinessModelLabel,
  resolveCanonicalAccountKey,
} from "./accountKey.js";
import { backfillAccountGraphFromLegacy } from "./backfill.js";
import { classifyTitleToSeniority } from "./factCardExtractor.js";
import {
  compileIcpSpec,
  evaluateAccountAgainstIcp,
  evaluatePersonAgainstIcp,
  type PersonFactCard,
} from "./icpSpec.js";

export type SeedCheckResult = {
  ran: boolean;
  accountsCreatedOrUpdated: number;
  leadsLinked: number;
};

export type ClassicSyncSummary = {
  icpId: string;
  accountsSynced: number;
  factsWritten: number;
  leadsLinked: number;
  matchScoresWritten: number;
};

export function shouldRunAccountFirst(options: {
  initialCheckpoint?: unknown;
  parentSessionId?: string;
  skipAccountFirst?: boolean;
}): boolean {
  if (!isFlagEnabled.accountFirstEngine()) return false;
  if (options.initialCheckpoint) return false;
  if (options.parentSessionId) return false;
  if (options.skipAccountFirst) return false;
  return true;
}

/**
 * Lazily seeds the Account Graph from legacy company_profiles the first time
 * a populated database runs with an empty accounts table. Checks SQLite counts
 * rather than a module-level boolean so tests using fresh DBs stay isolated.
 */
export function ensureAccountGraphSeeded(
  logEvent?: (msg: string) => void,
): SeedCheckResult {
  const log = logEvent || (() => {});
  try {
    const db = getLeadsDb();
    const accountCount = Number(
      (db.prepare("SELECT COUNT(*) as c FROM accounts").get() as { c?: number } | undefined)?.c || 0,
    );
    if (accountCount > 0) {
      return { ran: false, accountsCreatedOrUpdated: 0, leadsLinked: 0 };
    }
    const profileCount = Number(
      (db.prepare("SELECT COUNT(*) as c FROM company_profiles").get() as { c?: number } | undefined)?.c || 0,
    );
    if (profileCount === 0) {
      return { ran: false, accountsCreatedOrUpdated: 0, leadsLinked: 0 };
    }
    const report = backfillAccountGraphFromLegacy();
    log(
      `[Hybrid] Lazy Account Graph seed complete: ${report.accountsCreatedOrUpdated} accounts, ${report.factsWritten} facts, ${report.leadsLinked}/${report.leadsRead} leads linked.`,
    );
    return {
      ran: true,
      accountsCreatedOrUpdated: report.accountsCreatedOrUpdated,
      leadsLinked: report.leadsLinked,
    };
  } catch (err: any) {
    log(`[Hybrid] Account Graph lazy seed skipped (non-fatal): ${err?.message || err}`);
    return { ran: false, accountsCreatedOrUpdated: 0, leadsLinked: 0 };
  }
}

/**
 * Extracts exact deduplication keys from Account-First persisted leads so the
 * Classic backstop never re-searches or duplicates already-won leads.
 * Prefers exact LinkedIn/email identities; falls back to fullName only when no
 * stronger identifier exists to avoid common-name false collisions.
 */
export function extractExclusionKeysFromLeads(leads: any[]): string[] {
  const out = new Set<string>();
  for (const lead of leads || []) {
    if (!lead) continue;
    const liUrl = String(
      lead?.profile?.contactDetails?.linkedinUrl ||
        lead?.contactDetails?.linkedinUrl ||
        lead?.sourceUrl ||
        "",
    ).trim();
    const email = String(
      lead?.profile?.contactDetails?.email ||
        lead?.contactDetails?.email ||
        lead?.email ||
        "",
    )
      .trim()
      .toLowerCase();
    const liKey = canonicalLinkedInIdentity(liUrl);
    if (liKey) out.add(liKey);
    if (email && email.includes("@")) out.add(`email:${email}`);
    if (!liKey && !email) {
      const name = String(lead?.fullName || lead?.profile?.fullName || "").trim();
      if (name) out.add(name);
    }
  }
  return Array.from(out);
}

/**
 * Merges Account-First prefix leads with Classic backstop leads while preserving
 * order and deduplicating by persisted id (or canonical LinkedIn identity).
 */
export function mergeHybridLeads<T extends Record<string, any>>(
  accountFirstLeads: T[],
  classicLeads: T[],
): T[] {
  const merged: T[] = [];
  const seenIds = new Set<string>();
  const seenLi = new Set<string>();
  for (const lead of [...(accountFirstLeads || []), ...(classicLeads || [])]) {
    if (!lead) continue;
    const id = String(lead.id || "").trim();
    const liUrl = String(
      lead?.profile?.contactDetails?.linkedinUrl ||
        lead?.contactDetails?.linkedinUrl ||
        lead?.sourceUrl ||
        "",
    ).trim();
    const liKey = canonicalLinkedInIdentity(liUrl);
    if (id && seenIds.has(id)) continue;
    if (liKey && seenLi.has(liKey)) continue;
    if (id) seenIds.add(id);
    if (liKey) seenLi.add(liKey);
    merged.push(lead);
  }
  return merged;
}

/**
 * Feeds newly persisted Classic leads back into the Account Graph without
 * mutating any human CRM workflow fields or downgrading verified accounts.
 */
export async function syncClassicLeadsIntoAccountGraph(input: {
  brief: string;
  leads: any[];
  sessionId?: string;
  logEvent?: (msg: string) => void;
}): Promise<ClassicSyncSummary> {
  const log = input.logEvent || (() => {});
  const leads = Array.isArray(input.leads) ? input.leads : [];
  if (leads.length === 0) {
    return {
      icpId: "",
      accountsSynced: 0,
      factsWritten: 0,
      leadsLinked: 0,
      matchScoresWritten: 0,
    };
  }

  const spec = await compileIcpSpec(input.brief, {
    useLlm: false,
    sessionId: input.sessionId,
  });

  let accountsSynced = 0;
  let factsWritten = 0;
  let leadsLinked = 0;
  const matchRows: Parameters<typeof upsertMatchScoresBatch>[0] = [];
  const seenAccounts = new Set<string>();

  for (const lead of leads) {
    if (!lead || !lead.id) continue;
    const profile = lead.profile || {};
    const attribution = lead.companyAttribution || profile.companyAttribution || {};
    const rawCompany = String(
      profile.currentCompany ||
        lead.currentCompany ||
        lead.company ||
        attribution.companyName ||
        "",
    ).trim();
    const rawWebsite = String(
      attribution.companyDomain ||
        lead.companyDomain ||
        profile.contactDetails?.website ||
        lead.contactDetails?.website ||
        profile.companyWebsite ||
        "",
    ).trim();
    const domain = extractRootDomain(rawWebsite);
    const fullName = String(lead.fullName || profile.fullName || "").trim();

    let account: StoredAccount | null = domain
      ? getAccountByDomain(domain)
      : rawCompany
        ? getAccountByCanonicalName(normalizeCompanyName(rawCompany))
        : null;

    // Never mutate blocked accounts.
    if (account?.orgStatus === "blocked") continue;

    const attrModel = normalizeBusinessModelLabel(attribution.businessModel);
    const attrIndustry = String(attribution.industry || "").trim() || null;
    const attrOffering = String(attribution.primaryOffering || "").trim() || null;
    const attrQuote = String(
      attribution.verbatimEvidenceQuote || attribution.evidenceQuote || "",
    ).trim();
    const attrVerified = Boolean(attribution.quoteVerified || attrQuote.length >= 12);
    const location = String(profile.location || lead.location || "").trim();
    const liUrl = String(
      profile.contactDetails?.linkedinUrl || lead.contactDetails?.linkedinUrl || lead.sourceUrl || "",
    ).trim();
    const inferredCountry = inferCountryFromLocationOrLinkedIn(location, liUrl);

    const resolved = !account
      ? resolveCanonicalAccountKey({ domain, companyName: rawCompany, fullName })
      : null;

    if (account || resolved) {
      const targetOrgStatus: "verified" | "provisional" =
        account?.orgStatus === "verified" || (attrModel && attrVerified)
          ? "verified"
          : "provisional";
      const safeBusinessModel =
        account?.orgStatus === "verified" && account.businessModel && !attrVerified
          ? account.businessModel
          : attrModel || account?.businessModel || null;
      const safeIndustry =
        account?.orgStatus === "verified" && account.industry && !attrVerified
          ? account.industry
          : attrIndustry || account?.industry || null;
      const stored = upsertAccount({
        accountId: account ? account.accountId : resolved!.accountId,
        rootDomain: domain || account?.rootDomain || resolved?.rootDomain || null,
        canonicalName: account?.canonicalName || resolved!.canonicalName,
        displayName: account?.displayName || resolved!.displayName,
        businessModel: safeBusinessModel,
        industry: safeIndustry,
        hqCountry: account?.hqCountry || inferredCountry || null,
        primaryOffering: attrOffering || account?.primaryOffering || null,
        orgStatus: targetOrgStatus,
        sourceUrl:
          attribution.sourceUrl ||
          account?.sourceUrl ||
          (domain ? `https://${domain}` : null),
        ttlDays: 90,
      });
      account = stored;
      if (!seenAccounts.has(stored.accountId)) {
        seenAccounts.add(stored.accountId);
        accountsSynced++;
      }

      const facts: Parameters<typeof upsertAccountFacts>[0] = [];
      if (attrModel) {
        facts.push({
          accountId: stored.accountId,
          factKey: "business_model",
          factValue: attrModel,
          confidence: attrVerified ? 0.9 : 0.6,
          evidenceQuote: attrQuote,
          quoteVerified: attrVerified,
          sourceUrl: attribution.sourceUrl || stored.sourceUrl,
          extractorVersion: "classic-sync-v1",
          ttlDays: 90,
        });
      }
      if (attrIndustry) {
        facts.push({
          accountId: stored.accountId,
          factKey: "industry",
          factValue: attrIndustry.toLowerCase(),
          confidence: attrVerified ? 0.85 : 0.55,
          evidenceQuote: attrQuote,
          quoteVerified: attrVerified,
          sourceUrl: attribution.sourceUrl || stored.sourceUrl,
          extractorVersion: "classic-sync-v1",
          ttlDays: 90,
        });
      }
      const rawIntent = lead.companyIntentEvidence ?? profile.companyIntentEvidence;
      if (Array.isArray(rawIntent)) {
        for (const ev of rawIntent.slice(0, 5)) {
          const quote = String(ev?.excerpt || ev?.quote || ev?.snippet || "").trim();
          if (quote.length < 10) continue;
          const label = String(ev?.signal || ev?.category || "intent").trim().toLowerCase();
          if (!label) continue;
          facts.push({
            accountId: stored.accountId,
            factKey: `intent:${label.slice(0, 40)}`,
            factValue: "true",
            confidence: 0.75,
            evidenceQuote: quote.slice(0, 400),
            quoteVerified: true,
            sourceUrl: ev?.url || stored.sourceUrl,
            extractorVersion: "classic-sync-v1",
            ttlDays: 30,
          });
        }
      } else if (rawIntent && typeof rawIntent === "object") {
        const buyingSignals = Array.isArray(rawIntent.buyingSignals)
          ? rawIntent.buyingSignals
          : [];
        const evidenceUrl =
          typeof rawIntent.sourceUrl === "string" ? rawIntent.sourceUrl : stored.sourceUrl;
        for (const sig of buyingSignals.slice(0, 5)) {
          const text = String(sig || "").trim();
          if (text.length < 4) continue;
          facts.push({
            accountId: stored.accountId,
            factKey: `intent:${text.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 40)}`,
            factValue: "true",
            confidence: rawIntent.evidenceQuality === "good" ? 0.8 : 0.65,
            evidenceQuote: text.slice(0, 400),
            quoteVerified: rawIntent.evidenceQuality === "good",
            sourceUrl: evidenceUrl,
            extractorVersion: "classic-sync-v1",
            ttlDays: 30,
          });
        }
      }
      const techHints = Array.isArray(profile.techStackHints)
        ? profile.techStackHints
        : Array.isArray(lead.techStackHints)
          ? lead.techStackHints
          : [];
      for (const rawHint of techHints.slice(0, 8)) {
        const hint = String(rawHint || "").trim().toLowerCase();
        if (!hint || hint.length < 2) continue;
        const factKey = KNOWN_TOOL_KEYS.has(hint)
          ? `uses_tool:${hint}`
          : hint === "hiring" || hint === "recruiting"
            ? "hiring"
            : `capability:${hint.replace(/\s+/g, "_").slice(0, 48)}`;
        facts.push({
          accountId: stored.accountId,
          factKey,
          factValue: "true",
          confidence: 0.72,
          evidenceQuote: String(attrQuote || `${fullName} - ${rawHint}`).slice(0, 240),
          quoteVerified: attrVerified,
          sourceUrl: liUrl || stored.sourceUrl,
          extractorVersion: "classic-sync-v1",
          ttlDays: 60,
        });
      }
      const careerSignals = Array.isArray(profile.careerSignals)
        ? profile.careerSignals
        : Array.isArray(lead.careerSignals)
          ? lead.careerSignals
          : [];
      for (const rawSig of careerSignals.slice(0, 4)) {
        const sig = String(rawSig || "").trim();
        if (sig.length < 10) continue;
        facts.push({
          accountId: stored.accountId,
          factKey: "signal:career",
          factValue: sig.slice(0, 80).toLowerCase(),
          confidence: 0.7,
          evidenceQuote: sig.slice(0, 240),
          quoteVerified: false,
          sourceUrl: liUrl || stored.sourceUrl,
          extractorVersion: "classic-sync-v1",
          ttlDays: 60,
        });
      }
      if (facts.length > 0) {
        factsWritten += upsertAccountFacts(facts);
      }

      if (linkLeadAccountId(String(lead.id), stored.accountId)) {
        leadsLinked++;
      }
      lead.accountId = stored.accountId;
    }

    const facts = account ? getAccountFacts(account.accountId) : [];
    const accountEval = evaluateAccountAgainstIcp(account, facts, spec);
    const title = String(
      profile.headline || lead.currentTitle || lead.title || lead.headline || "",
    ).trim();

    const personCard: PersonFactCard = {
      fullName,
      roleSeniority: classifyTitleToSeniority(title),
      companyName: rawCompany || account?.displayName || undefined,
      companyDomain: domain || account?.rootDomain || undefined,
      location: location || undefined,
      country: inferredCountry || account?.hqCountry || undefined,
      verbatimQuote: String(attrQuote || `${fullName} - ${title}`).slice(0, 240),
      confidence: accountEval.confidence >= 0.7 ? 0.85 : 0.65,
    };
    const personEval = evaluatePersonAgainstIcp(personCard, accountEval, spec);
    matchRows.push({
      leadId: String(lead.id),
      icpId: spec.icpId,
      accountId: account?.accountId || null,
      hardPass: personEval.hardPass,
      fitScore: personEval.fitScore,
      intentScore: personEval.intentScore,
      evidenceCoverage: personEval.evidenceCoverage,
      verdictStatus: personEval.verdictStatus,
      reasons: personEval.reasons,
    });
  }

  let matchScoresWritten = 0;
  if (matchRows.length > 0) {
    matchScoresWritten = upsertMatchScoresBatch(matchRows);
  }
  log(
    `[Hybrid] Synced Classic leads back into Account Graph: accounts=${accountsSynced}, facts=${factsWritten}, linked=${leadsLinked}, scores=${matchScoresWritten}.`,
  );
  return {
    icpId: spec.icpId,
    accountsSynced,
    factsWritten,
    leadsLinked,
    matchScoresWritten,
  };
}
