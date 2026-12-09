import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  ReactNode,
} from 'react';
import { Lead, LeadStage, LEAD_STAGES, LinkedInProfile, NextAction, QualifiedLeadProfile, ReviewStatus } from '../types';
import { normalizeServerScore, predictiveScoreFromComposite, scoreLeadDeterministically } from '../utils/leadScore';
import { hasDuplicateLead } from '../utils/leadDedupe';
import { preferNewerCanonical, rebaseLeadChanges } from '@/lib/leadMutations';
import { ConflictDialog } from '@/components/ConflictDialog';
import { useToastDispatch } from './ToastContext';

const LEGACY_LEADS_STORAGE_KEY = 'linkedin_scraper_crm_leads';

export type LeadContextStats = {
  total: number;
  stageCounts: Record<LeadStage, number>;
  averageQualification: number;
  conversionRate: number;
  initialized: boolean;
};

export const INITIAL_LEAD_STATS: LeadContextStats = {
  total: 0,
  stageCounts: {
    'SCRAPED': 0,
    'ENRICHED': 0,
    'SEQUENCE ACTIVE': 0,
    'REPLIED': 0,
    'MEETING BOOKED': 0,
    'NEGOTIATING': 0,
    'CONVERTED': 0,
    'LOST': 0,
    'NURTURE': 0,
  },
  averageQualification: 0,
  conversionRate: 0,
  initialized: false,
};

const TAB_INSTANCE_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

function computeStatsFromLeads(leadsList: Lead[]): LeadContextStats {
  const stageCounts = Object.fromEntries(
    LEAD_STAGES.map((s) => [s, 0])
  ) as Record<LeadStage, number>;
  let qualTotal = 0;
  let qualCount = 0;

  for (const l of leadsList) {
    if (l.stage && stageCounts[l.stage] !== undefined) {
      stageCounts[l.stage]++;
    }
    const score =
      l.qualificationScore ??
      l.predictiveScore ??
      l.compositeScore ??
      (l as any).score ??
      (l.profile as any)?.qualificationScore ??
      (l.profile as any)?.predictiveScore ??
      (l.profile as any)?.compositeScore;
    if (typeof score === 'number' && Number.isFinite(score) && score > 0) {
      // These three fields are always written on a 0-100 scale, so the previous
      // `score <= 10 ? score * 10` rescale only inflated genuinely weak leads
      // (a composite of 10 counted as 100). See CrmOverview.normalizedQualificationScore.
      qualTotal += score;
      qualCount++;
    }
  }

  const total = leadsList.length;
  const converted = stageCounts['CONVERTED'] || 0;
  const conversionRate = total > 0 ? Math.round((converted / total) * 100) : 0;
  const averageQualification = qualCount > 0 ? Math.round((qualTotal / qualCount) * 10) / 10 : 0;

  return {
    total,
    stageCounts,
    averageQualification,
    conversionRate,
    initialized: true,
  };
}

type StoredLeadsResponse = {
  leads: Lead[];
  initialized: boolean;
  stats?: LeadContextStats;
};

let lastLeadsEtag: string | null = null;
let lastLeadsResponse: StoredLeadsResponse | null = null;
let lastStatsEtag: string | null = null;
let lastStatsResponse: LeadContextStats | null = null;
// Delta-hydration state (ADR-0013): the id-keyed hydration map plus the high-water mark
// of server updated_at values. A rehydrate then transfers only changed rows instead of
// the full lead table (measured: ~24MB / ~0.5s freeze per rehydrate at 2.8k leads).
let hydratedLeadsById: Map<string, Lead> | null = null;
let hydratedHighWater = '';
// Server-side count of lead-row deletions. The delta query (`updated_at > high-water`) can
// never return a deleted row, and the id-count fallback only catches net changes, so a
// delete plus an insert inside one window left a phantom row. A moved delete counter forces
// an authoritative full refetch; ordinary edits keep the cheap delta response.
let hydratedDeleteCounter: number | null = null;

function invalidateClientLeadsCache(): void {
  lastLeadsEtag = null;
  lastLeadsResponse = null;
  lastStatsEtag = null;
  lastStatsResponse = null;
  hydratedLeadsById = null;
  hydratedHighWater = '';
  hydratedDeleteCounter = null;
}

function leadIdentity(lead: Lead): string {
  return String((lead as any)?.id || '');
}

/**
 * Merges a delta response into the hydration map. Changed leads replace their previous
 * version by id; the high-water mark advances to the server's latest updated_at.
 */
function mergeLeadsDelta(
  changed: Lead[],
  latestUpdatedAt: string,
): StoredLeadsResponse | null {
  if (!hydratedLeadsById) return null;
  for (const lead of changed) {
    const id = leadIdentity(lead);
    if (id) hydratedLeadsById.set(id, lead);
  }
  if (latestUpdatedAt && (!hydratedHighWater || latestUpdatedAt > hydratedHighWater)) {
    hydratedHighWater = latestUpdatedAt;
  }
  return {
    leads: [...hydratedLeadsById.values()],
    initialized: true,
  };
}

async function loadLeadsFromSqliteBackend(): Promise<StoredLeadsResponse> {
  const headers: Record<string, string> = {};
  if (lastLeadsEtag) {
    headers['If-None-Match'] = lastLeadsEtag;
  }
  const deltaUrl =
    hydratedLeadsById && hydratedHighWater
      ? `/api/leads?updatedSince=${encodeURIComponent(hydratedHighWater)}`
      : '/api/leads';
  const response = await fetch(deltaUrl, {
    cache: 'no-cache',
    headers,
  });
  if (response.status === 304 && lastLeadsResponse) {
    return {
      ...lastLeadsResponse,
      leads: [...lastLeadsResponse.leads],
    };
  }
  if (!response.ok) {
    throw new Error(`Failed to load leads: ${response.status}`);
  }
  const etag = response.headers.get('ETag');
  if (etag && etag === lastLeadsEtag && lastLeadsResponse) {
    return {
      ...lastLeadsResponse,
      leads: [...lastLeadsResponse.leads],
    };
  }

  const data = await response.json();
  const sanitized = Array.isArray(data.leads) ? sanitizeLeads(data.leads) : [];

  // Delta response: merge changed rows into the hydration map and keep the previous
  // ETag/response pair untouched (the ETag already covers the updatedSince param).
  if (data.delta === true && hydratedLeadsById) {
    const serverTotal = Number(data.total);
    const serverDeleteCounter =
      typeof data.deleteCounter === 'number' && Number.isFinite(data.deleteCounter)
        ? data.deleteCounter
        : null;
    if (
      serverDeleteCounter !== null &&
      hydratedDeleteCounter !== null &&
      serverDeleteCounter !== hydratedDeleteCounter
    ) {
      invalidateClientLeadsCache();
      return loadLeadsFromSqliteBackend();
    }
    // Deletions are invisible to an `updated_at > high-water` delta, and a changed row may
    // already exist in the map. Counting "map size + changed rows" therefore hid every
    // deletion whenever at least as many rows had been updated. Compute the post-merge map
    // size instead and fall back to a full refetch on any mismatch.
    if (Number.isFinite(serverTotal)) {
      const mergedIds = new Set(hydratedLeadsById.keys());
      for (const lead of sanitized) {
        const id = leadIdentity(lead);
        if (id) mergedIds.add(id);
      }
      if (mergedIds.size !== serverTotal) {
        // Deletions occurred or delta counts diverged. Invalidate cache and
        // immediately perform an authoritative full refetch.
        invalidateClientLeadsCache();
        return loadLeadsFromSqliteBackend();
      }
    }
    if (hydratedLeadsById) {
      const merged = mergeLeadsDelta(sanitized, String(data.latestUpdatedAt || ''));
      if (merged) {
        if (etag) {
          lastLeadsEtag = etag;
          lastLeadsResponse = merged;
        }
        return { ...merged, leads: [...merged.leads] };
      }
    }
  }

  const result: StoredLeadsResponse = {
    leads: sanitized,
    initialized: Boolean(data.initialized),
    stats: data.stats,
  };
  // Full response: (re)build the hydration map and high-water mark for later deltas.
  hydratedLeadsById = new Map();
  for (const lead of result.leads) {
    const id = leadIdentity(lead);
    if (id) hydratedLeadsById.set(id, lead);
  }
  const fullHighWater = String(data.latestUpdatedAt || '');
  if (fullHighWater) hydratedHighWater = fullHighWater;
  if (typeof data.deleteCounter === 'number' && Number.isFinite(data.deleteCounter)) {
    hydratedDeleteCounter = data.deleteCounter;
  }
  if (etag) {
    lastLeadsEtag = etag;
    lastLeadsResponse = result;
  }
  return {
    ...result,
    leads: [...result.leads],
  };
}

