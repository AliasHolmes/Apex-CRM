import {
  APEX_HARNESS_TOOLS,
  createAgentHarnessContext,
  executeAgentTool,
  finalizeHarnessSessionRecord,
  isHarnessSessionAborted,
  loadAgentHarnessContext,
  toOpenAITools,
  type AgentHarnessContext,
  type AgentHarnessProgressEvent,
  type AgentHarnessSavedLeadSummary,
} from "./agentToolRegistry.js";
import {
  getLLMProviderSummaries,
  hasOpenAIKey,
  hasTavilyKey,
  openAIChatWithTools,
  type AgentToolCall,
  type AgentToolDefinition,
  type ChatMessage,
  type LLMUsage,
} from "../services/llm.js";
import {
  getBrightDataCapabilities,
  isBrightDataConfigured,
  isBrightDataPro,
} from "../services/brightdata.js";
import { upsertMiningSession } from "../db.js";

export type HarnessLlmClient = (
  messages: ChatMessage[],
  tools: AgentToolDefinition[],
  options?: {
    maxTokens?: number;
    temperature?: number;
    modelOverride?: string;
    signal?: AbortSignal;
    metadata?: Record<string, any>;
    onUsage?: (usage: LLMUsage) => void;
  },
) => Promise<{
  content: string;
  toolCalls?: AgentToolCall[];
  finishReason?: string;
  provider: string;
  model: string;
  baseUrl: string;
  usage?: LLMUsage;
}>;

export interface AgentHarnessRunOptions {
  sessionId?: string;
  promptQuery: string;
  requestedLimit?: number;
  stage?: "SCRAPED" | "ENRICHED";
  reviewStatus?: "UNREVIEWED" | "KEEP";
  nextAction?: "NONE" | "CONNECT";
  enableBrightDataPro?: boolean;
  geographicHubs?: string[];
  decisionMakerRoles?: string[];
  keywords?: string[];
  maxTurns?: number;
  modelOverride?: string;
  /**
   * Resume from the durable checkpoint stored for `sessionId` instead of starting from an
   * empty context. Restores the already-issued queries, candidate URLs, persisted lead ids
   * and provider counters, and keeps the stored checkpoint in place.
   */
  resumeFromCheckpoint?: boolean;
  onProgress?: (evt: AgentHarnessProgressEvent) => void;
  addExternalLog?: (sessionId: string, line: string) => void;
  finalizeExternalSession?: (sessionId: string) => void;
  abortSignal?: AbortSignal;
  llmClient?: HarnessLlmClient;
}

export interface AgentHarnessRunResult {
  sessionId: string;
  prompt: string;
  requestedLimit: number;
  qualifiedCount: number;
  rawCandidatesCount: number;
  duplicatesSkippedCount: number;
  durationMs: number;
  leads: AgentHarnessSavedLeadSummary[];
  stats: Record<string, any>;
  errorMessage?: string;
  finalSummary?: string;
  verification: {
    sqliteVerified: boolean;
    ftsIndexed: boolean;
    identityKeysRegistered: boolean;
  };
}

