import crypto from "node:crypto";
import {
  getLeadsDb,
  readLeadsSummary,
  readLeadsStats,
  readLeadsStageSummary,
  readStoredLeadById,
  readExistingIdentityKeys,
  readPastUserDecisions,
  upsertLeadsWithIdentity,
  upsertLeadWithIdentity,
  deleteLead,
  transferLeadIdentities,
  insertLeadActivity,
  upsertMiningSession,
  readMiningSessionById,
  readMiningSessionCheckpoint,
  saveMiningSessionCheckpoint,
  insertSearchLog,
  upsertDiscoveredCompanies,
  readStoredCompanyDomains,
  readStoredMetroSaturation,
  readOutreachDrafts,
  readOutreachDraftsByLeadId,
  upsertOutreachDraft,
  readProviderUsage,
  readEngineMetrics,
  LATEST_SCHEMA_VERSION,
  type LeadWriteResult,
} from "../db.js";
import {
  tavilySearch,
  tavilyExtract,
  hasTavilyKey,
  getTavilyKeyStatus,
  getLLMProviderSummaries,
  hasOpenAIKey,
  openAIText,
  APEX_SYSTEM_PROMPT,
  type AgentToolDefinition,
} from "../services/llm.js";
import {
  brightDataSearch,
  brightDataSearchBatch,
  brightDataGetPersonProfilesBatch,
  brightDataGetCompanyProfile,
  brightDataSearchDataset,
  brightDataSearchScrapers,
  brightDataGetScraperDetails,
  brightDataRunScraper,
  brightDataGetScraperProgress,
  brightDataGetScraperResults,
  scrapeAsMarkdown,
  scrapeBatchAsMarkdown,
  brightDataScrapeAsHtml,
  brightDataScrapeAsLdJson,
  brightDataScrapeAsText,
  brightDataBrowserNavigate,
  brightDataBrowserSnapshot,
  brightDataBrowserClick,
  brightDataBrowserType,
  brightDataBrowserFillForm,
  brightDataBrowserWaitForRef,
  brightDataBrowserScroll,
  brightDataBrowserScrollToRef,
  brightDataBrowserGetText,
  brightDataBrowserGetHtml,
  brightDataBrowserScreenshot,
  brightDataBrowserNetworkRequests,
  brightDataBrowserGoBack,
  brightDataBrowserGoForward,
  getBrightDataCapabilities,
  getBrightDataStatus,
  isBrightDataConfigured,
  isBrightDataPro,
  closeBrightDataClient,
} from "../services/brightdata.js";
import { isPrivateOrInternalHost } from "../services/privateHosts.js";
import {
  canonicalLinkedInIdentity,
  extractLinkedInUsername,
  normalizeLinkedInUrl,
} from "../services/linkedinEvidence.js";
import { buildOutboundPrompt } from "../services/outboundPrompt.js";
import {
  normalizeCompanyName,
  normalizeDedupeValue,
} from "../../src/utils/leadDedupe.js";
import { buildDeterministicProspectContract } from "./prospectContract.js";
import { classifyQueryComplexity, resolveGeo } from "./queryUnderstanding.js";
import { classifyTitle } from "./titleTriage.js";
import {
  computeCareerTrajectoryDCR,
  verifyDecisionMakerFromEvidence,
} from "./verification.js";
import { probeCompanySites } from "./siteProbe.js";
import { checkCompanyIntent, findCompanyWebsite } from "./companyIntent.js";
import {
  buildLinkedInPostSearchQuery,
  classifyLinkedInPostIntent,
  extractPostSnippets,
} from "./linkedinPostIntent.js";

export type AgentToolCategory = "search" | "enrichment" | "crm" | "session" | "helpers";

export interface AgentHarnessSavedLeadSummary {
  id: string;
  name: string;
  title: string;
  company: string;
  location: string;
  url: string;
  slug: string;
  headline: string;
  summary: string;
  hiringQuote: string;
  techStack: string[];
  score: number;
  website?: string;
  experiences?: any[];
  enrichedViaBrightData?: boolean;
  isFallbackCompany?: boolean;
}

export interface AgentHarnessProgressEvent {
  phase: string;
  message: string;
  count?: number;
  total?: number;
}

export interface AgentHarnessContext {
  sessionId: string;
  promptQuery: string;
  requestedLimit: number;
  stage: "SCRAPED" | "ENRICHED";
  reviewStatus: "UNREVIEWED" | "KEEP";
  nextAction: "NONE" | "CONNECT";
  startedAt: number;
  startTimeIso: string;
  sessionStarted: boolean;
  sessionFinished: boolean;
  abortSignal?: AbortSignal;
  onProgress?: (evt: AgentHarnessProgressEvent) => void;
  addExternalLog?: (sessionId: string, line: string) => void;
  finalizeExternalSession?: (sessionId: string) => void;
  existingIdentityKeys: Set<string>;
  searchQueries: string[];
  rawCandidateUrls: Set<string>;
  duplicatesSkippedCount: number;
  persistedIds: string[];
  persistedLeads: AgentHarnessSavedLeadSummary[];
  tavilyCalls: number;
  tavilyErrors: number;
  tavilyLatencyMs: number;
  brightDataCalls: number;
  brightDataSuccesses: number;
  brightDataLatencyMs: number;
  llmCalls: number;
  llmInputTokens: number;
  llmOutputTokens: number;
  llmTotalTokens: number;
  toolCallCounts: Record<string, number>;
  detailedLogs: string[];
}

export interface AgentToolSpec {
  name: string;
  category: AgentToolCategory;
  description: string;
  readOnly?: boolean;
  inputSchema: Record<string, any>;
  handler: (args: Record<string, any>, ctx: AgentHarnessContext) => Promise<any>;
}

export function createAgentHarnessContext(
  options: {
    sessionId?: string;
    promptQuery?: string;
    requestedLimit?: number;
    stage?: "SCRAPED" | "ENRICHED";
    reviewStatus?: "UNREVIEWED" | "KEEP";
    nextAction?: "NONE" | "CONNECT";
    abortSignal?: AbortSignal;
    onProgress?: (evt: AgentHarnessProgressEvent) => void;
    addExternalLog?: (sessionId: string, line: string) => void;
    finalizeExternalSession?: (sessionId: string) => void;
    preloadIdentities?: boolean;
  } = {},
): AgentHarnessContext {
  const startedAt = Date.now();
  const sessionId =
    options.sessionId && options.sessionId.trim()
      ? options.sessionId.trim()
      : `session-agent-${crypto.randomUUID()}`;

  return {
    sessionId,
    promptQuery: String(options.promptQuery || "").trim(),
    requestedLimit: Math.min(Math.max(Number(options.requestedLimit || 25), 1), 200),
    stage: options.stage === "ENRICHED" ? "ENRICHED" : "SCRAPED",
    reviewStatus: options.reviewStatus === "KEEP" ? "KEEP" : "UNREVIEWED",
    nextAction: options.nextAction === "CONNECT" ? "CONNECT" : "NONE",
    startedAt,
    startTimeIso: new Date(startedAt).toISOString(),
    sessionStarted: false,
    sessionFinished: false,
    abortSignal: options.abortSignal,
    onProgress: options.onProgress,
    addExternalLog: options.addExternalLog,
    finalizeExternalSession: options.finalizeExternalSession,
    existingIdentityKeys:
      options.preloadIdentities === false ? new Set<string>() : readExistingIdentityKeys(),
    searchQueries: [],
    rawCandidateUrls: new Set<string>(),
    duplicatesSkippedCount: 0,
    persistedIds: [],
    persistedLeads: [],
    tavilyCalls: 0,
    tavilyErrors: 0,
    tavilyLatencyMs: 0,
    brightDataCalls: 0,
    brightDataSuccesses: 0,
    brightDataLatencyMs: 0,
    llmCalls: 0,
    llmInputTokens: 0,
    llmOutputTokens: 0,
    llmTotalTokens: 0,
    toolCallCounts: {},
    detailedLogs: [],
  };
}

function emitHarnessLog(ctx: AgentHarnessContext, phase: string, message: string) {
  const line = `[AgentHarness:${phase}] ${message}`;
  ctx.detailedLogs.push(line);
  if (ctx.detailedLogs.length > 500) {
    ctx.detailedLogs.splice(0, ctx.detailedLogs.length - 500);
  }
  ctx.onProgress?.({
    phase,
    message,
    count: ctx.persistedIds.length,
    total: ctx.requestedLimit,
  });
  if (ctx.sessionStarted && ctx.addExternalLog) {
    ctx.addExternalLog(ctx.sessionId, line);
  }
}

export function isHarnessSessionAborted(ctx: AgentHarnessContext): boolean {
  if (ctx.abortSignal?.aborted) return true;
  if (!ctx.sessionStarted) return false;
  try {
    const row = getLeadsDb()
      .prepare(`SELECT status, cancellation_requested_at FROM mining_sessions WHERE id = ?`)
      .get(ctx.sessionId) as { status?: string; cancellation_requested_at?: string } | undefined;
    if (
      row?.status === "cancellation_requested" ||
      row?.status === "cancelled" ||
      Boolean(row?.cancellation_requested_at)
    ) {
      return true;
    }
  } catch {
    // ignore transient SQLite read failures during polling
  }
  return false;
}

function extractTavilyItems(
  res: { items?: any[]; sources?: any[] } | undefined,
): Array<{ title: string; url: string; content: string }> {
  const rawList =
    Array.isArray(res?.items) && res.items.length > 0
      ? res.items
      : Array.isArray(res?.sources)
        ? res.sources
        : [];
  return rawList.map((item: any) => ({
    title: String(item?.title || ""),
    url: String(item?.url || item?.uri || ""),
    content: String(item?.content || item?.raw_content || ""),
  }));
}

function assertSafeExternalUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) throw new Error("URL is required.");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (isPrivateOrInternalHost(parsed.hostname)) {
    throw new Error(`Refusing internal or private host: ${parsed.hostname}`);
  }
  return parsed.toString();
}

function truncateText(value: unknown, maxLen: number): string {
  const str = String(value || "").trim();
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + "...";
}

