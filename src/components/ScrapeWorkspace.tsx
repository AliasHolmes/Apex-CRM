/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useToast } from '../context/ToastContext';
import { useLeads, notifyLeadsUpdated } from '../context/LeadContext';
import { isDiscoveryProviderConfigured } from '@/lib/ui';
import { buildProfileDedupeKeys, hasDuplicateProfile } from '@/utils/leadDedupe';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { 
  Globe, 
  Clipboard, 
  Search, 
  Sparkles, 
  Check, 
  CircleAlert, 
  Info,
  RefreshCw, 
  Database,
  History,
  Save,
  SlidersHorizontal,
  ChevronDown
} from 'lucide-react';
import { ScrapingTask, SearchLog } from '../types';
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ResumableSessionsBanner, type ResumableSession } from "@/components/ResumableSessionsBanner";
import { TraceTerminal, TraceSummaryViewer } from "@/components/TraceTerminal";
import { miningTraceStore } from "@/lib/traceStore";
import { classifySessionStatus, isTerminalSessionStatus } from "@/lib/sessionStatus";
import { toSafeHttpUrl } from "@/lib/safeUrl";

// Marks a running discovery session in sessionStorage. The Vite dev-server HMR
// client force-reloads the page on websocket drops (vite:ws:disconnect ->
// location.reload()), which would otherwise silently detach the UI from a
// still-running server-side mining session. This marker lets App.tsx re-mount
// this workspace after such a reload so the mount effect below re-attaches.
// See docs/adr/0010-dev-server-hmr-reload-containment.md.
const ACTIVE_SESSION_STORAGE_KEY = 'apex-active-mining-session-id';

const rememberActiveSession = (sessionId: string) => {
  try {
    sessionStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, sessionId);
  } catch {
    // sessionStorage unavailable (private mode/quota) - rehydration is best-effort.
  }
};

const forgetActiveSession = () => {
  try {
    sessionStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
  } catch {
    // sessionStorage unavailable - nothing to clean up.
  }
};

