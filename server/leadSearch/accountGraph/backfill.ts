/**
 * Idempotent Legacy-to-Account-Graph Backfill (Schema v32).
 *
 * Hydrates the entire Account-First Graph from ALL historical Apex CRM data:
 *   1. company_profiles (quote-verified org classifications)
 *   2. company_attribution_verdicts (additional org attribution verdicts)
 *   3. discovered_companies (clean, non-blocked flywheel signals)
 *   4. leads (companyAttribution, techStackHints, careerSignals, hqCountry, account_id link)
 *   5. mining_sessions & search_logs distinct prompts -> deterministic icp_specs
 *   6. mining_sessions checkpoints + recent ICP evaluations -> match_scores
 *
 * Never mutates leads.payload or any human CRM workflow fields
 * (stage, review_status, next_action, notes, tags).
 */
import {
  getAccountByCanonicalName,
  getAccountByDomain,
  getAccountFacts,
  getIcpSpec,
  getLeadsDb,
  linkLeadAccountId,
  upsertAccount,
  upsertAccountFacts,
  upsertIcpSpec,
  upsertMatchScoresBatch,
  type StoredAccount,
  type StoredAccountFact,
} from "../../db.js";
import { canonicalLinkedInIdentity } from "../../services/linkedinEvidence.js";
import { normalizeCompanyName } from "../../../src/utils/leadDedupe.js";
import {
  extractRootDomain,
  inferCountryFromLocationOrLinkedIn,
  isBlockedAccountNameOrDomain,
  isLikelyFakeSynthesizedDomain,
  KNOWN_TOOL_KEYS,
  normalizeBusinessModelLabel,
  normalizeSizeBand,
  resolveAccountHqCountry,
  resolveCanonicalAccountKey,
} from "./accountKey.js";
import { classifyTitleToSeniority } from "./factCardExtractor.js";
import {
  buildDeterministicIcpSpec,
  computeIcpId,
  evaluateAccountAgainstIcp,
  evaluatePersonAgainstIcp,
  ICP_COMPILER_VERSION,
  type IcpSpec,
  type PersonFactCard,
} from "./icpSpec.js";

export type BackfillReport = {
  profilesRead: number;
  attributionVerdictsRead: number;
  discoveredCompaniesRead: number;
  discoveredCompaniesAdded: number;
  accountsCreatedOrUpdated: number;
  factsWritten: number;
  blockedProfilesSkipped: number;
  leadsRead: number;
  leadsLinked: number;
  leadsLinkedByDomain: number;
  leadsLinkedByName: number;
  leadsUnlinked: number;
  countriesInferred: number;
  nonB2bServicesLeads: number;
  icpSpecsCompiled: number;
  checkpointCandidatesScored: number;
  matchScoresWritten: number;
};

const KNOWN_TOOLS = KNOWN_TOOL_KEYS;
const normalizeBusinessModel = normalizeBusinessModelLabel;
const inferCanonicalCountry = inferCountryFromLocationOrLinkedIn;

function domainStemMatchesCompany(domain: string, companyName: string): boolean {
  const stem = domain.split(".")[0].replace(/[^a-z0-9]/g, "");
  const nameCompact = normalizeCompanyName(companyName).replace(/[^a-z0-9]/g, "");
  if (stem.length < 3 || nameCompact.length < 3) return false;
  return nameCompact.includes(stem) || stem.includes(nameCompact);
}