function stripUiArtifactsFromName(name: string): string {
  return name
    .replace(/^(?:like|comment|repost|share|send|follow)\s+/gi, "")
    .replace(/\b(?:on linkedin)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizePersonProfile(raw: any) {
  if (!raw || typeof raw !== "object") return raw;
  const exps = Array.isArray(raw.experience)
    ? raw.experience.slice(0, 5).map((e: any) => ({
        title: e?.title || "",
        company: e?.company || e?.company_name || "",
        duration: e?.duration || "",
        location: e?.location || "",
        description: truncateText(e?.description || "", 260),
      }))
    : [];
  return {
    name: raw.name || raw.full_name || "",
    url: raw.url || raw.input?.url || "",
    position: raw.position || raw.current_title || "",
    currentCompany:
      typeof raw.current_company === "object"
        ? raw.current_company?.name || ""
        : raw.current_company || raw.current_company_name || "",
    currentCompanyLink:
      typeof raw.current_company === "object" ? raw.current_company?.link || "" : "",
    headline: raw.headline || "",
    location: raw.location || raw.city || "",
    countryCode: raw.country_code || "",
    about: truncateText(raw.about || "", 700),
    followers: raw.followers,
    connections: raw.connections,
    email: raw.email || undefined,
    experience: exps,
    education: Array.isArray(raw.education)
      ? raw.education.slice(0, 3).map((ed: any) => ({
          school: ed?.title || ed?.school || "",
          degree: ed?.degree || "",
          field: ed?.field || "",
        }))
      : [],
  };
}

function buildLeadVerificationCounts(persistedIds: string[], sessionId: string) {
  const db = getLeadsDb();
  const verifySession = db
    .prepare(`SELECT id, status FROM mining_sessions WHERE id = ?`)
    .get(sessionId);

  let verifyLeadsCount = 0;
  let verifyFtsCount = 0;
  let verifyIdentitiesCount = 0;

  if (persistedIds.length > 0) {
    const uniqueIds = Array.from(new Set(persistedIds));
    for (let i = 0; i < uniqueIds.length; i += 400) {
      const chunk = uniqueIds.slice(i, i + 400);
      const clause = chunk.map(() => "?").join(",");
      verifyLeadsCount +=
        (
          db
            .prepare(`SELECT count(1) as count FROM leads WHERE id IN (${clause})`)
            .get(...chunk) as { count: number }
        )?.count || 0;
      verifyFtsCount +=
        (
          db
            .prepare(`SELECT count(1) as count FROM leads_fts WHERE id IN (${clause})`)
            .get(...chunk) as { count: number }
        )?.count || 0;
      verifyIdentitiesCount +=
        (
          db
            .prepare(
              `SELECT count(DISTINCT lead_id) as count FROM lead_identities WHERE lead_id IN (${clause})`,
            )
            .get(...chunk) as { count: number }
        )?.count || 0;
    }
  }

  const expected = new Set(persistedIds).size;
  return {
    sqliteVerified:
      Boolean(verifySession) && (expected === 0 || verifyLeadsCount === expected),
    ftsIndexed: expected === 0 || verifyFtsCount === expected,
    identityKeysRegistered: expected === 0 || verifyIdentitiesCount === expected,
    persistedCount: verifyLeadsCount,
  };
}

export function buildHarnessTraceSummary(ctx: AgentHarnessContext) {
  const providerSummary: Record<string, any> = {
    agent_brain: {
      calls: ctx.llmCalls || Object.values(ctx.toolCallCounts).reduce((a, b) => a + b, 0),
      successes: ctx.persistedIds.length,
      latencyMs: 0,
      inputTokens: ctx.llmInputTokens,
      outputTokens: ctx.llmOutputTokens,
      totalTokens: ctx.llmTotalTokens,
    },
    tavily: {
      calls: ctx.tavilyCalls,
      errors: ctx.tavilyErrors,
      latencyMs: ctx.tavilyLatencyMs,
    },
  };
  if (ctx.brightDataCalls > 0) {
    providerSummary.brightdata = {
      calls: ctx.brightDataCalls,
      successes: ctx.brightDataSuccesses,
      latencyMs: ctx.brightDataLatencyMs,
    };
  }
  const accepted = Math.max(1, ctx.persistedIds.length);
  return {
    providerSummary,
    costSummary: {
      estimatedUsd: 0,
      totalTokens: ctx.llmTotalTokens,
      tokensPerAcceptedLead: Math.round(ctx.llmTotalTokens / accepted),
    },
  };
}

export function finalizeHarnessSessionRecord(
  ctx: AgentHarnessContext,
  options: {
    status?: "success" | "partial_success" | "cancelled" | "error";
    summaryNote?: string;
    errorMessage?: string;
  } = {},
) {
  const totalDurationMs = Math.max(0, Date.now() - ctx.startedAt);
  const derivedStatus =
    options.status ||
    (ctx.persistedIds.length >= ctx.requestedLimit
      ? "success"
      : ctx.persistedIds.length > 0
        ? "partial_success"
        : "success");

  const statsPayload = {
    requested: ctx.requestedLimit,
    returned: ctx.persistedLeads.length,
    rawCandidates: ctx.rawCandidateUrls.size,
    duplicatesSkipped: ctx.duplicatesSkippedCount,
    persistedCount: ctx.persistedIds.length,
    toolCalls: ctx.toolCallCounts,
    brain: "Agent-as-the-Brain Harness",
    status: derivedStatus === "cancelled" ? "cancelled" : "complete",
  };
  const traceSummary = buildHarnessTraceSummary(ctx);

  upsertMiningSession({
    id: ctx.sessionId,
    status: derivedStatus,
    prompt: ctx.promptQuery || "Interactive Agent Harness Session",
    requestedLimit: ctx.requestedLimit,
    startedAt: ctx.startTimeIso,
    completedAt: new Date().toISOString(),
    cancellationRequestedAt: derivedStatus === "cancelled" ? new Date().toISOString() : null,
    errorMessage: options.errorMessage || null,
    checkpoint: null,
    stats: statsPayload,
    traceSummary,
  });

  if (options.summaryNote) {
    ctx.detailedLogs.push(`[AgentBrain] ${options.summaryNote}`);
  }
  ctx.detailedLogs.push(
    `[AgentBrain] Qualified & persisted ${ctx.persistedIds.length} leads (raw URLs inspected: ${ctx.rawCandidateUrls.size}, duplicates skipped: ${ctx.duplicatesSkippedCount}).`,
  );

  insertSearchLog({
    id: ctx.sessionId,
    timestamp: ctx.startTimeIso,
    prompt: ctx.promptQuery || "Interactive Agent Harness Session",
    generatedQueries: ctx.searchQueries.slice(0, 20),
    status: derivedStatus,
    errorMessage: options.errorMessage || "",
    rawResultsCount: ctx.rawCandidateUrls.size,
    leadsFound: ctx.persistedIds.length,
    detailedLogs: JSON.stringify(ctx.detailedLogs.slice(-100)),
    debugLogs: JSON.stringify([]),
    traceEvents: [],
    providerSummary: traceSummary.providerSummary,
    costSummary: traceSummary.costSummary,
    phaseTimeline: [
      { phase: "tavily_retrieval", durationMs: ctx.tavilyLatencyMs },
      { phase: "brightdata_enrichment", durationMs: ctx.brightDataLatencyMs },
      { phase: "total_session", durationMs: totalDurationMs },
    ],
    schemaVersion: LATEST_SCHEMA_VERSION,
  });

  ctx.sessionFinished = true;
  if (ctx.finalizeExternalSession) {
    ctx.finalizeExternalSession(ctx.sessionId);
  }

  const verification = buildLeadVerificationCounts(ctx.persistedIds, ctx.sessionId);
  return {
    sessionId: ctx.sessionId,
    status: derivedStatus,
    prompt: ctx.promptQuery,
    requestedLimit: ctx.requestedLimit,
    qualifiedCount: ctx.persistedIds.length,
    rawCandidatesCount: ctx.rawCandidateUrls.size,
    duplicatesSkippedCount: ctx.duplicatesSkippedCount,
    durationMs: totalDurationMs,
    verification,
    stats: statsPayload,
    traceSummary,
    leads: ctx.persistedLeads,
  };
}

export const APEX_HARNESS_TOOLS: AgentToolSpec[] = [
  // =========================================================================
  // 1. SEARCH & DISCOVERY
  // =========================================================================
  {
    name: "tavily_search",
    category: "search",
    readOnly: true,
    description:
      "Search LinkedIn profiles, posts, company websites, and the open web via Tavily with automatic API key rotation. Ideal for targeted site:linkedin.com/in Boolean queries and company/hiring intent lookups.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query string (supports site:linkedin.com/in, quotes, OR operators)." },
        max_results: { type: "number", description: "Max search results (1-20, default 10)." },
        search_depth: { type: "string", enum: ["basic", "advanced"], description: "basic (1 credit) or advanced (2 credits, richer snippets)." },
        country: { type: "string", description: "Optional country focus (e.g. 'united kingdom', 'united states', 'germany')." },
        include_domains: { type: "array", items: { type: "string" }, description: "Optional allowlist of domains." },
        exclude_domains: { type: "array", items: { type: "string" }, description: "Optional blocklist of domains." },
        include_raw_content: { type: "boolean", description: "Whether to fetch raw page text when needed (default false)." },
      },
      required: ["query"],
    },
    handler: async (args, ctx) => {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query is required.");
      const maxResults = Math.min(Math.max(Number(args.max_results || 10), 1), 20);
      const started = Date.now();
      ctx.tavilyCalls += 1;
      ctx.searchQueries.push(query);
      emitHarnessLog(ctx, "search", `tavily_search: ${query}`);

      try {
        const res = await tavilySearch(query, {
          maxResults,
          searchDepth: args.search_depth === "advanced" ? "advanced" : "basic",
          country: typeof args.country === "string" && args.country.trim() ? args.country.trim() : undefined,
          includeDomains: Array.isArray(args.include_domains) ? args.include_domains : undefined,
          excludeDomains: Array.isArray(args.exclude_domains) ? args.exclude_domains : undefined,
          includeRawContent: Boolean(args.include_raw_content),
          signal: ctx.abortSignal,
        });
        ctx.tavilyLatencyMs += Date.now() - started;

        const results = extractTavilyItems(res).map((src) => {
          const url = src.url;
          if (url) ctx.rawCandidateUrls.add(url);
          const identityKey = canonicalLinkedInIdentity(url);
          const alreadyInCrm = Boolean(identityKey && ctx.existingIdentityKeys.has(identityKey));
          return {
            title: src.title,
            url,
            content: truncateText(src.content, 700),
            alreadyInCrm,
          };
        });

        return {
          query,
          resultCount: results.length,
          answerText: res.text ? truncateText(res.text, 1200) : undefined,
          results,
        };
      } catch (err: any) {
        ctx.tavilyErrors += 1;
        ctx.tavilyLatencyMs += Date.now() - started;
        throw err;
      }
    },
  },

  {
    name: "tavily_extract",
    category: "search",
    readOnly: true,
    description: "Extract clean full-page text/markdown from up to 10 specific public URLs via Tavily Extract.",
    inputSchema: {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" }, description: "1-10 target URLs to extract." },
        extract_depth: { type: "string", enum: ["basic", "advanced"] },
        query: { type: "string", description: "Optional focus query to prioritize relevant chunks." },
      },
      required: ["urls"],
    },
    handler: async (args, ctx) => {
      const urls = (Array.isArray(args.urls) ? args.urls : [])
        .map((u) => assertSafeExternalUrl(String(u)))
        .slice(0, 10);
      if (urls.length === 0) throw new Error("urls array must contain at least 1 URL.");
      const started = Date.now();
      ctx.tavilyCalls += 1;
      try {
        const items = await tavilyExtract(
          urls,
          typeof args.query === "string" ? args.query : "",
          {
            extractDepth: args.extract_depth === "advanced" ? "advanced" : "basic",
            signal: ctx.abortSignal,
          },
        );
        ctx.tavilyLatencyMs += Date.now() - started;
        return {
          extractedCount: items.length,
          items: items.map((item) => ({
            url: item.url,
            content: truncateText(item.rawContent, 4000),
          })),
        };
      } catch (err: any) {
        ctx.tavilyErrors += 1;
        ctx.tavilyLatencyMs += Date.now() - started;
        throw err;
      }
    },
  },

  {
    name: "brightdata_search",
    category: "search",
    readOnly: true,
    description:
      "Execute Google, Bing, or Yandex SERP search(es) via Bright Data MCP. Supports a single query or a parallel batch array of queries (up to 10).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Single search query (use either query or queries)." },
        queries: { type: "array", items: { type: "string" }, description: "Array of 1-10 queries for parallel batch search." },
        engine: { type: "string", enum: ["google", "bing", "yandex"], description: "Search engine (default google)." },
        country: { type: "string", description: "Optional 2-letter or country geo code (e.g. 'gb', 'us', 'de')." },
        limit: { type: "number", description: "Max results per query (default 10)." },
      },
    },
    handler: async (args, ctx) => {
      if (!isBrightDataConfigured()) {
        return { available: false, reason: "Bright Data API token is not configured." };
      }
      const queries = Array.isArray(args.queries)
        ? args.queries.map((q) => String(q || "").trim()).filter(Boolean).slice(0, 10)
        : args.query
          ? [String(args.query).trim()]
          : [];
      if (queries.length === 0) throw new Error("Provide query or queries.");

      const started = Date.now();
      ctx.brightDataCalls += 1;
      ctx.searchQueries.push(...queries);
      emitHarnessLog(ctx, "search", `brightdata_search (${queries.length} quer${queries.length === 1 ? "y" : "ies"})`);

      const engine = args.engine === "bing" || args.engine === "yandex" ? args.engine : "google";
      const country = typeof args.country === "string" && args.country.trim() ? args.country.trim() : undefined;
      const limit = Math.min(Math.max(Number(args.limit || 10), 1), 20);

      if (queries.length === 1) {
        const res = (
          await brightDataSearch(queries[0], {
            engine,
            country,
            signal: ctx.abortSignal,
          })
        ).slice(0, limit);
        ctx.brightDataLatencyMs += Date.now() - started;
        ctx.brightDataSuccesses += res.length;
        return {
          query: queries[0],
          resultCount: res.length,
          results: res.map((r) => {
            if (r.url) ctx.rawCandidateUrls.add(r.url);
            const idKey = canonicalLinkedInIdentity(r.url);
            return {
              title: r.title,
              url: r.url,
              content: truncateText(r.content, 600),
              alreadyInCrm: Boolean(idKey && ctx.existingIdentityKeys.has(idKey)),
            };
          }),
        };
      }

      const batchMap = await brightDataSearchBatch(queries, {
        engine: engine === "bing" ? "bing" : "google",
        country,
        signal: ctx.abortSignal,
      });
      ctx.brightDataLatencyMs += Date.now() - started;
      const mapped = Array.from(batchMap.entries()).map(([batchQuery, items]) => {
        const rows = (items || []).slice(0, limit).map((r) => {
          if (r.url) ctx.rawCandidateUrls.add(r.url);
          const idKey = canonicalLinkedInIdentity(r.url);
          return {
            title: r.title,
            url: r.url,
            content: truncateText(r.content, 500),
            alreadyInCrm: Boolean(idKey && ctx.existingIdentityKeys.has(idKey)),
          };
        });
        ctx.brightDataSuccesses += rows.length;
        return { query: batchQuery, resultCount: rows.length, results: rows };
      });
      return { batches: mapped };
    },
  },

  {
    name: "brightdata_scrapers",
    category: "search",
    description:
      "Discover and run Bright Data specialized catalog scrapers or query structured datasets (e.g. LinkedIn, Crunchbase). Supports action: search | details | run | progress | results | dataset_query.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["search", "details", "run", "progress", "results", "dataset_query"],
          description: "Scraper operation to perform.",
        },
        query: { type: "string", description: "For action='search': catalog search keyword." },
        scraper_id: { type: "string", description: "For details/run: Bright Data scraper ID." },
        inputs: { type: "array", items: { type: "object" }, description: "For run: input records." },
        snapshot_id: { type: "string", description: "For progress/results: snapshot ID returned by run." },
        dataset: { type: "string", description: "For dataset_query: dataset name (e.g. 'linkedin_profiles')." },
        filter: { type: "object", description: "For dataset_query: dataset filter tree." },
        limit: { type: "number", description: "For dataset_query: row limit (default 15)." },
      },
      required: ["action"],
    },
    handler: async (args, ctx) => {
      if (!isBrightDataConfigured()) {
        return { available: false, reason: "Bright Data API token is not configured." };
      }
      const action = String(args.action || "");
      const started = Date.now();
      ctx.brightDataCalls += 1;
      try {
        if (action === "search") {
          const items = await brightDataSearchScrapers(
            String(args.query || ""),
            Math.min(Math.max(Number(args.limit || 10), 1), 50),
          );
          return { scrapers: items };
        }
        if (action === "details") {
          const details = await brightDataGetScraperDetails(
            String(args.scraper_id || ""),
            String(args.method || "collect_by_url"),
          );
          return { details };
        }
        if (action === "run") {
          const res = await brightDataRunScraper(
            String(args.scraper_id || ""),
            String(args.method || "collect_by_url"),
            Array.isArray(args.inputs) ? args.inputs : [],
            Math.min(Math.max(Number(args.limit || 10), 1), 50),
          );
          return res;
        }
        if (action === "progress") {
          return await brightDataGetScraperProgress(String(args.snapshot_id || ""));
        }
        if (action === "results") {
          const rows = await brightDataGetScraperResults(String(args.snapshot_id || ""));
          return { count: Array.isArray(rows) ? rows.length : 0, rows: Array.isArray(rows) ? rows.slice(0, 25) : rows };
        }
        if (action === "dataset_query") {
          if (!isBrightDataPro()) {
            return { available: false, reason: "Bright Data Pro plan is required for dataset_query." };
          }
          const dataset = String(args.dataset || "linkedin_profiles");
          const dsResult = await brightDataSearchDataset(
            dataset,
            args.filter || {},
            Number(args.limit || 10),
          );
          const hits = Array.isArray(dsResult?.hits) ? dsResult.hits : [];
          ctx.brightDataSuccesses += hits.length;
          return {
            dataset,
            totalHits: dsResult?.total_hits,
            count: hits.length,
            rows: hits.slice(0, 25),
          };
        }
        throw new Error(`Unknown brightdata_scrapers action: ${action}`);
      } finally {
        ctx.brightDataLatencyMs += Date.now() - started;
      }
    },
  },

  // =========================================================================
  // 2. PROFILE, COMPANY & WEB ENRICHMENT
  // =========================================================================
  {
    name: "brightdata_person_profiles",
    category: "enrichment",
    readOnly: true,
    description:
      "Enrich up to 20 LinkedIn /in/ profile URLs via Bright Data Pro (linkedin_person_profile). Returns verified full name, current title, company, headline, location, country_code, about bio, and work history.",
    inputSchema: {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" }, description: "1-20 LinkedIn /in/ profile URLs." },
        chunk_size: { type: "number", description: "Batch chunk size (1-5, default 5)." },
      },
      required: ["urls"],
    },
    handler: async (args, ctx) => {
      if (!isBrightDataPro()) {
        return {
          available: false,
          reason: "Bright Data Pro is not active (check BRIGHTDATA_API_TOKEN and BRIGHTDATA_PLAN).",
          profiles: [],
        };
      }
      const urls = Array.from(
        new Set(
          (Array.isArray(args.urls) ? args.urls : [])
            .map((u) => normalizeLinkedInUrl(String(u)))
            .filter(Boolean)
            .map((norm) => `https://www.${norm}/`),
        ),
      ).slice(0, 20);
      if (urls.length === 0) {
        return { requested: 0, enrichedCount: 0, profiles: [] };
      }

      const started = Date.now();
      const chunkSize = Math.min(Math.max(Number(args.chunk_size || 5), 1), 5);
      const batchCalls = Math.ceil(urls.length / chunkSize);
      ctx.brightDataCalls += batchCalls;
      emitHarnessLog(ctx, "enrichment", `brightdata_person_profiles for ${urls.length} URL(s)...`);

      const profileMap = await brightDataGetPersonProfilesBatch(urls, 120_000, chunkSize);
      ctx.brightDataLatencyMs += Date.now() - started;
      ctx.brightDataSuccesses += profileMap.size;

      const profiles: any[] = [];
      for (const reqUrl of urls) {
        const slug = extractLinkedInUsername(reqUrl).toLowerCase();
        const canonicalKey = canonicalLinkedInIdentity(reqUrl);
        const raw = profileMap.get(canonicalKey) || profileMap.get(slug) || profileMap.get(reqUrl);
        if (raw) {
          profiles.push({
            requestedUrl: reqUrl,
            slug,
            enriched: true,
            profile: summarizePersonProfile(raw),
          });
        } else {
          profiles.push({
            requestedUrl: reqUrl,
            slug,
            enriched: false,
          });
        }
      }

      return {
        requested: urls.length,
        enrichedCount: profileMap.size,
        profiles,
      };
    },
  },

  {
    name: "brightdata_company_profile",
    category: "enrichment",
    readOnly: true,
    description:
      "Fetch structured LinkedIn Company profile via Bright Data Pro for a linkedin.com/company/... URL (website, industry, headcount, HQ, overview).",
    inputSchema: {
      type: "object",
      properties: {
        company_linkedin_url: { type: "string", description: "LinkedIn company page URL." },
      },
      required: ["company_linkedin_url"],
    },
    handler: async (args, ctx) => {
      if (!isBrightDataPro()) {
        return { available: false, reason: "Bright Data Pro is not active." };
      }
      const safeUrl = assertSafeExternalUrl(String(args.company_linkedin_url || ""));
      const started = Date.now();
      ctx.brightDataCalls += 1;
      const profile = await brightDataGetCompanyProfile(safeUrl, 120_000);
      ctx.brightDataLatencyMs += Date.now() - started;
      if (profile) ctx.brightDataSuccesses += 1;
      return { url: safeUrl, found: Boolean(profile), profile };
    },
  },

  {
    name: "scrape_webpage",
    category: "enrichment",
    readOnly: true,
    description:
      "Scrape 1 or up to 5 public URLs into clean markdown, plain text, HTML, or JSON-LD via Bright Data Unlocker (with SSRF-safe HTTP & Tavily fallbacks).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Single URL to scrape." },
        urls: { type: "array", items: { type: "string" }, description: "Up to 5 URLs to scrape as batch markdown." },
        format: { type: "string", enum: ["markdown", "text", "html", "ldjson"], description: "Output format (default markdown)." },
        max_chars: { type: "number", description: "Max characters to return per page (default 6000)." },
      },
    },
    handler: async (args, ctx) => {
      const maxChars = Math.min(Math.max(Number(args.max_chars || 6000), 500), 20000);
      const format = String(args.format || "markdown");
      const started = Date.now();

      if (Array.isArray(args.urls) && args.urls.length > 0) {
        const urls = args.urls.map((u) => assertSafeExternalUrl(String(u))).slice(0, 5);
        ctx.brightDataCalls += 1;
        const batch = await scrapeBatchAsMarkdown(urls, 60_000, ctx.abortSignal);
        ctx.brightDataLatencyMs += Date.now() - started;
        ctx.brightDataSuccesses += batch.filter((b) => Boolean(b.content)).length;
        return {
          items: batch.map((b) => ({
            url: b.url,
            content: b.content ? truncateText(b.content, maxChars) : "",
          })),
        };
      }

      const url = assertSafeExternalUrl(String(args.url || ""));
      ctx.brightDataCalls += 1;
      let content: string | null = null;
      if (format === "html") content = await brightDataScrapeAsHtml(url, 60_000);
      else if (format === "ldjson") content = await brightDataScrapeAsLdJson(url, 60_000);
      else if (format === "text") content = await brightDataScrapeAsText(url, 60_000);
      else content = await scrapeAsMarkdown(url, 60_000, ctx.abortSignal);

      ctx.brightDataLatencyMs += Date.now() - started;
      if (content) ctx.brightDataSuccesses += 1;
      return {
        url,
        format,
        ok: Boolean(content),
        content: content ? truncateText(content, maxChars) : "",
      };
    },
  },

  {
    name: "probe_company_site",
    category: "enrichment",
    readOnly: true,
    description:
      "Resolve a company's official website if needed and inspect root + /about + /pricing + /careers pages via Apex CRM's SSRF-safe site probe & TF-IDF commercial intent extractor.",
    inputSchema: {
      type: "object",
      properties: {
        company_name: { type: "string", description: "Company name." },
        website_url: { type: "string", description: "Known company website URL (optional if company_name given)." },
        location: { type: "string", description: "Optional city/country hint for website lookup." },
        keywords: { type: "array", items: { type: "string" }, description: "Target tech stack or buying-signal terms to check." },
      },
    },
    handler: async (args, ctx) => {
      const companyName = String(args.company_name || "").trim();
      let websiteUrl = String(args.website_url || "").trim();
      const location = String(args.location || "").trim() || undefined;
      if (websiteUrl) {
        websiteUrl = assertSafeExternalUrl(websiteUrl);
      } else if (companyName) {
        const found = await findCompanyWebsite({
          companyName,
          location,
          brightDataSearch: (q) =>
            isBrightDataConfigured()
              ? brightDataSearch(q, { signal: ctx.abortSignal })
              : Promise.resolve([]),
          tavilySearchFallback: hasTavilyKey()
            ? async (q) => {
                const res = await tavilySearch(q, { maxResults: 5, signal: ctx.abortSignal });
                return extractTavilyItems(res);
              }
            : undefined,
        });
        if (found) websiteUrl = found;
      }

      if (!websiteUrl) {
        return { companyName, websiteFound: false, reason: "Could not resolve an official company website." };
      }

      const keywords = Array.isArray(args.keywords)
        ? args.keywords.map((k) => String(k || "").trim()).filter(Boolean)
        : [];
      const intentSpec = {
        dynamic: keywords,
        universal: ["hiring", "careers", "case study", "pricing", "book a call", "enterprise", "clients"],
        categorized: { tooling: keywords, hiring: ["hiring", "careers", "open roles"], pain: [] },
        fingerprint: "harness",
      };

      const [probeMap, intentEvidence] = await Promise.all([
        probeCompanySites(
          [
            {
              lead: {
                currentCompany: companyName,
                companyWebsite: websiteUrl,
                contactDetails: { website: websiteUrl },
              },
              evidenceMeta: { queries: [], snippets: [], quality: "weak", urls: [] } as any,
              url: websiteUrl,
              normalizedUrl: websiteUrl,
              username: companyName || "company",
              reserved: false,
              enriched: false,
              retryAttempts: 0,
              highValue: true,
            },
          ],
          { abortSignal: ctx.abortSignal },
        ).catch(() => new Map()),
        checkCompanyIntent(websiteUrl, {
          companyName: companyName || undefined,
          intentSignals: intentSpec as any,
          abortSignal: ctx.abortSignal,
        }).catch(() => null),
      ]);

      const domainHost = new URL(websiteUrl).hostname.replace(/^www\./, "");
      const siteSignals = probeMap.get(domainHost) || probeMap.values().next().value || null;
      return {
        companyName,
        websiteFound: true,
        websiteUrl,
        siteSignals,
        intentEvidence,
      };
    },
  },

  {
    name: "inspect_linkedin_post_intent",
    category: "enrichment",
    readOnly: true,
    description:
      "Search a prospect's recent public LinkedIn posts and classify hiring, tooling-evaluation, pain, or growth buying signals.",
    inputSchema: {
      type: "object",
      properties: {
        full_name: { type: "string" },
        company: { type: "string" },
        linkedin_url: { type: "string" },
        offer_context: { type: "string", description: "Brief/offer context for classifying post relevance." },
        classify_with_llm: { type: "boolean", description: "Run structured LLM intent classification when snippets exist (default true if LLM configured)." },
      },
    },
    handler: async (args, ctx) => {
      const leadObj = {
        fullName: String(args.full_name || "").trim(),
        currentCompany: String(args.company || "").trim(),
        contactDetails: { linkedinUrl: String(args.linkedin_url || "").trim() },
      };
      const query = buildLinkedInPostSearchQuery(leadObj);
      if (!query) throw new Error("Provide linkedin_url or full_name.");

      let rawResults: any[] = [];
      if (hasTavilyKey()) {
        ctx.tavilyCalls += 1;
        const started = Date.now();
        const t = await tavilySearch(query, { maxResults: 8, signal: ctx.abortSignal }).catch(() => ({ items: [], sources: [] }));
        ctx.tavilyLatencyMs += Date.now() - started;
        rawResults = extractTavilyItems(t);
      }
      if (rawResults.length === 0 && isBrightDataConfigured()) {
        ctx.brightDataCalls += 1;
        const started = Date.now();
        rawResults = await brightDataSearch(query, { signal: ctx.abortSignal }).catch(() => []);
        ctx.brightDataLatencyMs += Date.now() - started;
      }

      const extracted = extractPostSnippets(rawResults);
      let classification: any = null;
      const shouldClassify = args.classify_with_llm !== false && hasOpenAIKey() && extracted.postContext.length >= 50;
      if (shouldClassify) {
        classification = await classifyLinkedInPostIntent(
          extracted.postContext,
          String(args.offer_context || ctx.promptQuery || ""),
          leadObj,
          undefined,
          undefined,
          { sessionId: ctx.sessionId, signal: ctx.abortSignal },
        ).catch(() => null);
      }

      return {
        query,
        postCount: extracted.snippets.length,
        firstPostUrl: extracted.firstUrl,
        snippets: extracted.snippets,
        classification,
      };
    },
  },

  {
    name: "brightdata_browser",
    category: "enrichment",
    description:
      "Control Bright Data Cloud Scraping Browser for interactive JS-rendered pages. Supports action: navigate | snapshot | get_text | get_html | click | type | fill_form | scroll | wait_for | screenshot | network_requests | go_back | go_forward.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "navigate",
            "snapshot",
            "get_text",
            "get_html",
            "click",
            "type",
            "fill_form",
            "scroll",
            "wait_for",
            "screenshot",
            "network_requests",
            "go_back",
            "go_forward",
          ],
        },
        url: { type: "string", description: "For action='navigate'." },
        ref: { type: "string", description: "Element ref from snapshot for click/type/wait_for." },
        element: { type: "string", description: "Element description for click/type/wait_for." },
        text: { type: "string", description: "Text to type or wait for." },
        submit: { type: "boolean", description: "Submit after typing." },
        fields: { type: "array", items: { type: "object" }, description: "For fill_form: [{ ref, element, type, value }]." },
        direction: { type: "string", enum: ["up", "down"], description: "For scroll." },
        selector: { type: "string", description: "CSS selector for wait_for / scroll_to_ref." },
        timeout_ms: { type: "number", description: "Wait timeout in ms." },
      },
      required: ["action"],
    },
    handler: async (args, ctx) => {
      if (!isBrightDataConfigured()) {
        return { available: false, reason: "Bright Data API token is not configured." };
      }
      const action = String(args.action || "");
      const started = Date.now();
      ctx.brightDataCalls += 1;
      try {
        switch (action) {
          case "navigate": {
            const safeUrl = assertSafeExternalUrl(String(args.url || ""));
            return { result: await brightDataBrowserNavigate(safeUrl, args.country ? String(args.country) : undefined) };
          }
          case "snapshot":
            return { snapshot: truncateText(await brightDataBrowserSnapshot(), 10000) };
          case "get_text":
            return { text: truncateText(await brightDataBrowserGetText(), 10000) };
          case "get_html":
            return { html: truncateText(await brightDataBrowserGetHtml(), 10000) };
          case "click":
            return {
              result: await brightDataBrowserClick(
                String(args.ref || ""),
                String(args.element || args.ref || "element"),
              ),
            };
          case "type":
            return {
              result: await brightDataBrowserType(
                String(args.ref || ""),
                String(args.element || args.ref || "input"),
                String(args.text || ""),
                args.submit !== undefined ? Boolean(args.submit) : undefined,
              ),
            };
          case "fill_form":
            return {
              result: await brightDataBrowserFillForm(
                Array.isArray(args.fields) ? (args.fields as any) : [],
              ),
            };
          case "scroll":
            if (args.selector && !args.direction) {
              return {
                result: await brightDataBrowserScrollToRef(
                  String(args.selector),
                  String(args.element || args.selector || "element"),
                ),
              };
            }
            return {
              result: await brightDataBrowserScroll(),
            };
          case "wait_for":
            return {
              result: await brightDataBrowserWaitForRef(
                String(args.ref || args.selector || ""),
                String(args.element || args.ref || args.selector || "element"),
                args.timeout_ms ? Math.ceil(Number(args.timeout_ms) / 1000) : undefined,
              ),
            };
          case "screenshot":
            return { result: await brightDataBrowserScreenshot() };
          case "network_requests":
            return { requests: await brightDataBrowserNetworkRequests() };
          case "go_back":
            return { result: await brightDataBrowserGoBack() };
          case "go_forward":
            return { result: await brightDataBrowserGoForward() };
          default:
            throw new Error(`Unknown browser action: ${action}`);
        }
      } finally {
        ctx.brightDataLatencyMs += Date.now() - started;
      }
    },
  },

  // =========================================================================
  // 3. CRM DATABASE, DEDUPLICATION & CURATION
  // =========================================================================
  {
    name: "crm_check_duplicates",
    category: "crm",
    readOnly: true,
    description:
      "Check a batch of candidate prospects against Apex CRM's SQLite identity index in 0ms (LinkedIn handles, emails, name+company) and optionally inspect saturated metros or known company domains.",
    inputSchema: {
      type: "object",
      properties: {
        candidates: {
          type: "array",
          description: "Candidates to check before spending enrichment credits.",
          items: {
            type: "object",
            properties: {
              linkedinUrl: { type: "string" },
              email: { type: "string" },
              fullName: { type: "string" },
              company: { type: "string" },
            },
          },
        },
        include_saturation: { type: "boolean", description: "Include saturated metro hubs and known CRM company domains." },
      },
      required: ["candidates"],
    },
    handler: async (args, ctx) => {
      const existing = readExistingIdentityKeys();
      ctx.existingIdentityKeys = existing;
      const candidates = Array.isArray(args.candidates) ? args.candidates : [];
      const results = candidates.map((c: any, idx: number) => {
        const keys: string[] = [];
        const li = canonicalLinkedInIdentity(c?.linkedinUrl || c?.url);
        if (li) keys.push(li);
        if (c?.email && String(c.email).includes("@")) {
          keys.push(`email:${normalizeDedupeValue(String(c.email))}`);
        }
        if (c?.fullName && c?.company) {
          keys.push(
            `name_company:${normalizeDedupeValue(String(c.fullName))}::${normalizeCompanyName(String(c.company))}`,
          );
        }
        const matchedKey = keys.find((k) => existing.has(k));
        return {
          index: idx,
          duplicate: Boolean(matchedKey),
          matchedKey: matchedKey || null,
          checkedKeys: keys,
        };
      });

      const dupCount = results.filter((r) => r.duplicate).length;
      const out: Record<string, any> = {
        totalIdentityKeysInCrm: existing.size,
        checked: results.length,
        duplicatesFound: dupCount,
        netNewCount: results.length - dupCount,
        results,
      };
      if (args.include_saturation) {
        out.knownCompanyDomains = Array.from(readStoredCompanyDomains()).slice(0, 60);
        out.saturatedMetros = Object.entries(readStoredMetroSaturation())
          .filter(([, count]) => count >= 15)
          .slice(0, 25);
      }
      return out;
    },
  },

  {
    name: "crm_search_leads",
    category: "crm",
    readOnly: true,
    description:
      "Search existing leads in Apex CRM SQLite by FTS query, stage, reviewStatus, nextAction, or exact leadId, and inspect live CRM stage stats.",
    inputSchema: {
      type: "object",
      properties: {
        lead_id: { type: "string", description: "Exact lead ID to fetch full payload." },
        search: { type: "string", description: "Full-text search query (FTS5)." },
        stage: { type: "string" },
        review_status: { type: "string", enum: ["UNREVIEWED", "KEEP", "MAYBE", "REJECT"] },
        next_action: { type: "string" },
        limit: { type: "number", description: "Max leads to return (default 20, max 100)." },
        offset: { type: "number" },
        summary_only: { type: "boolean", description: "Return compact summaries (default true)." },
      },
    },
    handler: async (args) => {
      if (typeof args.lead_id === "string" && args.lead_id.trim()) {
        const lead = readStoredLeadById(args.lead_id.trim());
        return { found: Boolean(lead), lead };
      }
      const limit = Math.min(Math.max(Number(args.limit || 20), 1), 100);
      const offset = args.offset !== undefined ? Math.max(0, Number(args.offset)) : undefined;
      const res = readLeadsSummary({
        search: typeof args.search === "string" && args.search.trim() ? args.search.trim() : undefined,
        stage: typeof args.stage === "string" && args.stage.trim() ? args.stage.trim() : undefined,
        reviewStatus:
          typeof args.review_status === "string" && args.review_status.trim()
            ? args.review_status.trim()
            : undefined,
        nextAction:
          typeof args.next_action === "string" && args.next_action.trim()
            ? args.next_action.trim()
            : undefined,
        limit,
        offset,
        summaryOnly: args.summary_only !== false,
      });
      return {
        stats: readLeadsStats(),
        stageSummary: readLeadsStageSummary(),
        totalMatching: res.total,
        returned: res.leads.length,
        leads: res.leads,
      };
    },
  },

  {
    name: "crm_read_past_decisions",
    category: "crm",
    readOnly: true,
    description:
      "Read recent human KEEP/REJECT review decisions and notes from the CRM so prospect curation reflects real user preferences.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max past decisions to read (default 15, max 50)." },
      },
    },
    handler: async (args) => {
      const limit = Math.min(Math.max(Number(args.limit || 15), 1), 50);
      const decisions = readPastUserDecisions({ limit });
      return { count: decisions.length, decisions };
    },
  },

  {
    name: "crm_save_leads",
    category: "crm",
    description:
      "Persist one or more curated, evidence-grounded prospects to Apex CRM SQLite with deduplication, ADR-0015 grounded qualification quotes, FTS5 indexing, and activity auditing.",
    inputSchema: {
      type: "object",
      properties: {
        leads: {
          type: "array",
          description: "Curated prospect records to save.",
          items: {
            type: "object",
            properties: {
              fullName: { type: "string" },
              title: { type: "string" },
              company: { type: "string" },
              location: { type: "string" },
              linkedinUrl: { type: "string" },
              website: { type: "string" },
              email: { type: "string" },
              headline: { type: "string" },
              summary: { type: "string" },
              techStack: { type: "array", items: { type: "string" } },
              buyingSignals: { type: "array", items: { type: "string" } },
              score: { type: "number", description: "Quality score 1-10 (e.g. 9.4)." },
              reasoning: { type: "string", description: "Why this prospect fits the brief." },
              enrichedViaBrightData: { type: "boolean" },
              experiences: { type: "array", items: { type: "object" } },
              evidenceQuotes: {
                type: "array",
                description: "Verbatim quotes observed from tool outputs supporting qualification (required for ADR-0015 TIER 1 priority).",
                items: {
                  type: "object",
                  properties: {
                    requirement: { type: "string" },
                    quote: { type: "string" },
                    sourceUrl: { type: "string" },
                  },
                  required: ["quote"],
                },
              },
            },
            required: ["fullName", "title", "company", "linkedinUrl"],
          },
        },
        stage: { type: "string", enum: ["SCRAPED", "ENRICHED"] },
      },
      required: ["leads"],
    },
    handler: async (args, ctx) => {
      const inputLeads = Array.isArray(args.leads) ? args.leads : [];
      if (inputLeads.length === 0) throw new Error("leads array is required.");
      const targetStage = args.stage === "ENRICHED" ? "ENRICHED" : ctx.stage;
      const nowIso = new Date().toISOString();

      const preparedItems: AgentHarnessSavedLeadSummary[] = [];
      const rowsToInsert: Record<string, any>[] = [];

      for (const raw of inputLeads) {
        const cleanName = stripUiArtifactsFromName(String(raw?.fullName || "").trim());
        const title = String(raw?.title || "").trim();
        const company = String(raw?.company || "").trim();
        const rawUrl = String(raw?.linkedinUrl || raw?.url || "").trim();
        const normLi = normalizeLinkedInUrl(rawUrl);
        const canonicalUrl = normLi ? `https://www.${normLi}/` : rawUrl;
        const slug = extractLinkedInUsername(canonicalUrl) || crypto.randomUUID().slice(0, 12);
        const cleanSlug = slug.replace(/[^a-zA-Z0-9_-]/g, "_");
        if (!cleanName || !canonicalUrl) continue;

        const id = `lead_agent_${cleanSlug}`;
        const rawQuotes = Array.isArray(raw?.evidenceQuotes) ? raw.evidenceQuotes : [];
        const validQuotes = rawQuotes
          .map((eq: any) => ({
            requirement: String(eq?.requirement || "Brief alignment").trim(),
            quote: String(eq?.quote || "").trim(),
            sourceUrl: String(eq?.sourceUrl || canonicalUrl).trim(),
          }))
          .filter((eq: any) => eq.quote.length > 0);

        const hasGrounded = validQuotes.length > 0;
        const primaryQuote = validQuotes[0]?.quote || "";
        const scoreNum = Math.min(10, Math.max(1, Number(raw?.score || (hasGrounded ? 9.2 : 7.5))));
        const location = String(raw?.location || "Global").trim();
        const techStack = Array.isArray(raw?.techStack)
          ? raw.techStack.map((t: any) => String(t || "").trim()).filter(Boolean)
          : [];
        const buyingSignals = Array.isArray(raw?.buyingSignals)
          ? raw.buyingSignals.map((t: any) => String(t || "").trim()).filter(Boolean)
          : [];
        const summary = String(raw?.summary || "").trim();
        const reasoning = String(raw?.reasoning || "").trim();
        const headline = String(raw?.headline || `${title} at ${company}`).trim();
        const website = String(raw?.website || "").trim();
        const email = String(raw?.email || "").trim();

        const qualification = hasGrounded
          ? {
              verdict: "qualified",
              sourceVerdict: "agent_harness",
              reason:
                reasoning ||
                `Agent Harness verified decision maker (${title}) at ${company} (${location}).`,
              requirements: validQuotes.map((q: any, qIdx: number) => ({
                id: `harness_req_${qIdx + 1}`,
                status: "pass",
                requirement: q.requirement,
                quote: q.quote,
                sourceUrl: q.sourceUrl,
              })),
            }
          : undefined;

        preparedItems.push({
          id,
          name: cleanName,
          title,
          company,
          location,
          url: canonicalUrl,
          slug: cleanSlug,
          headline,
          summary,
          hiringQuote: primaryQuote,
          techStack,
          score: scoreNum,
          website: website || undefined,
          experiences: Array.isArray(raw?.experiences) ? raw.experiences : undefined,
          enrichedViaBrightData: Boolean(raw?.enrichedViaBrightData),
        });

        rowsToInsert.push({
          id,
          revision: 1,
          profile: {
            id,
            fullName: cleanName,
            headline,
            currentCompany: company,
            currentTitle: title,
            seniorityLevel: /founder|ceo|owner|president|managing|partner/i.test(title)
              ? "Founder-Owner"
              : "Leadership",
            location,
            summary: hasGrounded && summary ? `${summary} Evidence: ${primaryQuote}` : summary || primaryQuote,
            contactDetails: {
              linkedinUrl: canonicalUrl,
              ...(website ? { website } : {}),
              ...(email ? { email } : {}),
            },
            companyWebsite: website || "",
            experiences: Array.isArray(raw?.experiences) ? raw.experiences : [],
            techStackHints: techStack,
            painIndicators: hasGrounded ? [primaryQuote] : [],
            hiringSignalUrl: canonicalUrl,
            buyingSignalsDetected:
              buyingSignals.length > 0
                ? buyingSignals
                : ["AGENT_HARNESS_CURATED", ...(techStack.length > 0 ? ["KEYWORD_SIGNAL_VERIFIED"] : [])],
          },
          stage: targetStage,
          notes: `[Agent Brain Qualified] Verified ${title} of ${company} (${location}).${
            primaryQuote ? ` Evidence: "${primaryQuote}"` : ""
          }`,
          createdAt: nowIso,
          lastActive: nowIso,
          lastEnrichedAt: nowIso,
          tags: ["AGENT_BRAIN", "AGENT_HARNESS"],
          reviewStatus: ctx.reviewStatus,
          nextAction: ctx.nextAction,
          provenance: "agent_brain",
          ...(qualification ? { qualification } : {}),
          icpScoreReasoning:
            reasoning ||
            `Verified decision maker (${title}) at ${company} (${location}) matching brief.`,
          fitScore: Math.min(10, Math.max(5, scoreNum)),
          intentScore: Math.min(10, Math.max(5, scoreNum)),
          timingScore: 9.0,
          compositeScore: Math.round(scoreNum * 10),
          predictiveScore: Math.round(scoreNum * 10),
          qualificationScore: Math.round(scoreNum * 10),
          tier: hasGrounded ? "TIER 1: PRIORITY" : "TIER 3: WATCH",
          sourceProvider: raw?.enrichedViaBrightData ? "brightdata" : "tavily",
          discoveryLane: "person",
          paretoSkyline: true,
          finalSelectionScore: scoreNum,
        });
      }

      if (rowsToInsert.length === 0) {
        return { savedCount: 0, duplicatesSkipped: 0, conflicts: 0, savedIds: [], totalSavedInSession: ctx.persistedIds.length };
      }

      const writeResults: LeadWriteResult[] = upsertLeadsWithIdentity(rowsToInsert, {
        isEngineWrite: true,
        perItemConflict: true,
      });

      const savedIds: string[] = [];
      let duplicates = 0;
      let conflicts = 0;
      const companiesToRecord: Array<{ companyName: string; strongestSignal?: string; sourceUrls?: string[] }> = [];

      for (let i = 0; i < writeResults.length; i++) {
        const res = writeResults[i];
        if (res.disposition === "duplicate") {
          duplicates++;
          ctx.duplicatesSkippedCount++;
          continue;
        }
        if (res.disposition === "conflict") {
          conflicts++;
          continue;
        }
        const resolvedId = String(res.lead?.id || res.incomingLeadId || "");
        if (!resolvedId) continue;
        savedIds.push(resolvedId);
        if (!ctx.persistedIds.includes(resolvedId)) {
          ctx.persistedIds.push(resolvedId);
        }
        const itemSummary = preparedItems[i];
        if (itemSummary) {
          ctx.persistedLeads.push(itemSummary);
          const liKey = canonicalLinkedInIdentity(itemSummary.url);
          if (liKey) ctx.existingIdentityKeys.add(liKey);
          if (itemSummary.company) {
            companiesToRecord.push({
              companyName: itemSummary.company,
              strongestSignal: itemSummary.hiringQuote || itemSummary.headline,
              sourceUrls: [itemSummary.url],
            });
          }
        }
        insertLeadActivity({
          leadId: resolvedId,
          type: targetStage === "SCRAPED" ? "import" : "enrichment",
          toValue: targetStage,
          actor: "agent_brain",
          createdAt: nowIso,
        });
      }

      if (companiesToRecord.length > 0) {
        upsertDiscoveredCompanies(companiesToRecord);
      }

      emitHarnessLog(
        ctx,
        "persisted",
        `Saved ${savedIds.length} lead(s) (duplicates skipped: ${duplicates}, total session saved: ${ctx.persistedIds.length}/${ctx.requestedLimit}).`,
      );

      return {
        savedCount: savedIds.length,
        duplicatesSkipped: duplicates,
        conflicts,
        savedIds,
        totalSavedInSession: ctx.persistedIds.length,
        targetLimit: ctx.requestedLimit,
      };
    },
  },

  {
    name: "crm_manage_lead",
    category: "crm",
    description:
      "Update/patch an existing lead, merge a duplicate lead into a winner lead, or delete a low-quality lead.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["patch", "merge", "delete"] },
        lead_id: { type: "string", description: "Target lead ID (or winner lead ID for merge)." },
        duplicate_id: { type: "string", description: "For merge: duplicate lead ID to absorb and remove." },
        updates: {
          type: "object",
          description: "For patch: partial top-level/profile fields to update (stage, reviewStatus, nextAction, notes, tags, profile fields).",
        },
      },
      required: ["action", "lead_id"],
    },
    handler: async (args) => {
      const action = String(args.action || "");
      const leadId = String(args.lead_id || "").trim();
      if (!leadId) throw new Error("lead_id is required.");

      if (action === "delete") {
        deleteLead(leadId);
        return { deleted: true, leadId };
      }

      if (action === "patch") {
        const existing = readStoredLeadById(leadId);
        if (!existing) throw new Error(`Lead not found: ${leadId}`);
        const updates = (args.updates && typeof args.updates === "object" ? args.updates : {}) as Record<string, any>;
        const merged = {
          ...existing,
          ...updates,
          id: leadId,
          profile: {
            ...(existing.profile || {}),
            ...(updates.profile && typeof updates.profile === "object" ? updates.profile : {}),
          },
        };
        const res = upsertLeadWithIdentity(merged, { requireExisting: true, forceOverwrite: true });
        return { disposition: res.disposition, lead: res.lead };
      }

      if (action === "merge") {
        const dupId = String(args.duplicate_id || "").trim();
        if (!dupId || dupId === leadId) throw new Error("Valid duplicate_id distinct from lead_id is required.");
        const db = getLeadsDb();
        db.exec("BEGIN IMMEDIATE");
        try {
          const winner = readStoredLeadById(leadId);
          const duplicate = readStoredLeadById(dupId);
          if (!winner) throw new Error(`Winner lead not found: ${leadId}`);
          if (!duplicate) throw new Error(`Duplicate lead not found: ${dupId}`);

          const merged = {
            ...winner,
            tags: Array.from(new Set([...(winner.tags || []), ...(duplicate.tags || [])])),
            profile: {
              ...(duplicate.profile || {}),
              ...(winner.profile || {}),
              contactDetails: {
                ...(duplicate.profile?.contactDetails || {}),
                ...(winner.profile?.contactDetails || {}),
              },
            },
          };
          transferLeadIdentities(db, dupId, leadId);
          deleteLead(dupId);
          const res = upsertLeadWithIdentity(merged, { requireExisting: true, forceOverwrite: true });
          db.exec("COMMIT");
          return { merged: true, winnerId: leadId, removedId: dupId, lead: res.lead };
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {}
          throw err;
        }
      }

      throw new Error(`Unknown crm_manage_lead action: ${action}`);
    },
  },

  {
    name: "crm_outreach",
    category: "crm",
    description:
      "List outreach drafts, save an outreach draft, or generate a personalized outreach message for a CRM lead using Apex CRM's outbound prompt builder.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "save", "generate"] },
        lead_id: { type: "string", description: "Target CRM lead ID." },
        tone: { type: "string", description: "Message tone (e.g. 'direct', 'consultative', 'casual')." },
        pitch_type: { type: "string" },
        value_proposition: { type: "string" },
        sender_name: { type: "string" },
        sender_company: { type: "string" },
        sequence_step: { type: "string" },
        medium: { type: "string", description: "Channel e.g. 'email' or 'linkedin'." },
        custom_instruction: { type: "string" },
        body: { type: "string", description: "For action='save': message body." },
        draft_id: { type: "string", description: "For action='save': optional draft ID." },
        limit: { type: "number" },
      },
      required: ["action"],
    },
    handler: async (args) => {
      const action = String(args.action || "");
      if (action === "list") {
        const limit = Math.min(Math.max(Number(args.limit || 25), 1), 100);
        const drafts = args.lead_id
          ? readOutreachDraftsByLeadId(String(args.lead_id))
          : readOutreachDrafts(limit);
        return { count: drafts.length, drafts };
      }

      if (action === "save") {
        const leadId = String(args.lead_id || "").trim();
        const body = String(args.body || "").trim();
        if (!leadId || !body) throw new Error("lead_id and body are required for action='save'.");
        const lead = readStoredLeadById(leadId);
        const nowIso = new Date().toISOString();
        const draft = upsertOutreachDraft({
          id: String(args.draft_id || `draft_${crypto.randomUUID().slice(0, 12)}`),
          leadId,
          leadName: lead?.profile?.fullName || leadId,
          companyName: lead?.profile?.currentCompany || undefined,
          tone: String(args.tone || "neutral"),
          medium: String(args.medium || "email"),
          sequenceStep: String(args.sequence_step || "Step 1"),
          wordCount: body.split(/\s+/).filter(Boolean).length,
          body,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        return { draft };
      }

      if (action === "generate") {
        if (!hasOpenAIKey()) {
          throw new Error("No LLM provider key configured for outbound generation.");
        }
        const leadId = String(args.lead_id || "").trim();
        if (!leadId) throw new Error("lead_id is required for action='generate'.");
        const lead = readStoredLeadById(leadId);
        if (!lead?.profile?.fullName) throw new Error(`Lead not found or missing profile: ${leadId}`);

        const priorDrafts = readOutreachDraftsByLeadId(leadId);
        const priorDraftSummary =
          priorDrafts.length > 0
            ? priorDrafts
                .map((d: any) => `[${d.sequenceStep || "Earlier Touch"}]: "${String(d.body || "").slice(0, 300)}"`)
                .join("\n\n")
            : "No prior sequence touchpoints recorded.";

        const prompt = buildOutboundPrompt({
          leadId,
          profile: lead.profile,
          tone: args.tone ? String(args.tone) : undefined,
          pitchType: args.pitch_type ? String(args.pitch_type) : undefined,
          valueProposition: args.value_proposition ? String(args.value_proposition) : undefined,
          senderName: args.sender_name ? String(args.sender_name) : undefined,
          senderCompany: args.sender_company ? String(args.sender_company) : undefined,
          sequenceStep: args.sequence_step ? String(args.sequence_step) : undefined,
          customInstruction: args.custom_instruction ? String(args.custom_instruction) : undefined,
          companyAccount: lead.companyAccount,
          buyingSignalsDetected: lead.buyingSignalsDetected,
          evidence: lead.evidence,
          qualification: lead.qualification,
          postIntentEvidence: lead.postIntentEvidence,
          notes: lead.notes,
          priorDraftSummary,
        });
        const { text } = await openAIText(prompt, APEX_SYSTEM_PROMPT, {
          metadata: { isInteractive: true, priority: "high" },
        });
        return { leadId, text };
      }

      throw new Error(`Unknown crm_outreach action: ${action}`);
    },
  },

  // =========================================================================
  // 4. HARNESS SESSION LIFECYCLE & HELPERS
  // =========================================================================
  {
    name: "get_provider_capabilities",
    category: "helpers",
    readOnly: true,
    description:
      "Inspect which search, enrichment, scraping browser, and LLM capabilities/quotas are active in Apex CRM right now.",
    inputSchema: {
      type: "object",
      properties: {
        include_metrics: { type: "boolean", description: "Also include recent mining engine telemetry metrics." },
      },
    },
    handler: async (args) => {
      const out: Record<string, any> = {
        tavily: {
          configured: hasTavilyKey(),
          keyPool: getTavilyKeyStatus(),
          usage: readProviderUsage("tavily"),
        },
        brightData: {
          configured: isBrightDataConfigured(),
          isPro: isBrightDataPro(),
          capabilities: getBrightDataCapabilities(),
          status: getBrightDataStatus(),
          usage: readProviderUsage("brightdata"),
        },
        llm: {
          configured: hasOpenAIKey(),
          providers: getLLMProviderSummaries(),
        },
      };
      if (args.include_metrics) {
        out.engineMetrics = readEngineMetrics(10);
      }
      return out;
    },
  },

  {
    name: "analyze_prospect_brief",
    category: "helpers",
    readOnly: true,
    description:
      "Optional planning helper that parses a prospecting brief into deterministic roles, geography (zero default-invention / open_global if omitted), complexity tier, and starter query ideas.",
    inputSchema: {
      type: "object",
      properties: {
        brief: { type: "string", description: "Natural language prospecting prompt/brief." },
      },
      required: ["brief"],
    },
    handler: async (args) => {
      const brief = String(args.brief || "").trim();
      if (!brief) throw new Error("brief is required.");
      const complexity = classifyQueryComplexity(brief);
      const geo = resolveGeo(brief);
      const contract = buildDeterministicProspectContract(brief);
      return {
        brief,
        complexity,
        geo,
        decompositionMode: contract.decompositionMode,
        authorityRequired: contract.authorityRequired,
        identitySpec: contract.identitySpec,
        intentSpec: contract.intentSpec,
        exclusions: contract.exclusions,
        starterQueries: contract.initialQueries.slice(0, 12).map((q) => ({
          lane: q.lane,
          family: q.family,
          intent: q.intent,
          expectedSignal: q.expectedSignal,
          query: q.query,
        })),
      };
    },
  },

  {
    name: "verify_role_seniority",
    category: "helpers",
    readOnly: true,
    description:
      "Evaluate whether a title, headline, and career history represent a true decision maker vs individual contributor / student / subordinate role, plus Career Trajectory DCR score.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Target brief or role requirement." },
        full_name: { type: "string" },
        current_title: { type: "string" },
        current_company: { type: "string" },
        headline: { type: "string" },
        evidence_text: { type: "string" },
        experiences: { type: "array", items: { type: "object" } },
      },
      required: ["query"],
    },
    handler: async (args) => {
      const classification = classifyTitle(
        [args.current_title || "", args.headline || ""].filter(Boolean).join(" "),
      );
      const verification = verifyDecisionMakerFromEvidence({
        query: String(args.query || ""),
        fullName: args.full_name ? String(args.full_name) : undefined,
        currentTitle: args.current_title ? String(args.current_title) : undefined,
        currentCompany: args.current_company ? String(args.current_company) : undefined,
        headline: args.headline ? String(args.headline) : undefined,
        evidenceText: args.evidence_text ? String(args.evidence_text) : undefined,
        experiences: Array.isArray(args.experiences) ? (args.experiences as any[]) : undefined,
      });
      const trajectory = Array.isArray(args.experiences)
        ? computeCareerTrajectoryDCR(args.experiences as any[])
        : undefined;
      return { classification, verification, trajectory };
    },
  },

  {
    name: "session_start",
    category: "session",
    description:
      "Initialize a durable Apex CRM Agent Harness mining session in SQLite and attach live SSE progress tracking.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Prospecting goal / brief." },
        requested_limit: { type: "number", description: "Target number of qualified leads (1-200, default 25)." },
        stage: { type: "string", enum: ["SCRAPED", "ENRICHED"] },
        session_id: { type: "string", description: "Optional explicit session ID." },
      },
      required: ["prompt"],
    },
    handler: async (args, ctx) => {
      const prompt = String(args.prompt || "").trim();
      if (!prompt) throw new Error("prompt is required.");
      const requestedLimit = Math.min(Math.max(Number(args.requested_limit || ctx.requestedLimit || 25), 1), 200);
      if (args.session_id && String(args.session_id).trim()) {
        ctx.sessionId = String(args.session_id).trim();
      }
      ctx.promptQuery = prompt;
      ctx.requestedLimit = requestedLimit;
      if (args.stage === "ENRICHED" || args.stage === "SCRAPED") {
        ctx.stage = args.stage;
      }
      ctx.startedAt = Date.now();
      ctx.startTimeIso = new Date(ctx.startedAt).toISOString();
      ctx.sessionStarted = true;
      ctx.sessionFinished = false;
      ctx.existingIdentityKeys = readExistingIdentityKeys();

      upsertMiningSession({
        id: ctx.sessionId,
        status: "running",
        prompt,
        requestedLimit,
        startedAt: ctx.startTimeIso,
        completedAt: null,
        errorMessage: null,
        cancellationRequestedAt: null,
        checkpoint: null,
      });

      emitHarnessLog(
        ctx,
        "init",
        `Initialized Agent Harness session ${ctx.sessionId} for target ${requestedLimit} leads (stage: ${ctx.stage}).`,
      );

      return {
        sessionId: ctx.sessionId,
        prompt,
        requestedLimit,
        stage: ctx.stage,
        existingCrmIdentityKeys: ctx.existingIdentityKeys.size,
      };
    },
  },

  {
    name: "session_log",
    category: "session",
    description: "Emit a live status/progress update to the Agent Harness session stream and detailed log.",
    inputSchema: {
      type: "object",
      properties: {
        phase: { type: "string", description: "Short phase label e.g. planning | searching | enriching | curating." },
        message: { type: "string", description: "Human-readable progress message." },
      },
      required: ["message"],
    },
    handler: async (args, ctx) => {
      const phase = String(args.phase || "agent").trim() || "agent";
      const message = String(args.message || "").trim();
      if (!message) throw new Error("message is required.");
      emitHarnessLog(ctx, phase, message);
      return { logged: true, sessionId: ctx.sessionId, phase, message };
    },
  },

  {
    name: "session_status",
    category: "session",
    readOnly: true,
    description:
      "Read current session progress, saved count vs target limit, tool calls, duplicate skips, and cancellation status.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Optional explicit session ID to inspect from SQLite." },
      },
    },
    handler: async (args, ctx) => {
      const targetId = args.session_id ? String(args.session_id).trim() : ctx.sessionId;
      const dbRecord = targetId ? readMiningSessionById(targetId) : null;
      return {
        sessionId: ctx.sessionId,
        sessionStarted: ctx.sessionStarted,
        sessionFinished: ctx.sessionFinished,
        aborted: isHarnessSessionAborted(ctx),
        requestedLimit: ctx.requestedLimit,
        savedCount: ctx.persistedIds.length,
        remainingToTarget: Math.max(0, ctx.requestedLimit - ctx.persistedIds.length),
        rawCandidateUrlsCount: ctx.rawCandidateUrls.size,
        duplicatesSkippedCount: ctx.duplicatesSkippedCount,
        tavilyCalls: ctx.tavilyCalls,
        brightDataCalls: ctx.brightDataCalls,
        toolCallCounts: ctx.toolCallCounts,
        elapsedMs: Date.now() - ctx.startedAt,
        sqliteRecordStatus: dbRecord?.status || null,
      };
    },
  },

  {
    name: "session_checkpoint",
    category: "session",
    description: "Save a durable resumable checkpoint for the active Agent Harness session.",
    inputSchema: {
      type: "object",
      properties: {
        round: { type: "number", description: "Current iteration/wave number." },
        notes: { type: "string", description: "Optional agent working summary for resumption." },
      },
    },
    handler: async (args, ctx) => {
      const round = Math.max(1, Number(args.round || 1));
      saveMiningSessionCheckpoint(ctx.sessionId, {
        round,
        acceptedLeads: ctx.persistedLeads as any[],
        queriesUsed: ctx.searchQueries.slice(-40),
        notes: args.notes ? String(args.notes) : undefined,
        savedAt: new Date().toISOString(),
      } as any);
      return { checkpointSaved: true, sessionId: ctx.sessionId, round, savedLeads: ctx.persistedLeads.length };
    },
  },

  {
    name: "session_finish",
    category: "session",
    description:
      "Finalize the Agent Harness mining session, persist search_logs & provider summary, run SQLite/FTS/identity verification, and return the complete session report.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["success", "partial_success", "cancelled"] },
        summary_note: { type: "string", description: "Final concise summary of strategy, filtering, and quality." },
      },
    },
    handler: async (args, ctx) => {
      const summary = finalizeHarnessSessionRecord(ctx, {
        status: args.status,
        summaryNote: args.summary_note ? String(args.summary_note) : undefined,
      });

      try {
        await closeBrightDataClient({
          onlyIfIdle: true,
          onlyIfUnhealthy: true,
          reason: "agent-harness-complete",
        });
      } catch {
        // ignore idle client cleanup errors
      }

      emitHarnessLog(
        ctx,
        "complete",
        `Finalized session ${ctx.sessionId} (${summary.qualifiedCount}/${summary.requestedLimit} leads, sqlite=${summary.verification.sqliteVerified}).`,
      );
      return summary;
    },
  },
];

