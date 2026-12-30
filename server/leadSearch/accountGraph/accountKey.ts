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
import type { PersonFactCard } from "./icpSpec.js";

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
  "consultant.com",
  "consulting.com",
  "agency.com",
  "founder.com",
  "aiagents.com",
  "automation.com",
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
  /^(?:(?:ai|automation|digital|marketing|growth|sales|business)\s+)*(?:founder|owner|ceo|cto|cmo|coo|cfo|cro|director|consultant|strategist|advisor|adviser|manager|executive|engineer|lead|specialist|freelancer|independent|self[- ]employed)s?$/i;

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

export type DomainProvenance =
  | "explicit"
  | "evidence_url"
  | "verified_scrape"
  | "guessed";

export function resolveCanonicalAccountKey(input: {
  domain?: string | null;
  sourceUrl?: string | null;
  companyName?: string | null;
  country?: string | null;
  fullName?: string | null;
  domainProvenance?: DomainProvenance;
}): ResolvedAccountIdentity | null {
  const displayName = String(input.companyName || "").trim();
  const normPerson = normalizeDedupeValue(input.fullName || "");
  const normRawComp = normalizeDedupeValue(displayName);
  const isSelfName = Boolean(normPerson && normRawComp && normPerson === normRawComp);

  // Preserve legacy callers passing explicit real domains while blocking guessed slugs.
  const allowDomain = input.domainProvenance !== "guessed";
  const rawDom = allowDomain
    ? extractRootDomain(input.domain) || extractRootDomain(input.sourceUrl)
    : null;
  const rootDomain =
    rawDom && !isLikelyFakeSynthesizedDomain(rawDom, displayName)
      ? rawDom
      : null;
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

const GIANT_ENTERPRISE_DOMAINS: ReadonlySet<string> = new Set([
  "ey.com",
  "deloitte.com",
  "pwc.com",
  "kpmg.com",
  "accenture.com",
  "mckinsey.com",
  "bcg.com",
  "bain.com",
  "ibm.com",
  "tcs.com",
  "infosys.com",
  "cognizant.com",
  "capgemini.com",
  "wipro.com",
  "google.com",
  "microsoft.com",
  "amazon.com",
  "meta.com",
  "apple.com",
  "oracle.com",
  "sap.com",
  "salesforce.com",
  "hubspot.com",
]);

const GIANT_ENTERPRISE_NAME_REGEX =
  /^(?:ey|ernst\s*&\s*young|ey\s+consulting|deloitte|pwc|pricewaterhousecoopers|kpmg|accenture|mckinsey|bcg|boston\s+consulting\s+group|bain|ibm|tcs|tata\s+consultancy|infosys|cognizant|capgemini|wipro)$/i;

/**
 * Identifies giant global enterprises so size-capped SMB briefs (e.g. 5-25 employees)
 * never pass Big-4/enterprise employers when size_band is missing.
 */
export function isGiantEnterpriseAccount(
  displayName?: string | null,
  rootDomain?: string | null,
): boolean {
  const dom = extractRootDomain(rootDomain);
  if (dom && GIANT_ENTERPRISE_DOMAINS.has(dom)) return true;
  const name = String(displayName || "").replace(/\s+/g, " ").trim();
  if (name && GIANT_ENTERPRISE_NAME_REGEX.test(name)) return true;
  return false;
}

/**
 * Flags legacy headline-derived fake domains/names imported from pre-v32
 * company_profiles (e.g. "publishedaimlresearcher.com", "helpingservicebusinessesturnaiinto.com").
 */
export function isSynthesizedJunkAccount(
  displayName?: string | null,
  rootDomain?: string | null,
): boolean {
  const name = String(displayName || "").trim();
  if (name.includes("...") || /\bpublished\s+ai\/ml\s+researcher\b/i.test(name)) {
    return true;
  }
  const dom = extractRootDomain(rootDomain);
  if (dom) {
    const stem = dom.split(".")[0].replace(/-/g, "");
    if (
      stem.length >= 20 &&
      /(?:researcher|helping|building|automationfor|turnaiinto|developmentand|strategyand|agencyuk|consultingservices|marketingresults|customsoftware)/i.test(stem)
    ) {
      return true;
    }
  }
  return false;
}

const REAL_TLD_DOUBLE_ALLOWLIST = new Set(["intercom.com"]);

/**
 * Flags slug-synthesized domains (e.g. "DraftClicks.com" -> "draftclickscom.com",
 * "Hybrid Ai Solutions PTY LTD" -> "hybridaipty.com", or len>=25 compacted display names).
 */
export function isLikelyFakeSynthesizedDomain(
  rootDomain?: string | null,
  displayName?: string | null,
): boolean {
  const dom = extractRootDomain(rootDomain);
  if (!dom || REAL_TLD_DOUBLE_ALLOWLIST.has(dom)) return false;
  const name = String(displayName || "").trim();
  const stem = dom.split(".")[0].toLowerCase().replace(/-/g, "");
  if (/\.com$/i.test(dom) && /(?:com|ptyltd|pty|llc|inc)$/i.test(stem) && /(?:\.com|\bpty\b|\bpty\.?\s*ltd\b)/i.test(name)) {
    return true;
  }
  if (/\.com$/i.test(dom) && stem.endsWith("com") && stem.length >= 8 && /\.com\b/i.test(name)) {
    return true;
  }
  const compactName = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (dom.length >= 25 && dom.endsWith(".com") && compactName.length >= 16 && stem === compactName) {
    return true;
  }
  return false;
}

/**
 * Normalizes freeform headcount strings or numeric estimates to icpSpec bands.
 */
export function normalizeSizeBand(raw?: unknown): "1-10" | "11-50" | "51-200" | "201+" | null {
  const s = String(raw ?? "").trim();
  if (!s || /^(?:unknown|n\/a|none|null|-)$/i.test(s)) return null;
  if (/^(?:1-10|11-50|51-200|201\+)$/.test(s)) return s as "1-10" | "11-50" | "51-200" | "201+";
  const range = s.match(/(\d{1,5})\s*(?:[-\u2013\u2014]|\bto\b)\s*(\d{1,5})/i);
  if (range) {
    const hi = Number(range[2]);
    if (Number.isFinite(hi) && hi > 0) {
      if (hi <= 10) return "1-10";
      if (hi <= 50) return "11-50";
      if (hi <= 200) return "51-200";
      return "201+";
    }
  }
  const single = s.match(/\b(\d{1,5})\s*\+?\s*(?:employees?|staff|people|team\s+members?)?\b/i);
  if (single) {
    const n = Number(single[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 100000) {
      if (n <= 10) return "1-10";
      if (n <= 50) return "11-50";
      if (n <= 200) return "51-200";
      return "201+";
    }
  }
  return null;
}

export type HqCountryResolution = {
  country: string | null;
  source: "cctld" | "name_marker" | "attribution" | "lead_majority" | "none";
  rank: number;
};

const CCTLD_COUNTRY_MAP: Array<[RegExp, string]> = [
  [/\.co\.uk$|\.uk$/i, "UK"],
  [/\.com\.au$|\.au$/i, "Australia"],
  [/\.ca$/i, "Canada"],
  [/\.de$/i, "Germany"],
  [/\.ie$/i, "Ireland"],
  [/\.co\.nz$|\.nz$/i, "New Zealand"],
  [/\.sg$/i, "Singapore"],
  [/\.in$/i, "India"],
  [/\.fr$/i, "France"],
  [/\.nl$/i, "Netherlands"],
];

/**
 * Precedence-ordered HQ country resolver:
 *   4: verified ccTLD
 *   3: strong legal/name marker (Pty Ltd, explicit UK/Australia/Canada/GmbH)
 *   2: quote-verified structured attribution / site-probe HQ
 *   1: strict majority vote across linked leads (ties return null, never first-wins)
 */
export function resolveAccountHqCountry(input: {
  verifiedRootDomain?: string | null;
  displayName?: string | null;
  attributionHqCountry?: string | null;
  leadCountries?: Array<string | null | undefined>;
}): HqCountryResolution {
  const dom = extractRootDomain(input.verifiedRootDomain);
  if (dom) {
    for (const [re, label] of CCTLD_COUNTRY_MAP) {
      if (re.test(dom)) return { country: label, source: "cctld", rank: 4 };
    }
  }
  const name = String(input.displayName || "").trim();
  if (name) {
    if (/\bpty\.?\s*ltd\b|\baustralia\b/i.test(name)) {
      return { country: "Australia", source: "name_marker", rank: 3 };
    }
    if (/\b(?:uk|united\s+kingdom)\b/i.test(name)) {
      return { country: "UK", source: "name_marker", rank: 3 };
    }
    if (/\bgmbh\b|\bgermany\b/i.test(name)) {
      return { country: "Germany", source: "name_marker", rank: 3 };
    }
    if (/\bcanada\b/i.test(name)) {
      return { country: "Canada", source: "name_marker", rank: 3 };
    }
  }
  const attr = normalizeGeoCountry(input.attributionHqCountry);
  if (attr) return { country: attr, source: "attribution", rank: 2 };

  const counts = new Map<string, number>();
  for (const raw of input.leadCountries || []) {
    const c = normalizeGeoCountry(raw);
    if (!c) continue;
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  if (counts.size > 0) {
    const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    if (sorted.length === 1 || sorted[0][1] > sorted[1][1]) {
      return { country: sorted[0][0], source: "lead_majority", rank: 1 };
    }
  }
  return { country: null, source: "none", rank: 0 };
}

export function classifyTitleToSeniority(
  title?: string | null,
): PersonFactCard["roleSeniority"] {
  const t = String(title || "").trim();
  if (!t) return "unknown";
  if (/\b(founder|co-?founder|founding)\b/i.test(t)) return "founder";
  if (/\b(ceo|cto|cmo|coo|cfo|cro|chief\s+\w+)\b/i.test(t)) return "c_suite";
  if (/\b(owner|co-?owner|managing\s+partner|general\s+partner|partner|proprietor|president)\b/i.test(t)) return "owner_partner";
  if (/\b(vp|vice\s+president)\b/i.test(t)) return "vp";
  if (/\b(managing\s+director|director)\b/i.test(t)) return "director";
  if (/\bhead\s+of\b/i.test(t)) return "head";
  if (/\b(intern|student|trainee|apprentice|sdr|bdr|account\s+executive|recruiter|engineer|developer|designer|specialist|analyst|coordinator|assistant)\b/i.test(t)) return "ic";
  if (/\bmanager\b/i.test(t)) return "manager";
  return "unknown";
}
