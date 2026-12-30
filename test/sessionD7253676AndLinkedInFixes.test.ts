import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveCanonicalAccountKey,
  isLikelyFakeSynthesizedDomain,
  normalizeSizeBand,
  resolveAccountHqCountry,
} from "../server/leadSearch/accountGraph/accountKey.js";
import { persistCompanyFactCard } from "../server/leadSearch/accountGraph/factCardExtractor.js";
import { extractCompanySourceText } from "../server/leadSearch/companyAttribution.js";
import { buildDeterministicProspectContract } from "../server/leadSearch/prospectContract.js";
import { resolveTitleFromQualification } from "../server/leadSearch/titleResolution.js";
import { classifyTitle } from "../server/leadSearch/titleTriage.js";
import { NON_SERVICES_AGENCY_REGEX, candidateMatchesWrongVertical } from "../server/leadSearch/profileQuality.js";
import { resolveLocationFromQualification } from "../server/leadSearch/locationResolution.js";
import {
  normalizeLinkedInUrl,
  toCanonicalLinkedInProfileUrl,
} from "../server/services/linkedinEvidence.js";
import { probeLinkedInUrlLiveness, annotateLeadsLinkedInLiveness } from "../server/leadSearch/linkedinLiveness.js";
import { toLinkedInSearchQuery } from "../server/leadSearch/strategist.js";
import { isValidFlywheelCompany, buildAccountFlywheelItems, executePlanStage } from "../server/leadSearch/stages/planStage.js";
import { isCompanyProfileLead } from "../server/leadSearch/stages/extractStage.js";
import { filterNonDecisionMakers } from "../server/leadSearch/stages/judgeStage.js";
import { isBlockedAccountNameOrDomain } from "../server/leadSearch/accountGraph/accountKey.js";
import { scheduleAdaptiveRetrievalTasks } from "../server/leadSearch/adaptiveScheduler.js";
import { estimateLLMCostUsd } from "../server/leadSearch/telemetry.js";
import { validateEngineConfig } from "../server/configValidation.js";
import { findCompanyWebsite } from "../server/leadSearch/companyIntent.js";
import { runIntentEnrichment } from "../server/leadSearch/intentEnrichment.js";
import { extractPostSnippets } from "../server/leadSearch/linkedinPostIntent.js";

test("Step 1: accountKey blocks guessed domains, flags fake synthesized slugs, keeps real *com.com", () => {
  const guessed = resolveCanonicalAccountKey({
    domain: "draftclickscom.com",
    companyName: "DraftClicks.com",
    domainProvenance: "guessed",
  });
  assert.ok(guessed);
  assert.equal(guessed.rootDomain, null);
  assert.ok(guessed.accountId.startsWith("org:"));

  // Preserves explicit real domains for legacy callers
  const explicit = resolveCanonicalAccountKey({
    domain: "intercom.com",
    companyName: "Intercom",
  });
  assert.equal(explicit?.accountId, "dom:intercom.com");

  assert.equal(isLikelyFakeSynthesizedDomain("intercom.com", "Intercom"), false);
  assert.equal(isLikelyFakeSynthesizedDomain("procom.com", "Procom"), false);
  assert.equal(isLikelyFakeSynthesizedDomain("alexacom.com", "AlexaCom, LLC"), false);
  assert.equal(isLikelyFakeSynthesizedDomain("draftclickscom.com", "DraftClicks.com"), true);
  assert.equal(isLikelyFakeSynthesizedDomain("hybridaipty.com", "Hybrid Ai Solutions PTY LTD"), true);
  assert.equal(
    isLikelyFakeSynthesizedDomain("superlongfabricatedagencyname.com", "Super Long Fabricated Agency Name"),
    true,
  );
});

