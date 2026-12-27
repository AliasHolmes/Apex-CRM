/**
 * Canonical Account Identity & Blocklist Module (Schema v32).
 *
 * Guarantees every company entity resolves to a single stable account_id:
 *   1. Verified root domain  -> "dom:<root_domain>"
 *   2. Clean normalized name -> "org:<canonical_name>|<country_or_global>"
 *   3. Otherwise             -> null (routes to independent_practice / account_unknown)
 *
 * Blocks known directory/job-board/city/junk pollution observed in legacy
 * discovered_companies (e.g. "Dublin", "revenuebase", "Built In NYC", "cambridge").
 */
import {
  ALL_OBSERVATION_BLOCKED_DOMAINS,
  PUBLIC_EMAIL_DOMAINS,
} from "../domainBlocklists.js";
import { ALL_KNOWN_METROS, AMBIGUOUS_METRO_NAMES } from "../prospectContract.js";
import { canonicalCountryLabel } from "../geo.js";
import { resolveGeo } from "../queryUnderstanding.js";
import {
  normalizeCompanyName,
  normalizeDedupeValue,
} from "../../../src/utils/leadDedupe.js";

const BLOCKED_DOMAIN_SET: ReadonlySet<string> = new Set([
  ...ALL_OBSERVATION_BLOCKED_DOMAINS.map((d) => d.toLowerCase()),
  ...PUBLIC_EMAIL_DOMAINS.map((d) => d.toLowerCase()),
  "linkedin.com",
  "facebook.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "tiktok.com",
  "youtube.com",
  "github.com",
  "glassdoor.com",
  "crunchbase.com",
  "revenuebase.ai",
  "revenuebase.net",
  "dictionary.cambridge.org",
  "cambridge.org",
  "ycombinator.com",
  "builtinnyc.com",
  "harnham.com",
  "openai.com",
  "n8n.io",
]);

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "co.in",
  "com.br",
  "com.sg",
  "co.za",
  "com.mx",
]);

const BLOCKED_NAME_REGEX =
  /\b(?:roles?|responsibilities|job\s+boards?|careers?|hiring|apply|jobs|opportunit(?:y|ies)|internships?|requirements?|test\s+agency|dictionary|wikipedia|directory|blog|partner\s+directory|solutions\s+partner|gtm\s+engineering|case\s+stud(?:y|ies)|revenuebase|built\s+in\s+[a-z]+|cambridge\s+dictionary|y\s*combinator|ycombinator|harnham)\b/i;

const MEGA_PLATFORM_NAMES = new Set([
  "openai",
  "google",
  "microsoft",
  "amazon",
  "meta",
  "apple",
  "netflix",
  "n8n",
  "zapier",
  "hubspot",
  "salesforce",
  "clay",
  "linkedin",
  "github",
  "notion",
  "airtable",
  "slack",
  "shopify",
  "stripe",
  "ibm",
  "oracle",
  "sap",
  "cambridge",
  "revenuebase",
  "harnham",
  "ycombinator",
]);

const CITY_NAME_SET: ReadonlySet<string> = new Set(
  ALL_KNOWN_METROS.map((m) => m.toLowerCase()).filter(
    (m) => !AMBIGUOUS_METRO_NAMES.has(m),
  ),
);

const BARE_ROLE_REGEX =
  /^(?:founder|owner|ceo|cto|cmo|coo|cfo|cro|director|consultant|manager|executive|engineer|lead|specialist|freelancer|independent|self[- ]employed)s?$/i;

export function extractRootDomain(rawUrlOrDomain?: string | null): string | null {
  const raw = String(rawUrlOrDomain || "").trim().toLowerCase();
  if (!raw) return null;
  let host = raw;
  try {
    if (host.includes("://")) {
      host = new URL(host).hostname;
    } else {
      host = host.split(/[/?#]/)[0];
    }
  } catch {
    host = host.replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
  }
  host = host.replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "");
  if (!host || !host.includes(".") || !/^[a-z0-9.-]+$/.test(host)) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;

  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  const lastTwo = labels.slice(-2).join(".");
  const root =
    labels.length >= 3 && MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)
      ? labels.slice(-3).join(".")
      : lastTwo;

  if (BLOCKED_DOMAIN_SET.has(root) || BLOCKED_DOMAIN_SET.has(host)) return null;
  return root;
}

export function isBlockedAccountNameOrDomain(
  name?: string | null,
  domain?: string | null,
): boolean {
  const rawName = String(name || "").trim();
  const cleanDomain = String(domain || "").trim().toLowerCase();
  if (cleanDomain && !extractRootDomain(cleanDomain)) {
    return true;
  }
  if (!rawName) return !cleanDomain;
  if (rawName.length < 2 || rawName.length > 90) return true;
  if (!/[a-zA-Z]/.test(rawName)) return true;
  if (BLOCKED_NAME_REGEX.test(rawName)) return true;
  if (BARE_ROLE_REGEX.test(rawName)) return true;
  const lower = rawName.toLowerCase();
  if (CITY_NAME_SET.has(lower)) return true;
  const norm = normalizeCompanyName(rawName);
  if (norm && MEGA_PLATFORM_NAMES.has(norm) && !cleanDomain) return true;
  if (MEGA_PLATFORM_NAMES.has(lower) && !cleanDomain) return true;
  // Unspaced all-lowercase handles like "steadythreadmedia" when no verified domain exists
  if (!cleanDomain && /^[a-z0-9]{11,}$/.test(rawName)) return true;
  return false;
}

