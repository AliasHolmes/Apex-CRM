import test from "node:test";
import assert from "node:assert/strict";
import {
  ensureAccountGraphSeeded,
  syncClassicLeadsIntoAccountGraph,
} from "../server/leadSearch/accountGraph/hybridCoordinator.js";
import { mergeResumedTraceSummary } from "../server/leadSearch/discoveryEngine.js";
import { buildDeterministicProspectContract } from "../server/leadSearch/prospectContract.js";
import {
  getAccountByDomain,
  getAccountFacts,
  getLeadsDb,
  queryAccountsForIcp,
  readMatchScoresByIcp,
  upsertAccount,
  upsertLeadWithIdentity,
} from "../server/db.js";
import {
  inferCountryFromLocationOrLinkedIn,
  normalizeBusinessModelLabel,
  normalizeGeoCountry,
} from "../server/leadSearch/accountGraph/accountKey.js";
import {
  buildDeterministicIcpSpec,
  evaluateAccountAgainstIcp,
  evaluatePersonAgainstIcp,
} from "../server/leadSearch/accountGraph/icpSpec.js";

test("mergeResumedTraceSummary preserves pre-resume LLM and search telemetry", () => {
  const preResumeProvider = {
    llm: {
      calls: 49,
      successes: 49,
      failures: 0,
      skipped: 0,
      latencyMs: 382693,
      avgLatencyMs: 7810,
      inputTokens: 113197,
      outputTokens: 60498,
      totalTokens: 173695,
      estimatedCostUsd: 0,
      fallbackUses: 0,
      models: {
        "gemini-4-helium": {
          calls: 49,
          successes: 49,
          failures: 0,
          inputTokens: 113197,
          outputTokens: 60498,
          totalTokens: 173695,
          estimatedCostUsd: 0,
        },
      },
    },
    tavily: {
      calls: 12,
      successes: 12,
      failures: 0,
      skipped: 0,
      latencyMs: 4800,
      avgLatencyMs: 400,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      fallbackUses: 0,
      models: {},
    },
  };
  const preResumeCost = {
    estimatedUsd: 0.096,
    searchCostUsd: 0.096,
    inputTokens: 113197,
    outputTokens: 60498,
    totalTokens: 173695,
    searchCredits: {
      tavilySearch: 12,
      tavilyExtract: 0,
      brightDataSerp: 0,
      brightDataScrape: 0,
      totalCredits: 12,
    },
  };
  const postResume = {
    providerSummary: {
      llm: {
        calls: 0,
        successes: 0,
        failures: 0,
        skipped: 0,
        latencyMs: 0,
        avgLatencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        fallbackUses: 0,
        models: {},
      },
      brightdata: {
        calls: 2,
        successes: 2,
        failures: 0,
        skipped: 0,
        latencyMs: 1000,
        avgLatencyMs: 500,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        fallbackUses: 0,
        models: {},
      },
    },
    costSummary: {
      estimatedUsd: 0.003,
      searchCostUsd: 0.003,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      searchCredits: {
        tavilySearch: 0,
        tavilyExtract: 0,
        brightDataSerp: 2,
        brightDataScrape: 0,
        totalCredits: 2,
      },
    },
  };
  const merged = mergeResumedTraceSummary(
    postResume as Record<string, any>,
    preResumeProvider,
    preResumeCost,
    20,
  );
  assert.equal(merged.providerSummary.llm.calls, 49);
  assert.equal(merged.providerSummary.llm.totalTokens, 173695);
  assert.equal(merged.providerSummary.llm.models["gemini-4-helium"].calls, 49);
  assert.equal(merged.providerSummary.tavily.calls, 12);
  assert.equal(merged.providerSummary.brightdata.calls, 2);
  assert.equal(merged.costSummary.searchCredits.totalCredits, 14);
  assert.equal(merged.costSummary.searchCostUsd, 0.099);
  assert.equal(merged.costSummary.estimatedUsd, 0.099);
  assert.equal(merged.costSummary.costPerAcceptedLead, 0.00495);
});