test("Step 1: normalizeSizeBand and resolveAccountHqCountry precedence & tie handling", () => {
  assert.equal(normalizeSizeBand("5-25"), "11-50");
  assert.equal(normalizeSizeBand("1-10 employees"), "1-10");
  assert.equal(normalizeSizeBand("unknown"), null);
  assert.equal(normalizeSizeBand("250 people"), "201+");

  // ccTLD beats wrong lead vote
  assert.deepEqual(
    resolveAccountHqCountry({
      verifiedRootDomain: "acme.co.uk",
      displayName: "Acme",
      attributionHqCountry: "USA",
      leadCountries: ["USA", "USA"],
    }),
    { country: "UK", source: "cctld", rank: 4 },
  );

  // Legal name marker beats lead vote
  assert.deepEqual(
    resolveAccountHqCountry({
      verifiedRootDomain: null,
      displayName: "Asia Pacific Distributors Pty Ltd",
      leadCountries: ["UK"],
    }),
    { country: "Australia", source: "name_marker", rank: 3 },
  );

  // Ties return null instead of first-lead-wins
  assert.deepEqual(
    resolveAccountHqCountry({
      verifiedRootDomain: null,
      displayName: "Neutral Co",
      leadCountries: ["USA", "UK"],
    }),
    { country: null, source: "none", rank: 0 },
  );

  // Strict majority wins
  assert.deepEqual(
    resolveAccountHqCountry({
      verifiedRootDomain: null,
      displayName: "Neutral Co",
      leadCountries: ["UK", "USA", "UK"],
    }),
    { country: "UK", source: "lead_majority", rank: 1 },
  );
});

test("Step 1: factCardExtractor checks .valid on verifyEvidencePassage (no grounding bypass)", () => {
  const result = persistCompanyFactCard(
    {
      companyName: "FactCard Test Org",
      businessModel: "b2b_services",
      industry: "ai automation",
      offering: "workflow automation",
      toolsDetected: [],
      hiringRoles: [],
      verbatimQuote: "completely invented hallucinated quote never in text",
      confidence: 0.9,
    },
    {
      domain: "factcardtest.io",
      sourceUrl: "https://factcardtest.io",
      rawEvidence: "We build supply chain logistics hardware for retail warehouses.",
    },
  );
  assert.ok(result);
  assert.equal(result.account.orgStatus, "provisional");
  assert.equal(result.facts.find((f) => f.factKey === "business_model")?.quoteVerified, false);
});

test("Step 1: companyAttribution marks guessed domain provenance when no URL exists", () => {
  const extracted = extractCompanySourceText({
    candidateId: "c1",
    lead: {
      fullName: "Jane Doe",
      currentCompany: "DraftClicks.com",
    },
    evidence: [],
  } as any);
  assert.equal(extracted.domainProvenance, "guessed");
  assert.equal(extracted.domain, "");
});

test("Step 2: prospectContract keeps AI automation agencies while rejecting AI governance", () => {
  const agency = buildDeterministicProspectContract(
    "Founders of AI automation agencies with 5-25 employees in the US",
  );
  const agencyCompReq = agency.requirements.find((r) => r.scope === "company_type");
  assert.ok(agencyCompReq);
  assert.match(agencyCompReq.sourcePhrase || "", /automation agenc/i);

  const gov = buildDeterministicProspectContract("VP of AI governance at enterprises");
  const govCompReq = gov.requirements.find((r) => r.scope === "company_type");
  if (govCompReq) {
    assert.doesNotMatch(govCompReq.sourcePhrase || "", /ai governance/i);
  }
});

