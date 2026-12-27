/**
 * Account-First Discovery Engine (Schema v32, Phase 2).
 *
 * Gated behind ACCOUNT_FIRST_ENGINE_ENABLED=true.
 * Flow:
 *   1. Compile typed IcpSpec ONCE (cached in icp_specs).
 *   2. Phase A (SQL-first, 0ms): query verified matching accounts in SQLite;
 *      only if short, run net-new account discovery and extract zero-thinking
 *      Company Fact Cards (persisted permanently to accounts + account_facts).
 *   3. Phase B (People inside winning account_ids): search decision-makers
 *      scoped strictly to winning accounts (+ capped solo/unknown recall lane),
 *      evaluate in 0ms pure TS, escalate only ambiguous <=10% to referee.
 *   4. Persist grounded leads with account_id + brief-relative match_scores.
 */
import crypto from "crypto";
import {
  getAccountFacts,
  linkLeadAccountId,
  queryAccountsForIcp,
  readExistingIdentityKeys,
  upsertLeadWithIdentity,
  upsertMatchScoresBatch,
  type StoredAccount,
  type StoredAccountFact,
} from "../../db.js";
import { tavilySearch, hasTavilyKey } from "../../services/llm.js";
import {
  brightDataSearch,
  isBrightDataConfigured,
} from "../../services/brightdata.js";
import { canonicalLinkedInIdentity } from "../../services/linkedinEvidence.js";
import { sanitizeAndCollapseNearDuplicates } from "../stages/selectStage.js";
import { mapCandidateToPersistedLead } from "../leadMapping.js";
import {
  extractRootDomain,
  inferCountryFromLocationOrLinkedIn,
  resolveCanonicalAccountKey,
} from "./accountKey.js";
import {
  compileIcpSpec,
  evaluateAccountAgainstIcp,
  evaluatePersonAgainstIcp,
  type IcpSpec,
  type PersonFactCard,
} from "./icpSpec.js";
import {
  classifyTitleToSeniority,
  extractCompanyFactCard,
  extractPersonFactCard,
  persistCompanyFactCard,
  runRefereeEscalation,
} from "./factCardExtractor.js";

export type AccountFirstPorts = {
  searchWeb?: (
    query: string,
    opts?: { maxResults?: number; includeDomains?: string[]; signal?: AbortSignal },
  ) => Promise<Array<{ title: string; url: string; content: string }>>;
  extractCompanyCard?: typeof extractCompanyFactCard;
  extractPersonCard?: typeof extractPersonFactCard;
  referee?: typeof runRefereeEscalation;
};

export type AccountFirstOptions = {
  sessionId: string;
  brief: string;
  targetLimit: number;
  excludeList?: string[];
  useLlmCompiler?: boolean;
  persistLeads?: boolean;
  signal?: AbortSignal;
  logEvent?: (msg: string) => void;
  ports?: AccountFirstPorts;
};

export type AccountFirstResult = {
  icpId: string;
  spec: IcpSpec;
  accountsFromGraph: number;
  accountsDiscovered: number;
  leads: any[];
  persistedLeads: Record<string, any>[];
  persistence: { createdCount: number; updatedCount: number; duplicateCount: number };
  refereeCalls: number;
  externalSearchCalls: number;
};

