import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testDbPath = path.join(
  os.tmpdir(),
  `test-agent-harness-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
);
process.env.APEX_DB_PATH = testDbPath;

import {
  APEX_HARNESS_TOOLS,
  createAgentHarnessContext,
  executeAgentTool,
  toMcpToolDefinitions,
  toOpenAITools,
} from "../server/leadSearch/agentToolRegistry.js";
import { executeAgentBrainDiscovery } from "../server/leadSearch/agentBrainRunner.js";
import { openAIChatWithTools } from "../server/services/llm.js";
import {
  closeLeadsDb,
  getLeadsDb,
  hasGroundedQualification,
  readMiningSessionById,
  readStoredLeadById,
} from "../server/db.js";

const originalFetch = globalThis.fetch;
const originalTavilyKey = process.env.TAVILY_API_KEY;
const originalOpenAiKey = process.env.OPENAI_API_KEY;
const originalOpenAiBase = process.env.OPENAI_BASE_URL;
const originalOpenAiModel = process.env.OPENAI_MODEL;

describe("Agent-as-the-Brain Harness, Tool Registry & Streaming Tool Calls", () => {
  beforeEach(() => {
    globalThis.fetch = originalFetch;
    process.env.TAVILY_API_KEY = "test-tavily-harness";
  });

  after(() => {
    globalThis.fetch = originalFetch;
    if (originalTavilyKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = originalTavilyKey;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
    if (originalOpenAiBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = originalOpenAiBase;
    if (originalOpenAiModel === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = originalOpenAiModel;
    closeLeadsDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.rmSync(`${testDbPath}${suffix}`, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  it("exposes unified OpenAI and MCP schemas across all Apex CRM tool categories", () => {
    const categories = new Set(APEX_HARNESS_TOOLS.map((t) => t.category));
    assert.ok(categories.has("search"));
    assert.ok(categories.has("enrichment"));
    assert.ok(categories.has("crm"));
    assert.ok(categories.has("session"));
    assert.ok(categories.has("helpers"));

    const openAiDefs = toOpenAITools();
    const mcpDefs = toMcpToolDefinitions();
    assert.equal(openAiDefs.length, APEX_HARNESS_TOOLS.length);
    assert.equal(mcpDefs.length, APEX_HARNESS_TOOLS.length);
    for (const def of mcpDefs) {
      assert.equal(def.inputSchema.type, "object");
      assert.ok(def.name.length > 0);
      assert.ok(def.description.length > 0);
    }
  });

  it("executes interactive chatbot tool lifecycle (search, dedupe, grounded save, manage, finish) cleanly", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes("tavily.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Marcus Reid - Founder at Harbor Commerce Studio | LinkedIn",
                url: "https://www.linkedin.com/in/marcus-reid-harbor-uk/",
                content:
                  "Founder at Harbor Commerce Studio, a Shopify Plus agency in Bristol, UK hiring Shopify developers.",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    };

    const ctx = createAgentHarnessContext();
    const startRes = await executeAgentTool(
      "session_start",
      { prompt: "Shopify agency founders in the UK hiring", requested_limit: 5 },
      ctx,
    );
    assert.equal(startRes.ok, true);
    assert.equal(startRes.result.requestedLimit, 5);

    const briefRes = await executeAgentTool(
      "analyze_prospect_brief",
      { brief: "Biotech CTOs building proteomics" },
      ctx,
    );
    assert.equal(briefRes.ok, true);
    assert.equal(briefRes.result.geo.geo, "open_global");

    const searchRes = await executeAgentTool(
      "tavily_search",
      { query: 'site:linkedin.com/in "Founder" "Shopify" "Bristol"' },
      ctx,
    );
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.result.resultCount, 1);
    assert.equal(searchRes.result.results[0].url, "https://www.linkedin.com/in/marcus-reid-harbor-uk/");
    assert.match(searchRes.result.results[0].content, /Harbor Commerce Studio/);

    const dedupeRes = await executeAgentTool(
      "crm_check_duplicates",
      {
        candidates: [
          {
            linkedinUrl: "https://www.linkedin.com/in/marcus-reid-harbor-uk/",
            fullName: "Marcus Reid",
            company: "Harbor Commerce Studio",
          },
        ],
      },
      ctx,
    );
    assert.equal(dedupeRes.ok, true);
    assert.equal(dedupeRes.result.netNewCount, 1);

    const saveRes = await executeAgentTool(
      "crm_save_leads",
      {
        leads: [
          {
            fullName: "Marcus Reid",
            title: "Founder",
            company: "Harbor Commerce Studio",
            location: "Bristol, United Kingdom",
            linkedinUrl: "https://www.linkedin.com/in/marcus-reid-harbor-uk/",
            score: 9.5,
            reasoning: "Founder of a UK Shopify Plus agency with active developer hiring.",
            evidenceQuotes: [
              {
                requirement: "UK Shopify agency founder hiring",
                quote: "Founder at Harbor Commerce Studio, a Shopify Plus agency in Bristol, UK hiring Shopify developers.",
                sourceUrl: "https://www.linkedin.com/in/marcus-reid-harbor-uk/",
              },
            ],
          },
        ],
      },
      ctx,
    );
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.result.savedCount, 1);
    const savedId = saveRes.result.savedIds[0];

    const stored = readStoredLeadById(savedId);
    assert.ok(stored);
    assert.equal(hasGroundedQualification(stored), true);
    assert.equal(stored.tier, "TIER 1: PRIORITY");

    // SSRF guard verification
    const ssrfRes = await executeAgentTool(
      "scrape_webpage",
      { url: "http://127.0.0.1:8080/internal" },
      ctx,
    );
    assert.equal(ssrfRes.ok, false);
    assert.match(String(ssrfRes.error), /internal|private/i);

    // Search & patch via CRM tools
    const crmSearch = await executeAgentTool("crm_search_leads", { search: "Harbor Commerce" }, ctx);
    assert.equal(crmSearch.ok, true);
    assert.ok(crmSearch.result.returned >= 1);

    const finishRes = await executeAgentTool(
      "session_finish",
      { summary_note: "Verified 1 Shopify Plus founder." },
      ctx,
    );
    assert.equal(finishRes.ok, true);
    assert.equal(finishRes.result.verification.sqliteVerified, true);
    assert.equal(finishRes.result.verification.ftsIndexed, true);
    assert.equal(finishRes.result.verification.identityKeysRegistered, true);
  });

  it("runs autonomous multi-turn LLM tool-calling harness through executeAgentBrainDiscovery", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes("tavily.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Claire Bennett - Managing Director at Northbeam Commerce | LinkedIn",
                url: "https://www.linkedin.com/in/claire-bennett-northbeam/",
                content: "Managing Director at Northbeam Commerce (Shopify Plus Agency, Leeds UK). Hiring UX lead.",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected external fetch: ${String(url)}`);
    };

    let turn = 0;
    const mockLlmClient = async () => {
      turn += 1;
      if (turn === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_search_1",
              type: "function" as const,
              function: {
                name: "tavily_search",
                arguments: JSON.stringify({ query: 'site:linkedin.com/in "Managing Director" "Shopify" "UK"' }),
              },
            },
          ],
          finishReason: "tool_calls",
          provider: "mock",
          model: "mock-harness-model",
          baseUrl: "http://mock",
          usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155, provider: "mock", model: "mock-harness-model" },
        };
      }
      if (turn === 2) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_save_1",
              type: "function" as const,
              function: {
                name: "crm_save_leads",
                arguments: JSON.stringify({
                  leads: [
                    {
                      fullName: "Claire Bennett",
                      title: "Managing Director",
                      company: "Northbeam Commerce",
                      location: "Leeds, United Kingdom",
                      linkedinUrl: "https://www.linkedin.com/in/claire-bennett-northbeam/",
                      score: 9.6,
                      reasoning: "MD at UK Shopify Plus agency hiring UX.",
                      evidenceQuotes: [
                        {
                          requirement: "UK Shopify agency MD",
                          quote: "Managing Director at Northbeam Commerce (Shopify Plus Agency, Leeds UK). Hiring UX lead.",
                        },
                      ],
                    },
                  ],
                }),
              },
            },
          ],
          finishReason: "tool_calls",
          provider: "mock",
          model: "mock-harness-model",
          baseUrl: "http://mock",
          usage: { inputTokens: 200, outputTokens: 80, totalTokens: 280, provider: "mock", model: "mock-harness-model" },
        };
      }
      return {
        content: "Collected and persisted 1 verified prospect.",
        toolCalls: [
          {
            id: "call_finish_1",
            type: "function" as const,
            function: {
              name: "session_finish",
              arguments: JSON.stringify({ status: "success", summary_note: "Target met cleanly." }),
            },
          },
        ],
        finishReason: "tool_calls",
        provider: "mock",
        model: "mock-harness-model",
        baseUrl: "http://mock",
        usage: { inputTokens: 150, outputTokens: 25, totalTokens: 175, provider: "mock", model: "mock-harness-model" },
      };
    };

    const result = await executeAgentBrainDiscovery({
      sessionId: `harness-loop-${Date.now()}`,
      promptQuery: "Managing directors of Shopify agencies in the UK",
      requestedLimit: 1,
      stage: "SCRAPED",
      mode: "harness",
      llmClient: mockLlmClient,
    });

    assert.equal(result.qualifiedCount, 1);
    assert.equal(result.leads[0]?.name, "Claire Bennett");
    assert.equal(result.verification.sqliteVerified, true);
    assert.equal(result.verification.ftsIndexed, true);
    assert.equal(result.verification.identityKeysRegistered, true);

    const sessionRow = readMiningSessionById(result.sessionId);
    assert.equal(sessionRow?.status, "success");
    assert.equal((sessionRow?.traceSummary as any)?.costSummary?.totalTokens, 610);

    const logRow = getLeadsDb()
      .prepare(`SELECT leads_found, provider_summary FROM search_logs WHERE id = ?`)
      .get(result.sessionId) as { leads_found: number; provider_summary: string } | undefined;
    assert.ok(logRow);
    assert.equal(logRow.leads_found, 1);
    assert.match(logRow.provider_summary, /610/);
  });

  it("reassembles chunked streaming SSE tool_calls deltas in openAIChatWithTools", async () => {
    process.env.OPENAI_API_KEY = "test-openai-harness";
    process.env.OPENAI_BASE_URL = "http://127.0.0.1:49999/v1";
    process.env.OPENAI_MODEL = "gpt-test";

    const sseBody = [
      'data: {"id":"1","model":"gpt-test","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"tc_abc","type":"function","function":{"name":"tavily_search","arguments":"{\\"query\\""}}]}}]}\n\n',
      'data: {"id":"1","model":"gpt-test","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"shopify uk\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":8,"total_tokens":18}}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    globalThis.fetch = async () =>
      new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const out = await openAIChatWithTools(
      [{ role: "user", content: "Search shopify uk" }],
      [
        {
          type: "function",
          function: {
            name: "tavily_search",
            description: "search",
            parameters: { type: "object", properties: { query: { type: "string" } } },
          },
        },
      ],
      { stream: true },
    );

    assert.equal(out.finishReason, "tool_calls");
    assert.equal(out.toolCalls?.length, 1);
    assert.equal(out.toolCalls?.[0]?.id, "tc_abc");
    assert.equal(out.toolCalls?.[0]?.function.name, "tavily_search");
    assert.deepEqual(JSON.parse(out.toolCalls?.[0]?.function.arguments || "{}"), {
      query: "shopify uk",
    });
    assert.equal(out.usage?.totalTokens, 18);
  });
});
