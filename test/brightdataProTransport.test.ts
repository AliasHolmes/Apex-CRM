import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isBrightDataFreeTier,
  isBrightDataPro,
  getBrightDataCapabilities,
} from "../server/services/brightdata.js";

test("Bright Data capabilities reflect Pro vs Free mode accurately", () => {
  const originalPlan = process.env.BRIGHTDATA_PLAN;
  const originalToken = process.env.BRIGHTDATA_API_TOKEN;
  const originalDataset = process.env.BRIGHTDATA_DATASET_ENABLED;
  try {
    process.env.BRIGHTDATA_API_TOKEN = originalToken || "mock-brightdata-token-12345";
    process.env.BRIGHTDATA_PLAN = "pro";
    delete process.env.BRIGHTDATA_DATASET_ENABLED;
    assert.equal(isBrightDataFreeTier(), false);
    assert.equal(isBrightDataPro(), true);
    const proCaps = getBrightDataCapabilities();
    assert.equal(proCaps.plan, "pro");
    assert.equal(proCaps.rapidModeOnly, false);
    assert.ok(proCaps.supportedTools.includes("web_fetch"));
    assert.ok(proCaps.supportedTools.includes("run_scraper"));
    assert.ok(proCaps.supportedTools.includes("get_scraper_results"));
    assert.ok(proCaps.supportedTools.includes("search_engine_batch"));
    assert.ok(proCaps.supportedTools.includes("search_scrapers"));
    // Cash-billed Marketplace Dataset API stays out of the credit-covered set.
    assert.equal(proCaps.supportedTools.includes("search_dataset"), false);
    assert.equal(proCaps.supportedTools.includes("list_dataset_fields"), false);
    assert.equal(proCaps.supportedTools.includes("business_search"), false);
    assert.equal(proCaps.supportedTools.includes("scraping_browser_navigate"), false);
    assert.equal(proCaps.supportedTools.includes("web_data_linkedin_person_profile"), false);
    assert.equal(proCaps.supportedTools.includes("web_data_linkedin_company_profile"), false);

    process.env.BRIGHTDATA_DATASET_ENABLED = "true";
    const datasetCaps = getBrightDataCapabilities();
    assert.equal(datasetCaps.plan, "pro");
    if (datasetCaps.plan === "pro") {
      assert.ok(datasetCaps.supportedTools.includes("search_dataset"));
    }
    delete process.env.BRIGHTDATA_DATASET_ENABLED;

    process.env.BRIGHTDATA_PLAN = "free";
    assert.equal(isBrightDataFreeTier(), true);
    assert.equal(isBrightDataPro(), false);
    const freeCaps = getBrightDataCapabilities();
    assert.equal(freeCaps.rapidModeOnly, true);
    if (freeCaps.plan === "free") {
      assert.ok(freeCaps.supported.includes("web_fetch"));
    }
  } finally {
    process.env.BRIGHTDATA_PLAN = originalPlan;
    process.env.BRIGHTDATA_API_TOKEN = originalToken;
    if (originalDataset === undefined) delete process.env.BRIGHTDATA_DATASET_ENABLED;
    else process.env.BRIGHTDATA_DATASET_ENABLED = originalDataset;
  }
});
