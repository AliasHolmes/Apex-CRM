import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tempDbPath = path.join(
  os.tmpdir(),
  `option-b-quality-fixes-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
);
process.env.APEX_DB_PATH = tempDbPath;

const {
  hasGroundedQualification,
  queryAccountsForIcp,
  upsertAccount,
  upsertLeadsWithIdentity,
} = await import("../server/db.js");
const {
  buildCleanEvidence,
  executeExtractStage,
  extractSerpLocation,
  isValidLocationFragment,
  stripLinkedInPostComments,
} = await import("../server/leadSearch/stages/extractStage.js");
const { resolveLocationFromQualification } = await import(
  "../server/leadSearch/locationResolution.js"
);
const { selectEvidenceForFinalist } = await import(
  "../server/leadSearch/evidenceSelection.js"
);
const { evaluatePrimaryAdmission } = await import(
  "../server/leadSearch/stages/judgeStage.js"
);
const {
  partitionCandidatesByStrictEvidence,
  triPartitionCandidatesByEvidence,
  checkStrictContradiction,
} = await import("../server/leadSearch/finalistJudge.js");
const { resolveGeo } = await import("../server/leadSearch/queryUnderstanding.js");
const { buildRetrievalTasks } = await import("../server/leadSearch/searchSpec.js");
const { isValidFlywheelCompany } = await import(
  "../server/leadSearch/stages/planStage.js"
);
const { mapCandidateToPersistedLead } = await import(
  "../server/leadSearch/leadMapping.js"
);
const { PROSPECT_CONTRACT_POLICY_VERSION } = await import(
  "../server/leadSearch/prospectContract.js"
);

after(() => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(`${tempDbPath}${suffix}`);
    } catch {
      // ignore missing sidecar files
    }
  }
});

test("extractSerpLocation and isValidLocationFragment reject UK postcodes and dangling tails", () => {
  assert.equal(isValidLocationFragment("HA"), false);
  assert.equal(isValidLocationFragment("HA4 0AA"), false);
  assert.equal(
    isValidLocationFragment("Miami FL and Central America focused on"),
    false,
  );
  assert.equal(isValidLocationFragment("UK"), true);
  assert.equal(isValidLocationFragment("London, United Kingdom"), true);

  assert.equal(
    extractSerpLocation("Owner at AI Automation Agency - Location: HA4 0AA - 7 connections"),
    undefined,
  );
  assert.equal(
    extractSerpLocation("Location: Miami FL and Central America focused on"),
    undefined,
  );
  assert.equal(
    extractSerpLocation("Location: London, England, United Kingdom - 500 connections"),
    "London, England, United Kingdom",
  );

  // locationResolution reuses the shared guard
  const res = resolveLocationFromQualification({
    lead: { fullName: "Test Person", location: "" },
    qualification: {
      requirements: [
        {
          requirementId: "req_location",
          status: "pass",
          evidenceId: "e1",
          evidenceQuote: "Miami FL and Central America focused on",
        },
      ],
    },
  });
  assert.equal(res, null);
});

test("buildCleanEvidence and evidenceSelection strip LinkedIn post comment threads", () => {
  const raw =
    "Pleased to welcome Marian Adam to Org AI & Automation Practice 13 comments Like Reply 2 Reactions 3 Reactions Martin Cullinan Managing Director - UK, at Org. * Report this comment";
  const stripped = stripLinkedInPostComments(raw);
  assert.ok(stripped.includes("Pleased to welcome Marian Adam"));
  assert.ok(!stripped.includes("Martin Cullinan"));
  assert.ok(!stripped.includes("Report this comment"));

  const block = buildCleanEvidence({
    url: "https://www.linkedin.com/posts/mark-o-connor-557b7058_welcome-activity-7353465004727095296-cn8Z",
    title: "Mark O'Connor on LinkedIn",
    content: raw,
    sourceProvider: "tavily",
  });
  assert.ok(!block.includes("Martin Cullinan"));
  assert.ok(!block.includes("Report this comment"));

  const contract: any = {
    version: 1,
    policyVersion: PROSPECT_CONTRACT_POLICY_VERSION,
    brief: "UK AI agency founders",
    authorityRequired: true,
    requirements: [
      {
        id: "req_location",
        scope: "person_location",
        importance: "hard",
        description: "Located in UK",
        acceptableTerms: ["UK", "United Kingdom"],
      },
    ],
    exclusions: [],
    initialQueries: [],
  };
  const selected = selectEvidenceForFinalist(
    {
      fullName: "Mark O'Connor",
      currentTitle: "Managing Director",
      currentCompany: "Org",
      evidence: {
        snippets: [
          "Managing Director at Org.",
          "Martin Cullinan Managing Director - UK, at Org. * Report this comment",
        ],
      },
    },
    contract,
  );
  const combined = selected.evidence.map((e) => e.text).join("\n");
  assert.ok(!combined.includes("Report this comment"));
  assert.ok(!combined.includes("Martin Cullinan"));
});

test("executeExtractStage blocks /posts/ URLs as profiles and avoids false late-round diet", async () => {
  const contract: any = {
    version: 1,
    policyVersion: PROSPECT_CONTRACT_POLICY_VERSION,
    brief: "Founders of AI automation agencies",
    authorityRequired: true,
    requirements: [
      {
        id: "person_role-1",
        scope: "person_role",
        importance: "hard",
        description: "Founder",
        acceptableTerms: ["founder"],
      },
    ],
    exclusions: [],
    initialQueries: [],
  };

  const logs: string[] = [];
  const baseCtx = (acceptedCount: number, qualifiedCount: number): any => ({
    config: {
      contract,
      targetLimit: 10,
      creditReservationEnabled: false,
      promptQuery: "Founders of AI automation agencies",
      sessionId: "test-extract-diet",
    },
    state: {
      acceptedLeads: Array.from({ length: acceptedCount }, (_, i) => ({ id: `a-${i}` })),
      qualifiedLeads: Array.from({ length: qualifiedCount }, (_, i) => ({ id: `q-${i}` })),
      seenCandidateKeys: new Set<string>(),
      existingKeys: new Set<string>(),
      freeTierBudget: { remaining: 100, reserveTavilyExtract: () => 0 },
      llmCircuitBreaker: { canCall: () => true, recordSuccess: () => {}, recordFailure: () => {} },
      abortController: new AbortController(),
      debugLogs: [],
      brightDataStats: { providerDisabled: 0 },
      queryRuns: [],
    },
    logEvent: (msg: string) => logs.push(msg),
    recordTrace: () => {},
  });

  // 1. /posts/ URL without /in/ in snippet is rejected as missing_linkedin_profile
  const postStats: any = { rejectionReasons: {} };
  const postRes = await executeExtractStage(baseCtx(0, 0), {
    round: 1,
    candidateItems: [
      {
        url: "https://www.linkedin.com/posts/mark-o-connor-557b7058_welcome-activity-7353465004727095296-cn8Z",
        title: "Mark O'Connor post",
        content: "Pleased to welcome Marian Adam",
        sourceProvider: "tavily",
      },
    ],
    rerankPoolTarget: 20,
    brightDataReady: false,
    brightDataProviderDisabled: true,
    tavilyCapabilities: {},
    brightDataCapabilities: {},
    consecutiveFailedExtractionRounds: 0,
    failedExtractionRoundsBeforeStop: 3,
    stats: postStats,
  });
  assert.equal(postRes.extractedProfiles.length, 0);
  assert.equal(postStats.rejectionReasons.missing_linkedin_profile, 1);

  // 2. Late-round diet uses qualifiedLeads.length, NOT acceptedLeads.length
  const prevKey = process.env.OPENAI_API_KEY;
  const prevFetch = globalThis.fetch;
  process.env.OPENAI_API_KEY = "mock-test-key";
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ leads: [] }) } }] }),
    text: async () => "",
  })) as any;

  try {
    const items = Array.from({ length: 10 }, (_, i) => ({
      url: `https://www.linkedin.com/in/candidate-ambig-${i}`,
      title: `Ambiguous Profile ${i} | LinkedIn`,
      content: `Profile bio snippet for candidate ${i} building AI automation systems.`,
      sourceProvider: "tavily",
    }));

    logs.length = 0;
    await executeExtractStage(baseCtx(10, 0), {
      round: 2,
      candidateItems: items,
      rerankPoolTarget: 20,
      brightDataReady: false,
      brightDataProviderDisabled: true,
      tavilyCapabilities: {},
      brightDataCapabilities: {},
      consecutiveFailedExtractionRounds: 0,
      failedExtractionRoundsBeforeStop: 3,
      stats: { rejectionReasons: {} },
    });
    assert.ok(
      !logs.some((line) => line.includes("late-round diet")),
      `Expected no late-round diet when qualifiedLeads=0; got logs: ${logs.join(" | ")}`,
    );

    logs.length = 0;
    await executeExtractStage(baseCtx(10, 10), {
      round: 2,
      candidateItems: items,
      rerankPoolTarget: 20,
      brightDataReady: false,
      brightDataProviderDisabled: true,
      tavilyCapabilities: {},
      brightDataCapabilities: {},
      consecutiveFailedExtractionRounds: 0,
      failedExtractionRoundsBeforeStop: 3,
      stats: { rejectionReasons: {} },
    });
    assert.ok(
      logs.some((line) => line.includes("late-round diet: target needed 0")),
      `Expected late-round diet when qualifiedLeads=10; got logs: ${logs.join(" | ")}`,
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  }
});

