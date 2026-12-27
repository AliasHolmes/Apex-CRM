import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyTitleToSeniority,
  persistCompanyFactCard,
} from "../server/leadSearch/accountGraph/factCardExtractor.js";
import { getAccountByDomain, getAccountFacts } from "../server/db.js";

test("classifyTitleToSeniority handles executive, partner, director, and IC titles", () => {
  assert.equal(classifyTitleToSeniority("Co-Founder & CEO"), "founder");
  assert.equal(classifyTitleToSeniority("Managing Director"), "director");
  assert.equal(classifyTitleToSeniority("Managing Partner"), "owner_partner");
  assert.equal(classifyTitleToSeniority("CTO"), "c_suite");
  assert.equal(classifyTitleToSeniority("VP Sales"), "vp");
  assert.equal(classifyTitleToSeniority("Head of Growth"), "head");
  assert.equal(classifyTitleToSeniority("Sales Development Representative SDR"), "ic");
  assert.equal(classifyTitleToSeniority("Marketing Manager"), "manager");
  assert.equal(classifyTitleToSeniority("Advisor"), "unknown");
});

test("persistCompanyFactCard persists verified facts and enforces quote verification", () => {
  const rawEvidence = "Northstar Outbound is a B2B lead generation agency using Clay and hiring SDRs in London.";
  const res = persistCompanyFactCard(
    {
      companyName: "Northstar Outbound",
      businessModel: "b2b_services",
      industry: "lead generation",
      hqCountry: "UK",
      sizeBand: "11-50",
      offering: "B2B outbound campaigns",
      toolsDetected: ["clay"],
      hiringRoles: ["sdr"],
      verbatimQuote: "B2B lead generation agency using Clay and hiring SDRs",
      confidence: 0.91,
    },
    {
      domain: "northstar-outbound.co.uk",
      sourceUrl: "https://northstar-outbound.co.uk",
      rawEvidence,
    },
  );
  assert.ok(res);
  assert.equal(res!.account.accountId, "dom:northstar-outbound.co.uk");
  assert.equal(res!.account.orgStatus, "verified");

  const stored = getAccountByDomain("northstar-outbound.co.uk");
  assert.ok(stored);
  const facts = getAccountFacts(stored!.accountId);
  assert.ok(facts.some((f) => f.factKey === "uses_tool:clay" && f.quoteVerified));
  assert.ok(facts.some((f) => f.factKey === "hiring" && f.factValue === "sdr"));
});