test("Step 2: titleResolution replaces slogan titles and blocks cross-company stitching", () => {
  const sloganFixed = resolveTitleFromQualification({
    lead: {
      fullName: "Anthony Sgro",
      currentTitle: "We help B2B teams automate outbound",
      currentCompany: "FlowCraft AI",
    },
    qualification: {
      requirements: [
        {
          requirementId: "person_role-1",
          status: "pass",
          evidenceId: "e1",
          evidenceQuote: "Anthony Sgro - Founder at FlowCraft AI",
        },
      ],
      reason: "Founder",
    } as any,
    evidence: [{ id: "e1", text: "[LINKEDIN] Anthony Sgro - Founder at FlowCraft AI" }],
  });
  assert.ok(sloganFixed);
  assert.match(sloganFixed.title, /founder/i);

  const crossCompany = resolveTitleFromQualification({
    lead: {
      fullName: "Shahram B",
      currentTitle: "",
      currentCompany: "Deltai AI Agency",
    },
    qualification: {
      requirements: [
        {
          requirementId: "person_role-1",
          status: "pass",
          evidenceId: "e1",
          evidenceQuote: "Shahram B - Founder at PMGAGENCY",
        },
      ],
      reason: "Founder",
    } as any,
    evidence: [{ id: "e1", text: "[LINKEDIN] Shahram B - Founder at PMGAGENCY" }],
  });
  assert.equal(crossCompany, null);

  // Non-company geo/placeholder after "at" must NOT false-reject
  const locationAt = resolveTitleFromQualification({
    lead: {
      fullName: "Pat Lee",
      currentTitle: "",
      currentCompany: "Apex Systems",
    },
    qualification: {
      requirements: [
        {
          requirementId: "person_role-1",
          status: "pass",
          evidenceId: "e1",
          evidenceQuote: "Pat Lee - Founder at San Francisco",
        },
      ],
      reason: "Founder",
    } as any,
    evidence: [{ id: "e1", text: "[LINKEDIN] Pat Lee - Founder at San Francisco" }],
  });
  assert.ok(locationAt);
  assert.match(locationAt.title, /founder/i);
});

test("Step 2: titleTriage flags software developer/product engineer as IC, advisor as ambiguous, keeps founder override", () => {
  assert.equal(classifyTitle("Software Developer").isIC, true);
  assert.equal(classifyTitle("AI Product Engineer").isIC, true);
  assert.equal(classifyTitle("Advisor").isIC, false);
  assert.equal(classifyTitle("Advisor").confidence, 4);
  assert.equal(classifyTitle("Founder & Software Developer").isExecutive, true);
});

test("Step 2: profileQuality gates course communities like The Real World", () => {
  assert.ok(
    candidateMatchesWrongVertical(
      { currentCompany: "The Real World", headline: "Automation student" },
      NON_SERVICES_AGENCY_REGEX,
      "b2b_agency",
    ),
  );
});

test("Step 2: locationResolution supports Tier 1 personal quote and Tier 2 company_site tag", () => {
  const tier1 = resolveLocationFromQualification({
    lead: { fullName: "Ada" },
    qualification: {
      requirements: [
        {
          requirementId: "person_location-1",
          scope: "person_location",
          status: "pass",
          evidenceId: "e1",
          evidenceQuote: "Location: Austin, Texas, United States, US",
        },
      ],
    } as any,
  });
  assert.deepEqual(tier1, {
    location: "Austin, Texas, United States",
    provenance: "inferred_from_qualification",
  });

  const serviceAreaRejected = resolveLocationFromQualification({
    lead: { fullName: "Bob" },
    qualification: {
      requirements: [
        {
          requirementId: "person_location-1",
          scope: "person_location",
          status: "pass",
          evidenceId: "e1",
          evidenceQuote: "Helping clients in the UK scale outbound",
        },
      ],
    } as any,
  });
  assert.equal(serviceAreaRejected, null);

  const tier2 = resolveLocationFromQualification({
    lead: {
      fullName: "Cara",
      companyAttribution: { hqCountry: "Australia", quoteVerified: true },
    },
    qualification: { requirements: [] } as any,
  });
  assert.deepEqual(tier2, { location: "Australia", provenance: "company_site" });
});

test("Step 3A: toCanonicalLinkedInProfileUrl enforces www and /in/, blocks /pulse/, leaves normalizeLinkedInUrl intact", () => {
  assert.equal(
    normalizeLinkedInUrl("https://www.linkedin.com/in/jane-doe/"),
    "linkedin.com/in/jane-doe",
  );
  assert.equal(
    toCanonicalLinkedInProfileUrl("http://linkedin.com/in/Jane-Doe?trk=123"),
    "https://www.linkedin.com/in/jane-doe",
  );
  assert.equal(
    toCanonicalLinkedInProfileUrl("https://www.linkedin.com/pulse/ai-trends-2026-bob"),
    "",
  );
  assert.equal(toCanonicalLinkedInProfileUrl("just-a-bare-slug"), "");
});

