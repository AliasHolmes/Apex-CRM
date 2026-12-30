import type { ProspectContract } from "./prospectContract.js";
import type { MiningTelemetryRecorder, MiningTraceEvent } from "./telemetry.js";
import type { QueryRunStats } from "./strategist.js";
import type { RejectionReason } from "./rejections.js";
import type { LLMSessionCircuitBreaker } from "../services/llm.js";
import type { SessionRequestContext } from "./sessionHelpers.js";
import type { ScoutFreeTierBudget } from "./freeTier.js";
import type { CollectionCapacity } from "./collectionCapacity.js";
import type {
  BrightDataSearchOptions,
  BrightDataSearchResult,
} from "../services/brightdata.js";
import type { FinalistCandidate } from "./finalistJudge.js";
import type { EngineLead } from "./leadDomain.js";
import { canonicalLinkedInIdentity } from "../services/linkedinEvidence.js";

export type StageName =
  | "plan"
  | "retrieve"
  | "fuse"
  | "extract"
  | "verify"
  | "enrich"
  | "judge"
  | "select"
  | "persist";

export type SessionConfig = {
  sessionId: string;
  promptQuery: string;
  targetLimit: number;
  minScore: number;
  ttlDays: number;
  startedAt: number;
  contract: ProspectContract;
  capacity: CollectionCapacity;
  maxRounds: number;
  creditReservationEnabled: boolean;
  companyIntentEnabled: boolean;
  companyIntentMaxPerSearch: number;
  companyIntentMinScore: number;
  linkedinPostIntentEnabled: boolean;
  profileEnrichmentStage: string;
  profileConcurrency: number;
  profileMaxPerSearch: number;
  extractionConcurrency: number;
  judgeConcurrency: number;
};

export type PipelinePorts = {
  brightDataSearch: (
    query: string,
    options?: BrightDataSearchOptions,
    phaseLabel?: string,
  ) => Promise<BrightDataSearchResult[]>;
  brightDataSearchBatch?: (
    queries: string[],
    options?: BrightDataSearchOptions,
    phaseLabel?: string,
  ) => Promise<Map<string, BrightDataSearchResult[]>>;
  brightDataSearchDataset?: (
    datasetId: string,
    filter: any,
    size?: number,
    sort?: "default" | "random" | Array<Record<string, "asc" | "desc">>,
    searchAfter?: any[],
    timeoutMs?: number,
  ) => Promise<any>;
  tavilySearch: (
    query: string,
    options?: Record<string, any>,
  ) => Promise<{
    text: string;
    sources: { title: string; uri: string }[];
    items: any[];
  }>;
  scrapeMarkdown: (url: string, format?: "markdown" | "html" | "ld_json" | "text") => Promise<string | null>;
  scrapeBatchMarkdown: (
    urls: string[],
    format?: "markdown" | "html" | "ld_json" | "text",
  ) => Promise<any>;
};

import type { SignalStore, SignalStoreData } from "./signalStore.js";

export type ParkedRecheckRecord = {
  recheckAttempts: number;
  reInjections: number;
};

export type ParkedCandidate = {
  candidateKey: string;
  companyKey: string;
  parkedRound: number;
  cause: string;
  recheckAttempts?: number;
  candidate: FinalistCandidate;
};

export type PipelineSessionState = {
  round: number;
  stopReason?: string;
  seenCandidateKeys: Set<string>;
  existingKeys: Set<string>;
  queryRuns: QueryRunStats[];
  acceptedLeads: EngineLead[];
  qualifiedLeads: EngineLead[];
  finalLeads: EngineLead[];
  rejectionCounts: Record<RejectionReason | string, number>;
  brightDataStats: Record<string, any>;
  existingCrmLeadsSkipped?: number;
  freeTierBudget: ScoutFreeTierBudget;
  llmCircuitBreaker: LLMSessionCircuitBreaker;
  abortController: AbortController;
  telemetry: MiningTelemetryRecorder;
  debugLogs: Array<Record<string, any>>;
  seededCompanyNames?: string[];
  attemptedSeededCompanies?: Set<string>;
  urlRetryQueue?: Set<string>;
  previousRoundSummary?: any;
  roundHistory?: any[];
  signalStore?: SignalStore;
  recoveryAttempts?: number;
  datasetSearchAfter?: any[];
  datasetSearchAfterByFilter?: Record<string, any[]>;
  datasetLaneZeroStreak?: number;
  parkedCandidates?: ParkedCandidate[];
  reInjectedCandidates?: FinalistCandidate[];
  parkedRecheckHistory?: Record<string, ParkedRecheckRecord>;
};