const TOOL_MAP = new Map<string, AgentToolSpec>(
  APEX_HARNESS_TOOLS.map((tool) => [tool.name, tool]),
);

export function getAgentHarnessTool(name: string): AgentToolSpec | undefined {
  return TOOL_MAP.get(name);
}

export function toOpenAITools(
  tools: AgentToolSpec[] = APEX_HARNESS_TOOLS,
): AgentToolDefinition[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}

export function toMcpToolDefinitions(tools: AgentToolSpec[] = APEX_HARNESS_TOOLS) {
  return tools.map((t) => ({
    name: t.name,
    description: `[${t.category}] ${t.description}`,
    inputSchema: t.inputSchema,
  }));
}

export function persistHarnessSessionState(ctx: AgentHarnessContext): void {
  if (!ctx.sessionStarted || ctx.sessionFinished) return;
  saveMiningSessionCheckpoint(ctx.sessionId, {
    round: 1,
    sessionId: ctx.sessionId,
    updatedAt: new Date().toISOString(),
    agentHarnessState: {
      promptQuery: ctx.promptQuery,
      requestedLimit: ctx.requestedLimit,
      stage: ctx.stage,
      reviewStatus: ctx.reviewStatus,
      nextAction: ctx.nextAction,
      startedAt: ctx.startedAt,
      startTimeIso: ctx.startTimeIso,
      sessionStarted: ctx.sessionStarted,
      sessionFinished: ctx.sessionFinished,
      searchQueries: ctx.searchQueries.slice(-120),
      rawCandidateUrls: Array.from(ctx.rawCandidateUrls).slice(-2000),
      duplicatesSkippedCount: ctx.duplicatesSkippedCount,
      persistedIds: ctx.persistedIds,
      persistedLeads: ctx.persistedLeads,
      tavilyCalls: ctx.tavilyCalls,
      tavilyErrors: ctx.tavilyErrors,
      tavilyLatencyMs: ctx.tavilyLatencyMs,
      brightDataCalls: ctx.brightDataCalls,
      brightDataSuccesses: ctx.brightDataSuccesses,
      brightDataLatencyMs: ctx.brightDataLatencyMs,
      llmCalls: ctx.llmCalls,
      llmInputTokens: ctx.llmInputTokens,
      llmOutputTokens: ctx.llmOutputTokens,
      llmTotalTokens: ctx.llmTotalTokens,
      toolCallCounts: ctx.toolCallCounts,
      detailedLogs: ctx.detailedLogs.slice(-200),
    },
  } as any);
}

