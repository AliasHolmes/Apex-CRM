/**
 * Idempotent Legacy-to-Account-Graph Backfill (Schema v32).
 *
 * Migrates existing company_profiles (6k+ quote-verified orgs) and links
 * existing leads via nullable leads.account_id without mutating leads.payload
 * or any human CRM workflow fields (stage, review_status, next_action, notes).
 */
import {
  getLeadsDb,
  upsertAccount,
  upsertAccountFacts,
  getAccountByCanonicalName,
  getAccountByDomain,
  linkLeadAccountId,
} from "../../db.js";
import { normalizeCompanyName } from "../../../src/utils/leadDedupe.js";
import {
  extractRootDomain,
  isBlockedAccountNameOrDomain,
  resolveCanonicalAccountKey,
} from "./accountKey.js";

export type BackfillReport = {
  profilesRead: number;
  accountsCreatedOrUpdated: number;
  factsWritten: number;
  blockedProfilesSkipped: number;
  leadsRead: number;
  leadsLinked: number;
  leadsLinkedByDomain: number;
  leadsLinkedByName: number;
  leadsUnlinked: number;
  nonB2bServicesLeads: number;
};

export function backfillAccountGraphFromLegacy(): BackfillReport {
  const db = getLeadsDb();
  const report: BackfillReport = {
    profilesRead: 0,
    accountsCreatedOrUpdated: 0,
    factsWritten: 0,
    blockedProfilesSkipped: 0,
    leadsRead: 0,
    leadsLinked: 0,
    leadsLinkedByDomain: 0,
    leadsLinkedByName: 0,
    leadsUnlinked: 0,
    nonB2bServicesLeads: 0,
  };

  // 1. Backfill verified accounts & facts from company_profiles
  const profileRows = db
    .prepare(
      `SELECT company_key, company_name, business_model, industry,
              primary_offering, evidence_quote, quote_verified, source_length
       FROM company_profiles`,
    )
    .all() as Array<Record<string, any>>;

  report.profilesRead = profileRows.length;
  const accountModelById = new Map<string, string>();
  const accountIdByCanonicalName = new Map<string, string>();

  for (const row of profileRows) {
    const rawKey = String(row.company_key || "").trim();
    const rawName = String(row.company_name || "").trim();
    const domain = extractRootDomain(rawKey);
    if (!domain && isBlockedAccountNameOrDomain(rawName, rawKey)) {
      report.blockedProfilesSkipped++;
      continue;
    }
    const resolved = resolveCanonicalAccountKey({
      domain,
      companyName: rawName || rawKey,
    });
    if (!resolved) {
      report.blockedProfilesSkipped++;
      continue;
    }
    const stored = upsertAccount({
      accountId: resolved.accountId,
      rootDomain: resolved.rootDomain,
      canonicalName: resolved.canonicalName,
      displayName: resolved.displayName,
      businessModel: row.business_model ? String(row.business_model) : null,
      industry: row.industry ? String(row.industry) : null,
      primaryOffering: row.primary_offering ? String(row.primary_offering) : null,
      orgStatus: row.quote_verified ? "verified" : "provisional",
      sourceUrl: resolved.rootDomain ? `https://${resolved.rootDomain}` : null,
      ttlDays: 90,
    });
    report.accountsCreatedOrUpdated++;
    if (stored.businessModel) {
      accountModelById.set(stored.accountId, stored.businessModel);
    }
    if (stored.canonicalName && !accountIdByCanonicalName.has(stored.canonicalName)) {
      accountIdByCanonicalName.set(stored.canonicalName, stored.accountId);
    }

    const facts: Array<{
      accountId: string;
      factKey: string;
      factValue: string;
      confidence: number;
      evidenceQuote: string;
      quoteVerified: boolean;
      sourceUrl: string | null;
      extractorVersion: string;
      ttlDays: number;
    }> = [];
    const quote = String(row.evidence_quote || "").trim();
    const verified = Boolean(row.quote_verified);
    if (row.business_model) {
      facts.push({
        accountId: stored.accountId,
        factKey: "business_model",
        factValue: String(row.business_model),
        confidence: verified ? 0.9 : 0.6,
        evidenceQuote: quote,
        quoteVerified: verified,
        sourceUrl: stored.sourceUrl,
        extractorVersion: "legacy-profile-v1",
        ttlDays: 90,
      });
    }
    if (row.industry && String(row.industry).trim()) {
      facts.push({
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
    if (facts.length > 0) {
      report.factsWritten += upsertAccountFacts(facts);
    }
  }

  // 2. Link existing leads via nullable leads.account_id (zero payload mutation)
  const leadRows = db
    .prepare(
      `SELECT id, full_name, company, payload, account_id FROM leads`,
    )
    .all() as Array<{
    id: string;
    full_name: string | null;
    company: string | null;
    payload: string;
    account_id: string | null;
  }>;
  report.leadsRead = leadRows.length;

  for (const lead of leadRows) {
    let payload: any = null;
    try {
      payload = JSON.parse(lead.payload || "{}");
    } catch {
      payload = {};
    }
    const rawCompany = String(
      lead.company ||
        payload?.currentCompany ||
        payload?.company ||
        payload?.profile?.currentCompany ||
        "",
    ).trim();
    const rawWebsite = String(
      payload?.contactDetails?.website ||
        payload?.companyDomain ||
        payload?.companyAttribution?.companyDomain ||
        payload?.profile?.companyWebsite ||
        "",
    ).trim();

    let matchedAccountId: string | null = null;
    const domain = extractRootDomain(rawWebsite);
    if (domain) {
      const existingByDom = getAccountByDomain(domain);
      if (existingByDom) {
        matchedAccountId = existingByDom.accountId;
        report.leadsLinkedByDomain++;
      } else {
        const resolved = resolveCanonicalAccountKey({
          domain,
          companyName: rawCompany || domain,
          fullName: lead.full_name || payload?.fullName,
        });
        if (resolved) {
          const created = upsertAccount({
            accountId: resolved.accountId,
            rootDomain: resolved.rootDomain,
            canonicalName: resolved.canonicalName,
            displayName: resolved.displayName,
            orgStatus: "provisional",
            sourceUrl: `https://${domain}`,
            ttlDays: 90,
          });
          report.accountsCreatedOrUpdated++;
          matchedAccountId = created.accountId;
          if (created.canonicalName && !accountIdByCanonicalName.has(created.canonicalName)) {
            accountIdByCanonicalName.set(created.canonicalName, created.accountId);
          }
          report.leadsLinkedByDomain++;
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
            fullName: lead.full_name || payload?.fullName,
          });
          if (resolved) {
            const created = upsertAccount({
              accountId: resolved.accountId,
              rootDomain: null,
              canonicalName: resolved.canonicalName,
              displayName: resolved.displayName,
              orgStatus: "provisional",
              ttlDays: 90,
            });
            report.accountsCreatedOrUpdated++;
            matchedAccountId = created.accountId;
            accountIdByCanonicalName.set(created.canonicalName, created.accountId);
            report.leadsLinkedByName++;
          }
        }
      }
    }

    if (matchedAccountId) {
      linkLeadAccountId(lead.id, matchedAccountId);
      report.leadsLinked++;
      const bm = accountModelById.get(matchedAccountId);
      if (bm && bm !== "b2b_services") {
        report.nonB2bServicesLeads++;
      }
    } else {
      report.leadsUnlinked++;
    }
  }

  return report;
}
