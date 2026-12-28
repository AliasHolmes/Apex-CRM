import {
  getLinkedInHandle,
  isValidLinkedInHandle,
  normalizeWhitespace,
  canonicalLinkedInIdentity as clientCanonicalLinkedInIdentity,
} from '../../src/utils/leadDedupe.js';

export function canonicalLinkedInIdentity(input?: string): string {
  if (!input || typeof input !== 'string') return '';
  let str = input.trim();
  if (!str) return '';

  if (str.startsWith('linkedin:')) {
    str = str.slice('linkedin:'.length).trim();
    if (!str) return '';
  }

  if (/linkedin\.com/i.test(str) || str.startsWith('http') || str.includes('/')) {
    const localeMatch = str.match(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/in\/[a-z]{2}(?:-[a-z]{2,4})?\/([^/?#]+)/i);
    if (localeMatch?.[1]) {
      try {
        const decoded = decodeURIComponent(localeMatch[1]).replace(/[.,;:)\]]+$/, '').trim().toLowerCase();
        if (isValidLinkedInHandle(decoded)) return `linkedin:${decoded}`;
      } catch {}
    }

    const fromClient = clientCanonicalLinkedInIdentity(str);
    if (fromClient) return fromClient;

    const handle = getLinkedInHandle(str);
    if (handle && isValidLinkedInHandle(handle)) return `linkedin:${handle.toLowerCase()}`;
  }

  const slug = str.replace(/[.,;:)\]]+$/, '').replace(/^[./]+|[./]+$/g, '').trim().toLowerCase();
  if (isValidLinkedInHandle(slug)) {
    return `linkedin:${slug}`;
  }

  return '';
}


export type ScrapeQuality = 'good' | 'partial' | 'bad';

export type ParsedLinkedInEvidence = {
  quality: ScrapeQuality;
  evidenceBlock: string;
  personName?: string;
  companyName?: string;
  headline?: string;
  location?: string;
  industry?: string;
  publicEmail?: string;
  rejectionReason?: string;
};

export const BRIGHTDATA_RATE_LIMIT_MARKERS = [
  'your system is sending too many',
  'sending too many of this type of request',
  'contact your account manager'
];

export function containsRateLimitNotice(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return BRIGHTDATA_RATE_LIMIT_MARKERS.some(marker => lower.includes(marker));
}

const BAD_MARKERS = [
  'sign in to view',
  'join linkedin',
  'authwall',
  'captcha',
  'security verification',
  'please verify you are a human',
  'login to linkedin',
  'linkedin login'
];

const NOISE_SECTION_MARKERS = [
  'activity',
  'posts',
  'reactions',
  'comments',
  'featured',
  'recommendations',
  'interests',
  'groups',
  'people also viewed',
  'people you may know',
  'similar profiles',
  'licenses & certifications',
  'volunteering',
  'footer',
  'more profiles'
];

const IMPORTANT_SECTION_MARKERS = [
  'about',
  'summary',
  'experience',
  'education',
  'skills'
];

export function normalizeLinkedInUrl(rawUrl?: string): string {
  if (!rawUrl) return '';
  const handle = getLinkedInHandle(rawUrl);
  return handle ? `linkedin.com/in/${handle}` : '';
}

/**
 * Canonical profile URL builder for persistence write sites.
 * Strictly requires an explicit linkedin.com/in/<slug> path (rejects /pulse/
 * article slugs, /posts/, /jobs/, /company/, and bare strings) so Apex never
 * fabricates dead /in/<article-slug> URLs. Always includes "www." to match
 * LinkedIn's canonical host.
 *
 * NOTE: normalizeLinkedInUrl() is intentionally kept unchanged for backwards
 * compatibility with pinned tests and historical dedupe helpers.
 */
