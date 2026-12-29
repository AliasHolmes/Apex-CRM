export type LinkedInUrlLivenessStatus = "live" | "dead" | "unknown";

export interface LinkedInLivenessResult {
  url: string;
  status: LinkedInUrlLivenessStatus;
  httpStatus?: number;
}

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_CONCURRENCY = 4;

/**
 * Plain HTTP liveness check for LinkedIn profile URLs.
 *
 * Explicitly does NOT bypass bot checks, CAPTCHAs, or authwalls:
 * - No cookies, no stealth headers, no redirects followed automatically.
 * - Flags "dead" ONLY on explicit HTTP 404 / 410 or a Location redirect to /404.
 * - Treats 403 / 999 / 429 / timeouts / network errors as "unknown" so valid
 *   profiles behind LinkedIn's bot wall are never dropped or falsely flagged.
 */
export async function probeLinkedInUrlLiveness(
  rawUrl: string,
  options?: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<LinkedInLivenessResult> {
  const url = String(rawUrl || "").trim();
  if (!url || !/^https?:\/\/(?:www\.)?linkedin\.com\/in\/[^/?#]+/i.test(url)) {
    return { url, status: "unknown" };
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { url, status: "unknown" };
  }

  const timeoutMs = Math.max(500, Math.min(10_000, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  const tryMethod = async (method: "HEAD" | "GET"): Promise<LinkedInLivenessResult | "fallback_get"> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        return { url, status: "unknown" };
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const res = await fetchImpl(url, {
        method,
        redirect: "manual",
        signal: controller.signal,
      });
      const code = Number(res.status || 0);
      // Release keep-alive socket immediately on body-carrying responses (e.g. GET fallback).
      if (typeof (res as any)?.body?.cancel === "function") {
        (res as any).body.cancel().catch(() => {});
      }
      if (code === 404 || code === 410) {
        return { url, status: "dead", httpStatus: code };
      }
      if (code >= 300 && code < 400) {
        const loc = String(res.headers?.get?.("location") || "").toLowerCase();
        if (/\/404(?:\/|\?|#|$)/.test(loc)) {
          return { url, status: "dead", httpStatus: code };
        }
        return { url, status: "unknown", httpStatus: code };
      }
      if (code === 405 && method === "HEAD") {
        return "fallback_get";
      }
      if (code >= 200 && code < 300) {
        return { url, status: "live", httpStatus: code };
      }
      // 403, 999, 429, 5xx, etc. -> unknown (never bypass bot walls)
      return { url, status: "unknown", httpStatus: code };
    } catch {
      return { url, status: "unknown" };
    } finally {
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    }
  };

  const headOutcome = await tryMethod("HEAD");
  if (headOutcome === "fallback_get") {
    const getOutcome = await tryMethod("GET");
    return getOutcome === "fallback_get" ? { url, status: "unknown" } : getOutcome;
  }
  return headOutcome;
}

export function isLinkedInLivenessCheckEnabled(): boolean {
  // Default OFF: LinkedIn blocks unauthenticated HEAD/GET probes with HTTP 999
  // (confirmed 20/20 unknown on both d7253676 and a3a53bd6). Opt in explicitly.
  const raw = String(process.env.LINKEDIN_LIVENESS_CHECK_ENABLED ?? "false")
    .trim()
    .toLowerCase();
  return raw === "true" || raw === "1" || raw === "on";
}

/**
 * Annotates final leads in-place with contactDetails.linkedinUrlStatus.
 * Bounded to at most 20 leads with low concurrency to avoid slowing persistence.
 */
export async function annotateLeadsLinkedInLiveness(
  leads: Array<Record<string, any>>,
  options?: {
    enabled?: boolean;
    maxLeads?: number;
    concurrency?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    logEvent?: (msg: string) => void;
  },
): Promise<{ checked: number; live: number; dead: number; unknown: number }> {
  const enabled = options?.enabled ?? isLinkedInLivenessCheckEnabled();
  const stats = { checked: 0, live: 0, dead: 0, unknown: 0 };
  if (!enabled || !Array.isArray(leads) || leads.length === 0) {
    return stats;
  }

  const maxLeads = Math.max(1, Math.min(20, options?.maxLeads ?? 20));
  const targets = leads.slice(0, maxLeads).filter((lead) => {
    const url = lead?.contactDetails?.linkedinUrl || lead?.profile?.contactDetails?.linkedinUrl;
    return typeof url === "string" && /^https?:\/\/(?:www\.)?linkedin\.com\/in\/[^/?#]+/i.test(url.trim());
  });
  if (targets.length === 0) return stats;

  const concurrency = Math.max(1, Math.min(6, options?.concurrency ?? DEFAULT_CONCURRENCY));
  let cursor = 0;

  const worker = async () => {
    while (cursor < targets.length) {
      if (options?.signal?.aborted) break;
      const idx = cursor++;
      const lead = targets[idx];
      const details = lead.contactDetails || lead.profile?.contactDetails;
      const url = String(details?.linkedinUrl || "").trim();
      if (!details || !url) continue;
      const result = await probeLinkedInUrlLiveness(url, {
        timeoutMs: options?.timeoutMs,
        fetchImpl: options?.fetchImpl,
        signal: options?.signal,
      });
      details.linkedinUrlStatus = result.status;
      stats.checked++;
      stats[result.status]++;
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()),
  );

  if (options?.logEvent && stats.checked > 0) {
    options.logEvent(
      `[LinkedIn Liveness] Checked ${stats.checked} final URL(s): ${stats.live} live, ${stats.dead} dead (404/410), ${stats.unknown} unknown.`,
    );
  }
  return stats;
}
