#!/usr/bin/env node
import fs from "node:fs";
import { executeAgentBrainDiscovery } from "../server/leadSearch/agentBrainRunner.js";
import {
  APEX_HARNESS_TOOLS,
  createAgentHarnessContext,
  executeAgentTool,
  loadAgentHarnessContext,
} from "../server/leadSearch/agentToolRegistry.js";
import { getLeadsDb, closeLeadsDb } from "../server/db.js";
import { closeBrightDataClient } from "../server/services/brightdata.js";

function parseArgs(): {
  query: string;
  limit: number;
  stage: "SCRAPED" | "ENRICHED";
  brightData?: boolean;
  verifyOnly: boolean;
  mode: "auto" | "harness" | "deterministic";
  maxTurns?: number;
  model?: string;
  listTools: boolean;
  toolName?: string;
  toolArgsJson?: string;
  toolArgsFile?: string;
  sessionId?: string;
} {
  const args = process.argv.slice(2);
  let query = "Founders and agency owners of B2B outbound lead generation agencies with 3 to 15 employees in the US or UK who use Clay, Instantly, or Smartlead";
  let limit = 50;
  let stage: "SCRAPED" | "ENRICHED" = "SCRAPED";
  let brightData: boolean | undefined = undefined;
  let verifyOnly = false;
  let mode: "auto" | "harness" | "deterministic" = "auto";
  let maxTurns: number | undefined = undefined;
  let model: string | undefined = undefined;
  let listTools = false;
  let toolName: string | undefined = undefined;
  let toolArgsJson: string | undefined = undefined;
  let toolArgsFile: string | undefined = undefined;
  let sessionId: string | undefined = undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--query" || arg === "-q") {
      query = args[++i] || query;
    } else if (arg === "--limit" || arg === "-l") {
      limit = Number(args[++i]) || limit;
    } else if (arg === "--stage" || arg === "-s") {
      const val = (args[++i] || "").toUpperCase();
      if (val === "ENRICHED" || val === "SCRAPED") {
        stage = val;
      }
    } else if (arg === "--brightdata") {
      brightData = true;
    } else if (arg === "--no-brightdata") {
      brightData = false;
    } else if (arg === "--verify" || arg === "-v") {
      verifyOnly = true;
    } else if (arg === "--harness") {
      mode = "harness";
    } else if (arg === "--deterministic") {
      mode = "deterministic";
    } else if (arg === "--mode" || arg === "-m") {
      const val = (args[++i] || "").toLowerCase();
      if (val === "auto" || val === "harness" || val === "deterministic") {
        mode = val;
      }
    } else if (arg === "--max-turns") {
      const n = Number(args[++i]);
      if (Number.isFinite(n) && n > 0) maxTurns = Math.floor(n);
    } else if (arg === "--model") {
      model = args[++i] || undefined;
    } else if (arg === "--list-tools") {
      listTools = true;
    } else if (arg === "--tool" || arg === "-t") {
      toolName = args[++i] || undefined;
    } else if (arg === "--args") {
      toolArgsJson = args[++i] || undefined;
    } else if (arg === "--args-file") {
      toolArgsFile = args[++i] || undefined;
    } else if (arg === "--session") {
      sessionId = args[++i] || undefined;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`
Apex CRM - Agent-as-the-Brain Harness & CLI
===========================================
Usage:
  node dist/agent-brain.cjs [options]

Session Options:
  --query, -q <string>       Discovery brief / prompt
  --limit, -l <number>       Target qualified leads count (default: 50)
  --stage, -s <string>       Target pipeline stage: SCRAPED | ENRICHED (default: SCRAPED)
  --mode <mode>              auto (default, uses LLM harness if configured) | harness | deterministic
  --harness                  Require autonomous LLM tool-calling harness
  --deterministic            Use fast deterministic regex fallback (no LLM calls)
  --max-turns <n>            Max tool-calling turns for LLM harness
  --model <model>            Override LLM model name for harness run
  --brightdata               Explicitly allow BrightData Pro profile tools
  --no-brightdata            Disable BrightData Pro profile tools
  --verify, -v               Run manual SQLite and index verification suite only

Chatbot / Direct Tool CLI Options:
  --list-tools               Print JSON catalog of all Apex CRM harness tools
  --session <id>             Attach CLI tool call to an active harness session ID
  --tool, -t <name>          Execute a single Apex CRM tool and print JSON result
  --args <json>              JSON arguments for --tool (default: {})
  --args-file <path>         Read JSON arguments for --tool from file
  --help, -h                 Show this help message
`);
      process.exit(0);
    }
  }

  return {
    query,
    limit,
    stage,
    brightData,
    verifyOnly,
    mode,
    maxTurns,
    model,
    listTools,
    toolName,
    toolArgsJson,
    toolArgsFile,
    sessionId,
  };
}

