import test from "node:test";
import assert from "node:assert/strict";
import { executeAccountFirstDiscovery } from "../server/leadSearch/accountGraph/accountFirstEngine.js";
import { shadowEvaluateSession } from "../server/leadSearch/accountGraph/shadowEvaluator.js";
import {
  upsertAccount,
  upsertAccountFacts,
  readMatchScoresByIcp,
  getLeadsDb,
  hasGroundedQualification,
  transferLeadIdentities,
  upsertLeadWithIdentity,
  linkLeadAccountId,
  upsertMatchScoresBatch,
  pruneExpiredKnowledgeGraph,
} from "../server/db.js";

test("executeAccountFirstDiscovery hits SQL graph first, skips non-fitting orgs, and persists match_scores", async () => {
  const acc = upsertAccount({
    accountId: "dom:graph-hit-agency.io",
    rootDomain: "graph-hit-agency.io",
    canonicalName: "graph hit agency",
    displayName: "Graph Hit Agency",
    businessModel: "b2b_services",
    industry: "b2b outbound lead generation",
    hqCountry: "UK",
    sizeBand: "11-50",
    orgStatus: "verified",
    primaryOffering: "B2B outbound agency",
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
    {
      accountId: acc.accountId,
      factKey: "uses_tool:clay",
      factValue: "true",
      confidence: 0.9,
      evidenceQuote: "Built on Clay",
      quoteVerified: true,
      ttlDays: 14,
    },
  ]);

  const seenQueries: string[] = [];
  const res = await executeAccountFirstDiscovery({
    sessionId: "af-test-1",
    brief: "Founders and CEOs of B2B outbound lead generation agencies in the UK using Clay",
    targetLimit: 2,
    useLlmCompiler: false,
    persistLeads: true,
    ports: {
      searchWeb: async (q) => {
        seenQueries.push(q);
        if (q.includes("site:linkedin.com/in/")) {
          return [
            {
              title: "Sam Carter - Founder & CEO - Graph Hit Agency | LinkedIn",
              url: "https://uk.linkedin.com/in/sam-carter-graphhit",
              content: "Founder & CEO at Graph Hit Agency in London, UK.",
            },
            {
              title: "Pat Intern - SDR Intern - Graph Hit Agency | LinkedIn",
              url: "https://uk.linkedin.com/in/pat-intern-graphhit",
              content: "Intern at Graph Hit Agency.",
            },
          ];
        }
        return [
          {
            title: "NetNew SaaS Co - B2B Software",
            url: "https://netnewsaas.io",
            content: "Cloud software product platform for teams.",
          },
        ];
      },
      extractCompanyCard: async () => ({
        companyName: "NetNew SaaS Co",
        businessModel: "software_product",
        industry: "saas",
        offering: "Software product",
        toolsDetected: [],
        hiringRoles: [],
        verbatimQuote: "Cloud software product platform",
        confidence: 0.92,
      }),
    },
  });

  assert.ok(res.accountsFromGraph >= 1, "must reuse account directly from SQL graph");
  assert.equal(res.leads.length, 1, "must keep Founder & drop Intern");
  assert.equal(res.leads[0].fullName, "Sam Carter");
  assert.equal(res.refereeCalls, 0, "clear Founder & clear Intern need 0 referee calls");
  assert.ok(seenQueries.some((q) => q.includes("Graph Hit Agency")));

  const db = getLeadsDb();
  const leadRow = db.prepare("SELECT account_id, stage FROM leads WHERE full_name = ?").get("Sam Carter") as any;
  assert.equal(leadRow?.account_id, "dom:graph-hit-agency.io");
  assert.equal(leadRow?.stage, "SCRAPED");
  assert.equal(res.persistedLeads.length, 1);
  assert.equal(res.persistedLeads[0].provenance, "engine");
  assert.equal(hasGroundedQualification(res.persistedLeads[0]), true, "must pass ADR-0015 grounded-write check");
  const demotions = db.prepare("SELECT COUNT(*) as c FROM lead_activities WHERE type = 'ungrounded_write_demotion'").get() as any;
  assert.equal(Number(demotions.c || 0), 0, "must never trigger ungrounded_write_demotion");
  assert.equal(res.persistedLeads[0].profile?.contactDetails?.linkedinUrl, "https://uk.linkedin.com/in/sam-carter-graphhit");
  const scores = readMatchScoresByIcp(res.icpId, 10);
  assert.equal(scores.length, 1);
  assert.equal(scores[0].hardPass, 1);
  assert.ok(scores[0].fitScore >= 7);

  // Merge harmony: transferLeadIdentities preserves account_id & match_scores
  const winner = upsertLeadWithIdentity({ id: "merge-win", fullName: "Sam Carter W", currentCompany: "Graph Hit Agency" });
  linkLeadAccountId(res.persistedLeads[0].id, "dom:graph-hit-agency.io");
  upsertMatchScoresBatch([{
    leadId: res.persistedLeads[0].id,
    icpId: "merge-icp",
    accountId: "dom:graph-hit-agency.io",
    hardPass: 1,
    fitScore: 8.2,
    intentScore: 6.0,
    evidenceCoverage: 0.9,
    verdictStatus: "qualified",
  }]);
  transferLeadIdentities(db, res.persistedLeads[0].id, winner.lead.id);
  const mergedRow = db.prepare("SELECT account_id FROM leads WHERE id = ?").get(winner.lead.id) as any;
  assert.equal(mergedRow?.account_id, "dom:graph-hit-agency.io");
  assert.equal(readMatchScoresByIcp("merge-icp", 5).some((s) => s.leadId === winner.lead.id), true);
  assert.ok(typeof pruneExpiredKnowledgeGraph() === "number");
});

test("shadowEvaluateSession reports agreement metrics without mutating leads", async () => {
  const summary = await shadowEvaluateSession({
    brief: "Founders of B2B outbound lead generation agencies in the UK",
    acceptedLeads: [
      {
        fullName: "Sam Carter",
        currentTitle: "Founder & CEO",
        currentCompany: "Graph Hit Agency",
        companyDomain: "graph-hit-agency.io",
        location: "London, UK",
      },
    ],
    disqualifiedCandidates: [
      {
        fullName: "Bob Intern",
        currentTitle: "SDR Intern",
        currentCompany: "Graph Hit Agency",
        companyDomain: "graph-hit-agency.io",
        location: "London, UK",
      },
    ],
    persistMatchScores: false,
  });
  assert.equal(summary.totalEvaluated, 2);
  assert.equal(summary.agreed, 2);
  assert.equal(summary.agreementRate, 1);
  assert.equal(summary.falsePasses, 0);
});