export function loadAgentHarnessContext(
  sessionId: string,
  fallbackOptions: Parameters<typeof createAgentHarnessContext>[0] = {},
): AgentHarnessContext {
  const checkpoint = readMiningSessionCheckpoint(sessionId) as any;
  const saved = checkpoint?.agentHarnessState;
  const base = createAgentHarnessContext({ ...fallbackOptions, sessionId });
  if (!saved || typeof saved !== "object") {
    const dbRow = readMiningSessionById(sessionId);
    if (dbRow && dbRow.status === "running") {
      base.sessionStarted = true;
      base.promptQuery = dbRow.prompt || base.promptQuery;
      base.requestedLimit = dbRow.requestedLimit || base.requestedLimit;
    }
    return base;
  }

  return {
    ...base,
    promptQuery: typeof saved.promptQuery === "string" ? saved.promptQuery : base.promptQuery,
    requestedLimit: Number(saved.requestedLimit) || base.requestedLimit,
    stage: saved.stage === "ENRICHED" ? "ENRICHED" : base.stage,
    reviewStatus: saved.reviewStatus === "KEEP" ? "KEEP" : base.reviewStatus,
    nextAction: saved.nextAction === "CONNECT" ? "CONNECT" : base.nextAction,
    startedAt: Number(saved.startedAt) || base.startedAt,
    startTimeIso: typeof saved.startTimeIso === "string" ? saved.startTimeIso : base.startTimeIso,
    sessionStarted: Boolean(saved.sessionStarted),
    sessionFinished: Boolean(saved.sessionFinished),
    searchQueries: Array.isArray(saved.searchQueries) ? saved.searchQueries : [],
    rawCandidateUrls: new Set<string>(
      Array.isArray(saved.rawCandidateUrls) ? saved.rawCandidateUrls : [],
    ),
    duplicatesSkippedCount: Number(saved.duplicatesSkippedCount) || 0,
    persistedIds: Array.isArray(saved.persistedIds) ? saved.persistedIds : [],
    persistedLeads: Array.isArray(saved.persistedLeads) ? saved.persistedLeads : [],
    tavilyCalls: Number(saved.tavilyCalls) || 0,
    tavilyErrors: Number(saved.tavilyErrors) || 0,
    tavilyLatencyMs: Number(saved.tavilyLatencyMs) || 0,
    brightDataCalls: Number(saved.brightDataCalls) || 0,
    brightDataSuccesses: Number(saved.brightDataSuccesses) || 0,
    brightDataLatencyMs: Number(saved.brightDataLatencyMs) || 0,
    llmCalls: Number(saved.llmCalls) || 0,
    llmInputTokens: Number(saved.llmInputTokens) || 0,
    llmOutputTokens: Number(saved.llmOutputTokens) || 0,
    llmTotalTokens: Number(saved.llmTotalTokens) || 0,
    toolCallCounts:
      saved.toolCallCounts && typeof saved.toolCallCounts === "object"
        ? saved.toolCallCounts
        : {},
    detailedLogs: Array.isArray(saved.detailedLogs) ? saved.detailedLogs : [],
  };
}