async function fetchLeadsStats(): Promise<LeadContextStats | null> {
  try {
    const headers: Record<string, string> = {};
    if (lastStatsEtag) {
      headers['If-None-Match'] = lastStatsEtag;
    }
    const response = await fetch('/api/leads/stats', {
      cache: 'no-cache',
      headers,
    });
    if (response.status === 304 && lastStatsResponse) {
      return {
        ...lastStatsResponse,
        stageCounts: { ...lastStatsResponse.stageCounts },
      };
    }
    if (!response.ok) return null;
    const etag = response.headers.get('ETag');
    if (etag && etag === lastStatsEtag && lastStatsResponse) {
      return {
        ...lastStatsResponse,
        stageCounts: { ...lastStatsResponse.stageCounts },
      };
    }
    const data = await response.json();
    const result: LeadContextStats = {
      total: Number(data.total || 0),
      stageCounts: data.stageCounts || INITIAL_LEAD_STATS.stageCounts,
      averageQualification: Number(data.averageQualification || 0),
      conversionRate: Number(data.conversionRate || 0),
      initialized: Boolean(data.initialized),
    };
    if (etag) {
      lastStatsEtag = etag;
      lastStatsResponse = result;
    }
    return {
      ...result,
      stageCounts: { ...result.stageCounts },
    };
  } catch {
    return null;
  }
}

/** Server-enforced cap for /api/leads/bulk and DELETE /api/leads. */
const LEAD_WRITE_CHUNK_SIZE = 1_000;

function chunkLeadWrites<T>(items: T[]): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += LEAD_WRITE_CHUNK_SIZE) {
    chunks.push(items.slice(i, i + LEAD_WRITE_CHUNK_SIZE));
  }
  return chunks;
}

async function persistLeadsToSqliteBackend(leads: Lead[]): Promise<void> {
  invalidateClientLeadsCache();
  // The endpoint rejects payloads above 1,000 rows; seeding a large import must not 400.
  for (const chunk of chunkLeadWrites(leads)) {
    const response = await fetch('/api/leads/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leads: chunk })
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `Failed to save leads: ${response.status}`);
    }
  }
}

function sanitizeLeads(loadedLeads: unknown[]): Lead[] {
  return loadedLeads.map((rawLead: any) => {
    const raw = rawLead || {};
    const rawProfile = (raw.profile || {}) as Partial<LinkedInProfile>;
    const sanitizedProfile: LinkedInProfile = {
      ...rawProfile,
      id: rawProfile.id || raw.id || crypto.randomUUID(),
      fullName: rawProfile.fullName || raw.fullName || 'Unknown',
      currentTitle: rawProfile.currentTitle || raw.currentTitle || raw.title || '',
      currentCompany: rawProfile.currentCompany || raw.currentCompany || raw.company || '',
      headline: rawProfile.headline || raw.headline || '',
      location: rawProfile.location || raw.location || '',
      industry: rawProfile.industry || raw.industry || '',
      summary: rawProfile.summary || raw.summary || '',
      contactDetails: {
        ...(typeof raw.contactDetails === 'object' && raw.contactDetails ? raw.contactDetails : {}),
        ...(typeof rawProfile.contactDetails === 'object' && rawProfile.contactDetails ? rawProfile.contactDetails : {}),
        email: rawProfile.contactDetails?.email || raw.contactDetails?.email || raw.email || undefined,
        phone: rawProfile.contactDetails?.phone || raw.contactDetails?.phone || raw.phone || undefined,
        linkedinUrl: rawProfile.contactDetails?.linkedinUrl || raw.contactDetails?.linkedinUrl || raw.linkedinUrl || undefined,
        website: rawProfile.contactDetails?.website || raw.contactDetails?.website || raw.website || undefined,
      },
      skills: Array.isArray(rawProfile.skills) ? rawProfile.skills : [],
      experiences: Array.isArray(rawProfile.experiences) ? rawProfile.experiences : [],
      education: Array.isArray(rawProfile.education) ? rawProfile.education : [],
    };

    return {
      ...raw,
      id: raw.id || sanitizedProfile.id,
      profile: sanitizedProfile,
      stage: raw.stage || 'SCRAPED',
      reviewStatus: raw.reviewStatus || 'UNREVIEWED',
      nextAction: raw.nextAction || 'NONE',
      tags: Array.isArray(raw.tags) ? raw.tags : [],
    };
  });
}

function loadLegacyBrowserLeads(): Lead[] | null {
  try {
    if (localStorage.getItem('apex_crm_leads_migrated_v1') === 'true') {
      return null;
    }
    const legacyStored = localStorage.getItem(LEGACY_LEADS_STORAGE_KEY);
    if (!legacyStored) return null;

    const parsed: unknown = JSON.parse(legacyStored);
    return Array.isArray(parsed) ? sanitizeLeads(parsed) : null;
  } catch (error) {
    console.warn('Legacy browser lead migration failed:', error);
    return null;
  }
}

class LeadPatchConflictError extends Error {
  constructor(public readonly currentLead: Lead, message: string) {
    super(message);
    this.name = 'LeadPatchConflictError';
  }
}

class LeadDeletedConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeadDeletedConflictError';
  }
}

class LeadIdentityConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeadIdentityConflictError';
  }
}