export type ResolvedAccountIdentity = {
  accountId: string;
  rootDomain: string | null;
  canonicalName: string;
  displayName: string;
  hqCountry: string | null;
};

export function resolveCanonicalAccountKey(input: {
  domain?: string | null;
  sourceUrl?: string | null;
  companyName?: string | null;
  country?: string | null;
  fullName?: string | null;
}): ResolvedAccountIdentity | null {
  const displayName = String(input.companyName || "").trim();
  const normPerson = normalizeDedupeValue(input.fullName || "");
  const normRawComp = normalizeDedupeValue(displayName);
  const isSelfName = Boolean(normPerson && normRawComp && normPerson === normRawComp);

  const rootDomain =
    extractRootDomain(input.domain) || extractRootDomain(input.sourceUrl);
  const hqCountry = input.country
    ? String(input.country).trim().toUpperCase().slice(0, 32)
    : null;

  const usableDisplay = isSelfName ? "" : displayName;
  const canonicalName = usableDisplay ? normalizeCompanyName(usableDisplay) : "";

  if (rootDomain) {
    // Reject obvious blocked domains already filtered by extractRootDomain
    const nameForDomain =
      usableDisplay && !isBlockedAccountNameOrDomain(usableDisplay, rootDomain)
        ? usableDisplay
        : rootDomain;
    const canonForDomain =
      canonicalName || normalizeCompanyName(rootDomain.split(".")[0]) || rootDomain;
    return {
      accountId: `dom:${rootDomain}`,
      rootDomain,
      canonicalName: canonForDomain,
      displayName: nameForDomain,
      hqCountry,
    };
  }

  if (!usableDisplay || isBlockedAccountNameOrDomain(usableDisplay, null)) {
    return null;
  }
  if (!canonicalName || canonicalName.length < 2) return null;

  const geoBucket = hqCountry ? hqCountry.toLowerCase().replace(/[^a-z0-9]+/g, "_") : "global";
  return {
    accountId: `org:${canonicalName.replace(/\s+/g, "_")}|${geoBucket}`,
    rootDomain: null,
    canonicalName,
    displayName: usableDisplay,
    hqCountry,
  };
}

export const KNOWN_TOOL_KEYS: ReadonlySet<string> = new Set([
  "clay",
  "instantly",
  "smartlead",
  "hubspot",
  "salesforce",
  "n8n",
  "zapier",
  "supabase",
  "shopify",
  "klaviyo",
  "notion",
  "airtable",
  "quickbooks",
  "sap",
  "epic",
  "clio",
  "apollo",
  "make",
  "langgraph",
  "python",
]);

const SUBDOMAIN_LEGACY_LABELS: Record<string, string> = {
  US: "USA",
  GB: "UK",
  UK: "UK",
};

const NON_COUNTRY_SUBDOMAINS = new Set(["WW", "EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);
const regionDisplayNames = new Intl.DisplayNames(["en"], { type: "region" });

/**
 * Single source of truth for normalizing legacy business_model labels across
 * backfill, hybrid sync, and Account-First graph writes.
 */
export function normalizeBusinessModelLabel(raw: unknown): string | null {
  const val = String(raw || "").trim().toLowerCase();
  if (!val || val === "unverified" || val === "unrelated" || val === "unknown") {
    return null;
  }
  if (val === "client_services_agency" || val === "agency" || val === "b2b_agency") {
    return "b2b_services";
  }
  if (val === "software_saas" || val === "saas") {
    return "software_product";
  }
  return val;
}

/**
 * Maps ISO 2-letter codes (e.g. "IE", "FR", "GB", "US"), aliases, and full names
 * onto geo.ts canonical labels ("USA", "UK", "Ireland", "France", ...).
 */
export function normalizeGeoCountry(raw?: string | null): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper) && !NON_COUNTRY_SUBDOMAINS.has(upper)) {
    if (SUBDOMAIN_LEGACY_LABELS[upper]) return SUBDOMAIN_LEGACY_LABELS[upper];
    try {
      const display = regionDisplayNames.of(upper);
      if (display && display !== upper) return display;
    } catch {
      // fall through to canonicalCountryLabel
    }
  }
  const direct = canonicalCountryLabel(trimmed);
  if (direct) return direct;
  return trimmed;
}

/**
 * Infers a canonical country label from a person/company location string,
 * falling back to the xx.linkedin.com regional subdomain when available.
 */
export function inferCountryFromLocationOrLinkedIn(
  location?: string | null,
  linkedinUrl?: string | null,
): string | null {
  const loc = String(location || "").trim();
  if (loc) {
    if (
      /\b(?:new\s+jersey|jersey\s+city|new\s+york|san\s+francisco|los\s+angeles|austin|chicago|boston|seattle|miami|dallas|denver|atlanta|houston|phoenix)\b/i.test(loc) &&
      !/\b(?:uk|united\s+kingdom|canada|australia)\b/i.test(loc)
    ) {
      return "USA";
    }
    const geo = resolveGeo(loc);
    if (geo.countryAnchor) return geo.countryAnchor;
  }
  const li = String(linkedinUrl || "").trim();
  const sub = li.match(/^https?:\/\/([a-z]{2})\.linkedin\.com/i)?.[1]?.toUpperCase();
  if (sub && !NON_COUNTRY_SUBDOMAINS.has(sub)) {
    return normalizeGeoCountry(sub);
  }
  return null;
}