test("hasHeadlineProof excludes bare generic company self-labels", () => {
  const contract: any = {
    version: 1,
    policyVersion: PROSPECT_CONTRACT_POLICY_VERSION,
    brief: "Founders of AI automation agencies",
    authorityRequired: true,
    requirements: [
      {
        id: "req_company_type",
        scope: "company_type",
        importance: "hard",
        description: "AI automation agency",
        acceptableTerms: ["ai automation agency", "ai agency"],
      },
    ],
    exclusions: [],
    initialQueries: [],
  };
  const unknownQual: any = {
    requirements: [{ requirementId: "req_company_type", status: "unknown" }],
  };

  assert.equal(
    evaluatePrimaryAdmission(
      {
        fullName: "Cameron Donahue",
        currentTitle: "Owner",
        headline: "Owner",
        currentCompany: "AI Automation Agency",
      },
      unknownQual,
      contract,
    ).admit,
    false,
  );

  assert.equal(
    evaluatePrimaryAdmission(
      {
        fullName: "Real Founder",
        currentTitle: "Founder",
        headline: "Founder",
        currentCompany: "Acme AI Automation Agency",
      },
      unknownQual,
      contract,
    ).admit,
    true,
  );
});

test("finalistJudge both deterministic fallback sites emit e0Quote or route to needsJudge", () => {
  const contractNoSignal: any = {
    version: 1,
    policyVersion: PROSPECT_CONTRACT_POLICY_VERSION,
    brief: "CEO of AI agency in United Kingdom",
    authorityRequired: true,
    requirements: [
      {
        id: "person_role-1",
        scope: "person_role",
        importance: "hard",
        description: "CEO",
        acceptableTerms: ["CEO", "Chief Executive Officer"],
      },
      {
        id: "req_company_type",
        scope: "company_type",
        importance: "hard",
        description: "AI agency",
        acceptableTerms: ["AI agency", "AI automation agency"],
      },
      {
        id: "req_location",
        scope: "person_location",
        importance: "hard",
        description: "UK",
        acceptableTerms: ["United Kingdom", "UK"],
      },
    ],
    exclusions: [],
    initialQueries: [],
  };

  const lead = {
    fullName: "Omar Bkr",
    currentTitle: "Chief Executive Officer",
    currentCompany: "ElevAIt AI Automation Agency",
    headline: "CEO @ ElevAIt | AI Automation Agency",
    location: "Greater London, England, United Kingdom",
    decisionMakerVerification: { confidence: 9 },
  };
  const candidate = {
    candidateId: "c-omar",
    lead,
    evidence: [{ id: "e0", text: "Name: Omar Bkr\nTitle: Chief Executive Officer\nCompany: ElevAIt AI Automation Agency\nLocation: Greater London, England, United Kingdom" }],
  };

  // Site 1: partitionCandidatesByStrictEvidence
  const part = partitionCandidatesByStrictEvidence([candidate], contractNoSignal);
  assert.equal(part.autoQualified.length, 1);
  for (const req of part.autoQualified[0].qualification.requirements) {
    if (req.status === "pass") {
      assert.ok(req.evidenceQuote && req.evidenceQuote.trim().length > 0);
    }
  }
  assert.equal(
    hasGroundedQualification({ qualification: part.autoQualified[0].qualification }),
    true,
  );

  // Site 2: triPartitionCandidatesByEvidence (with soft req too)
  const contractWithSoft: any = {
    ...contractNoSignal,
    requirements: [
      ...contractNoSignal.requirements,
      {
        id: "req_soft",
        scope: "signal",
        importance: "soft",
        evidenceModality: "open_web_signal",
        description: "AI tooling",
        acceptableTerms: ["automation"],
      },
    ],
  };
  const tri = triPartitionCandidatesByEvidence([candidate], contractWithSoft);
  assert.equal(tri.autoQualified.length, 1);
  for (const req of tri.autoQualified[0].qualification.requirements) {
    if (req.status === "pass") {
      assert.ok(req.evidenceQuote && req.evidenceQuote.trim().length > 0);
    }
  }
  assert.equal(
    hasGroundedQualification({ qualification: tri.autoQualified[0].qualification }),
    true,
  );

  // Empty e0 routes to needsJudge rather than producing an ungrounded write
  const emptyLead = { ...lead };
  const emptyCand = { candidateId: "c-empty", lead: emptyLead, evidence: [{ id: "e0", text: "   " }] };
  const origFull = emptyLead.fullName;
  emptyLead.fullName = "";
  emptyLead.currentTitle = "";
  emptyLead.currentCompany = "";
  emptyLead.headline = "";
  emptyLead.location = "";
  assert.equal(
    partitionCandidatesByStrictEvidence([emptyCand], contractNoSignal).needsJudge.length,
    1,
  );
  emptyLead.fullName = origFull;
});