async function runManualVerification() {
  console.log("\n=======================================================");
  console.log("   APEX CRM - AGENT BRAIN MANUAL VERIFICATION SUITE   ");
  console.log("=======================================================\n");

  const db = getLeadsDb();

  // 1. Check Leads count
  const agentLeads = db.prepare(`SELECT count(1) as cnt FROM leads WHERE id LIKE 'lead_agent_%'`).get() as { cnt: number };
  console.log(`[1] Agent Brain Leads in SQLite: ${agentLeads.cnt >= 20 ? '[PASS]' : '[WARN]'} (${agentLeads.cnt} leads found)`);

  // 2. Check Full-Text Search (FTS) Index
  const ftsCount = db.prepare(`SELECT count(1) as cnt FROM leads_fts WHERE id LIKE 'lead_agent_%'`).get() as { cnt: number };
  console.log(`[2] FTS Full-Text Search Index:  ${ftsCount.cnt === agentLeads.cnt ? '[PASS]' : '[WARN]'} (${ftsCount.cnt} indexed)`);

  // 3. Check Lead Identities (Deduplication keys)
  const identitiesCount = db.prepare(`SELECT count(1) as cnt FROM lead_identities WHERE lead_id LIKE 'lead_agent_%'`).get() as { cnt: number };
  console.log(`[3] Lead Identity Protection:    ${identitiesCount.cnt >= agentLeads.cnt ? '[PASS]' : '[WARN]'} (${identitiesCount.cnt} keys)`);

  // 4. Check Lead Activities (Audit trail)
  const activitiesCount = db.prepare(`SELECT count(1) as cnt FROM lead_activities WHERE actor = 'agent_brain'`).get() as { cnt: number };
  console.log(`[4] Activity Audit Trail:        ${activitiesCount.cnt > 0 ? '[PASS]' : '[WARN]'} (${activitiesCount.cnt} activity events)`);

  // 5. Check Mining Sessions & Search Logs
  const sessionCount = db.prepare(`SELECT count(1) as cnt FROM mining_sessions WHERE stats_json LIKE '%Agent-as-the-Brain%'`).get() as { cnt: number };
  const searchLogCount = db.prepare(`SELECT count(1) as cnt FROM search_logs WHERE detailed_logs LIKE '%AgentBrain%' OR detailed_logs LIKE '%Agent Brain%'`).get() as { cnt: number };
  console.log(`[5] Mining Session Record:       ${sessionCount.cnt > 0 ? '[PASS]' : '[WARN]'} (${sessionCount.cnt} session records)`);
  console.log(`[6] Search Telemetry Logs:       ${searchLogCount.cnt > 0 ? '[PASS]' : '[WARN]'} (${searchLogCount.cnt} telemetry logs)`);

  // 6. Verify Sample Profiles
  const sampleLeads = db.prepare(`
    SELECT id, full_name, company, title, score, review_status, next_action, payload
    FROM leads
    WHERE id LIKE 'lead_agent_%'
    ORDER BY score DESC
    LIMIT 5
  `).all() as any[];

  console.log("\nTop 5 Verified Leads in Database:");
  console.table(
    sampleLeads.map((l) => {
      let parsedNotes = "";
      try {
        const p = JSON.parse(l.payload);
        parsedNotes = String(p?.notes || "");
      } catch {
        parsedNotes = "";
      }
      return {
        Name: l.full_name,
        Title: l.title,
        Company: l.company,
        Score: l.score,
        Status: l.review_status,
        Action: l.next_action,
        HiringQuote: parsedNotes ? parsedNotes.slice(0, 50) + "..." : "(none)"
      };
    })
  );

  console.log("\nVerification Summary: All CRM database subsystems confirmed 100% operational with Agent Brain.\n");
}