test("ensureAccountGraphSeeded lazily seeds once from company_profiles", () => {
  const db = getLeadsDb();
  db.exec("DELETE FROM account_facts; DELETE FROM match_scores; UPDATE leads SET account_id = NULL; DELETE FROM accounts;");
  db.prepare(
    `INSERT OR REPLACE INTO company_profiles (
       company_key, company_name, business_model, industry,
       primary_offering, evidence_quote, quote_verified, source_length, updated_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "seed-agency.io",
    "Seed Agency",
    "b2b_services",
    "lead generation",
    "Outbound agency",
    "We are a B2B lead generation agency",
    1,
    400,
    new Date().toISOString(),
    new Date(Date.now() + 86400_000 * 30).toISOString(),
  );

  const first = ensureAccountGraphSeeded();
  assert.equal(first.ran, true);
  assert.ok(first.accountsCreatedOrUpdated >= 1);
  assert.ok(getAccountByDomain("seed-agency.io"));

  const second = ensureAccountGraphSeeded();
  assert.equal(second.ran, false, "must skip re-seed once accounts table is populated");
});

test("syncClassicLeadsIntoAccountGraph enriches graph without downgrading verified or blocked accounts or CRM fields", async () => {
  const verifiedAcc = upsertAccount({
    accountId: "dom:verified-preserve.io",
    rootDomain: "verified-preserve.io",
    canonicalName: "verified preserve",
    displayName: "Verified Preserve",
    businessModel: "b2b_services",
    industry: "lead generation",
    orgStatus: "verified",
  });
  upsertAccount({
    accountId: "dom:blocked-stay-blocked.io",
    rootDomain: "blocked-stay-blocked.io",
    canonicalName: "blocked stay blocked",
    displayName: "Blocked Stay Blocked",
    orgStatus: "blocked",
  });

  const lead1 = upsertLeadWithIdentity({
    id: "hy-lead-1",
    fullName: "Dana Founder",
    currentCompany: "Verified Preserve",
    profile: {
      fullName: "Dana Founder",
      headline: "Founder & CEO",
      currentCompany: "Verified Preserve",
      location: "London, UK",
      contactDetails: {
        linkedinUrl: "https://uk.linkedin.com/in/dana-founder-vp",
        website: "https://verified-preserve.io",
      },
      companyAttribution: {
        companyName: "Verified Preserve",
        companyDomain: "verified-preserve.io",
        businessModel: "software_product",
        quoteVerified: false,
        verbatimEvidenceQuote: "",
      },
      companyIntentEvidence: [
        {
          signal: "hiring",
          excerpt: "We are hiring 3 SDRs in London right now",
          url: "https://verified-preserve.io/careers",
        },
      ],
    },
  }).lead;

  const db = getLeadsDb();
  db.prepare("UPDATE leads SET stage = 'QUALIFIED', review_status = 'APPROVED', next_action = 'CALL' WHERE id = ?").run(lead1.id);

  const summary = await syncClassicLeadsIntoAccountGraph({
    brief: "Founders of B2B lead generation agencies in the UK",
    leads: [lead1],
    sessionId: "hy-sync-1",
  });
  assert.ok(summary.accountsSynced >= 1);
  assert.ok(summary.factsWritten >= 1);
  assert.equal(summary.leadsLinked, 1);
  assert.equal(summary.matchScoresWritten, 1);

  const afterAcc = getAccountByDomain("verified-preserve.io");
  assert.equal(afterAcc?.orgStatus, "verified", "must never downgrade verified account to provisional");
  assert.equal(afterAcc?.businessModel, "b2b_services", "must never overwrite verified model with unverified guess");
  assert.ok(
    getAccountFacts(verifiedAcc.accountId).some((f) => f.factKey === "intent:hiring"),
    "must persist verified intent fact from Classic lead",
  );

  const leadRow = db
    .prepare("SELECT account_id, stage, review_status, next_action FROM leads WHERE id = ?")
    .get(lead1.id) as any;
  assert.equal(leadRow.account_id, "dom:verified-preserve.io");
  assert.equal(leadRow.stage, "QUALIFIED");
  assert.equal(leadRow.review_status, "APPROVED");
  assert.equal(leadRow.next_action, "CALL");

  const scores = readMatchScoresByIcp(summary.icpId, 10);
  assert.ok(scores.some((s) => s.leadId === lead1.id));

  // Verify blocked account is untouched
  const blockedLead = upsertLeadWithIdentity({
    id: "hy-lead-blocked",
    fullName: "Eve Blocked",
    currentCompany: "Blocked Stay Blocked",
    profile: {
      fullName: "Eve Blocked",
      headline: "Founder",
      currentCompany: "Blocked Stay Blocked",
      contactDetails: { website: "https://blocked-stay-blocked.io" },
    },
  }).lead;
  await syncClassicLeadsIntoAccountGraph({
    brief: "Founders of B2B lead generation agencies in the UK",
    leads: [blockedLead],
    sessionId: "hy-sync-blocked",
  });
  assert.equal(getAccountByDomain("blocked-stay-blocked.io")?.orgStatus, "blocked");
});

test("harmony audit fixes: country aliasing, ISO subdomains, object intent evidence, and legacy model normalization", async () => {
  assert.equal(normalizeGeoCountry("IE"), "Ireland");
  assert.equal(normalizeGeoCountry("GB"), "UK");
  assert.equal(normalizeGeoCountry("US"), "USA");
  assert.equal(normalizeBusinessModelLabel("client_services_agency"), "b2b_services");
  assert.equal(normalizeBusinessModelLabel("software_saas"), "software_product");
  assert.equal(normalizeBusinessModelLabel("unverified"), null);
  assert.equal(inferCountryFromLocationOrLinkedIn("Jersey City, New Jersey"), "USA");
  assert.equal(inferCountryFromLocationOrLinkedIn("", "https://ie.linkedin.com/in/irish-founder"), "Ireland");

  // queryAccountsForIcp expands United States -> USA and United Kingdom -> UK
  upsertAccount({
    accountId: "dom:harmony-usa-agency.io",
    rootDomain: "harmony-usa-agency.io",
    canonicalName: "harmony usa agency",
    displayName: "Harmony USA Agency",
    businessModel: "b2b_services",
    industry: "lead generation",
    hqCountry: "USA",
    orgStatus: "verified",
  });
  const usaHits = queryAccountsForIcp({
    allowedBusinessModels: ["b2b_services"],
    countries: ["United States"],
    limit: 50,
  });
  assert.ok(usaHits.some((a) => a.accountId === "dom:harmony-usa-agency.io"));

  // Irish founder from ie.linkedin.com passes Ireland brief (previously hard-failed)
  const ieAcc = upsertAccount({
    accountId: "dom:dublin-growth.ie",
    rootDomain: "dublin-growth.ie",
    canonicalName: "dublin growth",
    displayName: "Dublin Growth",
    businessModel: "b2b_services",
    industry: "b2b outbound lead generation",
    hqCountry: "Ireland",
    orgStatus: "verified",
  });
  const ieSpec = buildDeterministicIcpSpec("Founders of B2B outbound lead generation agencies in Ireland");
  const ieAccEval = evaluateAccountAgainstIcp(ieAcc, [], ieSpec);
  const iePersonEval = evaluatePersonAgainstIcp(
    {
      fullName: "Niamh Walsh",
      roleSeniority: "founder",
      companyName: "Dublin Growth",
      companyDomain: "dublin-growth.ie",
      country: "IE",
      verbatimQuote: "Niamh Walsh - Founder at Dublin Growth",
      confidence: 0.9,
    },
    ieAccEval,
    ieSpec,
  );
  assert.equal(iePersonEval.hardPass, 1);

  // syncClassicLeadsIntoAccountGraph normalizes client_services_agency, reads object intent, & writes tech hints
  const classicLead = upsertLeadWithIdentity({
    id: "hy-harmony-lead",
    fullName: "Owen Agency",
    currentCompany: "Harmony Classic Agency",
    profile: {
      fullName: "Owen Agency",
      headline: "Co-Founder & CEO",
      currentCompany: "Harmony Classic Agency",
      location: "Austin, Texas",
      contactDetails: {
        linkedinUrl: "https://www.linkedin.com/in/owen-agency",
        website: "https://harmony-classic-agency.io",
      },
      companyAttribution: {
        companyName: "Harmony Classic Agency",
        companyDomain: "harmony-classic-agency.io",
        businessModel: "client_services_agency",
        industry: "b2b outbound",
        quoteVerified: true,
        verbatimEvidenceQuote: "Co-Founder at Harmony Classic Agency",
      },
      companyIntentEvidence: {
        evidenceQuality: "good",
        buyingSignals: ["Hiring Outbound SDR"],
      },
      techStackHints: ["Clay", "hiring"],
    },
  }).lead;
  await syncClassicLeadsIntoAccountGraph({
    brief: "Founders of B2B outbound agencies in USA",
    leads: [classicLead],
    sessionId: "hy-harmony-sync",
  });
  const syncedAcc = getAccountByDomain("harmony-classic-agency.io");
  assert.equal(syncedAcc?.businessModel, "b2b_services");
  assert.equal(syncedAcc?.hqCountry, "USA");
  const syncedFacts = getAccountFacts(syncedAcc!.accountId);
  assert.ok(syncedFacts.some((f) => f.factKey === "uses_tool:clay"));
  assert.ok(syncedFacts.some((f) => f.factKey === "hiring"));
  assert.ok(syncedFacts.some((f) => f.factKey === "intent:hiring_outbound_sdr"));
});

test("session 8a8b7279 quality regressions: word-boundary ai, exclusion stripping, and enterprise/junk block", () => {
  // 1. Exclusions must NOT leak into IcpSpec industries OR prospectContract company_type
  const brief =
    "Founders, Co-Founders, Owners, and Managing Directors of AI automation agencies with 5-25 employees in the US, UK, or Australia actively hiring Python developers, using n8n or Zapier, exclude solo consultants and SaaS vendors";
  const spec = buildDeterministicIcpSpec(brief);
  assert.equal(spec.version, "icp-v2");
  assert.ok(!spec.industries.includes("saas"), "excluded 'SaaS vendors' must not leak into positive industries");
  assert.ok(spec.industries.includes("ai"));

  const contract = buildDeterministicProspectContract(brief);
  const companyTypes = contract.requirements
    .filter((r) => r.scope === "company_type" || r.scope === "company_industry")
    .flatMap((r) => [r.sourcePhrase, ...r.acceptableTerms]);
  assert.ok(
    companyTypes.every((t) => !/^exclude\b/i.test(String(t || "").trim())),
    `deterministic fallback must not leak 'exclude ...' into company_type: ${JSON.stringify(companyTypes)}`,
  );

  // 2. Word-boundary "ai" must NOT match "training"; EY & synthesized junk domains fail
  const coachingAcc = upsertAccount({
    accountId: "dom:jt-coaching-test.com",
    rootDomain: "jt-coaching-test.com",
    canonicalName: "jt coaching test",
    displayName: "JT Coaching Test",
    businessModel: "b2b_services",
    industry: "Professional Training and Coaching",
    hqCountry: "USA",
    orgStatus: "verified",
  });
  assert.equal(evaluateAccountAgainstIcp(coachingAcc, [], spec).status, "unknown", "'training' must not match 'ai'");

  const eyAcc = upsertAccount({
    accountId: "dom:ey.com",
    rootDomain: "ey.com",
    canonicalName: "ey consulting",
    displayName: "EY Consulting",
    businessModel: "b2b_services",
    industry: "AI consulting",
    hqCountry: "USA",
    orgStatus: "verified",
  });
  assert.equal(evaluateAccountAgainstIcp(eyAcc, [], spec).status, "fail", "EY must fail 5-25 size brief");

  const fakeAcc = upsertAccount({
    accountId: "dom:publishedaimlresearcher.com",
    rootDomain: "publishedaimlresearcher.com",
    canonicalName: "published ai ml researcher",
    displayName: "Published AI/ML Researcher",
    businessModel: "b2b_services",
    industry: "AI consulting and development",
    hqCountry: "USA",
    orgStatus: "verified",
  });
  assert.equal(evaluateAccountAgainstIcp(fakeAcc, [], spec).status, "fail", "legacy synthesized domain must fail");

  // 3. Good AI automation agency passes ICP evaluation
  const goodAcc = upsertAccount({
    accountId: "dom:real-flowbridge-test.io",
    rootDomain: "real-flowbridge-test.io",
    canonicalName: "real flowbridge test",
    displayName: "FlowBridgeTest",
    businessModel: "b2b_services",
    industry: "AI automation agency",
    hqCountry: "USA",
    sizeBand: "11-50",
    orgStatus: "verified",
  });
  assert.equal(evaluateAccountAgainstIcp(goodAcc, [], spec).status, "pass");
});