function buildHarnessSystemPrompt(ctx: AgentHarnessContext, options: AgentHarnessRunOptions): string {
  const bdCaps = getBrightDataCapabilities();
  const proAllowed = options.enableBrightDataPro !== false && isBrightDataPro();
  const providers = getLLMProviderSummaries()
    .filter((p) => p.configured)
    .map((p) => `${p.name}:${options.modelOverride || p.model}`)
    .join(", ");

  const hints: string[] = [];
  if (options.decisionMakerRoles?.length) {
    hints.push(`Preferred roles: ${options.decisionMakerRoles.join(", ")}`);
  }
  if (options.geographicHubs?.length) {
    hints.push(`Target geography/hubs: ${options.geographicHubs.join(", ")}`);
  }
  if (options.keywords?.length) {
    hints.push(`Priority keywords/signals: ${options.keywords.join(", ")}`);
  }

  return `You are the autonomous Agent Brain inside Apex CRM's prospect research & curation harness.
You have direct access to Apex CRM's tool suite and full autonomy to plan searches, verify candidates, inspect company sites/posts, deduplicate against existing CRM records, and persist the highest-quality prospect collection possible.

## Session Environment
- Session ID: ${ctx.sessionId}
- Target Qualified Leads: ${ctx.requestedLimit}
- Target Pipeline Stage: ${ctx.stage}
- Active LLM Route: ${providers || "injected"}
- Tavily Search/Extract: ${hasTavilyKey() ? "READY" : "NOT CONFIGURED"}
- Bright Data SERP / Web Unlocker: ${isBrightDataConfigured() ? `READY (plan=${bdCaps.plan})` : "NOT CONFIGURED"}
- Bright Data Pro Person/Company Profiles: ${proAllowed ? "ENABLED" : "DISABLED"}
- Existing CRM Identity Keys Preloaded: ${ctx.existingIdentityKeys.size}
${hints.length > 0 ? `- Caller Hints: ${hints.join(" | ")}` : ""}

## Operating Principles (Follow Rigorously)
1. **Batch Tools in Parallel & Move Fast**: Issue parallel tool calls per turn whenever possible (e.g. run \`analyze_prospect_brief\`, \`crm_read_past_decisions\`, and 2-4 varied \`tavily_search\` queries in the SAME turn instead of one call per turn). Never repeat the exact same query or re-scrape the same URL twice.
2. **Understand & Search Broadly**: Use \`analyze_prospect_brief\` and \`crm_read_past_decisions\` to calibrate roles, geography (never invent US geo if brief is global!), and past KEEP/REJECT quality criteria. Run \`tavily_search\` and/or \`brightdata_search\` with varied Boolean LinkedIn profile queries (\`site:linkedin.com/in ...\`), niche directories, company hiring pages, or post searches.
3. **Deduplicate Before Enriching**: Notice \`alreadyInCrm\` flags on search results and run \`crm_check_duplicates\` before calling \`brightdata_person_profiles\` or \`scrape_webpage\` so credits are never wasted on existing CRM leads.
4. **Verify & Enrich Real Evidence**: Never trust truncated SERP snippet guesses when company, role seniority, location, or hiring/tooling intent is unclear. Use \`brightdata_person_profiles\` (when enabled, batch up to 20 URLs per call), \`probe_company_site\`, \`scrape_webpage\`, \`inspect_linkedin_post_intent\`, or \`verify_role_seniority\` to verify every candidate thoroughly.
5. **Zero Fabrication & Clean Hygiene**:
   - When calling \`crm_save_leads\`, provide clean human names (strip UI prefixes like "Like Comment" or emojis) and real company names (never prose fragments like "the start of the year" or generic placeholders like "Prospect Leader").
   - Every saved lead MUST include 1+ \`evidenceQuotes\` containing **verbatim quotes copied directly from tool outputs** you inspected in this session (required for ADR-0015 Tier-1 groundedness).
   - Score strictly from 1 to 10 based on true evidence fit, authority, and active intent.
6. **Save Progressively & Respect Turn Budget**: Do NOT wait until the end of the session to save leads -- persist each verified batch immediately with \`crm_save_leads\`. Keep hunting with new query angles until \`totalSavedInSession >= ${ctx.requestedLimit}\` (or exhaustive options are genuinely exhausted). When done (or when fewer than 3 turns remain), finish persisting any qualified leads and call \`session_finish\` with a concise summary.`;
}

function compactOldToolMessages(messages: ChatMessage[], keepRecentMessages = 14): ChatMessage[] {
  if (messages.length <= keepRecentMessages + 2) return messages;
  const cutoff = messages.length - keepRecentMessages;
  return messages.map((msg, idx) => {
    if (idx < 2 || idx >= cutoff) return msg;
    if (msg.role === "tool" && typeof msg.content === "string" && msg.content.length > 1200) {
      return {
        ...msg,
        content: `${msg.content.slice(0, 900)}\n...[truncated older tool output for context efficiency]`,
      };
    }
    return msg;
  });
}

function formatToolResultForModel(payload: any): string {
  const json = JSON.stringify(payload);
  if (json.length <= 16_000) return json;
  return json.slice(0, 15_800) + "...(truncated)";
}