export type SessionContext = {
  config: SessionConfig;
  state: PipelineSessionState;
  ports: PipelinePorts;
  logEvent: (msg: string) => void;
  recordTrace: (
    event: Omit<MiningTraceEvent, "id" | "timestamp"> & { timestamp?: string },
  ) => MiningTraceEvent;
};

export type MiningSessionCheckpoint = {
  sessionId: string;
  round: number;
  stage: string;
  promptQuery: string;
  targetLimit: number;
  contract: ProspectContract;
  searchSpec?: any;
  queryRuns: QueryRunStats[];
  acceptedLeads: EngineLead[];
  qualifiedLeads: EngineLead[];
  disqualifiedCandidates?: EngineLead[];
  finalLeads: EngineLead[];
  rejectionCounts: Record<string, number>;
  failureCounts?: Record<string, number>;
  brightDataStats: Record<string, any>;
  existingCrmLeadsSkipped?: number;
  previousRoundSummary?: any;
  roundHistory?: any[];
  evidenceByUrl?: Record<string, any>;
  leadQueryRunMap?: Record<string, any>;
  /** Runs added since the previous checkpoint (delta serialization). */
  queryRunsDelta?: QueryRunStats[];
  /** Last N debug-log entries, persisted so crash context survives resume. */
  debugLogsTail?: Array<Record<string, any>>;
  signalStoreState?: SignalStoreData;
  recoveryAttempts?: number;
  datasetSearchAfter?: any[];
  /** Capped seen-key snapshot so resumed rounds skip already-rejected profiles. */
  seenCandidateKeys?: string[];
  /** Request-scoped inputs (saved search, exclusions, mode) replayed when the session resumes. */
  requestContext?: SessionRequestContext;
  parkedCandidates?: ParkedCandidate[];
  parkedRecheckHistory?: Record<string, ParkedRecheckRecord>;
  updatedAt: string;
};

export class LeadQueryRunTracker {
  private map = new Map<string, QueryRunStats>();

  /**
   * Canonical identity key matching the fuseStage candidateKey convention
   * ("linkedin:<username>"). Identity-based keys survive checkpoint/restore:
   * a lead object reconstructed from a checkpoint resolves to the same map
   * entry as the original in-memory object did.
   */
  private getKey(lead: any): string {
    if (!lead) return "";
    const url =
      lead.contactDetails?.linkedinUrl ||
      lead.profile?.contactDetails?.linkedinUrl ||
      lead.sourceUrl ||
      "";
    const linkedinKey = canonicalLinkedInIdentity(url);
    if (linkedinKey) return linkedinKey;
    if (lead.id) return `id:${lead.id}`;
    if (lead.candidateId) return `id:${lead.candidateId}`;
    if (lead.stableId) return `id:${lead.stableId}`;
    const name = (lead.fullName || lead.profile?.fullName || "")
      .trim()
      .toLowerCase();
    const company = (
      lead.currentCompany ||
      lead.company ||
      lead.profile?.currentCompany ||
      ""
    )
      .trim()
      .toLowerCase();
    if (name && company) return `text:${name}@${company}`;
    if (name) return `text:${name}`;
    return "";
  }

  get(lead: any): QueryRunStats | undefined {
    const key = this.getKey(lead);
    return key ? this.map.get(key) : undefined;
  }

  set(lead: any, queryRun: QueryRunStats): void {
    const key = this.getKey(lead);
    if (key) this.map.set(key, queryRun);
  }

  toJSON(): Record<string, QueryRunStats> {
    return Object.fromEntries(this.map.entries());
  }

  fromJSON(data?: Record<string, QueryRunStats>): void {
    if (!data || typeof data !== "object") return;
    for (const [key, run] of Object.entries(data)) {
      this.map.set(key, run);
    }
  }

  relink(queryRuns: QueryRunStats[]): void {
    if (!Array.isArray(queryRuns) || queryRuns.length === 0) return;
    const runByKey = new Map<string, QueryRunStats>();
    for (const run of queryRuns) {
      if (run && run.query !== undefined) {
        runByKey.set(`${run.round}:${run.query}`, run);
      }
    }
    for (const [key, run] of this.map.entries()) {
      if (run && run.query !== undefined) {
        const match = runByKey.get(`${run.round}:${run.query}`);
        if (match) {
          this.map.set(key, match);
        }
      }
    }
  }
}

export type StageResult<T = void> = {
  stage: StageName;
  round?: number;
  status: "completed" | "skipped" | "stopped";
  data?: T;
  error?: Error;
  stopReason?: string;
};

export type PipelineStage<TInput = void, TOutput = void> = {
  name: StageName;
  execute: (
    ctx: SessionContext,
    input: TInput,
  ) => Promise<StageResult<TOutput>>;
};