export function toCanonicalLinkedInProfileUrl(rawUrl?: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (!/linkedin\.com\/in\/[^/?#]+/i.test(trimmed)) return '';
  const localeMatch = trimmed.match(
    /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/in\/[a-z]{2}(?:-[a-z]{2,4})?\/([^/?#]+)/i,
  );
  const stdMatch = !localeMatch
    ? trimmed.match(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/in\/([^/?#]+)/i)
    : null;
  const rawSegment = localeMatch?.[1] || stdMatch?.[1] || '';
  if (!rawSegment) return '';
  let decoded = rawSegment;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    decoded = rawSegment;
  }
  const slug = decoded.replace(/[.,;:)\]]+$/, '').trim().toLowerCase();
  if (!isValidLinkedInHandle(slug)) return '';
  return `https://www.linkedin.com/in/${slug}`;
}

export function extractLinkedInUsername(url?: string): string {
  return getLinkedInHandle(url);
}

const cleanMarkdownLine = (line: string) => normalizeWhitespace(
  line
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*+]\s*/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
);

const isHeadingLike = (line: string) => {
  const cleaned = cleanMarkdownLine(line).toLowerCase();
  return IMPORTANT_SECTION_MARKERS.includes(cleaned) || NOISE_SECTION_MARKERS.some(marker => cleaned === marker || cleaned.startsWith(`${marker} `));
};

const collectSection = (lines: string[], markers: string[], maxLines: number) => {
  const out: string[] = [];
  let collecting = false;

  for (const rawLine of lines) {
    const line = cleanMarkdownLine(rawLine);
    if (!line) continue;
    const lower = line.toLowerCase();

    if (markers.some(marker => lower === marker || lower.startsWith(`${marker} `))) {
      collecting = true;
      continue;
    }

    if (collecting && isHeadingLike(line)) {
      break;
    }

    if (collecting) {
      if (NOISE_SECTION_MARKERS.some(marker => lower === marker || lower.startsWith(`${marker} `))) break;
      out.push(line);
      if (out.length >= maxLines) break;
    }
  }

  return out;
};

const firstUsefulLines = (lines: string[], maxLines: number) => {
  const rejected = new Set([...NOISE_SECTION_MARKERS, ...IMPORTANT_SECTION_MARKERS]);
  return lines
    .map(cleanMarkdownLine)
    .filter(line => {
      const lower = line.toLowerCase();
      return line.length > 1
        && !rejected.has(lower)
        && !lower.includes('linkedin')
        && !lower.includes('cookie')
        && !lower.includes('privacy policy');
    })
    .slice(0, maxLines);
};

const inferName = (headerLines: string[], fallbackTitle?: string) => {
  const fromHeader = headerLines.find(line => {
    const words = line.split(' ').filter(Boolean);
    return words.length >= 2 && words.length <= 5 && !line.includes('|') && !line.includes('@');
  });
  if (fromHeader) return fromHeader;

  const title = cleanMarkdownLine(fallbackTitle || '');
  const linkedInSuffix = /\s+[-|]\s+linkedin.*$/i;
  return title.replace(linkedInSuffix, '').trim() || undefined;
};

const inferHeadline = (headerLines: string[], personName?: string, fallbackSnippet?: string) => {
  const headline = headerLines.find(line => line !== personName && line.length > 15 && line.length < 180);
  if (headline) return headline;
  const snippet = normalizeWhitespace(fallbackSnippet || '');
  return snippet ? snippet.slice(0, 220) : undefined;
};

const inferCompanyFromHeadline = (headline?: string) => {
  if (!headline) return undefined;
  const atMatch = headline.match(/\bat\s+([^|,;]+)/i);
  if (atMatch?.[1]) return cleanMarkdownLine(atMatch[1]).slice(0, 100);
  const founderMatch = headline.match(/(?:founder|owner|ceo|co-founder|partner)\s*(?:&\s*\w+)?\s*(?:of|at)\s+([^|,;]+)/i);
  return founderMatch?.[1] ? cleanMarkdownLine(founderMatch[1]).slice(0, 100) : undefined;
};

const INVALID_EMAIL_DOMAINS = new Set([
  'example.com',
  'email.com',
  'domain.com',
  'test.com',
  'linkedin.com',
]);

const normalizePublicEmail = (value: string) => {
  const email = value.trim().replace(/^mailto:/i, '').replace(/[),.;:]+$/, '').toLowerCase();
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)) return undefined;
  const [local, domain] = email.split('@');
  if (!local || !domain || INVALID_EMAIL_DOMAINS.has(domain)) return undefined;
  if (/^(?:no-?reply|do-?not-?reply|noreply|mailer-daemon)$/i.test(local)) return undefined;
  if (/\.(?:png|jpe?g|gif|svg|webp|css|js)$/i.test(domain)) return undefined;
  return email;
};