async function persistLeadPatch(lead: Lead, allowCreate = false): Promise<{ lead: Lead; disposition?: string }> {
  invalidateClientLeadsCache();
  const leadToSend = !allowCreate && !Number.isInteger(lead.revision)
    ? { ...lead, revision: 1 }
    : lead;
  const response = await fetch(`/api/leads/${lead.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lead: leadToSend, allowCreate }),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 409 && data.code === 'IDENTITY_CONFLICT') {
    throw new LeadIdentityConflictError(
      data.error || 'Another prospect already uses that identity.',
    );
  }
  if (response.status === 409 && data.lead) {
    throw new LeadPatchConflictError(
      data.lead as Lead,
      data.error || 'This prospect changed while the update was being saved.',
    );
  }
  if (response.status === 409 && data.code === 'LEAD_NO_LONGER_EXISTS') {
    throw new LeadDeletedConflictError(
      data.error || 'This prospect was removed before the update completed.',
    );
  }
  if (!response.ok || !data.lead) {
    throw new Error(data.error || `Failed to patch lead: ${response.status}`);
  }
  return { lead: data.lead as Lead, disposition: typeof data.disposition === 'string' ? data.disposition : undefined };
}


interface LeadContextType {
  leads: Lead[];
  stats: LeadContextStats;
  isHydrated: boolean;
  refreshStats: () => Promise<void>;
  saveLeadsToStorage: (updater: Lead[] | ((prev: Lead[]) => Lead[])) => void;
  rehydrateLeads: (preserveExistingOnFailure?: boolean) => Promise<boolean>;
  handleLeadAdded: (profile: LinkedInProfile) => Promise<{ added: boolean }>;
  handleBulkLeadsAdded: (profiles: (QualifiedLeadProfile | Lead)[]) => Promise<{ addedCount: number; skippedCount: number }>;
  handleUpdateLeadStage: (leadId: string, stage: Lead['stage']) => Promise<void>;
  handleUpdateLeadNotes: (leadId: string, notes: string) => Promise<void>;
  handleUpdateLeadFields: (
    leadId: string,
    updates: { reviewStatus?: ReviewStatus; nextAction?: NextAction },
  ) => Promise<void>;
  handleUpdateLeadsFields: (
    leadIds: string[],
    updates: { reviewStatus?: ReviewStatus; nextAction?: NextAction },
  ) => Promise<{ updatedCount: number }>;
  handleUpdateLeadProfile: (leadId: string, profileUpdates: Partial<LinkedInProfile>) => Promise<boolean>;
  handleMergeLead: (updatedLead: Lead) => void;
  handleServerMergeLead: (winnerId: string, duplicateId: string) => Promise<void>;
  handleUpdateLeadTags: (leadId: string, tags: string[]) => Promise<void>;
  handleDeleteLead: (leadId: string) => Promise<void>;
  handleDeleteLeads: (leadIds: string[]) => Promise<void>;
  handleUpdateLeadsStage: (
    leadIds: string[],
    stage: Lead['stage'],
  ) => Promise<{ updatedCount: number; removedCount: number; rebasedCount: number }>;
  openConflictDialog: (
    localLead: Lead,
    serverLead: Lead,
    onResolve: (resolvedLead: Lead) => void,
    baseLead?: Lead | null,
  ) => void;
}

const LeadContext = createContext<LeadContextType | undefined>(undefined);

export function LeadProvider({ children }: { children: ReactNode }) {
  const triggerToast = useToastDispatch();
  const [leads, setLeads] = useState<Lead[]>([]);
  const [stats, setStats] = useState<LeadContextStats>(INITIAL_LEAD_STATS);
  const [isHydrated, setIsHydrated] = useState(false);
  const leadsRef = useRef<Lead[]>([]);
  const leadPatchQueuesRef = useRef<Map<string, Promise<boolean>>>(new Map());
  const leadPatchRollbackRef = useRef<Map<string, Lead | null>>(new Map());
  const inFlightDeletionsRef = useRef<Set<string>>(new Set());
  const lastRehydrateTimeRef = useRef<number>(0);
  const rehydrateRequestIdRef = useRef<number>(0);

  const refreshStats = useCallback(async () => {
    const s = await fetchLeadsStats();
    if (s) {
      setStats(s);
    } else {
      setStats(computeStatsFromLeads(leadsRef.current));
    }
  }, []);

  const [conflictModal, setConflictModal] = useState<{
    open: boolean;
    localLead: Lead | null;
    serverLead: Lead | null;
    baseLead?: Lead | null;
    onResolve?: (resolvedLead: Lead) => void;
  }>({
    open: false,
    localLead: null,
    serverLead: null,
    baseLead: null,
  });

  const openConflictDialog = useCallback((
    localLead: Lead,
    serverLead: Lead,
    onResolve: (resolvedLead: Lead) => void,
    baseLead?: Lead | null,
  ) => {
    setConflictModal((prev) => {
      if (prev.open && prev.onResolve && prev.serverLead) {
        try {
          // Auto-resolve orphaned conflict promise with server lead
          // so lead patch queue does not deadlock
          prev.onResolve(prev.serverLead);
        } catch (err) {
          console.warn("[LeadContext] Error settling orphaned conflict promise:", err);
        }
      }
      return {
        open: true,
        localLead,
        serverLead,
        baseLead: baseLead ?? null,
        onResolve
      };
    });
  }, []);

  const saveLeadsToStorage = useCallback((updater: Lead[] | ((prevLeads: Lead[]) => Lead[])) => {
    const nextLeads = typeof updater === 'function'
      ? updater(leadsRef.current)
      : updater;
    leadsRef.current = nextLeads;
    setLeads(nextLeads);
  }, []);

  const restoreLeadSubset = useCallback((affectedIds: ReadonlySet<string>, rollbackLeads: Lead[]) => {
    const rollbackById = new Map(rollbackLeads.map(lead => [lead.id, lead]));
    saveLeadsToStorage(currentLeads => {
      const restoredIds = new Set<string>();
      const nextLeads = currentLeads.flatMap(lead => {
        if (!affectedIds.has(lead.id)) return [lead];
        const rollbackLead = rollbackById.get(lead.id);
        if (!rollbackLead) return [];
        restoredIds.add(lead.id);
        return [rollbackLead];
      });
      for (const rollbackLead of rollbackLeads) {
        if (!restoredIds.has(rollbackLead.id)) nextLeads.unshift(rollbackLead);
      }
      return nextLeads;
    });
  }, [saveLeadsToStorage]);

  const rehydrateLeads = useCallback(async (preserveExistingOnFailure = false): Promise<boolean> => {
    const requestId = ++rehydrateRequestIdRef.current;
    try {
      const stored = await loadLeadsFromSqliteBackend();
      if (requestId !== rehydrateRequestIdRef.current) {
        return false;
      }
      lastRehydrateTimeRef.current = Date.now();
      if (stored.initialized) {
        const sanitizedServerLeads = sanitizeLeads(stored.leads);
        saveLeadsToStorage((currentLeads) => {
          const pendingQueues = leadPatchQueuesRef.current;
          const pendingRollbacks = leadPatchRollbackRef.current;
          const currentLeadMap = new Map(currentLeads.map((l) => [l.id, l]));

          const isDeleting = (id: string) =>
            inFlightDeletionsRef.current.has(id) ||
            (pendingQueues.has(id) &&
              pendingRollbacks.get(id) === null &&
              !currentLeadMap.has(id));

          const activeServerLeads = sanitizedServerLeads.filter(
            (serverLead) => !isDeleting(serverLead.id),
          );

          if (
            pendingQueues.size === 0 &&
            inFlightDeletionsRef.current.size === 0
          ) {
            return activeServerLeads;
          }

          const serverLeadIds = new Set<string>();
          const nextLeads: Lead[] = [];

          for (const serverLead of activeServerLeads) {
            serverLeadIds.add(serverLead.id);
            if (pendingQueues.has(serverLead.id)) {
              const currentLead = currentLeadMap.get(serverLead.id);
              if (currentLead) {
                nextLeads.push(currentLead);
                continue;
              }
            }
            nextLeads.push(serverLead);
          }

          for (const currentLead of currentLeads) {
            if (
              !isDeleting(currentLead.id) &&
              pendingQueues.has(currentLead.id) &&
              !serverLeadIds.has(currentLead.id)
            ) {
              nextLeads.unshift(currentLead);
            }
          }
          return nextLeads;
        });
        if (stored.stats && inFlightDeletionsRef.current.size === 0) {
          setStats(stored.stats);
        } else {
          void refreshStats();
        }
        return true;
      }

      const initialLeads = loadLegacyBrowserLeads() || [];
      saveLeadsToStorage(initialLeads);
      setStats(computeStatsFromLeads(initialLeads));
      if (initialLeads.length > 0) {
        persistLeadsToSqliteBackend(initialLeads)
          .then(() => {
            try {
              localStorage.setItem('apex_crm_leads_migrated_v1', 'true');
            } catch {}
          })
          .catch(error => console.warn('SQLite seed migration failed:', error));
      }
      return true;
    } catch (error) {
      console.error('SQLite lead load failed:', error);
      if (!preserveExistingOnFailure) {
        const fallback = loadLegacyBrowserLeads() || [];
        saveLeadsToStorage(fallback);
        setStats(computeStatsFromLeads(fallback));
      }
      return false;
    } finally {
      setIsHydrated(true);
    }
  }, [refreshStats, saveLeadsToStorage]);

  useEffect(() => {
    void rehydrateLeads();

    const onVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        const now = Date.now();
        if (now - lastRehydrateTimeRef.current > 20_000) {
          void rehydrateLeads(true);
        }
      }
    };
    window.addEventListener('focus', onVisibilityOrFocus);
    document.addEventListener('visibilitychange', onVisibilityOrFocus);

    const onCustomEvent = () => {
      void rehydrateLeads(true);
    };
    window.addEventListener('apex_crm_leads_updated', onCustomEvent);

    let broadcastChannel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        broadcastChannel = new BroadcastChannel('apex_crm_leads_sync');
        broadcastChannel.onmessage = (event) => {
          if (event.data?.type === 'LEADS_UPDATED' && event.data?.senderId !== TAB_INSTANCE_ID) {
            void rehydrateLeads(true);
          }
        };
      }
    } catch {}

    const intervalId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        const now = Date.now();
        if (now - lastRehydrateTimeRef.current > 20_000) {
          void rehydrateLeads(true);
        }
      }
    }, 15000);

    return () => {
      window.removeEventListener('focus', onVisibilityOrFocus);
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      window.removeEventListener('apex_crm_leads_updated', onCustomEvent);
      broadcastChannel?.close();
      clearInterval(intervalId);
    };
  }, [rehydrateLeads]);

  const reconcileLeadPatch = useCallback((lead: Lead, rollbackLead: Lead | null, allowCreate = false): Promise<boolean> => {
    if (inFlightDeletionsRef.current.has(lead.id)) {
      return Promise.resolve(false);
    }
    const existingOperation = leadPatchQueuesRef.current.get(lead.id);
    if (!existingOperation) leadPatchRollbackRef.current.set(lead.id, rollbackLead);
    const previousOperation = existingOperation ?? Promise.resolve(true);
    let operation: Promise<boolean>;

    operation = previousOperation.then(async (previousSucceeded) => {
      if (!previousSucceeded || inFlightDeletionsRef.current.has(lead.id)) return false;
      try {
        const stableCanonicalLead = leadPatchRollbackRef.current.get(lead.id) ?? rollbackLead;
        const leadWithCurrentRevision = !allowCreate && stableCanonicalLead && rollbackLead
          ? rebaseLeadChanges(stableCanonicalLead, lead, rollbackLead)
          : stableCanonicalLead?.revision === undefined
            ? lead
            : { ...lead, revision: stableCanonicalLead.revision };
        let writeResult: { lead: Lead; disposition?: string };
        try {
          writeResult = await persistLeadPatch(leadWithCurrentRevision, allowCreate);
        } catch (error) {
          if (!(error instanceof LeadPatchConflictError) || allowCreate) throw error;
          const resolvedLead = await new Promise<Lead | null>((resolve) => {
            openConflictDialog(lead, error.currentLead, (userChoice) => {
              resolve(userChoice);
            }, rollbackLead);
          });

          if (!resolvedLead) {
            saveLeadsToStorage(currentLeads =>
              currentLeads.map(c => c.id === error.currentLead.id ? error.currentLead : c)
            );
            return false;
          }
          writeResult = await persistLeadPatch(resolvedLead);
        }
        let canonicalLead = writeResult.lead;
        const hasNewerQueuedPatch = leadPatchQueuesRef.current.get(lead.id) !== operation;
        canonicalLead = preferNewerCanonical(
          canonicalLead,
          leadPatchRollbackRef.current.get(lead.id),
        );
        if (hasNewerQueuedPatch) {
          leadPatchRollbackRef.current.set(lead.id, canonicalLead);
        }

        saveLeadsToStorage(currentLeads => {
          if (writeResult.disposition === 'duplicate' && canonicalLead.id !== lead.id) {
            const withoutIncoming = currentLeads.filter(current => current.id !== lead.id);
            const existingIndex = withoutIncoming.findIndex(current => current.id === canonicalLead.id);
            if (existingIndex >= 0) {
              withoutIncoming[existingIndex] = canonicalLead;
              return withoutIncoming;
            }
            return [canonicalLead, ...withoutIncoming];
          }
          return currentLeads.map(current => {
          if (current.id !== canonicalLead.id) return current;
          return hasNewerQueuedPatch
            ? { ...canonicalLead, ...current, revision: canonicalLead.revision }
            : canonicalLead;
          });
        });
        return true;
      } catch (error) {
        console.error(`Failed to sync lead ${lead.id} update to backend:`, error);
        if (error instanceof LeadDeletedConflictError) {
          restoreLeadSubset(new Set([lead.id]), []);
          return false;
        }
        if (error instanceof LeadIdentityConflictError) {
          triggerToast(`Change not saved: ${error.message}`, 'error');
        }
        const stableLead = leadPatchRollbackRef.current.get(lead.id) ?? null;
        restoreLeadSubset(new Set([lead.id]), stableLead ? [stableLead] : []);
        return false;
      }
    });

    leadPatchQueuesRef.current.set(lead.id, operation);
    void operation.finally(() => {
      if (leadPatchQueuesRef.current.get(lead.id) === operation) {
        leadPatchQueuesRef.current.delete(lead.id);
        leadPatchRollbackRef.current.delete(lead.id);
      }
    });
    return operation;
  }, [restoreLeadSubset, saveLeadsToStorage, triggerToast]);

  // 3. Callback to add single scraped profile
  const handleLeadAdded = useCallback(async (profile: LinkedInProfile): Promise<{ added: boolean }> => {
    let newLead: Lead | null = null;
    saveLeadsToStorage(currentLeads => {
      // Mirrors the server's persisted-identity rule so the pre-filter agrees with what
      // POST /leads/bulk will decide (see hasDuplicateLead).
      const isDup = hasDuplicateLead(profile, currentLeads);

      if (isDup) {
        console.warn("Skipped writing duplicate lead to CRM:", profile.fullName);
        return currentLeads;
      }

      const qualified = profile as QualifiedLeadProfile;
      const rawServerScore = qualified.finalSelectionScore ?? qualified.scoreOverride ?? qualified.scoreBreakdown?.finalScore;
      // `normalizeServerScore` uses `< 1.0`, not `<= 1.0`: a score of exactly 1 is the worst
      // a candidate can receive, so scaling it would promote it to the top of the scale.
      const serverScore = normalizeServerScore(rawServerScore);
      const compositeScore = (qualified as any).compositeScore ?? (typeof serverScore === 'number'
        ? Math.round(serverScore <= 10 ? serverScore * 10 : serverScore)
        : scoreLeadDeterministically(profile));
      const predictiveScore = (qualified as any).predictiveScore ?? predictiveScoreFromComposite(compositeScore, !!qualified.companyAccount);

      newLead = {
        id: `lead-${crypto.randomUUID()}`,
        profile,
        stage: 'SCRAPED',
        notes: 'Profile automatically harvested and structured by AI Search Scraper.',
        createdAt: new Date().toISOString(),
        tags: ['Scraped Lead', profile.industry || 'Tech'],
        fitScore: qualified.scoreBreakdown?.fitScore,
        intentScore: qualified.scoreBreakdown?.intentScore,
        timingScore: qualified.scoreBreakdown?.timingScore,
        compositeScore,
        predictiveScore,
        qualificationScore: predictiveScore,
        companyAccount: qualified.companyAccount,
        decisionMakerVerification: qualified.decisionMakerVerification,
        sourceProvider: qualified.sourceProvider || 'tavily',
        evidenceReasons: qualified.evidenceReasons,
        evidence: qualified.evidence,
        scoreBreakdown: qualified.scoreBreakdown,
        scout: qualified.scout,
        finalSelectionScore: qualified.finalSelectionScore,
        discoveryLane: qualified.discoveryLane,
        paretoSkyline: qualified.paretoSkyline,
        confidenceInterval: qualified.scoreBreakdown?.confidenceInterval || qualified.confidenceInterval,
        reviewStatus: 'UNREVIEWED',
        nextAction: 'NONE'
      };

      return [newLead, ...currentLeads];
    });

    const leadToPersist = newLead as Lead | null;
    if (!leadToPersist) {
      return { added: false };
    }

    const didPersist = await reconcileLeadPatch(leadToPersist, null, true);
    if (!didPersist) throw new Error(`Could not save ${profile.fullName} to the CRM.`);
    void refreshStats();
    return { added: true };
  }, [reconcileLeadPatch, saveLeadsToStorage]);

  // 4. Callback to handle bulk lead inputs
  const handleBulkLeadsAdded = useCallback(async (profiles: (QualifiedLeadProfile | Lead)[]): Promise<{ addedCount: number; skippedCount: number }> => {
    const leadsToSaveBackend: Lead[] = [];
    let skippedCount = profiles.length;

    saveLeadsToStorage(currentLeads => {
      // Mirrors the server's sequential batch semantics: an accepted item becomes a
      // duplicate candidate for the items after it.
      const seenLeads: any[] = [...currentLeads];

      const uniqueItems = profiles.filter(item => {
        const profile = ('profile' in item) ? item.profile : item;
        if (hasDuplicateLead(profile, seenLeads)) return false;
        seenLeads.push(profile);
        return true;
      });

      if (uniqueItems.length === 0) {
        console.warn("All bulk profiles were duplicates, skipping CRM integration.");
        return currentLeads;
      }

      const newLeads = uniqueItems.map((item, i) => {
        if ('profile' in item) {
          const existingLead = {
            ...(item as Lead),
            reviewStatus: (item as Lead).reviewStatus || 'UNREVIEWED',
            nextAction: (item as Lead).nextAction || 'NONE',
          };
          leadsToSaveBackend.push(existingLead);
          return existingLead;
        }

        const p = item;
        const hasAccountContext = !!p.companyAccount;
        const rawBackendScore = Number(p.finalSelectionScore ?? p.scoreOverride ?? p.scoreBreakdown?.finalScore ?? 0);
        // Shared with the single-lead path above; `< 1.0`, not `<= 1.0`.
        const backendFinalScore = normalizeServerScore(rawBackendScore) ?? 0;
        const compositeScore = backendFinalScore > 0
          ? Math.round(backendFinalScore <= 10 ? backendFinalScore * 10 : backendFinalScore)
          : scoreLeadDeterministically(p, p.companyAccount);
        const predictiveScore = predictiveScoreFromComposite(compositeScore, hasAccountContext);

        const newLead: Lead = {
          id: `lead-bulk-${crypto.randomUUID()}-${i}`,
          profile: p,
          stage: 'SCRAPED' as Lead['stage'],
          notes: hasAccountContext
            ? `LinkedIn-indexed lead with account context. ${p.companyAccount?.painSummary || 'Review profile and advance to outreach.'}`
            : 'Discovered via Tavily LinkedIn-indexed search.',
          createdAt: new Date().toISOString(),
          tags: hasAccountContext
            ? ['LinkedIn Indexed', 'Account Context', p.industry || 'Tech']
            : ['LinkedIn Indexed', p.industry || 'Tech'],
          fitScore: p.scoreBreakdown?.fitScore,
          intentScore: p.scoreBreakdown?.intentScore,
          timingScore: p.scoreBreakdown?.timingScore,
          compositeScore,
          predictiveScore,
          qualificationScore: predictiveScore,
          companyAccount: p.companyAccount,
          decisionMakerVerification: p.decisionMakerVerification,
          sourceProvider: p.sourceProvider || 'tavily',
          evidenceReasons: p.evidenceReasons,
          evidence: p.evidence,
          scoreBreakdown: p.scoreBreakdown,
          scout: p.scout,
          finalSelectionScore: p.finalSelectionScore,
          discoveryLane: p.discoveryLane,
          paretoSkyline: p.paretoSkyline,
          confidenceInterval: p.scoreBreakdown?.confidenceInterval || p.confidenceInterval,
          buyingSignalsDetected: p.companyAccount?.buyingSignals?.map(signal => signal.label),
          reviewStatus: 'UNREVIEWED',
          nextAction: 'NONE'
        };

        leadsToSaveBackend.push(newLead);
        return newLead;
      });
      skippedCount = profiles.length - newLeads.length;
      return [...newLeads, ...currentLeads];
    });

    if (leadsToSaveBackend.length === 0) {
      return { addedCount: 0, skippedCount };
    }

    const insertedIds = new Set(leadsToSaveBackend.map(lead => lead.id));
    const committedChunkIds = new Set<string>();
    let bulkError: unknown;
    let persistedCreatedCount = leadsToSaveBackend.length;
    let serverDuplicateCount = 0;
    let serverConflictCount = 0;
    let bulkOperation!: Promise<boolean>;
    bulkOperation = (async () => {
      try {
        // The bulk endpoint accepts at most 1,000 rows per request; split larger mining
        // imports instead of letting the server reject the whole batch.
        const chunkPayloads: Array<Record<string, any>> = [];
        for (const chunk of chunkLeadWrites(leadsToSaveBackend)) {
          invalidateClientLeadsCache();
          const response = await fetch('/api/leads/bulk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ leads: chunk })
          });
          const chunkData = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw new Error(chunkData.error || `Failed to save bulk leads: ${response.status}`);
          }
          chunkPayloads.push(chunkData);
          for (const lead of chunk) committedChunkIds.add(lead.id);
        }
        persistedCreatedCount = chunkPayloads.every(
          payload => Number.isFinite(Number(payload.createdCount)),
        )
          ? chunkPayloads.reduce((sum, payload) => sum + Number(payload.createdCount), 0)
          : leadsToSaveBackend.length;
        serverDuplicateCount = chunkPayloads.every(
          payload => Number.isFinite(Number(payload.duplicateCount)),
        )
          ? chunkPayloads.reduce((sum, payload) => sum + Number(payload.duplicateCount), 0)
          : 0;
        const data = {
          leads: chunkPayloads.flatMap(
            payload => (Array.isArray(payload.leads) ? payload.leads as Lead[] : []),
          ),
          duplicates: chunkPayloads.flatMap(
            payload => (Array.isArray(payload.duplicates)
              ? payload.duplicates as Array<{ incomingId?: string; lead?: Lead }>
              : []),
          ),
          conflicts: chunkPayloads.flatMap(
            payload => (Array.isArray(payload.conflicts)
              ? payload.conflicts as Array<{ incomingId?: string; lead?: Lead }>
              : []),
          ),
        };
        const conflicts = data.conflicts;
        const conflictIncomingIds = new Set(
          conflicts
            .map((conflict) => conflict?.incomingId)
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        );
        // Conflicted leads were NOT written server-side (revision guard); do not
        // count them as committed so a failure rolls them back as well.
        for (const id of conflictIncomingIds) committedChunkIds.delete(id);
        serverConflictCount += conflictIncomingIds.size;
        if (conflictIncomingIds.size > 0) {
          triggerToast(
            `${conflictIncomingIds.size} prospect(s) were not updated because they changed on the server. Refresh the CRM and retry.`,
            'info',
          );
        }

        const returnedLeads = Array.isArray(data.leads) ? data.leads as Lead[] : [];
        const returnedById = new Map(returnedLeads.map(lead => [lead.id, lead]));
        const duplicates = Array.isArray(data.duplicates) ? data.duplicates as Array<{ incomingId?: string; lead?: Lead }> : [];
        const duplicateByIncomingId = new Map(
          duplicates
            .filter((duplicate): duplicate is { incomingId: string; lead: Lead } => Boolean(duplicate?.incomingId && duplicate?.lead))
            .map(duplicate => [duplicate.incomingId, duplicate.lead]),
        );
        const duplicateIncomingIds = new Set(duplicateByIncomingId.keys());
        const canonicalLeads = leadsToSaveBackend.map(
          lead => duplicateByIncomingId.get(lead.id) ?? returnedById.get(lead.id) ?? lead,
        );
        const serverLeads = new Map(canonicalLeads.map(lead => [
          lead.id,
          preferNewerCanonical(lead, leadPatchRollbackRef.current.get(lead.id)),
        ]));
        for (const [leadId, canonicalLead] of serverLeads) {
          if (!insertedIds.has(leadId)) continue;
          if (leadPatchQueuesRef.current.get(leadId) !== bulkOperation) {
            leadPatchRollbackRef.current.set(leadId, canonicalLead);
          }
        }
        saveLeadsToStorage(currentLeads => {
          const nextLeads = currentLeads.filter(lead => !duplicateIncomingIds.has(lead.id)).map(lead => {
            const canonicalLead = serverLeads.get(lead.id);
            if (!canonicalLead) return lead;
            return leadPatchQueuesRef.current.get(lead.id) === bulkOperation
              ? canonicalLead
              : { ...canonicalLead, ...lead, revision: canonicalLead.revision };
          });
          const knownIds = new Set(nextLeads.map(lead => lead.id));
          for (const canonicalLead of serverLeads.values()) {
            if (!knownIds.has(canonicalLead.id)) nextLeads.unshift(canonicalLead);
          }
          return nextLeads;
        });
        return true;
      } catch (error) {
        bulkError = error;
        console.error('Failed to save bulk leads to backend:', error);
        // Only rollback leads from chunks that failed; preserve successfully committed chunks
        const uncommittedIds = new Set([...insertedIds].filter(id => !committedChunkIds.has(id)));
        restoreLeadSubset(uncommittedIds, []);
        return false;
      }
    })();

    for (const lead of leadsToSaveBackend) {
      leadPatchRollbackRef.current.set(lead.id, null);
      leadPatchQueuesRef.current.set(lead.id, bulkOperation);
    }
    void bulkOperation.finally(() => {
      for (const lead of leadsToSaveBackend) {
        if (leadPatchQueuesRef.current.get(lead.id) === bulkOperation) {
          leadPatchQueuesRef.current.delete(lead.id);
          leadPatchRollbackRef.current.delete(lead.id);
        }
      }
    });

    const didPersist = await bulkOperation;
    if (!didPersist) {
      throw bulkError instanceof Error
        ? bulkError
        : new Error('Failed to save bulk leads to the CRM.');
    }
    void refreshStats();
    return {
      addedCount: persistedCreatedCount,
      skippedCount: skippedCount + serverDuplicateCount + serverConflictCount,
    };
  }, [restoreLeadSubset, saveLeadsToStorage, triggerToast]);

  // 5. Update pipeline stage for CRM Lead
  const handleUpdateLeadStage = useCallback(async (leadId: string, stage: Lead['stage']) => {
    const rollbackLead = leadsRef.current.find(lead => lead.id === leadId) ?? null;
    let updatedLead: Lead | null = null;
    saveLeadsToStorage(currentLeads => 
      currentLeads.map(l => {
        if (l.id === leadId) {
          updatedLead = { ...l, stage };
          return updatedLead;
        }
        return l;
      })
    );

    if (updatedLead) {
      const didPersist = await reconcileLeadPatch(updatedLead, rollbackLead);
      if (!didPersist) {
        throw new Error('The pipeline stage could not be saved.');
      }
      void refreshStats();
    }
  }, [reconcileLeadPatch, refreshStats, saveLeadsToStorage]);

  // 6. Update internal notes for a lead
  const handleUpdateLeadNotes = useCallback(async (leadId: string, notes: string) => {
    const rollbackLead = leadsRef.current.find(lead => lead.id === leadId) ?? null;
    let updatedLead: Lead | null = null;
    saveLeadsToStorage(currentLeads => 
      currentLeads.map(l => {
        if (l.id === leadId) {
          updatedLead = { ...l, notes };
          return updatedLead;
        }
        return l;
      })
    );

    if (updatedLead) {
      const didPersist = await reconcileLeadPatch(updatedLead, rollbackLead);
      if (!didPersist) {
        throw new Error('Notes could not be saved to the CRM.');
      }
    }
  }, [reconcileLeadPatch, saveLeadsToStorage]);

  const handleUpdateLeadFields = useCallback(async (
    leadId: string,
    updates: { reviewStatus?: ReviewStatus; nextAction?: NextAction },
  ) => {
    const rollbackLead = leadsRef.current.find(lead => lead.id === leadId) ?? null;
    let updatedLead: Lead | null = null;
    saveLeadsToStorage(currentLeads => currentLeads.map(lead => {
      if (lead.id !== leadId) return lead;
      updatedLead = { ...lead, ...updates };
      return updatedLead;
    }));
    if (!updatedLead) return;
    const didPersist = await reconcileLeadPatch(updatedLead, rollbackLead);
    if (!didPersist) throw new Error('The prospect workflow could not be saved.');
  }, [reconcileLeadPatch, saveLeadsToStorage]);

  const handleUpdateLeadsFields = useCallback(async (
    leadIds: string[],
    updates: { reviewStatus?: ReviewStatus; nextAction?: NextAction },
  ) => {
    await Promise.all(leadIds.map(leadId => handleUpdateLeadFields(leadId, updates)));
    return { updatedCount: leadIds.length };
  }, [handleUpdateLeadFields]);

  const handleUpdateLeadProfile = useCallback(async (leadId: string, profileUpdates: Partial<LinkedInProfile>): Promise<boolean> => {
    const rollbackLead = leadsRef.current.find(lead => lead.id === leadId) ?? null;
    let updatedLead: Lead | null = null;
    saveLeadsToStorage(currentLeads => 
      currentLeads.map(l => {
        if (l.id === leadId) {
          updatedLead = {
            ...l,
            profile: { ...l.profile, ...profileUpdates },
            lastEnrichedAt: new Date().toISOString()
          };
          return updatedLead;
        }
        return l;
      })
    );

    if (updatedLead) {
      try {
        const didPersist = await reconcileLeadPatch(updatedLead, rollbackLead);
        if (!didPersist) {
          console.error('[LeadContext] Failed to persist edited profile fields to server.');
          return false;
        }
        return true;
      } catch (err) {
        console.error('[LeadContext] Error persisting profile updates:', err);
        return false;
      }
    }
    return false;
  }, [reconcileLeadPatch, saveLeadsToStorage]);

  const handleMergeLead = useCallback((updatedLead: Lead) => {
    if (!updatedLead || !updatedLead.id || inFlightDeletionsRef.current.has(updatedLead.id)) return;
    const hasPendingMutation = leadPatchQueuesRef.current.has(updatedLead.id);
    const currentLocalLead = leadsRef.current.find(lead => lead.id === updatedLead.id);
    const canonicalLead = preferNewerCanonical(
      updatedLead,
      hasPendingMutation
        ? leadPatchRollbackRef.current.get(updatedLead.id)
        : currentLocalLead,
    );
    if (hasPendingMutation) {
      leadPatchRollbackRef.current.set(updatedLead.id, canonicalLead);
    }
    saveLeadsToStorage(currentLeads => currentLeads.map(lead => {
      if (lead.id !== updatedLead.id) return lead;
      return hasPendingMutation
        ? { ...canonicalLead, ...lead, revision: canonicalLead.revision }
        : canonicalLead;
    }));
  }, [saveLeadsToStorage]);

  const handleServerMergeLead = useCallback(async (winnerId: string, duplicateId: string): Promise<void> => {
    await Promise.all(
      [winnerId, duplicateId]
        .map(id => leadPatchQueuesRef.current.get(id))
        .filter((operation): operation is Promise<boolean> => Boolean(operation)),
    );
    const affectedIds = new Set([winnerId, duplicateId]);
    const rollbackLeads = leadsRef.current.filter(lead => affectedIds.has(lead.id));
    saveLeadsToStorage(currentLeads => currentLeads.filter(l => l.id !== duplicateId));

    try {
      invalidateClientLeadsCache();
      const response = await fetch(`/api/leads/${winnerId}/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ duplicateId })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || `Merge failed: ${response.status}`);
      }
      if (data.lead) {
        saveLeadsToStorage(currentLeads =>
          currentLeads.map(l => (l.id === winnerId ? (data.lead as Lead) : l))
        );
      }
      void refreshStats();
    } catch (err) {
      console.error('[App] Lead merge failed:', err);
      restoreLeadSubset(affectedIds, rollbackLeads);
      throw err;
    }
  }, [refreshStats, restoreLeadSubset, saveLeadsToStorage]);

  // 7. Update custom tags for a lead
  const handleUpdateLeadTags = useCallback(async (leadId: string, tags: string[]) => {
    if (inFlightDeletionsRef.current.has(leadId)) return;
    const rollbackLead = leadsRef.current.find(lead => lead.id === leadId) ?? null;
    let updatedLead: Lead | null = null;
    saveLeadsToStorage(currentLeads => 
      currentLeads.map(l => {
        if (l.id === leadId) {
          updatedLead = { ...l, tags };
          return updatedLead;
        }
        return l;
      })
    );

    if (updatedLead) {
      const didPersist = await reconcileLeadPatch(updatedLead, rollbackLead);
      if (!didPersist) {
        throw new Error('The lead tags could not be saved.');
      }
    }
  }, [reconcileLeadPatch, saveLeadsToStorage]);

  // 8. Delete lead or leads permanently
  const handleDeleteLead = useCallback(async (leadId: string) => {
    const pendingPatch = leadPatchQueuesRef.current.get(leadId);
    if (pendingPatch) await pendingPatch.catch(() => {});
    const rollbackLead = leadsRef.current.find(lead => lead.id === leadId);

    let deleteResolve: (val: boolean) => void;
    const deletePromise = new Promise<boolean>((resolve) => {
      deleteResolve = resolve;
    });

    inFlightDeletionsRef.current.add(leadId);
    leadPatchRollbackRef.current.set(leadId, null);
    leadPatchQueuesRef.current.set(leadId, deletePromise);

    try {
      saveLeadsToStorage(currentLeads => {
        return currentLeads.filter(l => l.id !== leadId);
      });

      invalidateClientLeadsCache();
      const response = await fetch(`/api/leads/${leadId}`, { method: 'DELETE' });
      if (!response.ok) {
        throw new Error(`Failed to delete lead: ${response.status}`);
      }
      deleteResolve!(true);
      void refreshStats();
    } catch (e) {
      deleteResolve!(false);
      console.error(`[App] Error during lead deletion:`, e);
      restoreLeadSubset(new Set([leadId]), rollbackLead ? [rollbackLead] : []);
      throw e;
    } finally {
      inFlightDeletionsRef.current.delete(leadId);
      if (leadPatchQueuesRef.current.get(leadId) === deletePromise) {
        leadPatchQueuesRef.current.delete(leadId);
        leadPatchRollbackRef.current.delete(leadId);
      }
    }
  }, [refreshStats, restoreLeadSubset, saveLeadsToStorage]);

  const handleDeleteLeads = useCallback(async (leadIds: string[]) => {
    await Promise.all(
      leadIds
        .map(id => leadPatchQueuesRef.current.get(id)?.catch(() => {}))
        .filter((operation): operation is Promise<boolean | void> => Boolean(operation)),
    );
    const idSet = new Set(leadIds);
    let rollbackLeads = leadsRef.current.filter(lead => idSet.has(lead.id));

    let deleteResolve: (val: boolean) => void;
    const deletePromise = new Promise<boolean>((resolve) => {
      deleteResolve = resolve;
    });

    for (const id of leadIds) {
      inFlightDeletionsRef.current.add(id);
      leadPatchRollbackRef.current.set(id, null);
      leadPatchQueuesRef.current.set(id, deletePromise);
    }

    const committedDeletedIds = new Set<string>();
    try {
      saveLeadsToStorage(currentLeads => {
        return currentLeads.filter(l => !idSet.has(l.id));
      });

      invalidateClientLeadsCache();
      // The bulk delete endpoint accepts at most 1,000 ids per request.
      for (const chunk of chunkLeadWrites(leadIds)) {
        const response = await fetch('/api/leads', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: chunk })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(data.error || `Failed to delete bulk leads: ${response.status}`);
        }
        for (const id of chunk) committedDeletedIds.add(id);
      }
      deleteResolve!(true);
      void refreshStats();
    } catch (e) {
      deleteResolve!(false);
      console.error(`[App] Error during bulk lead deletion:`, e);
      // Only restore leads from chunks that failed deletion on the server
      const uncommittedIds = new Set(leadIds.filter(id => !committedDeletedIds.has(id)));
      restoreLeadSubset(uncommittedIds, rollbackLeads.filter(l => uncommittedIds.has(l.id)));
      throw e;
    } finally {
      for (const id of leadIds) {
        inFlightDeletionsRef.current.delete(id);
        if (leadPatchQueuesRef.current.get(id) === deletePromise) {
          leadPatchQueuesRef.current.delete(id);
          leadPatchRollbackRef.current.delete(id);
        }
      }
    }
  }, [refreshStats, restoreLeadSubset, saveLeadsToStorage]);

  const handleUpdateLeadsStage = useCallback(async (leadIds: string[], stage: Lead['stage']) => {
    await Promise.all(
      leadIds
        .map(id => leadPatchQueuesRef.current.get(id))
        .filter((operation): operation is Promise<boolean> => Boolean(operation)),
    );
    const idSet = new Set(leadIds);
    let rollbackLeads = leadsRef.current.filter(lead => idSet.has(lead.id));
    let updatedLeads: Lead[] = [];
    saveLeadsToStorage(currentLeads => {
      return currentLeads.map(l => {
        if (idSet.has(l.id)) {
          const updated = { ...l, stage };
          updatedLeads.push(updated);
          return updated;
        }
        return l;
      });
    });

    if (updatedLeads.length === 0) return { updatedCount: 0, removedCount: 0, rebasedCount: 0 };

    let operationError: unknown;
    let updatedCount = updatedLeads.length;
    let removedCount = 0;
    let rebasedCount = 0;
    let bulkStageOperation!: Promise<boolean>;
    bulkStageOperation = (async () => {
      try {
        const persistStageBatch = async (batch: Lead[]) => {
          // Chunk to the endpoint's 1,000-row cap. Aggregate successful chunks so callers
          // still see one logical result; a failing chunk returns its own response/data.
          const mergedLeads: Lead[] = [];
          const mergedConflicts: Array<{ incomingId?: string; lead: Lead }> = [];
          let mergedCount = 0;
          let lastResponse: Response | null = null;
          for (const chunk of chunkLeadWrites(batch)) {
            invalidateClientLeadsCache();
            const response = await fetch('/api/leads/bulk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ leads: chunk, requireExisting: true, perItemConflict: true, forceOverwrite: true })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
              return { response, data };
            }
            lastResponse = response;
            mergedCount += Number.isFinite(Number(data.count))
              ? Number(data.count)
              : chunk.length;
            if (Array.isArray(data.leads)) {
              mergedLeads.push(...data.leads as Lead[]);
            }
            if (Array.isArray(data.conflicts)) {
              mergedConflicts.push(...data.conflicts as Array<{ incomingId?: string; lead: Lead }>);
            }
          }
          return {
            response: lastResponse ?? new Response(null, { status: 200 }),
            data: { count: mergedCount, leads: mergedLeads, conflicts: mergedConflicts },
          };
        };

        let leadsToPersist = updatedLeads;
        let { response, data } = await persistStageBatch(leadsToPersist);
        if (response.status === 409) {
          const latestStore = await loadLeadsFromSqliteBackend();
          const latestById = new Map(latestStore.leads.map(lead => [lead.id, lead]));
          rollbackLeads = leadIds
            .map(leadId => latestById.get(leadId))
            .filter((lead): lead is Lead => Boolean(lead));
          leadsToPersist = rollbackLeads.map(lead => ({ ...lead, stage }));
          removedCount = updatedLeads.length - leadsToPersist.length;
          rebasedCount = leadsToPersist.length;
          if (leadsToPersist.length === 0) {
            updatedCount = 0;
            restoreLeadSubset(idSet, []);
            return true;
          }
          ({ response, data } = await persistStageBatch(leadsToPersist));
        }
        if (!response.ok) {
          throw new Error(data.error || `Failed to bulk update stages: ${response.status}`);
        }
        const returnedLeads = Array.isArray(data.leads) ? data.leads as Lead[] : [];
        const returnedById = new Map(returnedLeads.map(lead => [lead.id, lead]));

        if (Array.isArray(data.conflicts) && data.conflicts.length > 0) {
          const rollbackById = new Map(rollbackLeads.map(lead => [lead.id, lead]));
          const conflictingLeadsToRebase = data.conflicts
            .map((conflict: { incomingId?: string; lead: Lead }) => {
              const leadId = conflict.incomingId || conflict.lead?.id;
              const localLead = leadsToPersist.find(l => l.id === leadId);
              if (!localLead || !conflict.lead) return null;
              const baseLead = rollbackById.get(leadId) ?? null;
              return rebaseLeadChanges(conflict.lead, localLead, baseLead);
            })
            .filter((l: Lead | null): l is Lead => Boolean(l));

          if (conflictingLeadsToRebase.length > 0) {
            rebasedCount += conflictingLeadsToRebase.length;
            const retryRes = await persistStageBatch(conflictingLeadsToRebase);
            if (!retryRes.response.ok) {
              throw new Error(
                retryRes.data?.error ||
                  `Failed to retry conflicting stage updates: ${retryRes.response.status}`,
              );
            }
            // A second conflict means the rebase did not resolve the row. Continuing would
            // report it as updated while the server kept the old revision.
            if (
              Array.isArray(retryRes.data?.conflicts) &&
              retryRes.data.conflicts.length > 0
            ) {
              throw new Error(
                `Could not resolve ${retryRes.data.conflicts.length} conflicting stage update(s) after rebasing.`,
              );
            }
            if (retryRes.data?.leads && Array.isArray(retryRes.data.leads)) {
              for (const cl of retryRes.data.leads as Lead[]) {
                returnedById.set(cl.id, cl);
              }
            }
          }
        }
        const canonicalLeads = leadsToPersist.map(
          lead => returnedById.get(lead.id) ?? lead,
        );
        updatedCount = canonicalLeads.length;
        const serverLeads = new Map(canonicalLeads.map(lead => [
          lead.id,
          preferNewerCanonical(lead, leadPatchRollbackRef.current.get(lead.id)),
        ]));
        for (const [leadId, canonicalLead] of serverLeads) {
          if (leadPatchQueuesRef.current.get(leadId) !== bulkStageOperation) {
            leadPatchRollbackRef.current.set(leadId, canonicalLead);
          }
        }
        saveLeadsToStorage(currentLeads => currentLeads.flatMap(lead => {
          if (idSet.has(lead.id) && !serverLeads.has(lead.id)) return [];
          const canonicalLead = serverLeads.get(lead.id);
          if (!canonicalLead) return [lead];
          return [leadPatchQueuesRef.current.get(lead.id) === bulkStageOperation
            ? canonicalLead
            : { ...canonicalLead, ...lead, revision: canonicalLead.revision }];
        }));
        return true;
      } catch (error) {
        operationError = error;
        console.error('Failed to sync bulk stage updates to backend:', error);
        try {
          const latestStore = await loadLeadsFromSqliteBackend();
          rollbackLeads = latestStore.leads.filter(lead => idSet.has(lead.id));
        } catch {
          // Fall back to the last known stable subset if canonical refresh fails.
        }
        restoreLeadSubset(idSet, rollbackLeads);
        return false;
      }
    })();

    for (const rollbackLead of rollbackLeads) {
      leadPatchRollbackRef.current.set(rollbackLead.id, rollbackLead);
      leadPatchQueuesRef.current.set(rollbackLead.id, bulkStageOperation);
    }
    void bulkStageOperation.finally(() => {
      for (const leadId of idSet) {
        if (leadPatchQueuesRef.current.get(leadId) === bulkStageOperation) {
          leadPatchQueuesRef.current.delete(leadId);
          leadPatchRollbackRef.current.delete(leadId);
        }
      }
    });

    const didPersist = await bulkStageOperation;
    if (!didPersist) {
      throw operationError instanceof Error
        ? operationError
        : new Error('Failed to update selected prospect stages.');
    }
    void refreshStats();
    return { updatedCount, removedCount, rebasedCount };
  }, [refreshStats, restoreLeadSubset, saveLeadsToStorage]);

  const contextValue = useMemo<LeadContextType>(() => ({
    leads,
    stats,
    isHydrated,
    refreshStats,
    saveLeadsToStorage,
    rehydrateLeads,
    handleLeadAdded,
    handleBulkLeadsAdded,
    handleUpdateLeadStage,
    handleUpdateLeadNotes,
    handleUpdateLeadFields,
    handleUpdateLeadsFields,
    handleUpdateLeadProfile,
    handleMergeLead,
    handleServerMergeLead,
    handleUpdateLeadTags,
    handleDeleteLead,
    handleDeleteLeads,
    handleUpdateLeadsStage,
    openConflictDialog,
  }), [
    handleBulkLeadsAdded,
    handleDeleteLead,
    handleDeleteLeads,
    handleLeadAdded,
    handleMergeLead,
    handleServerMergeLead,
    handleUpdateLeadNotes,
    handleUpdateLeadFields,
    handleUpdateLeadsFields,
    handleUpdateLeadProfile,
    handleUpdateLeadStage,
    handleUpdateLeadTags,
    handleUpdateLeadsStage,
    isHydrated,
    leads,
    openConflictDialog,
    refreshStats,
    rehydrateLeads,
    saveLeadsToStorage,
    stats,
  ]);

  return (
    <LeadContext.Provider value={contextValue}>
      {children}
      <ConflictDialog
        open={conflictModal.open}
        onOpenChange={(open) => {
          if (!open && conflictModal.onResolve && conflictModal.serverLead) {
            try {
              // Unblock awaiting patch queue if dialog is dismissed (Esc / backdrop)
              conflictModal.onResolve(conflictModal.serverLead);
            } catch (err) {
              console.warn('[LeadContext] Error settling conflict on dismiss:', err);
            }
          }
          setConflictModal(prev => ({ ...prev, open, onResolve: open ? prev.onResolve : undefined }));
        }}
        localLead={conflictModal.localLead}
        serverLead={conflictModal.serverLead}
        baseLead={conflictModal.baseLead}
        onResolve={(resolved) => {
          if (conflictModal.onResolve) {
            conflictModal.onResolve(resolved);
          }
          setConflictModal(prev => ({ ...prev, open: false, onResolve: undefined }));
        }}
      />
    </LeadContext.Provider>
  );
}

export function useLeads() {
  const context = useContext(LeadContext);
  if (context === undefined) {
    throw new Error('useLeads must be used within a LeadProvider');
  }
  return context;
}

export function notifyLeadsUpdated(): void {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('apex_crm_leads_updated'));
    }
  } catch {}
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('apex_crm_leads_sync');
      channel.postMessage({ type: 'LEADS_UPDATED', senderId: TAB_INSTANCE_ID, timestamp: Date.now() });
      channel.close();
    }
  } catch {}
}