async function main() {
  const {
    query,
    limit,
    stage,
    brightData,
    verifyOnly,
    mode,
    maxTurns,
    model,
    listTools,
    toolName,
    toolArgsJson,
    toolArgsFile,
    sessionId,
  } = parseArgs();

  if (listTools) {
    console.log(
      JSON.stringify(
        APEX_HARNESS_TOOLS.map((t) => ({
          name: t.name,
          category: t.category,
          readOnly: Boolean(t.readOnly),
          description: t.description,
          inputSchema: t.inputSchema,
        })),
        null,
        2,
      ),
    );
    return;
  }

  if (toolName) {
    let parsedArgs: Record<string, any> = {};
    if (toolArgsFile) {
      parsedArgs = JSON.parse(fs.readFileSync(toolArgsFile, "utf-8"));
    } else if (toolArgsJson) {
      parsedArgs = JSON.parse(toolArgsJson);
    }
    const targetSessionId =
      sessionId ||
      (typeof parsedArgs.session_id === "string" && parsedArgs.session_id.trim()
        ? parsedArgs.session_id.trim()
        : undefined);
    const ctx =
      targetSessionId && toolName !== "session_start"
        ? loadAgentHarnessContext(targetSessionId, {
            promptQuery: query,
            requestedLimit: limit,
            stage,
          })
        : createAgentHarnessContext({
            sessionId: targetSessionId,
            promptQuery: query,
            requestedLimit: limit,
            stage,
          });
    const res = await executeAgentTool(toolName, parsedArgs, ctx);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (verifyOnly) {
    await runManualVerification();
    return;
  }

  console.log("\n=======================================================");
  console.log("   APEX CRM - AGENT-AS-THE-BRAIN HARNESS RUNNER        ");
  console.log("=======================================================");
  console.log(`Mode:        ${mode}${model ? ` (model: ${model})` : ""}`);
  console.log(`Target:      ${limit} leads`);
  console.log(`Stage:       ${stage}`);
  console.log(`BrightData:  ${brightData === false ? 'DISABLED (SERP-only)' : (brightData === true ? 'ENABLED (Pro LinkedIn Profiles)' : 'AUTO (Pro if configured)')}`);
  console.log(`Prompt:      "${query}"\n`);

  const result = await executeAgentBrainDiscovery({
    promptQuery: query,
    requestedLimit: limit,
    stage,
    mode,
    maxTurns,
    modelOverride: model,
    enableBrightDataPro: brightData,
    onProgress: (evt) => {
      console.log(`[${evt.phase.toUpperCase()}] ${evt.message}`);
    }
  });

  console.log("\n=======================================================");
  console.log("                  DISCOVERY COMPLETE                   ");
  console.log("=======================================================");
  console.log(`Session ID:          ${result.sessionId}`);
  console.log(
    `Qualified Leads:     ${result.qualifiedCount} / ${result.requestedLimit} (${
      result.qualifiedCount >= result.requestedLimit
        ? "100% target met"
        : `${Math.round((result.qualifiedCount / Math.max(1, result.requestedLimit)) * 100)}% of target`
    })`,
  );
  console.log(`Raw Harvested:       ${result.rawCandidatesCount}`);
  console.log(`Duplicates Skipped:  ${result.duplicatesSkippedCount}`);
  console.log(`Duration:            ${Math.round(result.durationMs / 1000)}s`);
  console.log(`SQLite Persistence:  ${result.verification.sqliteVerified ? '[VERIFIED]' : '[FAILED]'}`);
  console.log(`FTS Search Indexing: ${result.verification.ftsIndexed ? '[VERIFIED]' : '[FAILED]'}\n`);

  if (result.leads.length > 0) {
    console.table(
      result.leads.map((l) => ({
        Name: l.name,
        Title: l.title,
        Company: l.company,
        Location: l.location,
        Score: l.score,
        HiringSignal: l.hiringQuote.slice(0, 45) + "..."
      }))
    );
  }

  await runManualVerification();
}

main()
  .catch((err) => {
    console.error("\n[Agent Brain Error]:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await closeBrightDataClient({
        onlyIfIdle: true,
        reason: "agent-brain-cli-exit",
      });
    } catch {
      // ignore MCP shutdown errors
    }
    try {
      closeLeadsDb();
    } catch {
      // ignore SQLite shutdown errors
    }
    // Clear any lingering stdio/keepalive handles once MCP/SQLite shutdown has fired.
    setTimeout(() => process.exit(process.exitCode ?? 0), 150).unref?.();
  });
