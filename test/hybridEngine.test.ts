import test from "node:test";
import assert from "node:assert/strict";
import { isFlagEnabled } from "../server/leadSearch/featureFlags.js";
import {
  ensureAccountGraphSeeded,
  extractExclusionKeysFromLeads,
  getAccountFirstMode,
  getSeedAccountsForBrief,
  mergeHybridLeads,
  shouldRunAccountFirst,
  syncClassicLeadsIntoAccountGraph,
} from "../server/leadSearch/accountGraph/hybridCoordinator.js";
import { buildDeterministicProspectContract } from "../server/leadSearch/prospectContract.js";
import { executeAccountFirstDiscovery } from "../server/leadSearch/accountGraph/accountFirstEngine.js";
import {
  getAccountByDomain,
  getAccountFacts,
  getLeadsDb,
  queryAccountsForIcp,
  readMatchScoresByIcp,
  upsertAccount,
  upsertAccountFacts,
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

test("hybrid engine flags default ON and remain individually overridable", () => {
  const prevAf = process.env.ACCOUNT_FIRST_ENGINE_ENABLED;
  const prevHy = process.env.ACCOUNT_HYBRID_FALLBACK_ENABLED;
  try {
    delete process.env.ACCOUNT_FIRST_ENGINE_ENABLED;
    delete process.env.ACCOUNT_HYBRID_FALLBACK_ENABLED;
    assert.equal(isFlagEnabled.accountFirstEngine(), true);
    assert.equal(isFlagEnabled.accountHybridFallback(), true);
    assert.equal(shouldRunAccountFirst({}), true);
    assert.equal(shouldRunAccountFirst({ initialCheckpoint: { stage: "judge" } }), false);
    assert.equal(shouldRunAccountFirst({ parentSessionId: "parent-1" }), false);
    assert.equal(shouldRunAccountFirst({ skipAccountFirst: true }), false);

    process.env.ACCOUNT_FIRST_ENGINE_ENABLED = "false";
    assert.equal(isFlagEnabled.accountFirstEngine(), false);
    assert.equal(shouldRunAccountFirst({}), false);
    assert.equal(isFlagEnabled.accountHybridFallback(), true);

    process.env.ACCOUNT_FIRST_ENGINE_ENABLED = "true";
    process.env.ACCOUNT_HYBRID_FALLBACK_ENABLED = "false";
    assert.equal(isFlagEnabled.accountFirstEngine(), true);
    assert.equal(isFlagEnabled.accountHybridFallback(), false);
  } finally {
    if (prevAf === undefined) delete process.env.ACCOUNT_FIRST_ENGINE_ENABLED;
    else process.env.ACCOUNT_FIRST_ENGINE_ENABLED = prevAf;
    if (prevHy === undefined) delete process.env.ACCOUNT_HYBRID_FALLBACK_ENABLED;
    else process.env.ACCOUNT_HYBRID_FALLBACK_ENABLED = prevHy;
  }
});

test("extractExclusionKeysFromLeads and mergeHybridLeads dedupe accurately", () => {
  const keys = extractExclusionKeysFromLeads([
    {
      id: "l1",
      fullName: "John Smith",
      profile: {
        contactDetails: {
          linkedinUrl: "https://www.linkedin.com/in/john-smith-agency/",
          email: "John@Agency.io",
        },
      },
    },
    {
      id: "l2",
      fullName: "Unique Stealth Founder",
      profile: { contactDetails: {} },
    },
  ]);
  assert.ok(keys.includes("linkedin:john-smith-agency"));
  assert.ok(keys.includes("email:john@agency.io"));
  assert.ok(!keys.includes("John Smith"), "must not emit risky bare name when exact identity exists");
  assert.ok(keys.includes("Unique Stealth Founder"), "falls back to fullName when no stronger identity exists");

  const merged = mergeHybridLeads(
    [
      { id: "af-1", fullName: "Alice", profile: { contactDetails: { linkedinUrl: "https://linkedin.com/in/alice-one" } } },
      { id: "af-2", fullName: "Bob", profile: { contactDetails: { linkedinUrl: "https://linkedin.com/in/bob-two" } } },
    ],
    [
      { id: "af-1", fullName: "Alice Dup ID", profile: { contactDetails: {} } },
      { id: "cl-1", fullName: "Bob Dup LI", profile: { contactDetails: { linkedinUrl: "https://uk.linkedin.com/in/bob-two/" } } },
      { id: "cl-2", fullName: "Carol", profile: { contactDetails: { linkedinUrl: "https://linkedin.com/in/carol-three" } } },
    ],
  );
  assert.deepEqual(
    merged.map((m) => m.id),
    ["af-1", "af-2", "cl-2"],
  );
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

test("executeAccountFirstDiscovery honors excludeList keys", async () => {
  const acc = upsertAccount({
    accountId: "dom:exclude-check-agency.io",
    rootDomain: "exclude-check-agency.io",
    canonicalName: "exclude check agency",
    displayName: "Exclude Check Agency",
    businessModel: "b2b_services",
    industry: "b2b outbound lead generation",
    hqCountry: "UK",
    orgStatus: "verified",
  });
  upsertAccountFacts([
    {
      accountId: acc.accountId,
      factKey: "business_model",
      factValue: "b2b_services",
      confidence: 0.95,
      evidenceQuote: "B2B outbound lead generation agency",
      quoteVerified: true,
      ttlDays: 90,
    },
  ]);

  const res = await executeAccountFirstDiscovery({
    sessionId: "af-exclude-test",
    brief: "Founders of B2B outbound lead generation agencies in the UK",
    targetLimit: 2,
    excludeList: ["linkedin:skipped-founder", "Skipped Name"],
    useLlmCompiler: false,
    persistLeads: false,
    ports: {
      searchWeb: async (q) => {
        if (!q.includes("site:linkedin.com/in/")) return [];
        return [
          {
            title: "Alpha One - Founder - Exclude Check Agency | LinkedIn",
            url: "https://uk.linkedin.com/in/skipped-founder",
            content: "Founder at Exclude Check Agency, UK.",
          },
          {
            title: "Skipped Name - CEO - Exclude Check Agency | LinkedIn",
            url: "https://uk.linkedin.com/in/skipped-by-name",
            content: "CEO at Exclude Check Agency, UK.",
          },
          {
            title: "Allowed Founder - Founder - Exclude Check Agency | LinkedIn",
            url: "https://uk.linkedin.com/in/allowed-founder",
            content: "Founder at Exclude Check Agency, UK.",
          },
        ];
      },
    },
  });
  assert.deepEqual(
    res.leads.map((l) => l.fullName),
    ["Allowed Founder"],
  );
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

test("session 8a8b7279 quality regressions: word-boundary ai, exclusion stripping, enterprise/junk block, /in/ guard, markdown parse, real geo, employer match, seed_classic default", async () => {
  // 1. Default mode is seed_classic (unified pipeline, never bypassing Classic judge)
  const prevMode = process.env.ACCOUNT_FIRST_ENGINE_MODE;
  try {
    delete process.env.ACCOUNT_FIRST_ENGINE_MODE;
    assert.equal(getAccountFirstMode(), "seed_classic");
    process.env.ACCOUNT_FIRST_ENGINE_MODE = "standalone";
    assert.equal(getAccountFirstMode(), "standalone");
  } finally {
    if (prevMode === undefined) delete process.env.ACCOUNT_FIRST_ENGINE_MODE;
    else process.env.ACCOUNT_FIRST_ENGINE_MODE = prevMode;
  }

  // 2. Exclusions must NOT leak into IcpSpec industries OR prospectContract company_type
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

  // 3. Word-boundary "ai" must NOT match "training"; EY & synthesized junk domains fail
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

  // 4. Good AI automation agency DOES pass and appears in getSeedAccountsForBrief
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
  const seed = await getSeedAccountsForBrief(brief, 20);
  assert.ok(seed.accounts.some((e) => e.account.accountId === goodAcc.accountId));
  assert.ok(!seed.accounts.some((e) => e.account.accountId === eyAcc.accountId));
  assert.ok(!seed.accounts.some((e) => e.account.accountId === fakeAcc.accountId));
  assert.ok(!seed.accounts.some((e) => e.account.accountId === coachingAcc.accountId));

  // 5. executeAccountFirstDiscovery blocks /posts/, parses raw markdown names, rejects wrong geo & wrong employer
  const afRes = await executeAccountFirstDiscovery({
    sessionId: "af-quality-guards",
    brief,
    targetLimit: 5,
    useLlmCompiler: false,
    persistLeads: false,
    ports: {
      searchWeb: async (q) => {
        if (!q.includes("FlowBridgeTest")) return [];
        return [
          {
            title: "Random Event Post | LinkedIn",
            url: "https://www.linkedin.com/posts/someone_flowbridgetest-event-12345",
            content: "Founder at FlowBridgeTest speaking in New York.",
          },
          {
            title: "https://www.linkedin.com/in/india-wrong-geo",
            url: "https://www.linkedin.com/in/india-wrong-geo",
            content: "# Ravindra Test\nHeadline: Founder at FlowBridgeTest\nLocation: Jaipur, Rajasthan, India\n",
          },
          {
            title: "Other Co Founder - Founder at Unrelated Logistics | LinkedIn",
            url: "https://www.linkedin.com/in/unrelated-logistics-guy",
            content: "Founder at Unrelated Logistics in Austin, Texas. Mentioned FlowBridgeTest once.",
          },
          {
            title: "https://www.linkedin.com/in/real-md-founder",
            url: "https://www.linkedin.com/in/real-md-founder",
            content: "# Alex Rivera\nHeadline: Co-Founder & Managing Director at FlowBridgeTest\nLocation: Austin, Texas, United States\n",
          },
        ];
      },
    },
  });
  assert.deepEqual(
    afRes.leads.map((l) => l.fullName),
    ["Alex Rivera"],
  );
  assert.ok(afRes.leads[0].location.includes("Austin"));
});
