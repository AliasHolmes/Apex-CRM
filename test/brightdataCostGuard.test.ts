import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  brightDataSearchDataset,
  brightDataToolAllowlist,
  buildHostedMcpUrl,
  getBrightDataCapabilities,
  isBrightDataDatasetEnabled,
  resetBrightDataModuleState,
  resolveBrightDataTools,
  scrapeAsMarkdown,
  scrapeBatchAsMarkdown,
} from "../server/services/brightdata.js";
import { validateEngineConfig } from "../server/configValidation.js";

const MANAGED_KEYS = [
  "BRIGHTDATA_API_TOKEN",
  "BRIGHTDATA_API_TOKENS",
  "BRIGHTDATA_PLAN",
  "BRIGHTDATA_DATASET_ENABLED",
  "BRIGHTDATA_MCP_TRANSPORT",
  "BRIGHTDATA_TOOLS",
  "TOOLS",
  "BRIGHTDATA_BASE_TIMEOUT",
  "BRIGHTDATA_BASE_MAX_RETRIES",
] as const;

const originalConnect = Client.prototype.connect;
const originalCallTool = Client.prototype.callTool;
const originalListTools = Client.prototype.listTools;
const envSnapshot = new Map<string, string | undefined>();

function snapshotEnv() {
  for (const key of MANAGED_KEYS) envSnapshot.set(key, process.env[key]);
}

function restoreEnv() {
  for (const key of MANAGED_KEYS) {
    const value = envSnapshot.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function restoreMocks() {
  Client.prototype.connect = originalConnect;
  Client.prototype.callTool = originalCallTool;
  Client.prototype.listTools = originalListTools;
  restoreEnv();
  resetBrightDataModuleState();
}

function prepare(plan: "pro" | "free" = "pro") {
  resetBrightDataModuleState();
  process.env.BRIGHTDATA_API_TOKEN = "test-token";
  process.env.BRIGHTDATA_PLAN = plan;
  process.env.BRIGHTDATA_MCP_TRANSPORT = "local";
  delete process.env.BRIGHTDATA_DATASET_ENABLED;
  delete process.env.BRIGHTDATA_TOOLS;
  delete process.env.TOOLS;
}

test("cash-billed dataset lane is off by default and never opens an MCP client", async (t) => {
  snapshotEnv();
  t.after(restoreMocks);
  prepare();

  let connectCalls = 0;
  let callToolCalls = 0;
  Client.prototype.connect = async () => {
    connectCalls += 1;
  };
  Client.prototype.listTools = async () => ({ tools: [] });
  Client.prototype.callTool = async () => {
    callToolCalls += 1;
    return { content: [{ type: "text", text: JSON.stringify({ hits: [] }) }] } as any;
  };

  assert.equal(isBrightDataDatasetEnabled(), false);
  const result = await brightDataSearchDataset("gd_l1viktl72bvl7bjuj0", {
    name: "url",
    operator: "=",
    value: "https://linkedin.com/in/example",
  });

  assert.equal(result, null);
  assert.equal(connectCalls, 0);
  assert.equal(callToolCalls, 0);
});

test("dataset lane runs again only when the operator opts in explicitly", async (t) => {
  snapshotEnv();
  t.after(restoreMocks);
  prepare();
  process.env.BRIGHTDATA_DATASET_ENABLED = "true";

  Client.prototype.connect = async () => {};
  Client.prototype.listTools = async () => ({
    tools: [{ name: "search_dataset", inputSchema: {} as any }],
  });
  let calls = 0;
  Client.prototype.callTool = async (params) => {
    calls += 1;
    assert.equal(params.name, "search_dataset");
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ hits: [{ url: "https://linkedin.com/in/example" }] }),
        },
      ],
    } as any;
  };

  assert.equal(isBrightDataDatasetEnabled(), true);
  const result = await brightDataSearchDataset("gd_l1viktl72bvl7bjuj0", {
    name: "url",
    operator: "=",
    value: "https://linkedin.com/in/example",
  });

  assert.equal(calls, 1);
  assert.equal(result?.hits.length, 1);
});

test("tool allowlist exposes only credit-covered tools by default", () => {
  snapshotEnv();
  try {
    prepare();
    delete process.env.BRIGHTDATA_DATASET_ENABLED;
    const tools = brightDataToolAllowlist();
    assert.equal(tools.length, 10);
    assert.ok(tools.includes("web_fetch"));
    assert.ok(tools.includes("run_scraper"));
    assert.equal(tools.includes("search_dataset"), false);
    assert.equal(tools.includes("list_dataset_fields"), false);
    assert.equal(tools.includes("business_search"), false);
    assert.equal(tools.includes("scraping_browser_navigate"), false);

    assert.equal(
      validateEngineConfig().some((warning) =>
        warning.includes("BRIGHTDATA_DATASET_ENABLED"),
      ),
      false,
      "default configuration must not warn about a lane that is off",
    );

    process.env.BRIGHTDATA_DATASET_ENABLED = "true";
    const optedIn = brightDataToolAllowlist();
    assert.ok(optedIn.includes("search_dataset"));
    assert.ok(optedIn.includes("list_dataset_fields"));

    const caps = getBrightDataCapabilities();
    assert.equal(caps.plan, "pro");
    if (caps.plan === "pro") {
      assert.ok(caps.supportedTools.includes("search_dataset"));
    }

    assert.ok(
      validateEngineConfig().some((warning) =>
        warning.includes("BRIGHTDATA_DATASET_ENABLED"),
      ),
      "opt-in must surface a boot warning about real-dollar billing",
    );
  } finally {
    restoreEnv();
    resetBrightDataModuleState();
  }
});