export async function executeAgentTool(
  name: string,
  args: Record<string, any> | undefined,
  ctx: AgentHarnessContext,
): Promise<{ ok: boolean; tool: string; result?: any; error?: string }> {
  if (isHarnessSessionAborted(ctx)) {
    const err = new Error("Agent Harness session was aborted/cancelled.");
    err.name = "AbortError";
    throw err;
  }

  const spec = TOOL_MAP.get(name);
  if (!spec) {
    return {
      ok: false,
      tool: name,
      error: `Unknown Apex CRM tool "${name}". Available tools: ${APEX_HARNESS_TOOLS.map((t) => t.name).join(", ")}`,
    };
  }

  ctx.toolCallCounts[name] = (ctx.toolCallCounts[name] || 0) + 1;
  try {
    const result = await spec.handler(args || {}, ctx);
    if (ctx.sessionStarted && !ctx.sessionFinished && name !== "session_checkpoint") {
      persistHarnessSessionState(ctx);
    }
    return { ok: true, tool: name, result };
  } catch (error: any) {
    if (error?.name === "AbortError") throw error;
    if (ctx.sessionStarted && !ctx.sessionFinished) {
      persistHarnessSessionState(ctx);
    }
    return {
      ok: false,
      tool: name,
      error: error?.message || String(error),
    };
  }
}