test("Step 3A: LinkedIn liveness marks only explicit 404/410/redirect-to-404 as dead, keeps 999/403 unknown", async () => {
  const mkFetch = (status: number, loc?: string) =>
    (async () => ({
      status,
      headers: { get: (k: string) => (k.toLowerCase() === "location" ? loc || null : null) },
    })) as unknown as typeof fetch;

  assert.equal(
    (await probeLinkedInUrlLiveness("https://www.linkedin.com/in/missing-404", { fetchImpl: mkFetch(404) })).status,
    "dead",
  );
  assert.equal(
    (await probeLinkedInUrlLiveness("https://www.linkedin.com/in/gone-410", { fetchImpl: mkFetch(410) })).status,
    "dead",
  );
  assert.equal(
    (await probeLinkedInUrlLiveness("https://www.linkedin.com/in/redir-404", { fetchImpl: mkFetch(302, "/404/") })).status,
    "dead",
  );
  assert.equal(
    (await probeLinkedInUrlLiveness("https://www.linkedin.com/in/wall-999", { fetchImpl: mkFetch(999) })).status,
    "unknown",
  );
  assert.equal(
    (await probeLinkedInUrlLiveness("https://www.linkedin.com/in/wall-403", { fetchImpl: mkFetch(403) })).status,
    "unknown",
  );

  const leads: Array<{ contactDetails: { linkedinUrl: string; linkedinUrlStatus?: string } }> = [
    { contactDetails: { linkedinUrl: "https://www.linkedin.com/in/dead-user" } },
  ];
  const res = await annotateLeadsLinkedInLiveness(leads, {
    enabled: true,
    fetchImpl: mkFetch(404),
  });
  assert.equal(res.dead, 1);
  assert.equal(leads[0].contactDetails.linkedinUrlStatus, "dead");
});

test("Step 3C & Step 5: opt-in -inurl: suffix, pipe stripping, and seed_account_guard retention", () => {
  assert.equal(
    toLinkedInSearchQuery({ query: "AI agency founder", lane: "person" }),
    "site:linkedin.com/in/ AI agency founder",
  );
  assert.equal(
    toLinkedInSearchQuery({
      query: "AI agency founder",
      lane: "person",
      excludeNonProfilePaths: true,
    }),
    "site:linkedin.com/in/ AI agency founder -inurl:posts -inurl:jobs -inurl:company",
  );

  assert.equal(isValidFlywheelCompany("Mach9 | Generative AI Strategy"), true);
  const seedItems = buildAccountFlywheelItems(
    ["Mach9 | Generative AI Strategy", "TechTide AI"],
    { person: { includeTitles: ["founder"] }, requiresPerson: true } as any,
    8,
    { maxItems: 2, priority: 1, category: "account_graph_seed", seedAccountGuard: true },
  );
  assert.equal(seedItems.length, 2);
  assert.match(seedItems[0].query, /"Mach9"/);
  assert.doesNotMatch(seedItems[0].query, /Generative AI Strategy/);

  const scheduled = scheduleAdaptiveRetrievalTasks(
    [
      { query: "seed 1", family: "company_type", lane: "person", priority: 1, seedAccountGuard: true } as any,
      { query: "normal 1", family: "company_type", lane: "person", priority: 10 } as any,
      { query: "normal 2", family: "company_type", lane: "person", priority: 11 } as any,
      { query: "normal 3", family: "company_type", lane: "person", priority: 12 } as any,
    ],
    [{ family: "company_type", lane: "person", provider: "tavily", outcome_runs: 20, qualified_candidates: 1 }],
    { enabled: true, maxTasks: 2, minOutcomeRuns: 8, round: 1 },
  );
  assert.ok(scheduled.tasks.some((t) => t.query === "seed 1"));
  assert.ok(scheduled.decisions.some((d) => d.query === "seed 1" && d.reason === "seed_account_guard"));
});