test("operator tool overrides can only narrow the credit-covered allowlist", () => {
  snapshotEnv();
  try {
    prepare();
    process.env.BRIGHTDATA_TOOLS = "search_engine, web_fetch,search_engine";
    assert.deepEqual(resolveBrightDataTools(), ["search_engine", "web_fetch"]);
    const narrowedCaps = getBrightDataCapabilities();
    assert.equal(narrowedCaps.plan, "pro");
    if (narrowedCaps.plan === "pro") {
      assert.deepEqual(narrowedCaps.supportedTools, [
        "search_engine",
        "web_fetch",
      ]);
    }

    process.env.BRIGHTDATA_TOOLS = "search_dataset,business_search";
    const fallback = resolveBrightDataTools();
    assert.equal(fallback.length, 10);
    assert.equal(fallback.includes("search_dataset"), false);
    assert.equal(fallback.includes("business_search"), false);

    process.env.BRIGHTDATA_TOOLS = " , ";
    assert.equal(resolveBrightDataTools().length, 10);

    process.env.BRIGHTDATA_DATASET_ENABLED = "true";
    process.env.BRIGHTDATA_TOOLS = "search_dataset";
    assert.deepEqual(resolveBrightDataTools(), ["search_dataset"]);
  } finally {
    restoreEnv();
    resetBrightDataModuleState();
  }
});

test("hosted URL keeps the tool selector's commas literal", () => {
  const url = buildHostedMcpUrl("test-token", "search_engine, web_fetch,scrape_batch");
  assert.equal(url.searchParams.get("tools"), "search_engine,web_fetch,scrape_batch");
  assert.equal(url.href.includes("%2C"), false);
  assert.equal(url.searchParams.get("token"), "test-token");
});

test("scrape_batch follows per-item cut cursors for full page depth", async (t) => {
  snapshotEnv();
  t.after(restoreMocks);
  prepare("free");

  const firstPart = "C".repeat(20_000);
  const secondPart = "D".repeat(5_000);
  Client.prototype.connect = async () => {};
  Client.prototype.listTools = async () => ({
    tools: [{ name: "scrape_batch", inputSchema: {} as any }],
  });
  const calls: Array<{ name: string; args: Record<string, any> }> = [];
  Client.prototype.callTool = async (params) => {
    calls.push({ name: params.name, args: (params.arguments || {}) as Record<string, any> });
    if (params.name === "scrape_batch") {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify([
              {
                url: "https://example.com/a",
                format: "markdown",
                content: firstPart,
                next: { snapshot_id: "sd_batch", start: firstPart.length },
              },
            ]),
          },
        ],
      } as any;
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ url: "https://example.com/a", content: secondPart }),
        },
      ],
    } as any;
  };

  const results = await scrapeBatchAsMarkdown(["https://example.com/a"]);

  assert.equal(results.length, 1);
  assert.equal(results[0].content, firstPart + secondPart);
  assert.deepStrictEqual(
    calls.map((call) => call.name),
    ["scrape_batch", "web_fetch"],
  );
  assert.equal(calls[1].args.snapshot_id, "sd_batch");
  assert.equal(calls[1].args.start, firstPart.length);
});

test("web_fetch follows the cut-page cursor at no extra fetch", async (t) => {
  snapshotEnv();
  t.after(restoreMocks);
  prepare("free");

  const firstPart = "A".repeat(40_000);
  const secondPart = "B".repeat(1_200);
  Client.prototype.connect = async () => {};
  Client.prototype.listTools = async () => ({
    tools: [{ name: "web_fetch", inputSchema: {} as any }],
  });
  const calls: Array<Record<string, any>> = [];
  Client.prototype.callTool = async (params) => {
    calls.push((params.arguments || {}) as Record<string, any>);
    const text =
      calls.length === 1
        ? JSON.stringify({
            url: "https://example.com/long",
            format: "markdown",
            content: firstPart,
            next: { snapshot_id: "sd_test", start: firstPart.length },
          })
        : JSON.stringify({
            url: "https://example.com/long",
            format: "markdown",
            content: secondPart,
          });
    return { content: [{ type: "text", text }] } as any;
  };

  const content = await scrapeAsMarkdown("https://example.com/long");

  assert.equal(calls.length, 2);
  assert.equal(calls[0].snapshot_id, undefined);
  assert.equal(calls[1].snapshot_id, "sd_test");
  assert.equal(calls[1].start, firstPart.length);
  assert.equal(content, firstPart + secondPart);
});
