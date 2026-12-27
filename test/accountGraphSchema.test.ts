import test from "node:test";
import assert from "node:assert/strict";
import {
  getLeadsDb,
  LATEST_SCHEMA_VERSION,
  upsertAccount,
  getAccountById,
  getAccountByDomain,
  upsertAccountFacts,
  getAccountFacts,
  upsertLeadWithIdentity,
  readStoredLeadById,
} from "../server/db.js";
import {
  extractRootDomain,
  isBlockedAccountNameOrDomain,
  resolveCanonicalAccountKey,
} from "../server/leadSearch/accountGraph/accountKey.js";
import { backfillAccountGraphFromLegacy } from "../server/leadSearch/accountGraph/backfill.js";

test("Schema v32 exposes accounts, account_facts, icp_specs, match_scores and nullable leads.account_id", () => {
  assert.ok(LATEST_SCHEMA_VERSION >= 32);
  const db = getLeadsDb();
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  ).map((t) => t.name);
  for (const required of ["accounts", "account_facts", "icp_specs", "match_scores"]) {
    assert.ok(tables.includes(required), `missing table ${required}`);
  }
  const leadCols = (
    db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  assert.ok(leadCols.includes("account_id"), "leads must include nullable account_id column");
});

test("accountKey canonicalizes root domains and blocks cities, directories, and platforms", () => {
  assert.equal(extractRootDomain("https://www.sub.acme.co.uk/about"), "acme.co.uk");
  assert.equal(extractRootDomain("https://linkedin.com/company/acme"), null);
  assert.equal(extractRootDomain("https://g2.com/products/acme"), null);
  assert.equal(extractRootDomain("https://gmail.com"), null);

  assert.equal(isBlockedAccountNameOrDomain("Dublin"), true);
  assert.equal(isBlockedAccountNameOrDomain("revenuebase"), true);
  assert.equal(isBlockedAccountNameOrDomain("Built In NYC"), true);
  assert.equal(isBlockedAccountNameOrDomain("OpenAI"), true);
  assert.equal(isBlockedAccountNameOrDomain("n8n"), true);
  assert.equal(isBlockedAccountNameOrDomain("ycombinator"), true);
  assert.equal(isBlockedAccountNameOrDomain("steadythreadmedia"), true);
  assert.equal(isBlockedAccountNameOrDomain("RevenueWorks"), false);

  const byDom = resolveCanonicalAccountKey({
    domain: "https://www.straightin.co.uk",
    companyName: "StraightIn",
    country: "UK",
  });
  assert.equal(byDom?.accountId, "dom:straightin.co.uk");

  const selfName = resolveCanonicalAccountKey({
    companyName: "Paola Pena",
    fullName: "Paola Pena",
  });
  assert.equal(selfName, null);
});

test("upsertAccount deduplicates by root_domain and stores facts", () => {
  const first = upsertAccount({
    accountId: "dom:example-agency.io",
    rootDomain: "example-agency.io",
    canonicalName: "example agency",
    displayName: "Example Agency",
    businessModel: "b2b_services",
    hqCountry: "UK",
  });
  const second = upsertAccount({
    accountId: "org:example_agency|uk",
    rootDomain: "example-agency.io",
    canonicalName: "example agency",
    displayName: "Example Agency Ltd",
    industry: "outbound",
  });
  assert.equal(first.accountId, second.accountId);
  assert.equal(getAccountByDomain("example-agency.io")?.industry, "outbound");
  assert.equal(getAccountById(first.accountId)?.businessModel, "b2b_services");

  const count = upsertAccountFacts([
    {
      accountId: first.accountId,
      factKey: "uses_tool:clay",
      factValue: "true",
      confidence: 0.92,
      evidenceQuote: "We run outbound workflows in Clay",
      quoteVerified: true,
      ttlDays: 14,
    },
  ]);
  assert.equal(count, 1);
  const facts = getAccountFacts(first.accountId);
  assert.equal(facts.some((f) => f.factKey === "uses_tool:clay" && f.quoteVerified), true);
});

test("backfillAccountGraphFromLegacy is idempotent and preserves CRM workflow fields", () => {
  const db = getLeadsDb();
  const now = new Date().toISOString();
  const exp = new Date(Date.now() + 86400_000 * 30).toISOString();
  db.prepare(`
    INSERT OR REPLACE INTO company_profiles
      (company_key, company_name, business_model, industry, primary_offering, evidence_quote, quote_verified, source_length, updated_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 500, ?, ?)
  `).run("backfill-agency.io", "Backfill Agency", "b2b_services", "lead generation", "B2B cold email", "We book B2B demos", now, exp);

  db.prepare(`
    INSERT OR REPLACE INTO company_profiles
      (company_key, company_name, business_model, industry, primary_offering, evidence_quote, quote_verified, source_length, updated_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 500, ?, ?)
  `).run("dublin", "Dublin", "other", "", "", "", now, exp);

  const inserted = upsertLeadWithIdentity({
    id: "bf-lead-1",
    fullName: "Alice Founder",
    currentTitle: "Founder",
    currentCompany: "Backfill Agency",
    stage: "SEQUENCE ACTIVE",
    reviewStatus: "KEEP",
    notes: "VIP human note",
    contactDetails: { website: "https://backfill-agency.io" },
  });
  const r1 = backfillAccountGraphFromLegacy();
  const r2 = backfillAccountGraphFromLegacy();

  assert.ok(r1.leadsLinked >= 1);
  assert.equal(r1.leadsLinked, r2.leadsLinked);
  assert.equal(getAccountById("org:dublin|global"), null);
  const linkedRow = db.prepare("SELECT account_id, stage, review_status FROM leads WHERE id = ?").get(inserted.lead.id) as any;
  assert.equal(linkedRow.account_id, "dom:backfill-agency.io");
  assert.equal(linkedRow.stage, "SEQUENCE ACTIVE");
  assert.equal(linkedRow.review_status, "KEEP");
  const full = readStoredLeadById(inserted.lead.id);
  assert.equal(full?.notes, "VIP human note");
});