test("Step 3D: telemetry prices gemini-4-helium at $0.00 and configValidation warns on display-only caps", () => {
  assert.equal(estimateLLMCostUsd(100_000, 50_000, "omniroute", "gemini-4-helium"), 0);
  assert.equal(estimateLLMCostUsd(100_000, 50_000, "omniroute", "gemini-helium-medium"), 0);

  const prevRes = process.env.PROVIDER_CREDIT_RESERVATION;
  const prevCap = process.env.TAVILY_MONTHLY_CREDIT_BUDGET;
  try {
    process.env.PROVIDER_CREDIT_RESERVATION = "false";
    process.env.TAVILY_MONTHLY_CREDIT_BUDGET = "1000";
    const warnings = validateEngineConfig();
    assert.ok(warnings.some((w) => /display-only/i.test(w)));
  } finally {
    if (prevRes === undefined) delete process.env.PROVIDER_CREDIT_RESERVATION;
    else process.env.PROVIDER_CREDIT_RESERVATION = prevRes;
    if (prevCap === undefined) delete process.env.TAVILY_MONTHLY_CREDIT_BUDGET;
    else process.env.TAVILY_MONTHLY_CREDIT_BUDGET = prevCap;
  }
});

test("Telemetry audit fixes: reject auth/directory URLs, strip Bing footer, block media flywheel", async () => {
  const site = await findCompanyWebsite({
    companyName: "Zylo",
    brightDataSearch: async () => [
      { title: "Zylo Register", url: "https://zylo-task.com/register", content: "Create an account" },
      { title: "Zylo", url: "https://welcome.ai/company/zylo", content: "Directory listing" },
      { title: "Dream Life Care", url: "https://www.aplaceformom.com/agency/dream-life-care-1234", content: "Agency" },
      { title: "Zylo Official", url: "https://zylo.io/", content: "SaaS management platform" },
    ],
  });
  assert.equal(site, "https://zylo.io/");

  const { snippets } = extractPostSnippets([
    {
      title: "Matt Jones | LinkedIn",
      url: "https://www.linkedin.com/posts/matt-jones_ai-automation-activity-123",
      content: "We are hiring a Python engineer for our AI automation agency. Sign in to see more",
      sourceProvider: "brightdata_search",
      sourceEngine: "bing",
    },
  ]);
  assert.equal(snippets.length, 1);
  assert.ok(snippets[0].includes("hiring a Python engineer"));
  assert.ok(!snippets[0].includes("Sign in to see more"));

  assert.equal(isValidFlywheelCompany("Nebor Blog"), false);
  assert.equal(isValidFlywheelCompany("AI Weekly Podcast"), false);
  assert.equal(isValidFlywheelCompany("Best of AI Newsletter"), false);
});

test("Phase 4 wall-clock abort retains partial results instead of throwing AbortError", async () => {
  const controller = new AbortController();
  const lead: any = {
    id: "l1",
    fullName: "Ada Lovelace",
    currentCompany: "Slow Agency",
    contactDetails: { website: "https://slowagency.example.com" },
    finalSelectionScore: 7,
  };
  const stats = await runIntentEnrichment({
    qualifiedLeads: new Map([["l1", lead]]),
    contract: { brief: "AI agency", requirements: [], intentSignals: undefined } as any,
    companyIntentMaxPerSearch: 5,
    companyIntentConcurrency: 1,
    ttlDays: 7,
    brightDataSearch: async () => {
      controller.abort();
      await new Promise((r) => setTimeout(r, 20));
      return [];
    },
    sessionAbortSignal: controller.signal,
    logEvent: () => {},
    recordTrace: () => {},
  });
  assert.equal(typeof stats.attempted, "number");

  // Legal policy URL must be rejected by findCompanyWebsite (distinct name avoids prior test cache)
  const policyFiltered = await findCompanyWebsite({
    companyName: "ZyloPolicyCheck",
    brightDataSearch: async () => [
      { title: "ZyloPolicyCheck Policies", url: "https://www.zylopolicycheck.com/pages/policies", content: "Legal" },
    ],
  });
  assert.equal(policyFiltered, null);
});

