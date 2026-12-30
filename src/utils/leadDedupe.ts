import type { LinkedInProfile } from '../types';
import { GENERIC_EMAIL_DOMAINS } from './emailDomains';

export const escapeRegExp = (str: string) =>
  String(str || '').replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
export const escapeRegex = escapeRegExp;

export const normalizeWhitespace = (value?: string): string =>
  String(value || '').replace(/\s+/g, ' ').trim();

export const normalizeDedupeValue = (value?: string) =>
  (typeof value === 'string' ? value : '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '')
    .trim();

/**
 * Normalize a company name for conservative matching and deduplication.
 * Trailing international legal suffixes are removed; descriptive brand words are retained.
 */
export function normalizeCompanyName(name?: string): string {
  let normalized = String(name || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const legalSuffix = /\s+(?:llc|inc|incorporated|ltd|limited|co|company|corp|corporation|gmbh|pty|plc|llp|b\s*v|s\s*a|s\s*r\s*l|s\s*a\s*s|s\s*l|ag|pte\s*ltd|sdn\s*bhd|sp\s*z\s*o\s*o|aps|pty\s*ltd|uk|usa|us|emea|apac|global|hq|holdings|group)$/;
  while (legalSuffix.test(normalized)) {
    normalized = normalized.replace(legalSuffix, '').trim();
  }
  return normalized;
}

export const COMPANY_LEGAL_AND_BIZ_SUFFIXES_REGEX =
  /\b(?:inc|llc|ltd|corp|corporation|gmbh|co|company|group|holdings|services|solutions|agency|consulting)\b\.?/gi;

export function unwrapRedirectUrl(rawUrl?: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let current = rawUrl.trim();

  if (current.startsWith('/goto?') || current.startsWith('/url?')) {
    current = `https://brightdata.com${current}`;
  }

  for (let iter = 0; iter < 3; iter++) {
    const redirectParamMatch =
      current.match(/[?&](?:url|q|dest|target|redirect_to|redirect_url)=([^&]+)/i) ||
      current.match(/\/goto\?url=([^&]+)/i);

    if (redirectParamMatch && redirectParamMatch[1]) {
      try {
        const decoded = decodeURIComponent(redirectParamMatch[1]);
        if (decoded && (decoded.startsWith('http') || decoded.includes('linkedin.com') || decoded.startsWith('/'))) {
          current = decoded.startsWith('/') ? `https://brightdata.com${decoded}` : decoded;
          continue;
        }
      } catch {}
    }

    if (current.includes('%2F')) {
      try {
        const decoded = decodeURIComponent(current);
        if (/linkedin\.com/i.test(decoded)) {
          const match = decoded.match(/(https?:\/\/[^\s"'<>)]*linkedin\.com[^\s"'<>)]*)/i);
          if (match && match[1]) {
            current = match[1];
            continue;
          }
        }
      } catch {}
    }

    break;
  }

  // Reject unresolvable redirect wrappers (e.g. BrightData/Google opaque ad tokens like /goto?url=CAES...)
  if (
    /^https?:\/\/(?:[a-z0-9-]+\.)*brightdata\.(?:com|io)\/goto(?:\?|$)/i.test(current) ||
    /^\/goto(?:\?|$)/i.test(current) ||
    /^https?:\/\/(?:[a-z0-9-]+\.)*google\.[a-z.]+\/url\?(?:.*&)?(?:url|q)=/i.test(current)
  ) {
    return '';
  }

  return current;
}

const RESERVED_LINKEDIN_PATHS = new Set([
  'feed', 'posts', 'pulse', 'in', 'jobs', 'company', 'school', 'learning',
  'groups', 'events', 'login', 'signup', 'help', 'about', 'legal', 'search',
  'home', 'messaging', 'notifications', 'newsletters', 'mwlite', 'check', 'biz',
  'activity', 'salary', 'showcase', 'services', 'hire', 'profinder'
]);

export function isValidLinkedInHandle(handle: string): boolean {
  if (!handle || typeof handle !== 'string') return false;
  const clean = handle.trim().replace(/[.,;:)\]]+$/, '').toLowerCase();
  if (clean.length < 2 || clean.length > 100) return false;
  if (RESERVED_LINKEDIN_PATHS.has(clean)) return false;
  if (/^activity(?:[-_]|\b)/i.test(clean)) return false;
  if (/^\d+$/.test(clean)) return false;
  // Reject website domains, top-level domain extensions, or URLs in handle
  if (/\.(?:com|org|net|io|ai|co|app|tech|dev|edu|gov|xyz|biz|info|de|uk|ca|fr|in|me|online|site)$/i.test(clean)) return false;
  return /^[a-z0-9\u0080-\uffff](?:[a-z0-9_.\u0080-\uffff-]*[a-z0-9\u0080-\uffff])?$/i.test(clean);
}

export const getLinkedInHandle = (url?: string) => {
  const unwrapped = unwrapRedirectUrl(url);
  const normalized = normalizeDedupeValue(unwrapped);
  const match = normalized.match(/linkedin\.com\/in\/([^/?#]+)/i);
  if (match?.[1]) {
    let rawSegment = match[1];
    try {
      rawSegment = decodeURIComponent(rawSegment);
    } catch {}
    rawSegment = rawSegment.replace(/[.,;:)\]]+$/, '').trim();
    const handle = rawSegment.toLowerCase();
    if (isValidLinkedInHandle(handle)) return handle;
  }

  const postMatch = normalized.match(/linkedin\.com\/posts\/([^/?#]+)/i);
  if (postMatch?.[1]) {
    let segment = postMatch[1];
    if (segment.includes('_')) {
      segment = segment.split('_')[0];
    } else if (segment.includes('-activity-')) {
      segment = segment.split('-activity-')[0];
    } else if (/-activity$/i.test(segment)) {
      segment = segment.replace(/-activity$/i, '');
    }
    const handle = segment.toLowerCase();
    if (isValidLinkedInHandle(handle)) return handle;
  }

  const pulseMatch = normalized.match(/linkedin\.com\/pulse\/([^/?#]+)/i);
  if (pulseMatch?.[1]) {
    const segment = pulseMatch[1];
    if (isValidLinkedInHandle(segment)) return segment.toLowerCase();
  }

  if (normalized && !normalized.includes('/') && !normalized.includes('linkedin.com') && isValidLinkedInHandle(normalized)) {
    return normalized;
  }
  return '';
};

/**
 * The stable identity used for a real LinkedIn public profile. This is
 * deliberately narrower than getLinkedInHandle(): a bare string may be useful
 * for search inputs, but it must never become a persisted identity key.
 */
export const canonicalLinkedInIdentity = (url?: string) => {
  const unwrapped = unwrapRedirectUrl(url);
  const normalized = normalizeDedupeValue(unwrapped);
  if (!/linkedin\.com\/(?:in|posts|pulse)\//i.test(normalized)) return '';
  const handle = getLinkedInHandle(unwrapped);
  return handle ? `linkedin:${handle}` : '';
};

export const getProfileDomain = (input?: Partial<LinkedInProfile> | Record<string, any>) => {
  if (!input || typeof input !== 'object') return '';
  const record = input as Record<string, any>;
  const p = record.profile && typeof record.profile === 'object' ? (record.profile as Record<string, any>) : record;
  const cd = (p.contactDetails && typeof p.contactDetails === 'object' ? p.contactDetails : undefined) ||
             (record.contactDetails && typeof record.contactDetails === 'object' ? record.contactDetails : {});
  const website = cd.website || record.website || p.website;
  if (website) return normalizeDedupeValue(website).split('/')[0];
  const email = cd.email || record.email || p.email;
  if (email && typeof email === 'string' && email.includes('@')) {
    const domain = email.toLowerCase().split('@')[1];
    if (domain && !GENERIC_EMAIL_DOMAINS.has(domain)) {
      return domain;
    }
  }
  return '';
};

export const getLeadLinkedInUrl = (input?: Partial<LinkedInProfile> | Record<string, any> | null): string => {
  if (!input || typeof input !== 'object') return '';
  const record = input as Record<string, any>;
  const p = record.profile && typeof record.profile === 'object' ? (record.profile as Record<string, any>) : undefined;
  return (
    p?.contactDetails?.linkedinUrl ||
    record.contactDetails?.linkedinUrl ||
    p?.linkedinUrl ||
    record.linkedinUrl ||
    p?.sourceUrl ||
    record.sourceUrl ||
    record.evidence?.sourceUrl ||
    p?.url ||
    record.url ||
    ''
  );
};

export const buildProfileDedupeKeys = (input?: Partial<LinkedInProfile> | Record<string, any>) => {
  if (!input || typeof input !== 'object') return new Set<string>();
  const record = input as Record<string, any>;
  const p = record.profile && typeof record.profile === 'object' ? (record.profile as Record<string, any>) : record;
  const cd = (p.contactDetails && typeof p.contactDetails === 'object' ? p.contactDetails : undefined) ||
             (record.contactDetails && typeof record.contactDetails === 'object' ? record.contactDetails : {});
  const email = normalizeDedupeValue(cd.email || record.email || p.email);
  const linkedinIdentity = canonicalLinkedInIdentity(getLeadLinkedInUrl(input));
  const name = normalizeDedupeValue(p.fullName || record.fullName || p.name || record.name);
  const company = normalizeCompanyName(p.currentCompany || record.currentCompany || p.company || record.company);
  const domain = getProfileDomain(input);

  const keys = new Set<string>();
  if (email) keys.add(`email:${email}`);
  if (linkedinIdentity) keys.add(linkedinIdentity);
  // A real LinkedIn profile is the authoritative person identity. Name and
  // company fallbacks are only for profiles without that stable identifier.
  if (!linkedinIdentity && name && company) keys.add(`name_company:${name}::${company}`);
  if (!linkedinIdentity && name && domain) keys.add(`name_domain:${name}::${domain}`);
  return keys;
};

export const hasDuplicateProfile = (profile: Partial<LinkedInProfile> | Record<string, any>, existingKeys: Set<string>) => {
  for (const key of buildProfileDedupeKeys(profile)) {
    if (existingKeys.has(key)) return true;
  }
  return false;
};

/**
 * Canonical identity keys, mirroring `buildLeadIdentityKeys` in server/db.ts exactly (same
 * field reads, same normalization). The server persists these in `lead_identities` and
 * decides duplicates from them, so the client has to derive the same set to predict what
 * POST /leads/bulk will do.
 */
export const buildCanonicalIdentityKeys = (input: any): Set<string> => {
  const keys = new Set<string>();
  if (!input || typeof input !== 'object') return keys;
  const record = input as Record<string, any>;

  const linkedinIdentity = canonicalLinkedInIdentity(getLeadLinkedInUrl(input));
  if (linkedinIdentity) keys.add(linkedinIdentity);

  const email = normalizeDedupeValue(
    record?.profile?.contactDetails?.email ||
    record?.contactDetails?.email ||
    record?.email
  );
  if (email) keys.add(`email:${email}`);

  const name = normalizeDedupeValue(record?.profile?.fullName || record?.fullName);
  const company = normalizeCompanyName(
    record?.profile?.currentCompany || record?.currentCompany || record?.company
  );
  if (name && company) keys.add(`name_company:${name}::${company}`);

  return keys;
};

/**
 * Duplicate decision that mirrors the server's persisted-identity rule, including the B23
 * exemption in server/db.ts: any shared identity key means the same person, EXCEPT a
 * `name_company:` match when BOTH records carry canonical LinkedIn identities that differ
 * (two different people with the same name at the same company).
 *
 * The client save paths used to decide with `buildProfileDedupeKeys` /
 * `hasDuplicateProfile`, which gate `name_company:` on the absence of a LinkedIn identity
 * and add a `name_domain:` key the server never persists. The two halves therefore
 * disagreed: a lead could be optimistically added and then removed when the server reported
 * it as a duplicate, and a `name_domain:` collision silently discarded a prospect the server
 * would have accepted. Those two helpers remain for in-session candidate sets and the server
 * pre-filter, where only a key set (not the stored leads) is available.
 */
const GENERIC_DEDUPE_COMPANIES = new Set([
  'org',
  'unknown',
  'n a',
  'none',
  'self employed',
  'freelance',
  'freelancer',
  'independent',
  'independent consultant',
  'consultant',
  'consulting',
  'stealth',
  'stealth startup',
  'stealth ai startup',
  'ai startup',
  'ai automation agency',
  'ai agency',
  'ai automation',
  'ai consulting',
  'ai consultancy',
  'ai solutions',
  'ai studio',
  'ai agentic systems',
  'ai agents',
  'agency',
]);

function stripLinkedInSlugVariantSuffix(slug: string): string {
  let s = String(slug || '').toLowerCase().replace(/^linkedin:/, '').trim();
  s = s.replace(/-[0-9a-f]*\d[0-9a-f]{4,}$/i, '');
  s = s.replace(/-\d+$/i, '');
  if (/^[a-z]{6,}\d{1,4}$/.test(s)) {
    s = s.replace(/\d+$/, '');
  }
  s = s.replace(/-(?:aus|uk|us|ca|au|nz)$/i, '');
  if (/^[a-z]{6,}(?:aus|uk|us|ca|au|nz)$/.test(s)) {
    s = s.replace(/(?:aus|uk|us|ca|au|nz)$/, '');
  }
  return s;
}

/**
 * Returns true when two differing canonical LinkedIn identities on the same
 * `name_company:` key represent slug variants of the same person at a
 * specific (non-generic) company. Rejects generic companies, single-initial
 * names, and unrelated slugs (e.g. `jane-doe-one` vs `jane-doe-two`, or
 * `spaceoinfocom` vs `rakesh-patel-0b8475b6`).
 */
export function isSamePersonSlugVariant(
  nameRaw: unknown,
  companyRaw: unknown,
  linkedInIdentityA: string,
  linkedInIdentityB: string,
): boolean {
  const company = normalizeCompanyName(String(companyRaw || ''));
  if (!company || company.length < 3 || GENERIC_DEDUPE_COMPANIES.has(company)) {
    return false;
  }
  const nameTokens = String(nameRaw || '')
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && /^[a-z]/.test(t));
  if (nameTokens.length < 2) return false;

  const a = stripLinkedInSlugVariantSuffix(linkedInIdentityA);
  const b = stripLinkedInSlugVariantSuffix(linkedInIdentityB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 6 && b.length >= 6 && (a.startsWith(b) || b.startsWith(a))) {
    return true;
  }
  return false;
}

export const hasDuplicateLead = (candidate: any, existingLeads: any[]): boolean => {
  const candidateKeys = buildCanonicalIdentityKeys(candidate);
  if (candidateKeys.size === 0) return false;
  const candidateLinkedIn = canonicalLinkedInIdentity(getLeadLinkedInUrl(candidate));
  const candidateName = candidate?.profile?.fullName || candidate?.fullName;
  const candidateCompany =
    candidate?.profile?.currentCompany || candidate?.currentCompany || candidate?.company;

  for (const lead of existingLeads || []) {
    const leadKeys = buildCanonicalIdentityKeys(lead);
    for (const key of candidateKeys) {
      if (!leadKeys.has(key)) continue;
      if (key.startsWith('name_company:')) {
        const leadLinkedIn = canonicalLinkedInIdentity(getLeadLinkedInUrl(lead));
        if (
          candidateLinkedIn &&
          leadLinkedIn &&
          candidateLinkedIn !== leadLinkedIn &&
          !isSamePersonSlugVariant(candidateName, candidateCompany, candidateLinkedIn, leadLinkedIn)
        ) {
          continue;
        }
      }
      return true;
    }
  }
  return false;
};

/**
 * Detects if a LinkedIn URL handle has a clear name mismatch with the profile's full name.
 * e.g. fullName: "Ben Brock", handle: "josh-catacutan-a15b911b6"
 * Only flags if the handle clearly consists of a different person's name (multiple name tokens),
 * not if it's a company name, initials, or vanity handle.
 */
export function checkHandleNameMismatch(fullName?: string, url?: string): { mismatch: boolean; handle?: string; reason?: string } {
  if (!fullName || !url) return { mismatch: false };
  const handle = getLinkedInHandle(url);
  if (!handle) return { mismatch: false };

  const cleanHandle = handle.replace(/[-_][a-f0-9]{6,}$/i, '').replace(/[-_]\d+$/i, '');
  const handleTokens = cleanHandle.split(/[-_.]+/).filter(t => t.length >= 2 && !/^\d+$/.test(t));
  if (handleTokens.length < 2) {
    return { mismatch: false, handle };
  }

  const nameTokens = fullName
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 2);

  if (nameTokens.length === 0) return { mismatch: false, handle };

  const hasOverlap = nameTokens.some(nt => handleTokens.some(ht => ht.includes(nt) || nt.includes(ht)));
  if (!hasOverlap) {
    return {
      mismatch: true,
      handle,
      reason: `LinkedIn profile URL handle '/in/${handle}' does not match extracted name '${fullName}'`,
    };
  }

  return { mismatch: false, handle };
}