test("leadMapping notes reflect real sourceProvider and db boilerplate check preserves human notes", () => {
  const bdMapped = mapCandidateToPersistedLead({
    fullName: "Shreyash Dutta",
    currentTitle: "Founder",
    currentCompany: "Agentic Labs",
    sourceProvider: "brightdata_search",
    contactDetails: { linkedinUrl: "https://www.linkedin.com/in/shreyash-dutta-123" },
    qualification: {
      verdict: "qualified",
      requirements: [{ requirementId: "r1", status: "pass", evidenceQuote: "Founder at Agentic Labs" }],
    },
  });
  assert.equal(bdMapped.notes, "Discovered via Bright Data LinkedIn-indexed search.");

  const tavMapped = mapCandidateToPersistedLead({
    fullName: "Jane Tav",
    currentTitle: "Founder",
    currentCompany: "Tav Labs",
    sourceProvider: "tavily",
    contactDetails: { linkedinUrl: "https://www.linkedin.com/in/jane-tav-123" },
    qualification: {
      verdict: "qualified",
      requirements: [{ requirementId: "r1", status: "pass", evidenceQuote: "Founder at Tav Labs" }],
    },
  });
  assert.equal(tavMapped.notes, "Discovered via Tavily LinkedIn-indexed search.");

  // Seed lead with Bright Data boilerplate note, then update with custom note and re-write via engine
  const [first] = upsertLeadsWithIdentity([bdMapped], { isEngineWrite: true });
  assert.equal(first.disposition, "created");

  const humanUpdated = {
    ...first.lead,
    notes: "Warm intro via Sam.",
  };
  const [savedHuman] = upsertLeadsWithIdentity([humanUpdated], { isEngineWrite: false });
  const [afterHuman] = upsertLeadsWithIdentity([savedHuman.lead], { isEngineWrite: true });
  assert.equal(afterHuman.lead.notes, "Warm intro via Sam.");

  // Verify boilerplate Bright Data note itself is NOT flagged as [ungrounded-write] when grounded
  assert.ok(!String(first.lead.notes).includes("[ungrounded-write]"));

  // Secondary dedupe via DB: Craig Edwards slug variants collapse to duplicate
  const craig1 = mapCandidateToPersistedLead({
    fullName: "Craig Edwards",
    currentTitle: "Managing Director",
    currentCompany: "BEAM Automation",
    contactDetails: { linkedinUrl: "https://www.linkedin.com/in/craigedwards74" },
    qualification: {
      verdict: "qualified",
      requirements: [{ requirementId: "r1", status: "pass", evidenceQuote: "MD at BEAM Automation" }],
    },
  });
  const craig2 = mapCandidateToPersistedLead({
    fullName: "Craig Edwards",
    currentTitle: "Managing Director",
    currentCompany: "BEAM Automation",
    contactDetails: { linkedinUrl: "https://www.linkedin.com/in/craigedwardsaus" },
    qualification: {
      verdict: "qualified",
      requirements: [{ requirementId: "r1", status: "pass", evidenceQuote: "MD at BEAM Automation" }],
    },
  });
  assert.equal(upsertLeadsWithIdentity([craig1], { isEngineWrite: true })[0].disposition, "created");
  assert.equal(upsertLeadsWithIdentity([craig2], { isEngineWrite: true })[0].disposition, "duplicate");

  // Unrelated slugs at same company stay separate
  const rakesh1 = mapCandidateToPersistedLead({
    fullName: "Rakesh Patel",
    currentTitle: "Director",
    currentCompany: "Space O Technologies",
    contactDetails: { linkedinUrl: "https://www.linkedin.com/in/spaceoinfocom" },
    qualification: {
      verdict: "qualified",
      requirements: [{ requirementId: "r1", status: "pass", evidenceQuote: "Director at Space O" }],
    },
  });
  const rakesh2 = mapCandidateToPersistedLead({
    fullName: "Rakesh Patel",
    currentTitle: "Director",
    currentCompany: "Space O Technologies",
    contactDetails: { linkedinUrl: "https://www.linkedin.com/in/rakesh-patel-0b8475b6" },
    qualification: {
      verdict: "qualified",
      requirements: [{ requirementId: "r1", status: "pass", evidenceQuote: "Director at Space O" }],
    },
  });
  assert.equal(upsertLeadsWithIdentity([rakesh1], { isEngineWrite: true })[0].disposition, "created");
  assert.equal(upsertLeadsWithIdentity([rakesh2], { isEngineWrite: true })[0].disposition, "created");
});