test("a3a53bd6 follow-up fixes: location prefix stripping, slogan e1 phrase, bare tool title", () => {
  // Company prefix & role prefix stripped from Tier 1 location
  assert.deepEqual(
    resolveLocationFromQualification({
      lead: { fullName: "Steve Dunn", currentCompany: "StreamlineBuddy" },
      qualification: {
        requirements: [
          {
            requirementId: "person_location-1",
            scope: "person_location",
            status: "pass",
            evidenceId: "e1",
            evidenceQuote: "StreamlineBuddy Nottingham, England, United Kingdom",
          },
        ],
      } as any,
    }),
    { location: "Nottingham, England, United Kingdom", provenance: "inferred_from_qualification" },
  );

  assert.deepEqual(
    resolveLocationFromQualification({
      lead: { fullName: "Corey Duffy", currentCompany: "Zapnetic AI" },
      qualification: {
        requirements: [
          {
            requirementId: "person_location-1",
            scope: "person_location",
            status: "pass",
            evidenceId: "e1",
            evidenceQuote: "AI Automation Strategist United Kingdom",
          },
        ],
      } as any,
    }),
    { location: "United Kingdom", provenance: "inferred_from_qualification" },
  );

  // Slogan title resolved even when e1 quote contains capitalized non-name words ("Client Success")
  const sloganWithCapWords = resolveTitleFromQualification({
    lead: {
      fullName: "Steve Dunn",
      currentTitle: "We help SMEs scale fast, with AI personalised Outreach",
      currentCompany: "StreamlineBuddy",
    },
    qualification: {
      requirements: [
        {
          requirementId: "person_role-1",
          status: "pass",
          evidenceId: "e1",
          evidenceQuote: "Co-Founder & Client Success Lead",
        },
      ],
      reason: "Co-Founder",
    } as any,
    evidence: [{ id: "e1", text: "[LINKEDIN] Steve Dunn | Co-Founder & Client Success Lead" }],
  });
  assert.ok(sloganWithCapWords);
  assert.match(sloganWithCapWords.title, /co-founder/i);

  // Bare tool/skill titles are rejected as non-decision-maker IC
  assert.equal(classifyTitle("Python").isIC, true);
  assert.equal(classifyTitle("n8n").isIC, true);
  assert.equal(classifyTitle("Founder | Python").isExecutive, true);
});