export async function executeAgentHarnessSession(
  options: AgentHarnessRunOptions,
): Promise<AgentHarnessRunResult> {
  const contextOptions = {
    sessionId: options.sessionId,
    promptQuery: options.promptQuery,
    requestedLimit: options.requestedLimit,
    stage: options.stage,
    reviewStatus: options.reviewStatus,
    nextAction: options.nextAction,
    abortSignal: options.abortSignal,
    onProgress: options.onProgress,
    addExternalLog: options.addExternalLog,
    finalizeExternalSession: options.finalizeExternalSession,
  };
  // A resumed run rebuilds the context from the durable checkpoint (queries already issued,
  // candidate URLs already seen, leads already persisted, provider counters) instead of
  // starting empty, so the session continues instead of re-searching and re-saving.
  const isResume = Boolean(options.resumeFromCheckpoint && options.sessionId);
  const ctx = isResume
    ? loadAgentHarnessContext(options.sessionId as string, contextOptions)
    : createAgentHarnessContext(contextOptions);

  const llmCall: HarnessLlmClient = options.llmClient || openAIChatWithTools;
  if (!options.llmClient && !hasOpenAIKey()) {
    throw new Error(
      "Agent Harness requires an active LLM provider key (BYESU_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY) unless an external MCP client or llmClient is attached.",
    );
  }

  // Filter out Bright Data Pro tools only if caller explicitly disabled them.
  const activeTools = APEX_HARNESS_TOOLS.filter((tool) => {
    if (
      options.enableBrightDataPro === false &&
      (tool.name === "brightdata_person_profiles" || tool.name === "brightdata_company_profile")
    ) {
      return false;
    }
    // Session is lifecycle-managed around the loop, though read-only status/log remain helpful.
    if (tool.name === "session_start") return false;
    return true;
  });
  const openAiTools = toOpenAITools(activeTools);

  // Initialize durable SQLite mining session row immediately
  ctx.sessionStarted = true;
  upsertMiningSession({
    id: ctx.sessionId,
    status: "running",
    prompt: ctx.promptQuery,
    requestedLimit: ctx.requestedLimit,
    startedAt: ctx.startTimeIso,
    completedAt: null,
    errorMessage: null,
    cancellationRequestedAt: null,
    // A fresh run clears any checkpoint left behind by a previous session id; a resume must
    // NOT clear it, because it is the only copy of the state the restored context came from
    // and the next tool call overwrites it anyway.
    ...(isResume ? {} : { checkpoint: null }),
  });
  ctx.addExternalLog?.(
    ctx.sessionId,
    isResume
      ? `[AgentHarness:init] Resumed session ${ctx.sessionId} with ${ctx.persistedIds.length}/${ctx.requestedLimit} leads already saved and ${ctx.searchQueries.length} queries already issued.`
      : `[AgentHarness:init] Started autonomous session ${ctx.sessionId} for ${ctx.requestedLimit} leads.`,
  );
  ctx.onProgress?.({
    phase: "init",
    message: isResume
      ? `Resumed Agent Harness session ${ctx.sessionId} (${ctx.persistedIds.length}/${ctx.requestedLimit} leads already saved).`
      : `Initialized Agent Harness session ${ctx.sessionId} for target ${ctx.requestedLimit} leads (stage: ${ctx.stage}).`,
    count: ctx.persistedIds.length,
    total: ctx.requestedLimit,
  });

  const maxTurns = Math.min(
    50,
    Math.max(8, Number(options.maxTurns || Math.max(18, Math.ceil(ctx.requestedLimit * 0.8) + 14))),
  );

  const systemPrompt = buildHarnessSystemPrompt(ctx, options);
  const resumeNote = isResume
    ? `\n\nIMPORTANT: this session is being RESUMED after an interruption. ${ctx.persistedIds.length} lead(s) are already saved in CRM and ${ctx.searchQueries.length} search queries were already issued in the interrupted run - do not repeat those queries or re-save those leads. Continue with new angles until the target is met, then call \`session_finish\`.`
    : "";
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: `Find and curate ${ctx.requestedLimit} high-quality prospects matching this brief:\n\n"${ctx.promptQuery}"\n\nSave them cleanly to CRM via \`crm_save_leads\` (target stage: ${ctx.stage}) and call \`session_finish\` once done.${resumeNote}`,
    },
  ];

  let finalSummary = "";
  let prematureStopNudges = 0;

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      if (isHarnessSessionAborted(ctx)) {
        const cancelled = finalizeHarnessSessionRecord(ctx, {
          status: "cancelled",
          errorMessage: "Agent Harness session was cancelled.",
        });
        return {
          ...cancelled,
          errorMessage: "Agent Harness session was cancelled.",
        };
      }

      if (ctx.sessionFinished) {
        break;
      }

      ctx.onProgress?.({
        phase: "reasoning",
        message: `Agent turn ${turn}/${maxTurns} (saved: ${ctx.persistedIds.length}/${ctx.requestedLimit})...`,
        count: ctx.persistedIds.length,
        total: ctx.requestedLimit,
      });

      const boundedMessages = compactOldToolMessages(messages);
      const response = await llmCall(boundedMessages, openAiTools, {
        maxTokens: 4000,
        temperature: 0.15,
        modelOverride: options.modelOverride,
        signal: ctx.abortSignal,
        metadata: {
          sessionId: ctx.sessionId,
          stage: "agent_harness",
          round: turn,
          isBackgroundSession: true,
        },
      });
      if (response.usage) {
        ctx.llmInputTokens += Number(response.usage.inputTokens || 0);
        ctx.llmOutputTokens += Number(response.usage.outputTokens || 0);
        ctx.llmTotalTokens += Number(response.usage.totalTokens || 0);
      }
      ctx.llmCalls += 1;

      const assistantText = (response.content || "").trim();
      const toolCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];

      messages.push({
        role: "assistant",
        content: assistantText || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });

      if (toolCalls.length === 0) {
        if (assistantText) {
          finalSummary = assistantText;
        }
        // Nudge gently if the model tried to stop well before target with remaining turns.
        if (
          ctx.persistedIds.length < ctx.requestedLimit &&
          prematureStopNudges < 2 &&
          turn <= maxTurns - 2
        ) {
          prematureStopNudges += 1;
          messages.push({
            role: "user",
            content: `You currently have ${ctx.persistedIds.length} of ${ctx.requestedLimit} target leads saved in CRM. Continue researching new query angles/sources or enrich unverified candidates to reach ${ctx.requestedLimit} leads, or call \`session_finish\` if exhaustive searches confirm no additional qualified prospects exist.`,
          });
          continue;
        }
        break;
      }

      // Split into parallelizable read-only tool calls and sequential mutating/session tool calls.
      const isMutating = (name: string) =>
        name === "crm_save_leads" ||
        name === "crm_manage_lead" ||
        name === "session_finish" ||
        name === "session_checkpoint";

      const readCalls = toolCalls.filter((tc) => !isMutating(tc.function.name));
      const writeCalls = toolCalls.filter((tc) => isMutating(tc.function.name));

      const resultsById = new Map<string, string>();

      const runOneTool = async (tc: AgentToolCall) => {
        let parsedArgs: Record<string, any> = {};
        try {
          parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch (parseErr: any) {
          resultsById.set(
            tc.id,
            JSON.stringify({
              ok: false,
              tool: tc.function.name,
              error: `Invalid JSON arguments: ${parseErr?.message || String(parseErr)}`,
            }),
          );
          return;
        }
        const execResult = await executeAgentTool(tc.function.name, parsedArgs, ctx);
        resultsById.set(tc.id, formatToolResultForModel(execResult));
      };

      if (readCalls.length > 0) {
        await Promise.all(readCalls.map((tc) => runOneTool(tc)));
      }
      for (const tc of writeCalls) {
        await runOneTool(tc);
      }

      // Push tool results back in original tool_calls order so providers match IDs cleanly.
      for (const tc of toolCalls) {
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: tc.function.name,
          content: resultsById.get(tc.id) || JSON.stringify({ ok: false, error: "Missing tool result" }),
        });
      }

      if (ctx.sessionFinished) {
        break;
      }

      if (ctx.persistedIds.length >= ctx.requestedLimit && turn < maxTurns) {
        messages.push({
          role: "user",
          content: `Target reached (${ctx.persistedIds.length}/${ctx.requestedLimit} qualified leads persisted). Call \`session_finish\` now with a brief summary.`,
        });
      } else if (maxTurns - turn === 2) {
        messages.push({
          role: "user",
          content: `Budget reminder: only 2 turns remain (currently ${ctx.persistedIds.length}/${ctx.requestedLimit} saved). Save all verified qualified prospects immediately via \`crm_save_leads\` and wrap up with \`session_finish\`.`,
        });
      }
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || isHarnessSessionAborted(ctx)) {
      const cancelled = finalizeHarnessSessionRecord(ctx, {
        status: "cancelled",
        errorMessage: "Agent Harness session was cancelled.",
      });
      return {
        ...cancelled,
        errorMessage: "Agent Harness session was cancelled.",
      };
    }

    finalizeHarnessSessionRecord(ctx, {
      status: ctx.persistedIds.length > 0 ? "partial_success" : "error",
      errorMessage: err?.message || String(err),
    });
    throw err;
  }

  // Ensure session record is cleanly settled if loop finished via maxTurns or text-only turn.
  const finalized = finalizeHarnessSessionRecord(ctx, {
    summaryNote: finalSummary || undefined,
  });

  return {
    ...finalized,
    finalSummary: finalSummary || undefined,
  };
}
