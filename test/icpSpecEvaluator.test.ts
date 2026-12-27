import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDeterministicIcpSpec,
  evaluateAccountAgainstIcp,
  evaluatePersonAgainstIcp,
} from "../server/leadSearch/accountGraph/icpSpec.js";
import type { StoredAccount, StoredAccountFact } from "../server/db.js";

const mkAccount = (overrides: Partial<StoredAccount> = {}): StoredAccount => ({
  accountId: "dom:acme.io",
  rootDomain: "acme.io",
  canonicalName: "acme",
  displayName: "Acme Outbound",
  businessModel: "b2b_services",
  industry: "b2b lead generation marketing",
  hqCountry: "UK",
  sizeBand: "11-50",
  orgStatus: "verified",
  primaryOffering: "Outbound lead generation agency",
  sourceUrl: "https://acme.io",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86400_000 * 30).toISOString(),
  ...overrides,
});

const mkFact = (key: string, value: string, conf = 0.9): StoredAccountFact => ({
  factId: `${key}-${value}`,
  accountId: "dom:acme.io",
  factKey: key,
  factValue: value,
  confidence: conf,
  evidenceQuote: "Verified quote from homepage",
  quoteVerified: true,
  sourceUrl: "https://acme.io",
  extractorVersion: "card-v1",
  observedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86400_000 * 30).toISOString(),
});

test("buildDeterministicIcpSpec parses role, countries, size, tools, and exclusions", () => {
  const spec = buildDeterministicIcpSpec(
    "Founders, Co-Founders, and Managing Directors of B2B outbound lead generation agencies with 10 to 50 employees in the UK or Canada actively hiring SDRs, using Clay or HubSpot, exclude freelancers and SaaS vendors",
  );
  assert.ok(spec.roleSeniorities.includes("founder"));
  assert.ok(spec.roleSeniorities.includes("director"));
  assert.deepEqual(spec.geoCountries.slice(0, 2), ["UK", "Canada"]);
  assert.deepEqual(spec.sizeRange, { min: 10, max: 50 });
  assert.ok(spec.requiredTools.includes("clay"));
  assert.ok(spec.requiredTools.includes("hubspot"));
  assert.ok(spec.allowedBusinessModels.includes("b2b_services"));
  assert.ok(spec.excludedBusinessModels.includes("software_product"));
});

test("evaluateAccountAgainstIcp and evaluatePersonAgainstIcp discriminate scores cleanly", () => {
  const spec = buildDeterministicIcpSpec(
    "Founders and CEOs of B2B outbound lead generation agencies with 10-50 employees in the UK hiring SDRs using Clay",
  );

  // Strong fit + signals
  const goodAcc = mkAccount();
  const goodEval = evaluateAccountAgainstIcp(
    goodAcc,
    [mkFact("business_model", "b2b_services"), mkFact("hiring", "sdr"), mkFact("uses_tool:clay", "true")],
    spec,
  );
  assert.equal(goodEval.status, "pass");
  assert.equal(goodEval.intentScore, 10);
  const goodPerson = evaluatePersonAgainstIcp(
    {
      fullName: "Jane Doe",
      roleSeniority: "founder",
      country: "UK",
      verbatimQuote: "Founder & CEO at Acme Outbound in London",
      confidence: 0.95,
    },
    goodEval,
    spec,
  );
  assert.equal(goodPerson.hardPass, 1);
  assert.equal(goodPerson.verdictStatus, "qualified");
  assert.equal(goodPerson.needsReferee, false);

  // Excluded business model -> instant hard_fail without referee
  const saasAcc = mkAccount({ businessModel: "software_product" });
  const saasEval = evaluateAccountAgainstIcp(saasAcc, [mkFact("business_model", "software_product")], spec);
  assert.equal(saasEval.status, "fail");
  assert.equal(saasEval.needsReferee, false);

  // IC at good agency -> instant hard_fail, lower discriminative fitScore
  const icRes = evaluatePersonAgainstIcp(
    {
      fullName: "Bob Intern",
      roleSeniority: "ic",
      country: "UK",
      verbatimQuote: "SDR Intern at Acme Outbound",
      confidence: 0.9,
    },
    goodEval,
    spec,
  );
  assert.equal(icRes.hardPass, 0);
  assert.equal(icRes.verdictStatus, "hard_fail");
  assert.ok(goodPerson.fitScore - icRes.fitScore >= 5, "scores must strongly separate qualified vs hard_fail");

  // Unknown org -> escalates to referee
  const unkEval = evaluateAccountAgainstIcp(null, [], spec);
  assert.equal(unkEval.status, "unknown");
  assert.equal(unkEval.needsReferee, true);
});