test("d623a9c3 follow-up fixes: no repeated seed loops, generic role/domain blocks, brand page & solo strategist gates", async () => {
  // Generic domains & role names blocked from minting fake accounts
  assert.equal(isBlockedAccountNameOrDomain("Consultant", "consultant.com"), true);
  assert.equal(isBlockedAccountNameOrDomain("AI Automation Strategist", null), true);

  // Brand/company page with numeric LinkedIn suffix rejected
  assert.equal(
    isCompanyProfileLead(
      {
        fullName: "Cosmic Sync Ai",
        currentCompany: "Cosmic Sync AI Agency",
        headline: "Founder at Cosmic Sync AI Agency",
        contactDetails: { linkedinUrl: "https://www.linkedin.com/in/cosmic-sync-ai-8a0475383" },
      },
      "cosmic-sync-ai-8a0475383",
      "Cosmic Sync AI Agency",
    ),
    true,
  );

  // Solo consultant/strategist dropped when brief explicitly excludes solo consultants
  const triage = filterNonDecisionMakers(
    [
      {
        candidateId: "c1",
        lead: {
          fullName: "Nicole Smith",
          currentTitle: "AI Automation Strategist",
          currentCompany: "AI Automation Strategist",
        },
        evidence: [],
      },
      {
        candidateId: "c2",
        lead: {
          fullName: "Alasdair Bell",
          currentTitle: "Founder / Consultant",
          currentCompany: "Consultant",
        },
        evidence: [],
      },
      {
        candidateId: "c3",
        lead: {
          fullName: "Craig Edwards",
          currentTitle: "Managing Director",
          currentCompany: "BEAM Automation",
        },
        evidence: [],
      },
    ],
    {
      brief: "Founders of AI automation agencies, exclude solo consultants",
      requirements: [
        {
          id: "person_role-1",
          scope: "person_role",
          importance: "hard",
          description: "Founder",
          acceptableTerms: ["Founder"],
        },
      ],
    } as any,
  );
  assert.deepEqual(
    triage.admitted.map((c) => c.candidateId),
    ["c3"],
  );

  // Seed slots never loop across rounds even if dropped as near-duplicates
  const state: any = {
    abortController: new AbortController(),
    debugLogs: [],
    seededCompanyNames: ["Dexro AI", "AIBC Solutions", "Third Agency"],
    attemptedSeededCompanies: new Set<string>(["dexro ai", "aibc solutions"]),
    queryRuns: [],
  };
  const planRes = await executePlanStage(
    {
      config: {
        sessionId: "s-seed-test",
        promptQuery: "Founders of AI automation agencies",
        targetLimit: 20,
        contract: {
          brief: "Founders of AI automation agencies",
          requirements: [
            {
              id: "person_role-1",
              scope: "person_role",
              importance: "hard",
              description: "Founder",
              acceptableTerms: ["Founder"],
            },
          ],
          initialQueries: [
            { query: "Founder AI automation agency USA", family: "identity_role_geo", lane: "person", priority: 10 },
            { query: "Owner AI automation agency UK", family: "identity_role_geo", lane: "person", priority: 11 },
            { query: "CEO AI automation agency Australia", family: "identity_role_geo", lane: "person", priority: 12 },
            { query: "Co-Founder AI automation studio USA", family: "identity_role_geo", lane: "person", priority: 13 },
          ],
        },
        capacity: { candidateBatchSize: 20 },
      },
      state,
      ports: {},
      logEvent: () => {},
      recordTrace: () => {},
    } as any,
    {
      round: 1,
      remaining: 20,
      generatedQueries: [],
      seenQueryTexts: new Set<string>(),
      searchSpec: { mode: "person_first", requiresPerson: true, person: { includeTitles: ["Founder"] } } as any,
      discoveryProviderMode: "hybrid",
      stats: { scout: {} },
    },
  );
  const queries = planRes.roundPlans.map((p) => p.executableQuery);
  assert.ok(!queries.some((q) => /dexro ai|aibc solutions/i.test(q)));
  assert.ok(state.attemptedSeededCompanies.has("third agency"));
  assert.ok(queries.some((q) => /third agency/i.test(q)));

  // Second call: a seed that matches an already-seen query is marked attempted without trimming planItems
  const state2: any = {
    abortController: new AbortController(),
    debugLogs: [],
    seededCompanyNames: ["Fourth Agency"],
    queryRuns: [],
  };
  const planRes2 = await executePlanStage(
    {
      config: {
        sessionId: "s-seed-test-2",
        promptQuery: "Founders of AI automation agencies",
        targetLimit: 20,
        contract: {
          brief: "Founders of AI automation agencies",
          requirements: [
            {
              id: "person_role-1",
              scope: "person_role",
              importance: "hard",
              description: "Founder",
              acceptableTerms: ["Founder"],
            },
          ],
          initialQueries: [
            { query: "Founder AI automation agency USA", family: "identity_role_geo", lane: "person", priority: 10 },
            { query: "Owner AI automation agency UK", family: "identity_role_geo", lane: "person", priority: 11 },
            { query: "CEO AI automation agency Australia", family: "identity_role_geo", lane: "person", priority: 12 },
            { query: "Co-Founder AI automation studio USA", family: "identity_role_geo", lane: "person", priority: 13 },
          ],
        },
        capacity: { candidateBatchSize: 20 },
      },
      state: state2,
      ports: {},
      logEvent: () => {},
      recordTrace: () => {},
    } as any,
    {
      round: 1,
      remaining: 20,
      generatedQueries: [],
      seenQueryTexts: new Set<string>(['site:linkedin.com/in/ "fourth agency" "founder"']),
      searchSpec: { mode: "person_first", requiresPerson: true, person: { includeTitles: ["Founder"] } } as any,
      discoveryProviderMode: "hybrid",
      stats: { scout: {} },
    },
  );
  assert.ok(state2.attemptedSeededCompanies.has("fourth agency"));
  assert.ok(!planRes2.roundPlans.some((p) => /fourth agency/i.test(p.executableQuery)));
  assert.ok(planRes2.roundPlans.some((p) => /owner ai automation agency uk/i.test(p.executableQuery)));
  assert.ok(planRes2.roundPlans.some((p) => /ceo ai automation agency australia/i.test(p.executableQuery)));
});