function safeParseJson<T = any>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function backfillAccountGraphFromLegacy(): BackfillReport {
  const db = getLeadsDb();
  const report: BackfillReport = {
    profilesRead: 0,
    attributionVerdictsRead: 0,
    discoveredCompaniesRead: 0,
    discoveredCompaniesAdded: 0,
    accountsCreatedOrUpdated: 0,
    factsWritten: 0,
    blockedProfilesSkipped: 0,
    leadsRead: 0,
    leadsLinked: 0,
    leadsLinkedByDomain: 0,
    leadsLinkedByName: 0,
    leadsUnlinked: 0,
    countriesInferred: 0,
    nonB2bServicesLeads: 0,
    icpSpecsCompiled: 0,
    checkpointCandidatesScored: 0,
    matchScoresWritten: 0,
  };

  const accountModelById = new Map<string, string>();
  const accountIdByCanonicalName = new Map<string, string>();
  const accountStatusById = new Map<string, "verified" | "provisional" | "blocked">();
  const accountById = new Map<string, StoredAccount>();
  const pendingFacts: Parameters<typeof upsertAccountFacts>[0] = [];

  const rememberAccount = (stored: StoredAccount) => {
    accountById.set(stored.accountId, stored);
    accountStatusById.set(stored.accountId, stored.orgStatus);
    if (stored.businessModel) {
      accountModelById.set(stored.accountId, stored.businessModel);
    }
    if (stored.canonicalName && !accountIdByCanonicalName.has(stored.canonicalName)) {
      accountIdByCanonicalName.set(stored.canonicalName, stored.accountId);
    }
  };

  const safeUpsertAccount = (input: {
    accountId: string;
    rootDomain?: string | null;
    canonicalName: string;
    displayName: string;
    businessModel?: string | null;
    industry?: string | null;
    hqCountry?: string | null;
    sizeBand?: string | null;
    orgStatus: "verified" | "provisional";
    primaryOffering?: string | null;
    sourceUrl?: string | null;
    ttlDays?: number;
    incomingVerified?: boolean;
  }): StoredAccount | null => {
    const existingByDom = input.rootDomain ? getAccountByDomain(input.rootDomain) : null;
    const existing = existingByDom || accountById.get(input.accountId) || null;
    const existingStatus = existing?.orgStatus || accountStatusById.get(input.accountId);
    if (existingStatus === "blocked") return null;

    const finalStatus: "verified" | "provisional" =
      existingStatus === "verified" || input.orgStatus === "verified"
        ? "verified"
        : "provisional";
    const preserveVerifiedModel =
      existingStatus === "verified" && existing?.businessModel && !input.incomingVerified;
    const preserveVerifiedIndustry =
      existingStatus === "verified" && existing?.industry && !input.incomingVerified;

    const stored = upsertAccount({
      accountId: existing?.accountId || input.accountId,
      rootDomain: input.rootDomain || existing?.rootDomain || null,
      canonicalName: existing?.canonicalName || input.canonicalName,
      displayName: existing?.displayName || input.displayName,
      businessModel: preserveVerifiedModel
        ? existing!.businessModel
        : input.businessModel ?? existing?.businessModel ?? null,
      industry: preserveVerifiedIndustry
        ? existing!.industry
        : input.industry ?? existing?.industry ?? null,
      hqCountry: existing?.hqCountry || input.hqCountry || null,
      sizeBand: existing?.sizeBand || input.sizeBand || null,
      orgStatus: finalStatus,
      primaryOffering: existing?.primaryOffering || input.primaryOffering || null,
      sourceUrl: existing?.sourceUrl || input.sourceUrl || null,
      ttlDays: input.ttlDays ?? 90,
    });
    rememberAccount(stored);
    report.accountsCreatedOrUpdated++;
    return stored;
  };

  // Preload any pre-existing accounts (e.g. blocked or manually verified) so re-runs respect them
  const existingAccounts = db.prepare("SELECT * FROM accounts").all() as Array<Record<string, any>>;
  for (const row of existingAccounts) {
    const stored: StoredAccount = {
      accountId: String(row.account_id),
      rootDomain: row.root_domain ? String(row.root_domain) : null,
      canonicalName: String(row.canonical_name || ""),
      displayName: String(row.display_name || ""),
      businessModel: row.business_model ? String(row.business_model) : null,
      industry: row.industry ? String(row.industry) : null,
      hqCountry: row.hq_country ? String(row.hq_country) : null,
      sizeBand: row.size_band ? String(row.size_band) : null,
      orgStatus: (row.org_status || "verified") as "verified" | "provisional" | "blocked",
      primaryOffering: row.primary_offering ? String(row.primary_offering) : null,
      sourceUrl: row.source_url ? String(row.source_url) : null,
      createdAt: String(row.created_at || ""),
      updatedAt: String(row.updated_at || ""),
      expiresAt: String(row.expires_at || ""),
    };
    rememberAccount(stored);
  }

  // Build fast set of domains actually backed by enrichment_cache or explicit lead websites
  const verifiedDomainSet = new Set<string>();
  try {
    const cacheRows = db
      .prepare(`SELECT normalized_url FROM enrichment_cache WHERE normalized_url IS NOT NULL`)
      .all() as Array<{ normalized_url: string }>;
    for (const r of cacheRows) {
      const d = extractRootDomain(r.normalized_url);
      if (d) verifiedDomainSet.add(d);
    }
  } catch {}
  try {
    const webLeads = db.prepare(`SELECT payload FROM leads`).all() as Array<{ payload: string }>;
    for (const wl of webLeads) {
      const p = safeParseJson<Record<string, any>>(wl.payload, {});
      const w = String(
        p.profile?.contactDetails?.website ||
          p.contactDetails?.website ||
          p.profile?.companyWebsite ||
          "",
      ).trim();
      const d = extractRootDomain(w);
      if (d) verifiedDomainSet.add(d);
    }
  } catch {}

  // 1. Backfill verified accounts & facts from company_profiles
  const profileRows = db
    .prepare(
      `SELECT company_key, company_name, business_model, industry,
              primary_offering, evidence_quote, quote_verified, source_length
       FROM company_profiles`,
    )
    .all() as Array<Record<string, any>>;
  report.profilesRead = profileRows.length;

  for (const row of profileRows) {
    const rawKey = String(row.company_key || "").trim();
    const rawName = String(row.company_name || "").trim();
    const rawDomain = extractRootDomain(rawKey);
    const domain =
      rawDomain &&
      !isLikelyFakeSynthesizedDomain(rawDomain, rawName) &&
      (verifiedDomainSet.has(rawDomain) || rawDomain.length < 25)
        ? rawDomain
        : null;
    const domainProvenance =
      domain && verifiedDomainSet.has(domain) ? "verified_scrape" : domain ? "explicit" : "guessed";
    if (!domain && isBlockedAccountNameOrDomain(rawName, rawKey)) {
      report.blockedProfilesSkipped++;
      continue;
    }
    const resolved = resolveCanonicalAccountKey({
      domain,
      companyName: rawName || rawKey,
      domainProvenance,
    });
    if (!resolved) {
      report.blockedProfilesSkipped++;
      continue;
    }
    const bm = normalizeBusinessModel(row.business_model);
    const verified = Boolean(row.quote_verified);
    const quote = String(row.evidence_quote || "").trim();
    const sizeBand = normalizeSizeBand(`${row.primary_offering || ""} ${quote}`);
    const hqRes = resolveAccountHqCountry({
      verifiedRootDomain: resolved.rootDomain,
      displayName: resolved.displayName,
    });
    const stored = safeUpsertAccount({
      accountId: resolved.accountId,
      rootDomain: resolved.rootDomain,
      canonicalName: resolved.canonicalName,
      displayName: resolved.displayName,
      businessModel: bm,
      industry: row.industry ? String(row.industry).trim() : null,
      hqCountry: hqRes.country,
      sizeBand,
      primaryOffering: row.primary_offering ? String(row.primary_offering).trim() : null,
      orgStatus: verified ? "verified" : "provisional",
      sourceUrl: resolved.rootDomain ? `https://${resolved.rootDomain}` : null,
      ttlDays: 90,
      incomingVerified: verified,
    });
    if (!stored) continue;

    if (bm) {
      pendingFacts.push({
        accountId: stored.accountId,
        factKey: "business_model",
        factValue: bm,
        confidence: verified ? 0.9 : 0.6,
        evidenceQuote: quote,
        quoteVerified: verified,
        sourceUrl: stored.sourceUrl,
        extractorVersion: "legacy-profile-v1",
        ttlDays: 90,
      });
    }
    if (row.industry && String(row.industry).trim()) {
      pendingFacts.push({
        accountId: stored.accountId,
        factKey: "industry",
        factValue: String(row.industry).trim().toLowerCase(),
        confidence: verified ? 0.85 : 0.55,
        evidenceQuote: quote,
        quoteVerified: verified,
        sourceUrl: stored.sourceUrl,
        extractorVersion: "legacy-profile-v1",
        ttlDays: 90,
      });
    }
  }

  // 2. Backfill company_attribution_verdicts (additional verified company records)
  try {
    const verdictRows = db
      .prepare(`SELECT company_key, result_json FROM company_attribution_verdicts`)
      .all() as Array<{ company_key: string; result_json: string }>;
    report.attributionVerdictsRead = verdictRows.length;
    for (const row of verdictRows) {
      const parsed = safeParseJson<Record<string, any>>(row.result_json, {});
      const rawDomain = extractRootDomain(parsed.companyDomain || row.company_key);
      const rawName = String(parsed.companyName || row.company_key || "").trim();
      const domain =
        rawDomain &&
        parsed.domainProvenance !== "guessed" &&
        !isLikelyFakeSynthesizedDomain(rawDomain, rawName) &&
        (verifiedDomainSet.has(rawDomain) || parsed.domainProvenance === "explicit" || parsed.domainProvenance === "evidence_url")
          ? rawDomain
          : null;
      if (!domain && isBlockedAccountNameOrDomain(rawName, row.company_key)) continue;
      const resolved = resolveCanonicalAccountKey({
        domain,
        companyName: rawName || domain || "",
        domainProvenance: domain ? "explicit" : "guessed",
      });
      if (!resolved) continue;
      const bm = normalizeBusinessModel(parsed.businessModel);
      const quote = String(parsed.verbatimEvidenceQuote || parsed.evidenceQuote || "").trim();
      const verified = Boolean(parsed.quoteVerified || quote.length >= 12);
      const sizeBand = normalizeSizeBand(parsed.sizeBand || `${parsed.primaryOffering || ""} ${quote}`);
      const hqRes = resolveAccountHqCountry({
        verifiedRootDomain: resolved.rootDomain,
        displayName: resolved.displayName,
        attributionHqCountry: verified ? parsed.hqCountry : null,
      });
      const stored = safeUpsertAccount({
        accountId: resolved.accountId,
        rootDomain: resolved.rootDomain,
        canonicalName: resolved.canonicalName,
        displayName: resolved.displayName,
        businessModel: bm,
        industry: parsed.industry ? String(parsed.industry).trim() : null,
        hqCountry: hqRes.country,
        sizeBand,
        primaryOffering: parsed.primaryOffering ? String(parsed.primaryOffering).trim() : null,
        orgStatus: verified && bm ? "verified" : "provisional",
        sourceUrl: resolved.rootDomain ? `https://${resolved.rootDomain}` : null,
        ttlDays: 90,
        incomingVerified: verified,
      });
      if (!stored) continue;
      if (bm) {
        pendingFacts.push({
          accountId: stored.accountId,
          factKey: "business_model",
          factValue: bm,
          confidence: verified ? 0.9 : 0.6,
          evidenceQuote: quote,
          quoteVerified: verified,
          sourceUrl: stored.sourceUrl,
          extractorVersion: "legacy-verdict-v1",
          ttlDays: 90,
        });
      }
      if (parsed.industry && String(parsed.industry).trim()) {
        pendingFacts.push({
          accountId: stored.accountId,
          factKey: "industry",
          factValue: String(parsed.industry).trim().toLowerCase(),
          confidence: verified ? 0.85 : 0.55,
          evidenceQuote: quote,
          quoteVerified: verified,
          sourceUrl: stored.sourceUrl,
          extractorVersion: "legacy-verdict-v1",
          ttlDays: 90,
        });
      }
    }
  } catch {
    // Table may not exist on minimal fixture schemas.
  }

  // 3. Backfill clean discovered_companies (strict blocklist + domain-stem guard)
  try {
    const discRows = db
      .prepare(
        `SELECT normalized_name, company_name, signal_count, strongest_signal,
                source_urls_json, confidence
         FROM discovered_companies`,
      )
      .all() as Array<Record<string, any>>;
    report.discoveredCompaniesRead = discRows.length;
    for (const row of discRows) {
      const rawName = String(row.company_name || row.normalized_name || "").trim();
      const signalCount = Number(row.signal_count) || 1;
      if (!rawName || rawName.length < 3 || rawName.length > 60) {
        report.blockedProfilesSkipped++;
        continue;
      }
      if (rawName.includes("...") || rawName.includes("@") || rawName.includes(",")) {
        report.blockedProfilesSkipped++;
        continue;
      }
      const urls = safeParseJson<string[]>(row.source_urls_json, []);
      let matchedDomain: string | null = null;
      let firstCleanUrl: string | null = null;
      for (const u of Array.isArray(urls) ? urls : []) {
        const d = extractRootDomain(u);
        if (!d) continue;
        if (!firstCleanUrl) firstCleanUrl = String(u);
        if (domainStemMatchesCompany(d, rawName)) {
          matchedDomain = d;
          break;
        }
      }
      if (isBlockedAccountNameOrDomain(rawName, matchedDomain || undefined)) {
        report.blockedProfilesSkipped++;
        continue;
      }
      const canon = normalizeCompanyName(rawName);
      const existingId =
        (matchedDomain ? getAccountByDomain(matchedDomain)?.accountId : null) ||
        (canon ? accountIdByCanonicalName.get(canon) || getAccountByCanonicalName(canon)?.accountId : null);
      let stored: StoredAccount | null = existingId ? accountById.get(existingId) || null : null;
      if (!stored) {
        // Only mint new provisional accounts for recurring clean signals (avoid 1-off noise)
        if (signalCount < 2) {
          report.blockedProfilesSkipped++;
          continue;
        }
        const resolved = resolveCanonicalAccountKey({
          domain: matchedDomain,
          companyName: rawName,
        });
        if (!resolved) {
          report.blockedProfilesSkipped++;
          continue;
        }
        stored = safeUpsertAccount({
          accountId: resolved.accountId,
          rootDomain: resolved.rootDomain,
          canonicalName: resolved.canonicalName,
          displayName: resolved.displayName,
          orgStatus: "provisional",
          sourceUrl: matchedDomain ? `https://${matchedDomain}` : firstCleanUrl,
          ttlDays: 60,
          incomingVerified: false,
        });
        if (stored) report.discoveredCompaniesAdded++;
      }
      if (!stored) continue;
      const signal = String(row.strongest_signal || "").trim();
      if (signal.length >= 15) {
        const conf = Math.min(Math.max(Number(row.confidence) || 0.5, 0.3), 0.8);
        pendingFacts.push({
          accountId: stored.accountId,
          factKey: "signal:discovered",
          factValue: `count:${Number(row.signal_count) || 1}`,
          confidence: conf,
          evidenceQuote: signal.slice(0, 400),
          quoteVerified: false,
          sourceUrl: firstCleanUrl || stored.sourceUrl,
          extractorVersion: "legacy-discovered-v1",
          ttlDays: 60,
        });
      }
    }
  } catch {
    // Table may not exist on minimal fixture schemas.
  }

  // 4. Link existing leads via nullable leads.account_id and extract rich embedded facts
  const leadRows = db
    .prepare(`SELECT id, full_name, company, title, payload, account_id FROM leads`)
    .all() as Array<{
    id: string;
    full_name: string | null;
    company: string | null;
    title: string | null;
    payload: string;
    account_id: string | null;
  }>;
  report.leadsRead = leadRows.length;

  const leadIdByLinkedin = new Map<string, string>();
  const leadMetaById = new Map<
    string,
    {
      id: string;
      fullName: string;
      title: string;
      company: string;
      domain: string | null;
      location: string;
      country: string | null;
      accountId: string | null;
      quote: string;
    }
  >();

  for (const lead of leadRows) {
    const payload = safeParseJson<Record<string, any>>(lead.payload, {});
    const profile = payload.profile || {};
    const attribution = payload.companyAttribution || profile.companyAttribution || {};
    const rawCompany = String(
      lead.company ||
        payload.currentCompany ||
        payload.company ||
        profile.currentCompany ||
        attribution.companyName ||
        "",
    ).trim();
    const explicitWebsite = String(
      profile.contactDetails?.website ||
        payload.contactDetails?.website ||
        profile.companyWebsite ||
        "",
    ).trim();
    const trustedAttrDom =
      attribution.domainProvenance && attribution.domainProvenance !== "guessed"
        ? String(attribution.companyDomain || "").trim()
        : "";
    const rawWebsite = explicitWebsite || trustedAttrDom || (attribution.domainProvenance !== "guessed" ? String(payload.companyDomain || "").trim() : "");
    const liUrl = String(
      profile.contactDetails?.linkedinUrl ||
        payload.contactDetails?.linkedinUrl ||
        payload.sourceUrl ||
        "",
    ).trim();
    const liKey = canonicalLinkedInIdentity(liUrl);
    if (liKey && !leadIdByLinkedin.has(liKey)) {
      leadIdByLinkedin.set(liKey, lead.id);
    }

    const location = String(profile.location || payload.location || "").trim();
    const inferredCountry = inferCanonicalCountry(location, liUrl);
    const rawDom = extractRootDomain(rawWebsite);
    const domain =
      rawDom && !isLikelyFakeSynthesizedDomain(rawDom, rawCompany) ? rawDom : null;
    const sizeBand = normalizeSizeBand(
      profile.companySizeEst || payload.companyAccount?.employeeCount || attribution.sizeBand || "",
    );
    const fullName = String(lead.full_name || payload.fullName || profile.fullName || "").trim();
    const title = String(lead.title || profile.headline || payload.currentTitle || "").trim();

    const attrBm = normalizeBusinessModel(attribution.businessModel);
    const attrIndustry = String(attribution.industry || "").trim() || null;
    const attrOffering = String(attribution.primaryOffering || "").trim() || null;
    const attrQuote = String(
      attribution.verbatimEvidenceQuote || attribution.evidenceQuote || "",
    ).trim();
    const attrVerified = Boolean(attribution.quoteVerified || attrQuote.length >= 12);

    let matchedAccountId: string | null = null;
    if (domain) {
      const existingByDom = getAccountByDomain(domain);
      if (existingByDom) {
        matchedAccountId = existingByDom.accountId;
        report.leadsLinkedByDomain++;
      } else {
        const resolved = resolveCanonicalAccountKey({
          domain,
          companyName: rawCompany || domain,
          fullName,
        });
        if (resolved) {
          const created = safeUpsertAccount({
            accountId: resolved.accountId,
            rootDomain: resolved.rootDomain,
            canonicalName: resolved.canonicalName,
            displayName: resolved.displayName,
            businessModel: attrBm,
            industry: attrIndustry,
            hqCountry: inferredCountry,
            sizeBand,
            primaryOffering: attrOffering,
            orgStatus: attrBm && attrVerified ? "verified" : "provisional",
            sourceUrl: `https://${domain}`,
            ttlDays: 90,
            incomingVerified: attrVerified,
          });
          if (created) {
            matchedAccountId = created.accountId;
            if (inferredCountry) report.countriesInferred++;
            report.leadsLinkedByDomain++;
          }
        }
      }
    }

    if (!matchedAccountId && rawCompany) {
      const canon = normalizeCompanyName(rawCompany);
      if (canon) {
        const fromMem = accountIdByCanonicalName.get(canon);
        const fromDb = fromMem ? null : getAccountByCanonicalName(canon);
        const targetId = fromMem || fromDb?.accountId || null;
        if (targetId) {
          matchedAccountId = targetId;
          report.leadsLinkedByName++;
        } else {
          const resolved = resolveCanonicalAccountKey({
            companyName: rawCompany,
            fullName,
          });
          if (resolved) {
            const created = safeUpsertAccount({
              accountId: resolved.accountId,
              rootDomain: null,
              canonicalName: resolved.canonicalName,
              displayName: resolved.displayName,
              businessModel: attrBm,
              industry: attrIndustry,
              hqCountry: inferredCountry,
              sizeBand,
              primaryOffering: attrOffering,
              orgStatus: attrBm && attrVerified ? "verified" : "provisional",
              ttlDays: 90,
              incomingVerified: attrVerified,
            });
            if (created) {
              matchedAccountId = created.accountId;
              if (inferredCountry) report.countriesInferred++;
              report.leadsLinkedByName++;
            }
          }
        }
      }
    }

    if (matchedAccountId) {
      const existingAcc = accountById.get(matchedAccountId);
      if (existingAcc && existingAcc.orgStatus !== "blocked") {
        // Fill missing hqCountry or verified attribution without downgrading verified accounts
        const needsCountry = !existingAcc.hqCountry && Boolean(inferredCountry);
        const needsModel = !existingAcc.businessModel && Boolean(attrBm);
        const needsInd = !existingAcc.industry && Boolean(attrIndustry);
        const needsOff = !existingAcc.primaryOffering && Boolean(attrOffering);
        const needsSize = !existingAcc.sizeBand && Boolean(sizeBand);
        if (needsCountry || needsModel || needsInd || needsOff || needsSize) {
          safeUpsertAccount({
            accountId: existingAcc.accountId,
            rootDomain: existingAcc.rootDomain,
            canonicalName: existingAcc.canonicalName,
            displayName: existingAcc.displayName,
            businessModel: existingAcc.businessModel || attrBm,
            industry: existingAcc.industry || attrIndustry,
            hqCountry: existingAcc.hqCountry || inferredCountry,
            sizeBand: existingAcc.sizeBand || sizeBand,
            primaryOffering: existingAcc.primaryOffering || attrOffering,
            orgStatus: attrBm && attrVerified ? "verified" : existingAcc.orgStatus,
            sourceUrl: existingAcc.sourceUrl,
            ttlDays: 90,
            incomingVerified: attrVerified,
          });
          if (needsCountry) report.countriesInferred++;
        }
        if (attrBm) {
          pendingFacts.push({
            accountId: matchedAccountId,
            factKey: "business_model",
            factValue: attrBm,
            confidence: attrVerified ? 0.9 : 0.6,
            evidenceQuote: attrQuote,
            quoteVerified: attrVerified,
            sourceUrl: existingAcc.sourceUrl,
            extractorVersion: "legacy-lead-attr-v1",
            ttlDays: 90,
          });
        }
        if (attrIndustry) {
          pendingFacts.push({
            accountId: matchedAccountId,
            factKey: "industry",
            factValue: attrIndustry.toLowerCase(),
            confidence: attrVerified ? 0.85 : 0.55,
            evidenceQuote: attrQuote,
            quoteVerified: attrVerified,
            sourceUrl: existingAcc.sourceUrl,
            extractorVersion: "legacy-lead-attr-v1",
            ttlDays: 90,
          });
        }
        const techHints = Array.isArray(profile.techStackHints)
          ? profile.techStackHints
          : Array.isArray(payload.techStackHints)
            ? payload.techStackHints
            : [];
        for (const rawHint of techHints.slice(0, 8)) {
          const hint = String(rawHint || "").trim().toLowerCase();
          if (!hint || hint.length < 2) continue;
          const factKey = KNOWN_TOOLS.has(hint)
            ? `uses_tool:${hint}`
            : hint === "hiring" || hint === "recruiting"
              ? "hiring"
              : `capability:${hint.replace(/\s+/g, "_").slice(0, 48)}`;
          pendingFacts.push({
            accountId: matchedAccountId,
            factKey,
            factValue: "true",
            confidence: 0.72,
            evidenceQuote: String(attrQuote || `${fullName} - ${rawHint}`).slice(0, 240),
            quoteVerified: attrVerified,
            sourceUrl: liUrl || existingAcc.sourceUrl,
            extractorVersion: "legacy-lead-tech-v1",
            ttlDays: 60,
          });
        }
        const careerSignals = Array.isArray(profile.careerSignals)
          ? profile.careerSignals
          : Array.isArray(payload.careerSignals)
            ? payload.careerSignals
            : [];
        for (const rawSig of careerSignals.slice(0, 4)) {
          const sig = String(rawSig || "").trim();
          if (sig.length < 10) continue;
          pendingFacts.push({
            accountId: matchedAccountId,
            factKey: "signal:career",
            factValue: sig.slice(0, 80).toLowerCase(),
            confidence: 0.7,
            evidenceQuote: sig.slice(0, 240),
            quoteVerified: false,
            sourceUrl: liUrl || existingAcc.sourceUrl,
            extractorVersion: "legacy-lead-signal-v1",
            ttlDays: 60,
          });
        }
      }

      linkLeadAccountId(lead.id, matchedAccountId);
      report.leadsLinked++;
      const bm = accountModelById.get(matchedAccountId);
      if (bm && bm !== "b2b_services") {
        report.nonB2bServicesLeads++;
      }
    } else {
      report.leadsUnlinked++;
    }

    leadMetaById.set(lead.id, {
      id: lead.id,
      fullName,
      title,
      company: rawCompany,
      domain,
      location,
      country: inferredCountry,
      accountId: matchedAccountId,
      quote: String(attrQuote || `${fullName} - ${title}`).slice(0, 240),
    });
  }

  // Recompute account hq_country with precedence + majority vote across all linked leads
  const leadCountriesByAccount = new Map<string, string[]>();
  for (const meta of leadMetaById.values()) {
    if (!meta.accountId || !meta.country) continue;
    const list = leadCountriesByAccount.get(meta.accountId) || [];
    list.push(meta.country);
    leadCountriesByAccount.set(meta.accountId, list);
  }
  for (const [accountId, countries] of leadCountriesByAccount.entries()) {
    const acc = accountById.get(accountId);
    if (!acc || acc.orgStatus === "blocked") continue;
    const hqRes = resolveAccountHqCountry({
      verifiedRootDomain: acc.rootDomain,
      displayName: acc.displayName,
      leadCountries: countries,
    });
    if (hqRes.country && hqRes.country !== acc.hqCountry) {
      safeUpsertAccount({
        accountId: acc.accountId,
        rootDomain: acc.rootDomain,
        canonicalName: acc.canonicalName,
        displayName: acc.displayName,
        businessModel: acc.businessModel,
        industry: acc.industry,
        hqCountry: hqRes.country,
        sizeBand: acc.sizeBand,
        primaryOffering: acc.primaryOffering,
        orgStatus: acc.orgStatus,
        sourceUrl: acc.sourceUrl,
        ttlDays: 90,
        incomingVerified: false,
      });
    }
  }

  // Persist all gathered facts in bounded batches
  for (let i = 0; i < pendingFacts.length; i += 500) {
    report.factsWritten += upsertAccountFacts(pendingFacts.slice(i, i + 500));
  }

  // 5. Compile all distinct historical session prompts into deterministic icp_specs
  const specByIcpId = new Map<string, IcpSpec>();
  const recentPromptOrder: Array<{ icpId: string; prompt: string; lastRun: string }> = [];
  const seenPromptIcp = new Set<string>();

  const collectPrompt = (rawPrompt: string | null | undefined, lastRun: string) => {
    const prompt = String(rawPrompt || "").replace(/\s+/g, " ").trim();
    if (prompt.length < 8) return;
    const icpId = computeIcpId(prompt);
    if (seenPromptIcp.has(icpId)) return;
    seenPromptIcp.add(icpId);
    const existing = getIcpSpec(icpId);
    if (existing?.spec?.version === ICP_COMPILER_VERSION) {
      specByIcpId.set(icpId, existing.spec as IcpSpec);
    } else {
      const spec = buildDeterministicIcpSpec(prompt);
      upsertIcpSpec(icpId, prompt, spec, ICP_COMPILER_VERSION);
      specByIcpId.set(icpId, spec);
      report.icpSpecsCompiled++;
    }
    recentPromptOrder.push({ icpId, prompt, lastRun });
  };

  try {
    const sessionPrompts = db
      .prepare(
        `SELECT prompt, MAX(COALESCE(started_at, updated_at, '')) as last_run
         FROM mining_sessions
         WHERE prompt IS NOT NULL AND trim(prompt) != ''
         GROUP BY trim(prompt)
         ORDER BY last_run DESC`,
      )
      .all() as Array<{ prompt: string; last_run: string }>;
    for (const r of sessionPrompts) collectPrompt(r.prompt, r.last_run || "");
  } catch {
    // Table may not exist on minimal fixtures.
  }
  try {
    const logPrompts = db
      .prepare(
        `SELECT prompt, MAX(COALESCE(timestamp, '')) as last_run
         FROM search_logs
         WHERE prompt IS NOT NULL AND trim(prompt) != ''
         GROUP BY trim(prompt)
         ORDER BY last_run DESC`,
      )
      .all() as Array<{ prompt: string; last_run: string }>;
    for (const r of logPrompts) collectPrompt(r.prompt, r.last_run || "");
  } catch {
    // Table may not exist on minimal fixtures.
  }

  // 6. Populate match_scores from session checkpoints + passing matches for top 20 recent ICPs
  const factsCache = new Map<string, StoredAccountFact[]>();
  const getCachedFacts = (accountId: string | null): StoredAccountFact[] => {
    if (!accountId) return [];
    let cached = factsCache.get(accountId);
    if (!cached) {
      cached = getAccountFacts(accountId);
      factsCache.set(accountId, cached);
    }
    return cached;
  };

  const pendingScores: Parameters<typeof upsertMatchScoresBatch>[0] = [];
  const scoredKeys = new Set<string>();
  const enqueueScore = (
    leadId: string,
    spec: IcpSpec,
    overrideMeta?: {
      fullName?: string;
      title?: string;
      company?: string;
      domain?: string | null;
      location?: string;
      country?: string | null;
      accountId?: string | null;
      quote?: string;
    },
  ) => {
    const key = `${leadId}|${spec.icpId}`;
    if (scoredKeys.has(key)) return;
    const base = leadMetaById.get(leadId);
    const meta = base || overrideMeta;
    if (!meta) return;
    const accountId = meta.accountId || null;
    const account = accountId ? accountById.get(accountId) || null : null;
    const facts = getCachedFacts(accountId);
    const accountEval = evaluateAccountAgainstIcp(account, facts, spec);
    const personCard: PersonFactCard = {
      fullName: meta.fullName || "",
      roleSeniority: classifyTitleToSeniority(meta.title || ""),
      companyName: meta.company || account?.displayName || undefined,
      companyDomain: meta.domain || account?.rootDomain || undefined,
      location: meta.location || undefined,
      country: meta.country || account?.hqCountry || undefined,
      verbatimQuote: String(meta.quote || meta.title || "").slice(0, 240),
      confidence: accountEval.confidence >= 0.7 ? 0.85 : 0.65,
    };
    const ev = evaluatePersonAgainstIcp(personCard, accountEval, spec);
    scoredKeys.add(key);
    pendingScores.push({
      leadId,
      icpId: spec.icpId,
      accountId,
      hardPass: ev.hardPass,
      fitScore: ev.fitScore,
      intentScore: ev.intentScore,
      evidenceCoverage: ev.evidenceCoverage,
      verdictStatus: ev.verdictStatus,
      reasons: ev.reasons,
    });
  };

  try {
    const cpRows = db
      .prepare(
        `SELECT prompt, checkpoint_json
         FROM mining_sessions
         WHERE checkpoint_json IS NOT NULL AND length(checkpoint_json) > 10`,
      )
      .all() as Array<{ prompt: string; checkpoint_json: string }>;
    for (const row of cpRows) {
      const cp = safeParseJson<Record<string, any>>(row.checkpoint_json, {});
      const prompt = String(row.prompt || cp.promptQuery || "").replace(/\s+/g, " ").trim();
      if (prompt.length < 8) continue;
      const icpId = computeIcpId(prompt);
      const spec = specByIcpId.get(icpId);
      if (!spec) continue;
      const candidates = [
        ...(Array.isArray(cp.qualifiedLeads) ? cp.qualifiedLeads : []),
        ...(Array.isArray(cp.acceptedLeads) ? cp.acceptedLeads : []),
        ...(Array.isArray(cp.disqualifiedCandidates) ? cp.disqualifiedCandidates : []),
      ];
      for (const cand of candidates) {
        if (!cand) continue;
        const directId = cand.id && leadMetaById.has(String(cand.id)) ? String(cand.id) : null;
        const liUrl = String(
          cand?.profile?.contactDetails?.linkedinUrl ||
            cand?.contactDetails?.linkedinUrl ||
            cand?.sourceUrl ||
            "",
        ).trim();
        const liKey = canonicalLinkedInIdentity(liUrl);
        const resolvedLeadId = directId || (liKey ? leadIdByLinkedin.get(liKey) || null : null);
        if (!resolvedLeadId) continue;
        enqueueScore(resolvedLeadId, spec);
        report.checkpointCandidatesScored++;
      }
    }
  } catch {
    // Table or column may not exist on minimal fixtures.
  }

  // Also pre-score existing persisted leads that cleanly pass the top 20 most recent ICPs
  // so SQL-first ranking works immediately on historical briefs without Cartesian bloat.
  const topRecentSpecs = recentPromptOrder
    .slice(0, 20)
    .map((r) => specByIcpId.get(r.icpId))
    .filter((s): s is IcpSpec => Boolean(s));
  for (const spec of topRecentSpecs) {
    for (const meta of leadMetaById.values()) {
      if (!meta.accountId) continue;
      const key = `${meta.id}|${spec.icpId}`;
      if (scoredKeys.has(key)) continue;
      const account = accountById.get(meta.accountId) || null;
      if (!account || account.orgStatus === "blocked") continue;
      const facts = getCachedFacts(meta.accountId);
      const accountEval = evaluateAccountAgainstIcp(account, facts, spec);
      if (accountEval.status !== "pass") continue;
      const personCard: PersonFactCard = {
        fullName: meta.fullName,
        roleSeniority: classifyTitleToSeniority(meta.title),
        companyName: meta.company || account.displayName || undefined,
        companyDomain: meta.domain || account.rootDomain || undefined,
        location: meta.location || undefined,
        country: meta.country || account.hqCountry || undefined,
        verbatimQuote: meta.quote,
        confidence: accountEval.confidence >= 0.7 ? 0.85 : 0.65,
      };
      const ev = evaluatePersonAgainstIcp(personCard, accountEval, spec);
      if (ev.hardPass === 1) {
        scoredKeys.add(key);
        pendingScores.push({
          leadId: meta.id,
          icpId: spec.icpId,
          accountId: meta.accountId,
          hardPass: ev.hardPass,
          fitScore: ev.fitScore,
          intentScore: ev.intentScore,
          evidenceCoverage: ev.evidenceCoverage,
          verdictStatus: ev.verdictStatus,
          reasons: ev.reasons,
        });
      }
    }
  }

  for (let i = 0; i < pendingScores.length; i += 500) {
    report.matchScoresWritten += upsertMatchScoresBatch(pendingScores.slice(i, i + 500));
  }

  return report;
}