async function defaultSearchWeb(
  query: string,
  opts: { maxResults?: number; includeDomains?: string[]; signal?: AbortSignal } = {},
): Promise<Array<{ title: string; url: string; content: string }>> {
  if (hasTavilyKey()) {
    const res = await tavilySearch(query, {
      searchDepth: "basic",
      maxResults: opts.maxResults ?? 8,
      includeRawContent: false,
      ...(opts.includeDomains ? { includeDomains: opts.includeDomains } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return (res.items || []).map((it: any) => ({
      title: String(it.title || ""),
      url: String(it.url || it.link || ""),
      content: String(it.content || it.snippet || ""),
    }));
  }
  if (isBrightDataConfigured()) {
    const res = await brightDataSearch(query, { signal: opts.signal });
    return (res || []).slice(0, opts.maxResults ?? 8).map((it: any) => ({
      title: String(it.title || ""),
      url: String(it.url || ""),
      content: String(it.content || ""),
    }));
  }
  return [];
}

function parseLinkedInSnippet(title: string, content: string): {
  fullName: string;
  headline: string;
  companyName: string;
} {
  const cleanTitle = String(title || "").replace(/\s*\|\s*LinkedIn.*$/i, "").trim();
  const parts = cleanTitle.split(/\s+-\s+|\s+\|\s+/);
  const fullName = (parts[0] || "").trim();
  const headline = (parts[1] || "").trim();
  const companyName = (parts[2] || "").trim();
  const safeCompany =
    companyName ||
    headline.match(/\b(?:at|@)\s+([^|,.;-]{2,50})/i)?.[1]?.trim() ||
    "";
  return {
    fullName,
    headline: headline || String(content || "").slice(0, 140),
    companyName: safeCompany,
  };
}

export async function executeAccountFirstDiscovery(
  options: AccountFirstOptions,
): Promise<AccountFirstResult> {
  const log = options.logEvent || (() => {});
  const searchWeb = options.ports?.searchWeb || defaultSearchWeb;
  const extractCo = options.ports?.extractCompanyCard || extractCompanyFactCard;
  const extractPe = options.ports?.extractPersonCard || extractPersonFactCard;
  const referee = options.ports?.referee || runRefereeEscalation;

  const spec = await compileIcpSpec(options.brief, {
    useLlm: options.useLlmCompiler !== false,
    signal: options.signal,
    sessionId: options.sessionId,
  });

  let externalSearchCalls = 0;
  let refereeCalls = 0;
  const winningAccounts: Array<{
    account: StoredAccount;
    facts: StoredAccountFact[];
    fitScore: number;
    intentScore: number;
    coverage: number;
    reasons: string[];
  }> = [];
  const seenAccountIds = new Set<string>();

  // Phase A1: SQL-first graph hit (0ms, $0)
  const graphCandidates = queryAccountsForIcp({
    allowedBusinessModels: spec.allowedBusinessModels,
    excludedBusinessModels: spec.excludedBusinessModels,
    countries: spec.geoCountries,
    limit: Math.max(options.targetLimit * 3, 30),
  });
  for (const acc of graphCandidates) {
    const facts = getAccountFacts(acc.accountId);
    const ev = evaluateAccountAgainstIcp(acc, facts, spec);
    if (ev.status === "pass" && !seenAccountIds.has(acc.accountId)) {
      seenAccountIds.add(acc.accountId);
      winningAccounts.push({
        account: acc,
        facts,
        fitScore: ev.fitScore,
        intentScore: ev.intentScore,
        coverage: ev.evidenceCoverage,
        reasons: ev.reasons,
      });
    }
  }
  const accountsFromGraph = winningAccounts.length;
  log(
    `[AccountFirst] Phase A1 SQL hit: ${accountsFromGraph} passing account(s) for icp=${spec.icpId}.`,
  );

  // Phase A2: Delta-only net-new account discovery when graph is short
  let accountsDiscovered = 0;
  const desiredAccounts = Math.max(options.targetLimit, 10);
  if (winningAccounts.length < desiredAccounts && !options.signal?.aborted) {
    const orgPhrase = spec.orgTypes[0]?.replace(/_/g, " ") || spec.industries[0] || "B2B agency";
    const geoPhrase = spec.geoCountries.slice(0, 2).join(" OR ");
    const queries = [
      `${orgPhrase} ${geoPhrase} -site:linkedin.com -site:clutch.co -site:g2.com`.trim(),
      `${orgPhrase} services clients ${spec.geoCountries[0] || ""}`.trim(),
    ];
    for (const q of queries) {
      if (winningAccounts.length >= desiredAccounts || options.signal?.aborted) break;
      externalSearchCalls++;
      const results = await searchWeb(q, { maxResults: 8, signal: options.signal });
      for (const r of results) {
        if (winningAccounts.length >= desiredAccounts || options.signal?.aborted) break;
        const rootDomain = extractRootDomain(r.url);
        if (!rootDomain) continue;
        const tempId = `dom:${rootDomain}`;
        if (seenAccountIds.has(tempId)) continue;
        const rawText = `${r.title}\n${r.content}`.trim();
        const card = await extractCo(
          rawText,
          { companyName: r.title.split(/[|\-]/)[0]?.trim(), domain: rootDomain, sourceUrl: r.url },
          { signal: options.signal, sessionId: options.sessionId },
        );
        if (!card) continue;
        const persisted = persistCompanyFactCard(card, {
          domain: rootDomain,
          sourceUrl: r.url,
          rawEvidence: rawText,
        });
        if (!persisted) continue;
        accountsDiscovered++;
        const ev = evaluateAccountAgainstIcp(persisted.account, persisted.facts, spec);
        if (ev.status === "pass") {
          seenAccountIds.add(persisted.account.accountId);
          winningAccounts.push({
            account: persisted.account,
            facts: persisted.facts,
            fitScore: ev.fitScore,
            intentScore: ev.intentScore,
            coverage: ev.evidenceCoverage,
            reasons: ev.reasons,
          });
        }
      }
    }
  }

  // Phase B: Resolve decision-makers strictly inside winning account_ids
  const existingKeys = readExistingIdentityKeys();
  const excludedNames = new Set<string>();
  for (const rawEx of options.excludeList || []) {
    const trimmed = String(rawEx || "").trim();
    if (!trimmed) continue;
    const liEx = canonicalLinkedInIdentity(trimmed);
    if (liEx) {
      existingKeys.add(liEx);
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("linkedin:") || lower.startsWith("email:")) {
      existingKeys.add(lower);
    } else if (lower.includes("@")) {
      existingKeys.add(`email:${lower}`);
    } else {
      excludedNames.add(lower.replace(/\s+/g, " "));
    }
  }
  const seenLi = new Set<string>();
  const collected: any[] = [];
  const matchScoreRows: Parameters<typeof upsertMatchScoresBatch>[0] = [];
  const roleClause = spec.roleSeniorities.includes("founder")
    ? '("Founder" OR "Co-Founder" OR "CEO" OR "Managing Director")'
    : '("Owner" OR "Partner" OR "CEO" OR "Director")';

  const rankedAccounts = [...winningAccounts].sort(
    (a, b) => b.fitScore + b.intentScore - (a.fitScore + a.intentScore),
  );
  for (const entry of rankedAccounts) {
    if (collected.length >= options.targetLimit || options.signal?.aborted) break;
    const acc = entry.account;
    const q = `site:linkedin.com/in/ "${acc.displayName}" ${roleClause}`;
    externalSearchCalls++;
    const hits = await searchWeb(q, {
      maxResults: 5,
      includeDomains: ["linkedin.com"],
      signal: options.signal,
    });
    const accountEval = evaluateAccountAgainstIcp(acc, entry.facts, spec);

    for (const hit of hits) {
      if (collected.length >= options.targetLimit) break;
      const liKey = canonicalLinkedInIdentity(hit.url);
      if (!liKey || seenLi.has(liKey) || existingKeys.has(liKey)) continue;
      seenLi.add(liKey);

      const parsed = parseLinkedInSnippet(hit.title, hit.content);
      if (!parsed.fullName) continue;
      if (excludedNames.has(parsed.fullName.toLowerCase().replace(/\s+/g, " ").trim())) continue;
      const quickSeniority = classifyTitleToSeniority(parsed.headline);
      let personCard: PersonFactCard;
      if (quickSeniority !== "unknown") {
        const inferredCountry =
          inferCountryFromLocationOrLinkedIn(parsed.headline, hit.url) ||
          acc.hqCountry ||
          undefined;
        personCard = {
          fullName: parsed.fullName,
          roleSeniority: quickSeniority,
          companyName: parsed.companyName || acc.displayName,
          companyDomain: acc.rootDomain || undefined,
          country: inferredCountry,
          verbatimQuote: `${parsed.fullName} - ${parsed.headline}`.slice(0, 200),
          confidence: 0.85,
        };
      } else {
        const extracted = await extractPe(
          `${hit.title}\n${hit.content}`,
          { fullName: parsed.fullName, title: parsed.headline, companyName: acc.displayName },
          { signal: options.signal, sessionId: options.sessionId },
        );
        if (!extracted) continue;
        personCard = extracted;
      }

      const evalRes = evaluatePersonAgainstIcp(personCard, accountEval, spec);
      let finalVerdict = evalRes.verdictStatus;
      let finalHardPass = evalRes.hardPass;
      let finalReasons = evalRes.reasons;

      if (evalRes.needsReferee && refereeCalls < Math.max(2, Math.ceil(options.targetLimit * 0.2))) {
        refereeCalls++;
        const ref = await referee(acc, personCard, spec, evalRes.reasons, {
          signal: options.signal,
          sessionId: options.sessionId,
        });
        if (ref.verdict === "qualified") {
          finalVerdict = "qualified_partial";
          finalHardPass = 1;
          finalReasons = [...finalReasons, `referee_pass:${ref.reason}`];
        } else if (ref.verdict === "hard_fail") {
          finalVerdict = "hard_fail";
          finalHardPass = 0;
          finalReasons = [...finalReasons, `referee_fail:${ref.reason}`];
        }
      }

      if (finalHardPass !== 1) continue;

      const leadId = crypto
        .createHash("sha1")
        .update(`${options.sessionId}|${liKey}`)
        .digest("hex")
        .slice(0, 24);
      const orgQuote =
        entry.facts.find((f) => f.evidenceQuote)?.evidenceQuote ||
        acc.primaryOffering ||
        acc.displayName;
      const personQuote = personCard.verbatimQuote || `${personCard.fullName} - ${parsed.headline}`;
      const leadRecord = {
        id: leadId,
        fullName: personCard.fullName,
        currentTitle: parsed.headline,
        currentCompany: acc.displayName,
        company: acc.displayName,
        companyDomain: acc.rootDomain || undefined,
        accountId: acc.accountId,
        location: personCard.location || acc.hqCountry || "",
        score: evalRes.fitScore,
        fitScore: evalRes.fitScore,
        intentScore: evalRes.intentScore,
        contactDetails: {
          linkedinUrl: hit.url,
          website: acc.rootDomain ? `https://${acc.rootDomain}` : undefined,
        },
        sourceUrl: hit.url,
        judgmentInsight: {
          status: finalVerdict,
          score: evalRes.fitScore,
          reason: finalReasons.slice(0, 5).join(", "),
        },
        // ADR-0015: populate qualification with verbatim evidence quotes so
        // hasGroundedQualification() succeeds without demoting valid engine writes.
        qualification: {
          verdict: finalVerdict === "hard_fail" ? "rejected" : finalVerdict,
          finalScore: evalRes.fitScore,
          score: evalRes.fitScore,
          confidence: personCard.confidence,
          requirements: [
            {
              id: "org_fit",
              status: "pass",
              evidenceQuote: String(orgQuote).slice(0, 300),
            },
            {
              id: "person_role",
              status: "pass",
              evidenceQuote: String(personQuote).slice(0, 300),
            },
          ],
        },
        evidence: {
          evidenceBlock: `${hit.title}\n${hit.content}`.slice(0, 800),
          requirements: [
            {
              id: "org_fit",
              status: "pass",
              evidenceQuote: String(orgQuote).slice(0, 300),
            },
          ],
        },
        _accountId: acc.accountId,
      };
      collected.push(leadRecord);
      matchScoreRows.push({
        leadId,
        icpId: spec.icpId,
        accountId: acc.accountId,
        hardPass: finalHardPass,
        fitScore: evalRes.fitScore,
        intentScore: evalRes.intentScore,
        evidenceCoverage: evalRes.evidenceCoverage,
        verdictStatus: finalVerdict,
        reasons: finalReasons,
      });
    }
  }

  const deduped = sanitizeAndCollapseNearDuplicates(collected).slice(0, options.targetLimit);
  const nowIso = new Date().toISOString();
  const mappedLeads: Record<string, any>[] = deduped.map((lead) =>
    mapCandidateToPersistedLead(lead, lead.id, nowIso),
  );
  const persistence = { createdCount: 0, updatedCount: 0, duplicateCount: 0 };
  const persistedLeads: Record<string, any>[] = [];

  if (options.persistLeads !== false && deduped.length > 0) {
    const scoreByTempId = new Map(matchScoreRows.map((r) => [r.leadId, r]));
    const resolvedScores: Parameters<typeof upsertMatchScoresBatch>[0] = [];
    for (let i = 0; i < deduped.length; i++) {
      const lead = deduped[i];
      const mapped = mappedLeads[i];
      const accountIdentity = resolveCanonicalAccountKey({
        domain: lead.companyDomain,
        companyName: lead.currentCompany,
        fullName: lead.fullName,
      });
      const targetAccountId = lead._accountId || accountIdentity?.accountId || null;
      const writeRes = upsertLeadWithIdentity(mapped, { isEngineWrite: true });
      if (writeRes.disposition === "created") persistence.createdCount++;
      else if (writeRes.disposition === "updated") persistence.updatedCount++;
      else if (writeRes.disposition === "duplicate") persistence.duplicateCount++;
      if (targetAccountId) {
        linkLeadAccountId(writeRes.lead.id, targetAccountId);
        (writeRes.lead as any).accountId = targetAccountId;
      }
      persistedLeads.push(writeRes.lead);
      const pending = scoreByTempId.get(lead.id);
      if (pending) {
        resolvedScores.push({
          ...pending,
          leadId: writeRes.lead.id,
          accountId: targetAccountId,
        });
      }
    }
    if (resolvedScores.length > 0) {
      upsertMatchScoresBatch(resolvedScores);
    }
  } else {
    persistedLeads.push(...mappedLeads);
  }

  log(
    `[AccountFirst] Complete: ${deduped.length}/${options.targetLimit} leads (graph=${accountsFromGraph}, discovered=${accountsDiscovered}, searches=${externalSearchCalls}, referee=${refereeCalls}).`,
  );

  return {
    icpId: spec.icpId,
    spec,
    accountsFromGraph,
    accountsDiscovered,
    leads: deduped,
    persistedLeads,
    persistence,
    refereeCalls,
    externalSearchCalls,
  };
}