const DebugLogsViewer = ({ debugLogsStr }: { debugLogsStr?: string }) => {
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [expandedEvent, setExpandedEvent] = useState<number | null>(null);

  if (!debugLogsStr) return null;
  
  let events: any[] = [];
  try {
    events = JSON.parse(debugLogsStr);
  } catch {
    return <div className="text-xs text-danger mt-2">Failed to parse debug logs.</div>;
  }

  if (events.length === 0) return null;

  return (
    <div className="mt-3 pt-3 border-t border-border/50">
      <Button 
        variant="ghost" 
        size="sm" 
        onClick={() => setExpanded(!expanded)} 
        aria-expanded={expanded}
        aria-controls={panelId}
        className="text-xs text-primary hover:text-primary p-0 h-auto gap-1"
      >
        {expanded ? 'Hide' : 'Show'} technical details ({events.length})
      </Button>
      
      {expanded && (
        <div id={panelId} className="mt-2 space-y-2 max-h-96 overflow-y-auto custom-scrollbar p-2 bg-background/50 rounded border border-border/80">
          {events.map((ev, idx) => (
            <div key={idx} className="text-xs border-b border-border last:border-0 pb-2 mb-2 last:pb-0 last:mb-0">
              <div className="flex items-center justify-between text-muted-foreground font-mono text-xs">
                <span>{ev.timestamp ? new Date(ev.timestamp).toLocaleTimeString() : ''}</span>
                <span className="uppercase font-semibold text-primary/80">{ev.type}</span>
              </div>
              <div className="font-semibold text-foreground/80 mt-0.5">{ev.label || ev.query || ev.url}</div>
              
              <Button 
                variant="ghost" 
                size="sm" 
                onClick={() => setExpandedEvent(expandedEvent === idx ? null : idx)}
                aria-expanded={expandedEvent === idx}
                aria-controls={`${panelId}-${idx}`}
                className="text-xs text-muted-foreground hover:text-foreground p-0 h-auto mt-1"
              >
                {expandedEvent === idx ? 'Collapse details' : 'Expand details'}
              </Button>
              
              {expandedEvent === idx && (
                <pre id={`${panelId}-${idx}`} className="text-xs text-foreground/80 font-mono bg-background p-2 rounded mt-1 overflow-x-auto whitespace-pre-wrap max-h-64 border border-border">
                  {JSON.stringify(ev, null, 2)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const QUICK_SEARCH_EXAMPLES: ReadonlyArray<{ label: string; brief: string }> = [
  { label: 'SaaS founders in Austin', brief: 'SaaS founders in Austin at companies with 10-50 employees' },
  { label: 'Heads of growth hiring now', brief: 'Heads of growth at B2B software companies that are actively hiring marketers' },
  { label: 'Local clinic owners', brief: 'Owners of independent dental or physiotherapy clinics in the UK' },
];

const DETAILED_SEARCH_EXAMPLE = `Job titles: Founder, CEO, Owner, COO, Head of Growth
Industries: Marketing agencies, home services, dental practices
Company size: 5-75 employees
Locations: United States, United Kingdom, Canada, Australia, UAE
Signals: Posted publicly in the last 30 days
Priority: Owners at growing service businesses`;

export default function ScrapeWorkspace() {
  const shouldReduceMotion = useReducedMotion();
  const activeDiscoveryRef = useRef<{
    controller: AbortController;
    sessionId: string;
    pollController: AbortController | null;
    pollTimer?: ReturnType<typeof setTimeout>;
    sseSource?: EventSource | null;
    /** Tears down this watcher's interval + SSE. Used by the re-entrancy guard. */
    cleanup?: () => void;
  } | null>(null);
  const previewRequestRef = useRef<{ controller: AbortController; requestId: number } | null>(null);
  const previewRequestIdRef = useRef(0);
  const { leads, handleLeadAdded, rehydrateLeads } = useLeads();
  const { triggerToast } = useToast();
  const [activeTab, setActiveTab] = useState<'url' | 'paste' | 'find'>('find');
  const [providerStatus, setProviderStatus] = useState<'checking' | 'ready' | 'missing' | 'offline'>('checking');

  // URL Mode inputs
  const [urlInput, setUrlInput] = useState('');
  // Paste Mode inputs
  const [pastedText, setPastedText] = useState('');
  // Find Leads inputs
  const [findQuery, setFindQuery] = useState('');
  const [leadLimit, setLeadLimit] = useState<number>(20);
  const [leadLimitInput, setLeadLimitInput] = useState<string>('20');
  const [discoveryMode, setDiscoveryMode] = useState<'person_first' | 'account_first' | 'signal_first' | 'local_business'>('person_first');
  const [maxPerCompany, setMaxPerCompany] = useState(2);
  const [maxPerCompanyInput, setMaxPerCompanyInput] = useState<string>('2');

  const updateLeadLimit = (value: number) => {
    const clamped = Math.max(1, Math.min(200, value));
    setLeadLimit(clamped);
    setLeadLimitInput(String(clamped));
  };

  const handleLeadLimitInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const raw = event.target.value;
    setLeadLimitInput(raw);
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed >= 1) {
      setLeadLimit(Math.min(200, parsed));
    }
  };

  const clampAndUpdate = (
    raw: string,
    min: number,
    max: number,
    updater: (v: number) => void,
  ) => {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed) || parsed < min) {
      updater(min);
    } else if (parsed > max) {
      updater(max);
    } else {
      updater(parsed);
    }
  };

  const handleLeadLimitInputBlur = () =>
    clampAndUpdate(leadLimitInput, 1, 200, updateLeadLimit);

  const updateMaxPerCompany = (value: number) => {
    const clamped = Math.max(1, Math.min(5, value));
    setMaxPerCompany(clamped);
    setMaxPerCompanyInput(String(clamped));
  };

  const handleMaxPerCompanyChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    cancelPreviewRequest();
    const raw = event.target.value;
    setMaxPerCompanyInput(raw);
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed >= 1) {
      setMaxPerCompany(Math.min(5, parsed));
    }
    setSearchPreview(null);
  };

  const handleMaxPerCompanyBlur = () =>
    clampAndUpdate(maxPerCompanyInput, 1, 5, updateMaxPerCompany);
  const [searchSpec, setSearchSpec] = useState<any>(null);
  const [searchPreview, setSearchPreview] = useState<any>(null);
  const [providerCapabilities, setProviderCapabilities] = useState<any>(null);
  const [savedSearches, setSavedSearches] = useState<any[]>([]);
  const [selectedSavedSearchId, setSelectedSavedSearchId] = useState('');
  const [savedSearchName, setSavedSearchName] = useState('');
  const [showAdvancedControls, setShowAdvancedControls] = useState(false);
  
  const [loading, setLoading] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [crmDuplicatesFiltered, setCrmDuplicatesFiltered] = useState<number>(0);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [sourceLinks, setSourceLinks] = useState<{ title: string; uri: string }[]>([]);

  // Diagnostic Session State for Trace Terminal (managed via traceStore)
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  
  const [showLogs, setShowLogs] = useState(false);
  const [searchLogs, setSearchLogs] = useState<SearchLog[]>([]);
  const [searchLogsLoading, setSearchLogsLoading] = useState(false);
  const [searchLogsError, setSearchLogsError] = useState<string | null>(null);

  useEffect(() => {
    if (!showLogs) return;

    const controller = new AbortController();
    setSearchLogsLoading(true);
    setSearchLogsError(null);
    fetch('/api/search-logs', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Search history returned ${response.status}.`);
        return response.json();
      })
      .then(data => setSearchLogs(Array.isArray(data) ? data : (Array.isArray(data.logs) ? data.logs : [])))
      .catch((error: Error) => {
        if (error.name !== 'AbortError') setSearchLogsError('Search history could not be loaded.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearchLogsLoading(false);
      });

    return () => controller.abort();
  }, [showLogs]);

  const refreshScoutWorkspace = useCallback(async () => {
    const [capabilitiesResponse, searchesResponse] = await Promise.all([
      fetch('/api/provider-capabilities'),
      fetch('/api/saved-searches')
    ]);
    if (capabilitiesResponse.ok) setProviderCapabilities(await capabilitiesResponse.json());
    if (searchesResponse.ok) {
      const data = await searchesResponse.json();
      setSavedSearches(Array.isArray(data.searches) ? data.searches : []);
    }
  }, []);

  useEffect(() => {
    void refreshScoutWorkspace().catch(() => {});
  }, [refreshScoutWorkspace]);

  // Live logs are handled directly via active status polling during search execution

  useEffect(() => {
    let disposed = false;
    const checkProvider = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        const response = await fetch('/api/health');
        if (!response.ok) throw new Error(`Health check returned ${response.status}.`);
        const data = await response.json();
        const hasDiscoveryProvider = isDiscoveryProviderConfigured(data);
        if (!disposed) setProviderStatus(hasDiscoveryProvider ? 'ready' : 'missing');
      } catch {
        if (!disposed) setProviderStatus('offline');
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void checkProvider();
    };

    void checkProvider();
    const interval = window.setInterval(() => void checkProvider(), 45_000);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      disposed = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);
  const [tasks, setTasks] = useState<ScrapingTask[]>([]);

  useEffect(() => () => {
    previewRequestIdRef.current += 1;
    previewRequestRef.current?.controller.abort();
    previewRequestRef.current = null;

    const activeDiscovery = activeDiscoveryRef.current;
    if (!activeDiscovery) return;

    // Mirror the replacement path: stop the watcher and abort its in-flight
    // requests so a poll settling after unmount cannot keep mutating state.
    activeDiscovery.cleanup?.();
    activeDiscovery.controller.abort();
    miningTraceStore.disconnect(activeDiscovery.sessionId);
    if (activeDiscovery.pollTimer) {
      clearTimeout(activeDiscovery.pollTimer as any);
      clearInterval(activeDiscovery.pollTimer as any);
    }
    activeDiscovery.sseSource?.close();
    activeDiscoveryRef.current = null;
  }, []);

  const handleTaskAdd = (type: 'url' | 'paste' | 'search', query: string) => {
    const newTask: ScrapingTask = {
      id: `task-${Date.now()}`,
      type,
      query: query.length > 50 ? query.substring(0, 50) + '...' : query,
      status: 'processing',
      createdAt: new Date().toISOString(),
    };
    setTasks(prev => [newTask, ...prev]);
    return newTask.id;
  };

  const updateTaskStatus = (taskId: string | undefined, status: 'completed' | 'failed' | 'cancelled', resultCount?: number) => {
    setTasks(prev => {
      if (taskId && prev.some(t => t.id === taskId)) {
        return prev.map(t => t.id === taskId ? { ...t, status, resultCount } : t);
      }
      const firstProcessingIdx = prev.findIndex(t => t.status === 'processing');
      if (firstProcessingIdx !== -1) {
        return prev.map((t, idx) => idx === firstProcessingIdx ? { ...t, status, resultCount } : t);
      }
      return prev;
    });
  };

  const attachActiveSessionWatcher = useCallback((
    sessionId: string,
    options?: {
      taskId?: string;
      promptQuery?: string;
      isResume?: boolean;
    },
  ) => {
    const taskId = options?.taskId;
    const isResume = options?.isResume;

    // Re-entrancy guard: if a watcher is already attached (e.g. one attached by the mount
    // effect, then a second by a new discovery), tear it down completely before attaching.
    // Previously the ref was simply overwritten, so the previous 3s poll and SSE connection
    // stayed alive and the orphan's cleanup later fired setLoading(false) on the NEW,
    // still-running discovery.
    const previousWatcher = activeDiscoveryRef.current;
    if (previousWatcher) {
      previousWatcher.cleanup?.();
      previousWatcher.controller.abort();
    }
    activeDiscoveryRef.current = null;

    const requestController = new AbortController();

    const disconnectStream = miningTraceStore.connect(sessionId, () => {
      void rehydrateLeads(true);
    });

    let watchTimer: ReturnType<typeof setInterval> | undefined;
    let watcherTick = 0;

    // Set once this watcher is finished, so an in-flight poll cannot write state afterwards
    // (it used to setState after unmount, and after being replaced by a newer watcher).
    let settled = false;
    let consecutiveFailures = 0;

    // Resource teardown only - no UI state. This is what the re-entrancy guard uses when
    // replacing a watcher: it must NOT clear `loading`, because the caller sets
    // setLoading(true) *before* attaching, so a replacement would otherwise switch the
    // spinner straight back off while the new discovery is still running.
    const teardownWatcher = () => {
      if (watchTimer) clearInterval(watchTimer);
      disconnectStream();
      if (activeDiscoveryRef.current?.sessionId === sessionId) {
        activeDiscoveryRef.current = null;
      }
    };

    // Full completion: teardown plus "we're done" UI state.
    const cleanupDiscoveryUi = () => {
      settled = true;
      teardownWatcher();
      setLoading(false);
      forgetActiveSession();
    };

    activeDiscoveryRef.current = {
      controller: requestController,
      sessionId,
      pollController: requestController,
      pollTimer: undefined,
      sseSource: null,
      cleanup: teardownWatcher,
    };
    rememberActiveSession(sessionId);

    watchTimer = setInterval(() => {
      // The watcher is only ever stopped through its own controller (cancel / replacement /
      // unmount). The server bounds how long a session can wait on its providers, so there is
      // no client-side poll cap to fall back on.
      if (requestController.signal.aborted) {
        cleanupDiscoveryUi();
        if (taskId) updateTaskStatus(taskId, 'cancelled', 0);
        setInfoMsg(isResume ? 'Detached from resumed session.' : 'Discovery cancelled.');
        return;
      }

      // ADR-0013: while the SSE stream is healthy it already delivers session status on
      // every change, so this poll runs at fallback cadence (every 3rd tick). If the stream
      // dies the poll returns to full cadence and keeps the completion accounting alive.
      watcherTick += 1;
      const streamHealthy = miningTraceStore.isStreamConnected(sessionId);
      if (streamHealthy && watcherTick % 3 !== 0) return;
      // A hidden tab cannot show status; the SSE keeps streaming server-side. Pause the
      // poll entirely while hidden and catch up on the first visible tick.
      if (typeof document !== 'undefined' && document.hidden) return;

      void (async () => {
        try {
          const statusRes = await fetch(`/api/mining-sessions/${sessionId}`, { signal: requestController.signal });
          if (settled || requestController.signal.aborted) return;
          if (!statusRes.ok) {
            // A persistent server fault used to retry silently for the full 800-poll cap
            // (~40 min). Give up after a bounded number of consecutive failures instead.
            consecutiveFailures += 1;
            if (consecutiveFailures >= 10) {
              cleanupDiscoveryUi();
              if (taskId) updateTaskStatus(taskId, 'failed');
              setErrorCode('Lost contact with the mining session. Check Mining history for its outcome.');
            }
            return;
          }
          consecutiveFailures = 0;
          const payload = await statusRes.json();
          if (settled || requestController.signal.aborted) return;
          const sessionRow = payload.session;
          const status = String(sessionRow?.status || '');
          if (!isTerminalSessionStatus(status)) return;
          const outcome = classifySessionStatus(status);

          // Stop polling timer immediately upon receiving terminal status
          if (watchTimer) {
            clearInterval(watchTimer);
            watchTimer = undefined;
          }
          disconnectStream();

          try {
            const stats = sessionRow?.stats || {};
            const createdCount = Number(stats?.createdCount || 0);
            const updatedCount = Number(stats?.updatedCount || 0);
            const totalReturned = Number(stats?.returned ?? stats?.persistedCount ?? (createdCount + updatedCount));
            const skippedCount = Number(stats?.duplicateCount || 0);
            const skippedInfo = skippedCount > 0 ? ` ${skippedCount} duplicate${skippedCount === 1 ? '' : 's'} skipped.` : '';
            const tavilyCalls = stats?.queryRuns?.length || stats?.targetEffort?.queryExecutions || stats?.rounds || 0;
            const brightDataCalls = (stats?.brightData?.searchAttempts || 0) + 
                                    (stats?.brightData?.profileScrapesAttempted || 0) + 
                                    (stats?.brightData?.companyScrapesAttempted || 0) + 
                                    (stats?.brightData?.batchScrapesAttempted || 0) + 
                                    (stats?.enriched || 0);
            const cacheHits = stats?.cacheHits || 0;
            const metricsInfo = stats ? ` (Queries: ${tavilyCalls} | BrightData calls: ${brightDataCalls} | Cache hits: ${cacheHits})` : '';
            const crmDuplicatesSkipped = Number(
              stats?.existingCrmLeadsSkipped ||
              stats?.rejectionReasons?.duplicate_existing_lead ||
              sessionRow?.traceSummary?.existingCrmLeadsSkipped ||
              0,
            );
            setCrmDuplicatesFiltered(crmDuplicatesSkipped);

            try {
              await rehydrateLeads(true);
            } catch (rehydrateErr) {
              console.warn('Failed to rehydrate leads on session finish:', rehydrateErr);
            }
            if (requestController.signal.aborted) return;
            notifyLeadsUpdated();

            if (outcome === 'success' || outcome === 'partial') {
              updateTaskStatus(taskId, 'completed', totalReturned);
              if (isResume) {
                setSuccessMsg(`Resumed discovery finished: ${totalReturned} prospect${totalReturned === 1 ? '' : 's'} ready.${skippedInfo}${metricsInfo}`);
                triggerToast(`Resumed session finished with ${totalReturned} prospect${totalReturned === 1 ? '' : 's'}.`, 'success');
              } else if (stats?.shortfall > 0 || stats?.shortfallReason) {
                setSuccessMsg(`${stats.shortfallReason || `Found ${totalReturned} verified matches after exhausting search queries.`}${skippedInfo}${metricsInfo}`);
              } else if (totalReturned === 0) {
                setSuccessMsg(`Discovery completed, but 0 verified prospects matched criteria.${metricsInfo}`);
              } else if (stats?.stopReason === 'target_reached') {
                const leadBreakdown = createdCount > 0 && updatedCount > 0
                  ? `${createdCount} new, ${updatedCount} refreshed`
                  : `${totalReturned}`;
                setSuccessMsg(`Target reached: ${leadBreakdown} qualified prospects ready.${skippedInfo}${metricsInfo}`);
              } else if (stats?.stopReason) {
                setSuccessMsg(`Discovery finished with ${totalReturned} qualified prospects (stop reason: ${String(stats.stopReason).replace(/_/g, ' ')}).${skippedInfo}${metricsInfo}`);
              } else {
                setSuccessMsg(`Discovery complete: ${totalReturned} LinkedIn-indexed profile${totalReturned === 1 ? '' : 's'} ready.${skippedInfo}`);
              }
              if (!isResume) {
                triggerToast(`Discovery complete: ${totalReturned} prospect${totalReturned === 1 ? '' : 's'} ready.`, 'success');
              }
              if (outcome === 'partial') {
                setInfoMsg('Discovery finished, but only part of the results could be saved. Check Mining history for details.');
              }
            } else if (outcome === 'cancelled') {
              const savedCount = Number(stats?.persistedCount || 0);
              updateTaskStatus(taskId, 'cancelled', savedCount);
              if (savedCount > 0) {
                setInfoMsg(`Discovery cancelled - ${savedCount} prospect${savedCount === 1 ? '' : 's'} ${savedCount === 1 ? 'was' : 'were'} already saved.`);
                triggerToast(`Discovery cancelled. ${savedCount} prospects saved.`, 'info');
              } else {
                setInfoMsg('Lead discovery was cancelled. No new prospects were added.');
                triggerToast('Lead discovery cancelled.', 'info');
              }
            } else {
              updateTaskStatus(taskId, 'failed', totalReturned);
              setErrorCode(sessionRow?.errorMessage || `Mining session ended with status "${status}".`);
            }
          } finally {
            cleanupDiscoveryUi();
            void refreshScoutWorkspace().catch(() => {});
          }
        } catch (err: any) {
          if (requestController.signal.aborted || settled) return;
          consecutiveFailures += 1;
          if (consecutiveFailures >= 10) {
            cleanupDiscoveryUi();
            if (taskId) updateTaskStatus(taskId, 'failed');
            setErrorCode('Lost connection to the mining server. Check network connection or Mining history.');
            triggerToast('Lost connection to mining session after repeated network failures.', 'error');
          }
        }
      })();
    }, 3000);

    if (activeDiscoveryRef.current) {
      activeDiscoveryRef.current.pollTimer = watchTimer as any;
    }
  }, [rehydrateLeads, triggerToast, refreshScoutWorkspace]);

  useEffect(() => {
    let disposed = false;
    const checkActiveSession = async () => {
      try {
        const response = await fetch('/api/mining-sessions/active');
        if (!response.ok) return;
        const data = await response.json();
        if (disposed) return;
        if (data.active && data.sessionId) {
          const activeId = data.sessionId;
          if (activeDiscoveryRef.current?.sessionId === activeId) return;

          setActiveTab('find');
          setLoading(true);
          setCurrentSessionId(activeId);
          if (data.session?.prompt) {
            setFindQuery((prev) => prev || data.session.prompt);
          }
          setInfoMsg(`Connected to running mining session (${data.session?.prompt || activeId})...`);
          const taskQuery = data.session?.prompt || activeId;
          const taskId = handleTaskAdd('search', taskQuery);
          attachActiveSessionWatcher(activeId, { taskId, promptQuery: data.session?.prompt });
        } else {
          // No live session on the server: clear any stale marker so the next
          // boot does not force-mount this workspace for a finished session.
          forgetActiveSession();
          void rehydrateLeads(true);
        }
      } catch {
        // Silently ignore active session check failures
      }
    };

    void checkActiveSession();
    return () => {
      disposed = true;
    };
  }, [attachActiveSessionWatcher, rehydrateLeads]);

  const cancelPreviewRequest = useCallback(() => {
    previewRequestIdRef.current += 1;
    previewRequestRef.current?.controller.abort();
    previewRequestRef.current = null;
  }, []);

  const updateSearchBrief = useCallback((value: string) => {
    cancelPreviewRequest();
    setFindQuery(value);
    setSearchSpec(null);
    setSearchPreview(null);
    setSelectedSavedSearchId('');
  }, [cancelPreviewRequest]);

  const activeSpec = () => ({
    ...(searchSpec || {}),
    mode: discoveryMode,
    maxPerCompany
  });

  const handlePreviewScout = async () => {
    if (!findQuery.trim() || loading) return;

    cancelPreviewRequest();
    const requestId = previewRequestIdRef.current;
    const controller = new AbortController();
    previewRequestRef.current = { controller, requestId };
    setErrorCode(null);
    setInfoMsg(null);
    try {
      const response = await fetch('/api/lead-search/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: findQuery, discoveryMode, searchSpec: searchSpec ? activeSpec() : undefined }),
        signal: controller.signal
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not plan this scout search.');
      if (controller.signal.aborted || previewRequestIdRef.current !== requestId) return;
      setSearchPreview(data);
      setSearchSpec(data.spec);
      setDiscoveryMode(data.spec?.mode || discoveryMode);
      updateMaxPerCompany(data.spec?.maxPerCompany || maxPerCompany);
    } catch (error: any) {
      if (error?.name === 'AbortError' || previewRequestIdRef.current !== requestId) return;
      setErrorCode(error.message || 'Could not plan this scout search.');
    } finally {
      if (previewRequestRef.current?.requestId === requestId) {
        previewRequestRef.current = null;
      }
    }
  };

  const handleSaveSearch = async () => {
    if (!findQuery.trim()) return;
    cancelPreviewRequest();
    const name = savedSearchName.trim() || findQuery.trim().slice(0, 72);
    try {
      const response = await fetch('/api/saved-searches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, query: findQuery, spec: activeSpec() })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save this search.');
      setSelectedSavedSearchId(data.search.id);
      setSavedSearchName(data.search.name);
      await refreshScoutWorkspace();
      triggerToast('Scout search saved.');
    } catch (error: any) {
      setErrorCode(error.message || 'Could not save this search.');
    }
  };

  const applySavedSearch = (id: string) => {
    cancelPreviewRequest();
    setSelectedSavedSearchId(id);
    const saved = savedSearches.find((item) => item.id === id);
    if (!saved) return;
    setFindQuery(saved.query || '');
    setSearchSpec(saved.spec || null);
    setDiscoveryMode(saved.mode || saved.spec?.mode || 'person_first');
    updateMaxPerCompany(saved.maxPerCompany || saved.spec?.maxPerCompany || 2);
    setSavedSearchName(saved.name || '');
    setSearchPreview(null);
  };

  const handleUseLookalike = (leadId: string) => {
    const seed = leads.find((lead) => lead.id === leadId);
    const profile = seed?.profile;
    if (!profile) return;
    cancelPreviewRequest();
    const title = String(profile.currentTitle || '').trim();
    const company = String(profile.currentCompany || '').trim();
    const location = String(profile.location || '').trim();
    const industry = String((seed as any)?.companyAccount?.industry || profile.industry || '').trim();
    const prompt = `Find prospects similar to ${title || 'the decision maker'}${company ? ` at ${company}` : ''}${industry ? ` in ${industry}` : ''}${location ? ` around ${location}` : ''}.`;
    setFindQuery(prompt);
    setSearchSpec({
      version: 1,
      mode: 'person_first',
      person: { includeTitles: title ? [title] : [], excludeTitles: [], seniorities: [], locations: location ? [location] : [] },
      company: { industries: industry ? [industry] : [], keywords: [company || industry || title].filter(Boolean), locations: location ? [location] : [] },
      signals: { include: [] },
      exclusions: { companies: company ? [company] : [], domains: [] },
      maxPerCompany
    });
    setDiscoveryMode('person_first');
    setSearchPreview(null);
    setSelectedSavedSearchId('');
  };

  // Helper system to check if user has already scraped or added a prospect
  const checkIsDuplicate = (input: string) => {
    if (!input || !leads) return false;
    const cleanInput = input.trim();
    const candidate = cleanInput.includes('@')
      ? { contactDetails: { email: cleanInput } }
      : cleanInput.includes('linkedin.com')
        ? { contactDetails: { linkedinUrl: cleanInput } }
        : { fullName: cleanInput };
    const existingKeys = new Set<string>();
    for (const lead of leads) {
      buildProfileDedupeKeys(lead.profile || lead).forEach(k => existingKeys.add(k));
    }
    return hasDuplicateProfile(candidate, existingKeys);
  };

  const handleUrlScrape = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;

    if (checkIsDuplicate(urlInput)) {
      setErrorCode('This prospect is already in Prospects.');
      return;
    }
    
    setLoading(true);
    setErrorCode(null);
    setSuccessMsg(null);
    setInfoMsg(null);
    setSourceLinks([]);

    const taskId = handleTaskAdd('url', urlInput);

    try {
      const response = await fetch('/api/scrape-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urlOrName: urlInput }),
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `Server responded with ${response.status}`);
      }

      const data = await response.json();
      
      if (!data.profile || !data.profile.fullName) {
        throw new Error('A complete public profile could not be found. Try a more specific name or URL.');
      }

      // Check duplicate fallback after scrape
      const email = data.profile.contactDetails?.email;
      const name = data.profile.fullName;
      const linkedin = data.profile.contactDetails?.linkedinUrl;
      if (checkIsDuplicate(name) || (email && checkIsDuplicate(email)) || (linkedin && checkIsDuplicate(linkedin))) {
        throw new Error(`Profile for ${name} already exists in your CRM directory.`);
      }

      const addResult = await handleLeadAdded(data.profile);
      if (!addResult.added) {
        throw new Error(`Profile for ${name} already exists in Prospects.`);
      }
      updateTaskStatus(taskId, 'completed', 1);
      setSuccessMsg(`${data.profile.fullName} was added to Prospects. Review the record before enrichment.`);
      if (data.sourceLinks && data.sourceLinks.length > 0) {
        setSourceLinks(data.sourceLinks);
      }
    } catch (err: any) {
      console.error(err);
      setErrorCode(err.message || 'The profile could not be added.');
      updateTaskStatus(taskId, 'failed', 0);
    } finally {
      setLoading(false);
    }
  };

  const handlePasteScrape = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pastedText.trim().length < 20) {
      setErrorCode('Paste at least a name, headline, and current role before continuing.');
      return;
    }

    setLoading(true);
    setErrorCode(null);
    setSuccessMsg(null);
    setInfoMsg(null);
    setSourceLinks([]);

    const taskId = handleTaskAdd('paste', 'Pasted profile text');

    try {
      const response = await fetch('/api/scrape-pasted', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pastedText }),
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `Server failed with ${response.status}`);
      }

      const data = await response.json();
      
      if (!data.profile || !data.profile.fullName) {
        throw new Error('The pasted text did not include enough information to build a profile.');
      }

      // Pre-save deduplication check
      const email = data.profile.contactDetails?.email;
      const linkedin = data.profile.contactDetails?.linkedinUrl;
      const name = data.profile.fullName;

      if (checkIsDuplicate(name) || (email && checkIsDuplicate(email)) || (linkedin && checkIsDuplicate(linkedin))) {
        throw new Error(`Profile for ${name} already exists in your CRM directory. Skipped saving duplicate.`);
      }

      const addResult = await handleLeadAdded(data.profile);
      if (!addResult.added) {
        throw new Error(`Profile for ${name} already exists in Prospects.`);
      }
      updateTaskStatus(taskId, 'completed', 1);
      setSuccessMsg(`${data.profile.fullName} was added to Prospects. Review the record before enrichment.`);
      setPastedText('');
    } catch (err: any) {
      console.error(err);
      setErrorCode(err.message || 'The profile could not be created from the pasted text.');
      updateTaskStatus(taskId, 'failed', 0);
    } finally {
      setLoading(false);
    }
  };

  const handleLeadDiscovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    if (!findQuery.trim()) return;

    cancelPreviewRequest();
    setLoading(true);
    setErrorCode(null);
    setSuccessMsg(null);
    setCrmDuplicatesFiltered(0);
    setInfoMsg(null);
    setSourceLinks([]);

    const taskId = handleTaskAdd('search', findQuery);
    const sessionId = crypto.randomUUID
      ? crypto.randomUUID()
      : Math.random().toString(36).substring(2) + Date.now().toString(36);
    setCurrentSessionId(sessionId);

    try {
      const excludeUrlsAndEmails: string[] = [];

      const response = await fetch('/api/find-leads?mode=job', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          query: findQuery, 
          limit: leadLimit,
          excludeList: excludeUrlsAndEmails,
          sessionId,
          discoveryMode,
          searchSpec: activeSpec(),
          savedSearchId: selectedSavedSearchId || undefined,
        }),
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `Tavily search server returned error ${response.status}`);
      }

      setInfoMsg('Discovery session started in background. Live progress is streaming below.');
      attachActiveSessionWatcher(sessionId, { taskId, promptQuery: findQuery });
    } catch (err: any) {
      console.error(err);
      setErrorCode(err.message || 'Lead lookup failed.');
      updateTaskStatus(taskId, 'failed', 0);
      setLoading(false);
      setCurrentSessionId(null);
      forgetActiveSession();
    }
  };

  const handleCancelDiscovery = async () => {
    const activeDiscovery = activeDiscoveryRef.current;
    if (!activeDiscovery) return;
    const sessionId = activeDiscovery.sessionId;
    setInfoMsg('Cancelling discovery session...');
    miningTraceStore.disconnect(sessionId);
    try {
      await fetch(`/api/mining-sessions/${sessionId}/cancel`, { method: 'POST' });
    } catch (err) {
      console.error('Failed to cancel mining session:', err);
    }
    try {
      const statusRes = await fetch(`/api/mining-sessions/${sessionId}`);
      if (statusRes.ok) {
        const payload = await statusRes.json();
        const sessionRow = payload.session;
        if (sessionRow?.status === 'cancelled') {
          const stats = sessionRow?.stats || {};
          const savedCount = Number(stats?.persistedCount || 0);
          if (activeDiscovery.pollTimer) {
            clearInterval(activeDiscovery.pollTimer as any);
          }
          if (activeDiscoveryRef.current?.sessionId === sessionId) {
            activeDiscoveryRef.current = null;
          }
          setLoading(false);
          updateTaskStatus(undefined, 'cancelled', savedCount);
          forgetActiveSession();
          await rehydrateLeads(true);
          notifyLeadsUpdated();
          if (savedCount > 0) {
            setInfoMsg(`Discovery cancelled - ${savedCount} prospect${savedCount === 1 ? '' : 's'} ${savedCount === 1 ? 'was' : 'were'} already saved.`);
            triggerToast(`Discovery cancelled. ${savedCount} prospects saved.`, 'info');
          } else {
            setInfoMsg('Lead discovery was cancelled. No new prospects were added.');
            triggerToast('Lead discovery cancelled.', 'info');
          }
          void refreshScoutWorkspace().catch(() => {});
        }
      }
    } catch {
      // If immediate check was still transitioning, the watchTimer interval will handle it.
    }
  };

  const handleResumeInterruptedSession = async (session: ResumableSession) => {
    if (loading) return;
    setFindQuery(session.prompt);
    setLeadLimit(session.requestedLimit);
    setLeadLimitInput(String(session.requestedLimit));
    setLoading(true);
    setErrorCode(null);
    setSuccessMsg(null);
    setInfoMsg(`Resuming mining session "${session.prompt}" from checkpoint...`);
    
    const taskId = handleTaskAdd('search', session.prompt);
    const sessionId = session.id;
    setCurrentSessionId(sessionId);

    try {
      const response = await fetch(`/api/mining-sessions/${sessionId}/resume?mode=job`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `Resume failed with status ${response.status}`);
      }

      setInfoMsg('Resume accepted - the session is running again. Live progress is streaming below.');
      attachActiveSessionWatcher(sessionId, { taskId, promptQuery: session.prompt, isResume: true });
    } catch (err: any) {
      console.error(err);
      setErrorCode(err.message || 'Failed to resume mining session.');
      updateTaskStatus(taskId, 'failed');
      setLoading(false);
      setCurrentSessionId(null);
      forgetActiveSession();
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      {/* Search Input Panels */}
      <Card className="lg:col-span-2 shadow-xl border">
        <CardContent className="p-6">


          <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as typeof activeTab)} className="w-full">
            <TabsList className="grid w-full grid-cols-3 mb-6 h-12">
              <TabsTrigger value="find" disabled={loading} className="text-xs font-bold"><Search className="w-4 h-4 mr-2" aria-hidden="true" /> Search prospects</TabsTrigger>
              <TabsTrigger value="url" disabled={loading} className="text-xs font-bold"><Globe className="w-4 h-4 mr-2" aria-hidden="true" /> Profile lookup</TabsTrigger>
              <TabsTrigger value="paste" disabled={loading} className="text-xs font-bold"><Clipboard className="w-4 h-4 mr-2" aria-hidden="true" /> Paste profile</TabsTrigger>
            </TabsList>

            <TabsContent value="url" className="space-y-4">
              <form
                onSubmit={handleUrlScrape}
                className="space-y-4"
              >
                <div>
                  <label htmlFor="profile-lookup" className="block text-sm font-semibold text-foreground mb-2">
                    LinkedIn URL or professional name
                  </label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <div className="relative flex-1">
                      <Globe className="absolute left-3.5 top-3 h-4 w-4 text-muted-foreground" aria-hidden="true" />
                      <Input
                        id="profile-lookup"
                        type="text"
                        value={urlInput}
                        onChange={(e) => setUrlInput(e.target.value)}
                        placeholder="LinkedIn URL or a specific name and company"
                        disabled={loading}
                        aria-describedby="profile-lookup-help"
                        className="pl-10"
                      />
                    </div>
                    <Button
                      type="submit"
                      disabled={loading || !urlInput.trim()}
                      className="min-w-[140px]"
                    >
                      {loading ? (
                        <RefreshCw className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      ) : (
                        <Sparkles className="w-4 h-4 mr-2" aria-hidden="true" />
                      )}
                      Find profile
                    </Button>
                  </div>
                </div>
              <p id="profile-lookup-help" className="text-sm text-muted-foreground leading-relaxed bg-muted/50 p-3.5 rounded-xl border">
                Apex checks public, LinkedIn-indexed pages and saves supported facts with their sources. It does not sign in to LinkedIn.
              </p>
            </form>
            </TabsContent>

            <TabsContent value="paste" className="space-y-4">
              <form
                onSubmit={handlePasteScrape}
                className="space-y-4"
              >
                <div>
                  <label htmlFor="pasted-profile" className="block text-sm font-semibold text-foreground mb-2">
                    Copied profile or resume text
                  </label>
                  <Textarea
                    id="pasted-profile"
                    value={pastedText}
                    onChange={(e) => setPastedText(e.target.value)}
                    placeholder="Paste the person's name, headline, current role, experience, and any contact details."
                    disabled={loading}
                    rows={8}
                    aria-describedby="pasted-profile-help"
                    className="w-full font-sans"
                  />
                  <p id="pasted-profile-help" className="mt-2 text-sm text-muted-foreground">Apex structures the text into a prospect record; you can review it before enrichment.</p>
                </div>
                <div className="flex justify-end gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setPastedText('')}
                    disabled={loading || !pastedText}
                  >
                    Clear
                  </Button>
                  <Button
                    type="submit"
                    disabled={loading || pastedText.trim().length < 20}
                  >
                    {loading ? (
                      <RefreshCw className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    ) : (
                      <Sparkles className="w-4 h-4 mr-2" aria-hidden="true" />
                    )}
                    Add profile
                  </Button>
                </div>
              </form>
            </TabsContent>

            <TabsContent value="find" className="space-y-4">
              <form
                onSubmit={handleLeadDiscovery}
                className="space-y-4"
              >
                <div>
                  <label htmlFor="prospect-search-brief" className="block text-sm font-semibold text-foreground mb-2">
                    Describe the prospects you want
                  </label>
                  <Textarea
                    id="prospect-search-brief"
                    value={findQuery}
                    onChange={(event) => updateSearchBrief(event.target.value)}
                    placeholder="For example: SaaS founders in Austin at companies with 10-50 employees"
                    disabled={loading}
                    rows={6}
                    aria-describedby="prospect-search-help"
                    className="w-full resize-y text-base leading-relaxed"
                  />
                  <p id="prospect-search-help" className="mt-2 text-sm text-muted-foreground">
                    Apex searches public evidence only. Profile enrichment stays on demand until you review the results.
                  </p>
                  <div className="mt-3 flex flex-wrap items-center gap-2" role="group" aria-label="Example searches">
                    <span className="text-xs font-semibold text-muted-foreground">Try:</span>
                    {QUICK_SEARCH_EXAMPLES.map((example) => (
                      <button
                        key={example.label}
                        type="button"
                        onClick={() => updateSearchBrief(example.brief)}
                        disabled={loading}
                        className="rounded-full border border-primary/30 bg-primary/10 px-3 py-1 text-xs font-semibold text-primary transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none"
                      >
                        {example.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-4 rounded-xl border bg-muted/40 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex-1 space-y-2">
                    <label htmlFor="prospect-count" className="block text-sm font-medium text-foreground">
                      Prospects to find
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        id="prospect-count"
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={200}
                        value={leadLimitInput}
                        onChange={handleLeadLimitInputChange}
                        onBlur={handleLeadLimitInputBlur}
                        disabled={loading}
                        aria-describedby="prospect-count-help"
                        className="w-24 text-base font-semibold"
                      />
                      <div className="flex items-center gap-1.5" role="group" aria-label="Quick select target count">
                        {[10, 20, 50, 100].map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            onClick={() => updateLeadLimit(preset)}
                            disabled={loading}
                            className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-all ${
                              leadLimit === preset
                                ? 'bg-primary text-primary-foreground shadow-sm ring-1 ring-ring'
                                : 'bg-background hover:bg-muted text-muted-foreground border border-input'
                            }`}
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                    </div>
                    <p id="prospect-count-help" className="text-xs text-muted-foreground">
                      Type any target (1-200) or click a quick preset.
                    </p>
                  </div>
                  <Button type="submit" disabled={loading || !findQuery.trim()} className="sm:min-w-44 h-11">
                    {loading ? (
                      <RefreshCw className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    ) : (
                      <Search className="w-4 h-4 mr-2" aria-hidden="true" />
                    )}
                    Search prospects
                  </Button>
                </div>

                <div className="rounded-xl border">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedControls((current) => !current)}
                    aria-expanded={showAdvancedControls}
                    aria-controls="advanced-prospect-search"
                    className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left text-sm font-semibold text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex items-center gap-2"><SlidersHorizontal className="h-4 w-4 text-primary" aria-hidden="true" /> Advanced search options</span>
                    <ChevronDown className={`h-4 w-4 text-muted-foreground transition-transform motion-reduce:transition-none ${showAdvancedControls ? 'rotate-180' : ''}`} aria-hidden="true" />
                  </button>

                  {showAdvancedControls && (
                    <div id="advanced-prospect-search" className="space-y-4 border-t p-4">
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" variant="outline" size="sm" onClick={() => updateSearchBrief(DETAILED_SEARCH_EXAMPLE)} disabled={loading}>
                          <Sparkles className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" /> Use an example
                        </Button>
                        <Button type="button" variant="outline" size="sm" onClick={handlePreviewScout} disabled={loading || !findQuery.trim()}>
                          <Sparkles className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" /> Preview plan
                        </Button>
                        <Button type="button" variant="outline" size="sm" onClick={handleSaveSearch} disabled={loading || !findQuery.trim()}>
                          <Save className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" /> Save search
                        </Button>
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <div>
                          <label htmlFor="discovery-mode" className="mb-1.5 block text-sm font-medium">Search strategy</label>
                          <Select value={discoveryMode} onValueChange={(value) => { cancelPreviewRequest(); setDiscoveryMode(value as typeof discoveryMode); setSearchPreview(null); }} disabled={loading}>
                            <SelectTrigger id="discovery-mode"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="person_first">People first</SelectItem>
                              <SelectItem value="account_first">Companies first</SelectItem>
                              <SelectItem value="signal_first">Recent signals first</SelectItem>
                              <SelectItem value="local_business">Local businesses</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <label htmlFor="saved-search-name" className="mb-1.5 block text-sm font-medium">Search name</label>
                          <Input id="saved-search-name" value={savedSearchName} onChange={(event) => setSavedSearchName(event.target.value)} placeholder="Optional name" disabled={loading} />
                        </div>
                        <div>
                          <label htmlFor="max-per-company" className="mb-1.5 block text-sm font-medium">People per company</label>
                          <Input
                            id="max-per-company"
                            type="number"
                            inputMode="numeric"
                            min={1}
                            max={5}
                            value={maxPerCompanyInput}
                            onChange={handleMaxPerCompanyChange}
                            onBlur={handleMaxPerCompanyBlur}
                            disabled={loading}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label htmlFor="saved-search" className="mb-1.5 block text-sm font-medium">Saved search</label>
                          <Select value={selectedSavedSearchId} onValueChange={(value) => applySavedSearch(value)} disabled={loading || savedSearches.length === 0}>
                            <SelectTrigger id="saved-search"><SelectValue placeholder={savedSearches.length === 0 ? 'No saved searches yet' : 'Choose a saved search'} /></SelectTrigger>
                            <SelectContent>
                              {savedSearches.map((saved) => <SelectItem key={saved.id} value={saved.id}>{saved.name}</SelectItem>)}
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <label htmlFor="lookalike-prospect" className="mb-1.5 block text-sm font-medium">Find similar prospects</label>
                          <Select value="" onValueChange={(value) => handleUseLookalike(value)} disabled={loading || leads.length === 0}>
                            <SelectTrigger id="lookalike-prospect"><SelectValue placeholder="Choose an existing prospect" /></SelectTrigger>
                            <SelectContent>
                              {leads.slice(0, 100).map((lead) => <SelectItem key={lead.id} value={lead.id}>{lead.profile.fullName}{lead.profile.currentCompany ? ` - ${lead.profile.currentCompany}` : ''}</SelectItem>)}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      {providerCapabilities && (
                        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground" aria-label="Provider usage">
                          <Badge variant="outline">Tavily: {providerCapabilities.tavily?.usage?.units || 0}/{providerCapabilities.tavily?.monthlyLimit || 1000} credits</Badge>
                          <Badge variant="outline">Bright Data: {providerCapabilities.brightData?.usage?.units || 0}/{providerCapabilities.brightData?.monthlyUnitLimit || providerCapabilities.brightData?.monthlyLimit || 5000} requests</Badge>
                          <Badge variant="outline">Profile enrichment on demand</Badge>
                        </div>
                      )}
                      {searchPreview?.spec && (
                        <div className="rounded-lg border border-success/20 bg-success/5 p-3 text-sm text-success space-y-1" role="status">
                          <div className="font-semibold">Planned paths: {(searchPreview.tasks || []).map((task: any) => task.lane).filter((lane: string, index: number, lanes: string[]) => lanes.indexOf(lane) === index).join(', ') || 'people'}</div>
                          <div>Using: {[...(searchPreview.spec.person?.includeTitles || []), ...(searchPreview.spec.company?.industries || []), ...(searchPreview.spec.signals?.include || [])].slice(0, 6).join(' / ') || 'your brief'}</div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="rounded-xl border border-primary/20 bg-primary/5 p-4 text-sm text-primary">
                  <span className="font-semibold">Flow:</span> Discover public prospects here, review them in Prospects, then enrich only the records you choose.
                </div>
              </form>

              <ResumableSessionsBanner
                onResumeSession={handleResumeInterruptedSession}
                activeSessionId={activeDiscoveryRef.current?.sessionId}
              />
            </TabsContent>
          </Tabs>

        {loading && currentSessionId && (
          <div className="mt-6 space-y-4" role="status" aria-live="polite">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-foreground flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-primary animate-spin motion-reduce:animate-none" aria-hidden="true" />
                Discovery in progress...
              </span>
              <Button type="button" variant="outline" size="sm" onClick={handleCancelDiscovery} className="h-8 text-xs">
                Cancel
              </Button>
            </div>
            <TraceTerminal sessionId={currentSessionId} />
          </div>
        )}

        <AnimatePresence initial={!shouldReduceMotion}>
          {successMsg && (
            <motion.div
              initial={shouldReduceMotion ? false : { height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={shouldReduceMotion ? undefined : { height: 0, opacity: 0 }}
              className="mt-6 border border-success/20 bg-success/5 p-4 rounded-xl flex gap-3 text-success text-sm"
              role="status"
              aria-live="polite"
            >
              <Check className="w-5 h-5 text-success shrink-0" />
              <div>
                <p className="font-semibold text-success">{successMsg}</p>
                {crmDuplicatesFiltered > 0 && (
                  <div className="mt-2 flex items-center gap-2">
                    <Badge
                      variant="outline"
                      className="border-warning/40 bg-warning/10 text-warning font-mono text-xs py-0.5 px-2.5"
                    >
                      CRM Duplicates Filtered: {crmDuplicatesFiltered}
                    </Badge>
                  </div>
                )}
                {sourceLinks.length > 0 && (
                  <div className="mt-2.5">
                    <span className="text-xs font-semibold text-success block mb-1">Sources</span>
                    <div className="flex flex-wrap gap-2">
                      {sourceLinks.slice(0, 3).map((link, i) => {
                        const safeUri = toSafeHttpUrl(link.uri);
                        if (!safeUri) return null;
                        return (
                          <a
                            key={i}
                            href={safeUri}
                            target="_blank"
                            rel="noreferrer"
                            className="bg-success/10 border border-success/20 hover:bg-success/20 transition-colors motion-reduce:transition-none text-success text-xs px-2.5 py-1 rounded-md flex items-center gap-1 font-medium"
                          >
                            <Globe className="w-3 h-3 text-success" />
                            {link.title.length > 25 ? link.title.substring(0, 25) + '...' : link.title}
                          </a>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </motion.div>
          )}

          {infoMsg && (
            <motion.div
              initial={shouldReduceMotion ? false : { height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={shouldReduceMotion ? undefined : { height: 0, opacity: 0 }}
              className="mt-6 flex gap-3 rounded-xl border border-info/20 bg-info/5 p-4 text-sm text-info"
              role="status"
              aria-live="polite"
            >
              <Info className="h-5 w-5 shrink-0 text-info" aria-hidden="true" />
              <p className="font-semibold">{infoMsg}</p>
            </motion.div>
          )}

          {errorCode && (
            <motion.div
              initial={shouldReduceMotion ? false : { height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={shouldReduceMotion ? undefined : { height: 0, opacity: 0 }}
              className="mt-6 border border-danger/20 bg-danger/5 p-4 rounded-xl flex gap-3 text-danger text-sm"
              role="alert"
            >
              <CircleAlert className="w-5 h-5 text-danger shrink-0" aria-hidden="true" />
              <div>
                <p className="font-semibold text-danger">Could not complete the request</p>
                <p className="mt-0.5 text-danger leading-relaxed text-xs">{errorCode}</p>

              </div>
            </motion.div>
          )}
        </AnimatePresence>
        </CardContent>
      </Card>

      {/* Task Logger and History Center */}
      <Card className="flex flex-col h-full justify-between shadow-xl">
        <CardContent className="p-6 h-full flex flex-col">
          <div>
            <div className="flex items-center justify-between gap-3 border-b pb-3 mb-4">
              <div className="flex items-center gap-2">
                <History className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                <h3 className="text-sm font-bold text-foreground">Recent activity</h3>
              </div>
              <Badge
                variant="outline"
                aria-live="polite"
                className={providerStatus === 'ready'
                  ? 'border-success/30 text-success'
                  : providerStatus === 'missing'
                    ? 'border-warning/30 text-warning'
                    : providerStatus === 'offline'
                      ? 'border-danger/30 text-danger'
                      : 'border-input text-muted-foreground'}
              >
                {providerStatus === 'ready' ? 'Discovery configured' : providerStatus === 'missing' ? 'Discovery setup needed' : providerStatus === 'offline' ? 'Health check unavailable' : 'Checking discovery setup'}
              </Badge>
            </div>
          
          {tasks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-input bg-background/30 px-4 py-8 text-center">
              <History className="mx-auto h-6 w-6 text-muted-foreground" aria-hidden="true" />
              <p className="mt-3 text-sm font-medium text-foreground/80">No activity yet</p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">Profile lookups and prospect searches from this session will appear here.</p>
            </div>
          ) : (
            <ul className="space-y-3 max-h-[280px] overflow-y-auto pr-1" aria-label="Current session activity">
              {tasks.map((task) => (
              <li
                key={task.id} 
                className="p-3 bg-background/60 rounded-xl border border-border flex items-center justify-between text-xs transition-colors motion-reduce:transition-none hover:bg-card"
              >
                <div className="max-w-[70%]">
                  <div className="flex items-center gap-1.5 font-bold text-foreground/80">
                    {task.type === 'url' && <Globe className="w-3.5 h-3.5 text-primary" aria-hidden="true" />}
                    {task.type === 'paste' && <Clipboard className="w-3.5 h-3.5 text-info" aria-hidden="true" />}
                    {task.type === 'search' && <Search className="w-3.5 h-3.5 text-info" aria-hidden="true" />}
                    <span className="truncate">{task.query}</span>
                  </div>
                  <span className="text-xs text-muted-foreground block mt-1">
                    {new Date(task.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                
                <div>
                  {task.status === 'processing' && (
                    <span className="px-2 py-1 bg-warning/10 text-warning ring-1 ring-warning/20 rounded-md flex items-center gap-1 font-bold text-xs animate-pulse motion-reduce:animate-none">
                      <RefreshCw className="w-3 h-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Searching
                    </span>
                  )}
                  {task.status === 'completed' && (
                    <span className="px-2 py-1 bg-success/10 text-success ring-1 ring-success/20 rounded-md flex items-center gap-1 font-bold text-xs">
                      <Check className="w-3 h-3" aria-hidden="true" />
                      {task.resultCount ? `+${task.resultCount} prospects` : 'Done'}
                    </span>
                  )}
                  {task.status === 'failed' && (
                    <span className="px-2 py-1 bg-danger/10 text-danger ring-1 ring-danger/20 rounded-md flex items-center gap-1 font-bold text-xs">
                      <CircleAlert className="w-3 h-3" aria-hidden="true" /> Failed
                    </span>
                  )}
                  {task.status === 'cancelled' && (
                    <span className="flex items-center gap-1 rounded-md bg-info/10 px-2 py-1 text-xs font-bold text-info ring-1 ring-info/20">
                      <Info className="h-3 w-3" aria-hidden="true" /> Cancelled
                    </span>
                  )}
                  {task.status === 'idle' && (
                    <span className="px-2 py-1 bg-muted text-muted-foreground rounded-md font-bold text-xs">
                      Queued
                    </span>
                  )}
                </div>
              </li>
              ))}
            </ul>
          )}
        </div>

        <div className="mt-4 pt-4 border-t border-border/80">
          <div className="bg-primary/5 p-3.5 rounded-xl flex items-start gap-2.5 text-xs text-primary border border-primary/15">
            <Database className="w-4 h-4 text-primary shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <p className="font-semibold text-foreground">Next: review, then enrich</p>
              <p className="text-muted-foreground leading-relaxed mt-0.5">New records go to Prospects first. Review them before running profile enrichment.</p>
            </div>
          </div>
        </div>

        <div className="mt-4 flex justify-end">
          <Button variant="outline" size="sm" onClick={() => setShowLogs(true)} className="gap-2 text-foreground/80">
            <History className="w-4 h-4" aria-hidden="true" /> View search history
          </Button>
        </div>
        </CardContent>
      </Card>

      <Dialog open={showLogs} onOpenChange={setShowLogs}>
        <DialogContent className="grid max-h-[85vh] max-w-4xl grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden border-input bg-card p-0 motion-reduce:animate-none motion-reduce:transition-none">
          <DialogHeader className="border-b border-border bg-card/50 p-4 pr-12 text-left">
            <DialogTitle className="flex items-center gap-2 text-lg text-foreground">
              <History className="w-5 h-5 text-primary" aria-hidden="true" /> Search history
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">Completed and active prospect searches saved by the server.</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 space-y-4 overflow-y-auto p-4 custom-scrollbar">
                {searchLogsLoading ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground" role="status">
                    <RefreshCw className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Loading search history...
                  </div>
                ) : searchLogsError ? (
                  <p className="py-10 text-center text-sm text-danger" role="alert">{searchLogsError}</p>
                ) : searchLogs.length === 0 ? (
                  <div className="py-10 text-center">
                    <History className="mx-auto h-7 w-7 text-muted-foreground" aria-hidden="true" />
                    <p className="mt-3 text-sm font-medium text-foreground/80">No saved searches yet</p>
                    <p className="mt-1 text-xs text-muted-foreground">Run a prospect search and its real server history will appear here.</p>
                  </div>
                ) : (
                  searchLogs.map(log => (
                    <div key={log.id} className={`p-4 rounded-lg border ${log.status === 'success' ? 'border-success/20 bg-success/5' : log.status === 'partial_success' ? 'border-warning/20 bg-warning/5' : log.status === 'running' ? 'border-warning/20 bg-warning/5' : log.status === 'cancelled' ? 'border-info/20 bg-info/5' : log.status === 'interrupted' || log.status === 'cancellation_requested' ? 'border-warning/20 bg-warning/5' : 'border-danger/20 bg-danger/5'}`}>
                      <div className="flex items-start justify-between mb-2">
                        <div className="text-xs text-muted-foreground">{new Date(log.timestamp).toLocaleString()}</div>
                        <Badge variant="outline" className={log.status === 'success' ? 'text-success border-success/30' : log.status === 'partial_success' ? 'text-warning border-warning/30' : log.status === 'running' ? 'text-warning border-warning/30' : log.status === 'cancelled' ? 'text-info border-info/30' : log.status === 'interrupted' || log.status === 'cancellation_requested' ? 'text-warning border-warning/30' : 'text-danger border-danger/30'}>
                          {log.status.toUpperCase()}
                        </Badge>
                      </div>
                      <div className="mb-3">
                        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">Search brief</p>
                        <p className="text-sm text-foreground">{log.prompt}</p>
                      </div>
                      {(log.generatedQueries || []).length > 0 && <div className="mb-3">
                        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">Generated search queries</p>
                        <ul className="list-disc pl-5 space-y-1">
                          {(log.generatedQueries || []).map((q, i) => (
                            <li key={i} className="text-xs text-primary font-mono">{q}</li>
                          ))}
                        </ul>
                      </div>}
                      <div className="flex gap-4 mt-3 pt-3 border-t border-border">
                        {log.status === 'error' ? (
                          <div className="text-xs text-danger"><span className="font-semibold text-danger">Error:</span> {log.errorMessage}</div>
                        ) : log.status === 'running' ? (
                          <div className="text-xs text-warning"><span className="font-semibold text-warning">Running:</span> this search is still in progress.</div>
                        ) : (
                          <>
                            <div className="text-xs text-muted-foreground"><span className="text-foreground/80 font-semibold">{log.rawResultsCount}</span> source results</div>
                            <div className="text-xs text-muted-foreground"><span className="text-success font-semibold">{log.leadsFound}</span> prospects found</div>
                            {Boolean(log.traceSummary?.existingCrmLeadsSkipped || (log as any).existingCrmLeadsSkipped) && (
                              <Badge variant="outline" className="border-warning/30 bg-warning/10 text-warning text-xs py-0 px-2 flex items-center gap-1">
                                CRM Duplicates Filtered: {log.traceSummary?.existingCrmLeadsSkipped || (log as any).existingCrmLeadsSkipped}
                              </Badge>
                            )}
                          </>
                        )}
                      </div>
                      <TraceSummaryViewer
                        traceSummary={log.traceSummary}
                        traceEvents={log.traceEvents || []}
                        status={log.status}
                        isRunning={log.status === 'running'}
                        startedAt={log.traceSummary?.startedAt || log.timestamp}
                        endedAt={log.traceSummary?.endedAt}
                        durationMs={log.traceSummary?.durationMs}
                      />
                      {log.detailedLogs && (
                        <div className="mt-4 pt-3 border-t border-border/50">
                          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Detailed progress</p>
                          <pre className="text-xs text-muted-foreground font-mono bg-background p-3 rounded overflow-x-auto border border-border max-h-64 custom-scrollbar whitespace-pre-wrap">
                            {log.detailedLogs}
                          </pre>
                        </div>
                      )}
                      <DebugLogsViewer debugLogsStr={log.debugLogs} />
                    </div>
                  ))
                )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