export function extractPublicEmail(markdown: string) {
  const candidates: { email: string; priority: number; index: number }[] = [];
  markdown.split(/\r?\n/).forEach((rawLine, index) => {
    const line = cleanMarkdownLine(rawLine);
    const matches = line.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi) || [];
    const isMailto = /mailto:/i.test(rawLine);
    const isContactContext = /\b(?:email|contact|reach\s+me|reach\s+out)\b/i.test(line);
    for (const candidate of matches) {
      const email = normalizePublicEmail(candidate);
      if (!email) continue;
      candidates.push({ email, priority: isMailto ? 3 : isContactContext ? 2 : 1, index });
    }
  });
  candidates.sort((a, b) => b.priority - a.priority || a.index - b.index);
  return candidates[0]?.email;
}

export function parseLinkedInEvidence(markdown: string, fallback?: { title?: string; url?: string; snippet?: string }): ParsedLinkedInEvidence {
  const sourceText = markdown || '';
  if (containsRateLimitNotice(sourceText)) {
    return { quality: 'bad', evidenceBlock: '', rejectionReason: 'provider_rate_limit_notice' };
  }

  const compactSource = normalizeWhitespace(sourceText);
  const lowered = compactSource.toLowerCase();

  if (BAD_MARKERS.some(marker => lowered.includes(marker))) {
    const hasProfileContent = lowered.includes('experience') || lowered.includes('education') || lowered.includes('about') || lowered.includes('summary');
    if (!hasProfileContent) {
      return { quality: 'bad', evidenceBlock: '', rejectionReason: 'blocked_or_login_wall' };
    }
  }

  if (!compactSource || compactSource.length < 80) {
    return { quality: 'bad', evidenceBlock: '', rejectionReason: 'empty_or_too_short' };
  }

  const lines = sourceText.split(/\r?\n/).map(cleanMarkdownLine).filter(Boolean);
  const headerLines = firstUsefulLines(lines, 8);
  const about = collectSection(lines, ['about', 'summary'], 6);
  const experience = collectSection(lines, ['experience'], 12);
  const education = collectSection(lines, ['education'], 4);
  const skills = collectSection(lines, ['skills'], 10);

  const personName = inferName(headerLines, fallback?.title);
  const headline = inferHeadline(headerLines, personName, fallback?.snippet);
  const companyName = inferCompanyFromHeadline(headline) || inferCompanyFromHeadline(experience.join(' '));
  const location = headerLines.find(line => /,\s*[A-Z]{2}\b|United States|Canada|United Kingdom|Australia|UAE|Remote/i.test(line));
  const industry = lines
    .map(line => line.match(/^industry\s*[:|-]\s*(.+)$/i)?.[1]?.trim())
    .find(Boolean);
  const publicEmail = extractPublicEmail(sourceText);

  const evidenceParts = [
    fallback?.url ? `LINK: ${fallback.url}` : '',
    personName ? `NAME: ${personName}` : '',
    headline ? `HEADLINE: ${headline}` : '',
    location ? `LOCATION: ${location}` : '',
    industry ? `INDUSTRY: ${industry}` : '',
    publicEmail ? `EMAIL: ${publicEmail}` : '',
    about.length ? `SUMMARY: ${about.join(' ')}` : '',
    experience.length ? `EXPERIENCE: ${experience.slice(0, 8).join(' | ')}` : '',
    education.length ? `EDUCATION: ${education.slice(0, 3).join(' | ')}` : '',
    skills.length ? `SKILLS: ${skills.slice(0, 10).join(', ')}` : '',
    !about.length && fallback?.snippet ? `TAVILY CONTEXT: ${normalizeWhitespace(fallback.snippet).slice(0, 500)}` : ''
  ].filter(Boolean);

  let evidenceBlock = evidenceParts.join('\n');
  if (evidenceBlock.length > 1800) {
    evidenceBlock = evidenceBlock.slice(0, 1800).replace(/\s+\S*$/, '').trim();
  }

  const hasCoreIdentity = Boolean(personName && (headline || companyName || experience.length));
  const hasRichProfile = about.length > 0 || experience.length >= 3 || skills.length >= 3;
  const quality: ScrapeQuality = hasCoreIdentity && hasRichProfile ? 'good' : hasCoreIdentity ? 'partial' : 'bad';

  return {
    quality,
    evidenceBlock: quality === 'bad' ? '' : evidenceBlock,
    personName,
    companyName,
    headline,
    location,
    industry,
    publicEmail,
    rejectionReason: quality === 'bad' ? 'missing_core_identity' : undefined
  };
}
