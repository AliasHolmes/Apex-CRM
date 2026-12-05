#!/usr/bin/env node
import util from "node:util";

// CRITICAL: MCP stdio transport uses stdout exclusively for JSON-RPC messages.
// Redirect console.log/info/debug to stderr BEFORE dynamically loading dotenv, db,
// brightdata, or llm modules so startup banners never corrupt the MCP stream.
const writeStderr = (...args: any[]) => {
  process.stderr.write(util.format(...args) + "\n");
};
console.log = writeStderr;
console.info = writeStderr;
console.debug = writeStderr;

async function startMcpServer() {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import(
    "@modelcontextprotocol/sdk/types.js"
  );
  const {
    createAgentHarnessContext,
    executeAgentTool,
    toMcpToolDefinitions,
  } = await import("../server/leadSearch/agentToolRegistry.js");
  const { closeBrightDataClient } = await import("../server/services/brightdata.js");
  const { closeLeadsDb } = await import("../server/db.js");

  const sessions = new Map<string, ReturnType<typeof createAgentHarnessContext>>();
  let activeSessionId: string | undefined;

  // Finished sessions are dropped after session_finish, and the map is bounded
  // so a long-running harness process cannot grow without limit.
  const MAX_CACHED_SESSIONS = 25;
  const pruneSessions = () => {
    while (sessions.size > MAX_CACHED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined || oldest === activeSessionId) break;
      sessions.delete(oldest);
    }
  };

  const getContextForArgs = (toolName: string, args: Record<string, any>) => {
    const requestedId =
      typeof args?.session_id === "string" && args.session_id.trim()
        ? args.session_id.trim()
        : undefined;

    if (toolName === "session_start") {
      const ctx = createAgentHarnessContext({
        sessionId: requestedId,
        promptQuery: typeof args?.prompt === "string" ? args.prompt : "",
        requestedLimit: typeof args?.requested_limit === "number" ? args.requested_limit : 25,
        stage: args?.stage === "ENRICHED" ? "ENRICHED" : "SCRAPED",
      });
      sessions.set(ctx.sessionId, ctx);
      activeSessionId = ctx.sessionId;
      pruneSessions();
      return ctx;
    }

    if (requestedId && sessions.has(requestedId)) {
      const cached = sessions.get(requestedId)!;
      // Refresh insertion order so the bound behaves as LRU.
      sessions.delete(requestedId);
      sessions.set(requestedId, cached);
      activeSessionId = requestedId;
      return cached;
    }
    if (activeSessionId && sessions.has(activeSessionId)) {
      return sessions.get(activeSessionId)!;
    }

    const fallbackCtx = createAgentHarnessContext();
    sessions.set(fallbackCtx.sessionId, fallbackCtx);
    activeSessionId = fallbackCtx.sessionId;
    pruneSessions();
    return fallbackCtx;
  };

  const server = new Server(
    {
      name: "apex-crm-harness",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        "Apex CRM Agent-as-the-Brain Harness. Available workflow: " +
        "1) Inspect capabilities via get_provider_capabilities and optionally analyze_prospect_brief / crm_read_past_decisions; " +
        "2) Call session_start with the user's prospecting prompt & target limit; " +
        "3) Run tavily_search / brightdata_search / brightdata_scrapers and filter out duplicates via crm_check_duplicates; " +
        "4) Verify promising candidates with brightdata_person_profiles, brightdata_company_profile, probe_company_site, scrape_webpage, inspect_linkedin_post_intent, or verify_role_seniority; " +
        "5) Persist curated prospects with verbatim evidenceQuotes via crm_save_leads; " +
        "6) Call session_finish to record telemetry and verify SQLite/FTS/identity persistence.",
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: toMcpToolDefinitions(),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args =
      request.params.arguments && typeof request.params.arguments === "object"
        ? (request.params.arguments as Record<string, any>)
        : {};

    const ctx = getContextForArgs(name, args);
    const execResult = await executeAgentTool(name, args, ctx);
    if (name === "session_finish") {
      sessions.delete(ctx.sessionId);
    }

    if (!execResult.ok) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: false, tool: name, error: execResult.error }, null, 2),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(execResult.result, null, 2),
        },
      ],
    };
  });

  const cleanup = async () => {
    try {
      await closeBrightDataClient({
        onlyIfIdle: true,
        reason: "apex-mcp-shutdown",
      });
    } catch {
      // ignore cleanup errors
    }
    try {
      closeLeadsDb();
    } catch {
      // ignore DB cleanup errors
    }
  };

  process.on("SIGINT", () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void cleanup().finally(() => process.exit(0));
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[apex-mcp] Apex CRM Agent Harness MCP Server listening on stdio.");
}

startMcpServer().catch((err) => {
  process.stderr.write(`[apex-mcp] Fatal startup error: ${err?.stack || err}\n`);
  process.exit(1);
});