test("queryAccountsForIcp excludes hq_country IS NULL on geo queries and includes on global queries", () => {
  upsertAccount({
    accountId: "org:geo_uk_co|global",
    canonicalName: "geo uk co",
    displayName: "Geo UK Co",
    businessModel: "b2b_services",
    hqCountry: "UK",
    orgStatus: "verified",
  });
  upsertAccount({
    accountId: "org:null_hq_co|global",
    canonicalName: "null hq co",
    displayName: "Null HQ Co",
    businessModel: "b2b_services",
    hqCountry: null,
    orgStatus: "verified",
  });

  const geoRows = queryAccountsForIcp({ countries: ["United Kingdom"], limit: 50 });
  assert.ok(geoRows.some((r) => r.accountId === "org:geo_uk_co|global"));
  assert.ok(!geoRows.some((r) => r.accountId === "org:null_hq_co|global"));

  const globalRows = queryAccountsForIcp({ countries: [], limit: 50 });
  assert.ok(globalRows.some((r) => r.accountId === "org:geo_uk_co|global"));
  assert.ok(globalRows.some((r) => r.accountId === "org:null_hq_co|global"));
});

test("a95f7948 fixes: NSW resolves to Australia, country briefs allow Dallas/Houston, Tavily subpath, flywheel slogans blocked", () => {
  // 1. New South Wales must resolve to Australia, not UK (Wales)
  assert.equal(resolveGeo("Sydney, New South Wales, Australia").countryAnchor, "Australia");
  assert.equal(resolveGeo("Cardiff, Wales, UK").countryAnchor, "UK");

  // 2. Country-wide brief with auto-expanded metro hubs in acceptableTerms must NOT reject Dallas/Houston
  const countryContract: any = {
    brief: "Founders of AI automation agencies in the US, UK, or Australia",
    identitySpec: { locations: ["US", "UK", "Australia"] },
    requirements: [
      {
        id: "req_location",
        scope: "person_location",
        importance: "hard",
        description: "US, UK, or Australia",
        acceptableTerms: ["USA", "United States", "US", "UK", "Australia", "Austin", "San Francisco", "New York"],
      },
    ],
  };
  assert.equal(
    checkStrictContradiction({ location: "Dallas-Fort Worth Metroplex" }, countryContract),
    null,
  );
  assert.equal(
    checkStrictContradiction({ location: "Greater Houston, United States" }, countryContract),
    null,
  );
  assert.notEqual(
    checkStrictContradiction({ location: "New Delhi, India" }, countryContract),
    null,
  );

  // Explicit single-city brief still rejects conflicting unambiguous US metros
  const cityContract: any = {
    brief: "Founders of AI automation agencies in New York",
    identitySpec: { locations: ["New York"] },
    requirements: [
      {
        id: "req_location",
        scope: "person_location",
        importance: "hard",
        description: "New York",
        acceptableTerms: ["New York", "NYC"],
      },
    ],
  };
  assert.notEqual(
    checkStrictContradiction({ location: "Dallas-Fort Worth Metroplex" }, cityContract),
    null,
  );

  // 3. Tavily includeDomains targets linkedin.com/in for person lane, linkedin.com for account, undefined for signal
  const tasks = buildRetrievalTasks(
    [
      { query: "Founder AI automation agency", lane: "person", family: "persona_title", priority: 1 },
      { query: "AI automation agency", lane: "account", family: "company_type", priority: 2 },
      { query: "AI automation hiring Python", lane: "signal", family: "pain_signal", priority: 3 },
    ],
    { mode: "person_first", requiresPerson: true } as any,
  );
  assert.deepEqual(tasks.find((t) => t.lane === "person")?.tavily?.includeDomains, ["linkedin.com/in"]);
  assert.deepEqual(tasks.find((t) => t.lane === "account")?.tavily?.includeDomains, ["linkedin.com"]);
  assert.equal(tasks.find((t) => t.lane === "signal")?.tavily?.includeDomains, undefined);

  // 4. Reverse flywheel rejects community headings & tagline sentences, keeps real brands & legal suffixes
  assert.equal(isValidFlywheelCompany("educate, identify, build."), false);
  assert.equal(isValidFlywheelCompany("Meet Our AI Community"), false);
  assert.equal(isValidFlywheelCompany("Workabl | AI Automation Agency"), true);
  assert.equal(isValidFlywheelCompany("Acme, Inc."), true);
  assert.equal(isValidFlywheelCompany("BEAM Automation"), true);
});
