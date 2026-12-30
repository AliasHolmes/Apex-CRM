import type { ProspectContract, ProspectRequirement } from './prospectContract.js';
import { isFlagEnabled } from './featureFlags.js';
import { aliasIncludes } from './aliasMap.js';
import { resolveCountryCode } from './geo.js';
import { SUBORDINATE_ROLE_REGEX } from './titleTriage.js';

export type SelectedEvidence = {
  evidence: Array<{ id: string; text: string }>;
  budgetChars: number;
  totalChars: number;
  coveredHardRequirementIds: string[];
};

const clean = (value: unknown, max = 1_400) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
const normalize = (value: unknown) => clean(value, 3_000).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const unique = (items: string[], maxChars = 12_000) => Array.from(new Set(items.map(item => clean(item, maxChars)).filter(Boolean)));

const CLIENT_SERVICE_STEM_REGEX = /\b(clients?|client[-\s]services?|partner(?:s|ing)?\s+with|bespoke|retainer|custom|deliver(?:ing|s|y)?|solutions?\s+for|services?\s+for|advis(?:ing|ory)\s+for|consulting\s+for|workflows?|enterprise\s+(?:customers?|clients?)|projects?\s+for|build(?:ing)?\s+for)\b/i;

const hasWholeTerm = (text: string, term: string) => {
  const normalizedText = ` ${normalize(text)} `;
  const normalizedTerm = normalize(term);
  if (Boolean(normalizedTerm && normalizedText.includes(` ${normalizedTerm} `))) return true;
  // Alias-aware fallback (MD<->managing director, US<->united states, VP<->vice president)
  return aliasIncludes(text, term);
};

export function matchingTerms(text: string, requirement: ProspectRequirement): string[] {
  const directMatches = requirement.acceptableTerms.filter(term => hasWholeTerm(text, term));
  if (directMatches.length > 0) return directMatches;

  // Semantic token co-occurrence scoring for company_type / company_industry
  if (requirement.scope === 'company_type' || requirement.scope === 'company_industry') {
    const normText = ` ${normalize(text)} `;
    const genericWords = new Set(['agency', 'agencies', 'consultancy', 'consulting', 'firm', 'firms', 'studio', 'studios', 'services', 'service', 'solutions', 'solution', 'provider', 'providers', 'partner', 'partners', 'group', 'company', 'companies', 'or', 'and', 'for', 'with', 'the', 'a', 'an']);

    const domainStems = new Set<string>();
    for (const term of requirement.acceptableTerms) {
      const words = normalize(term).split(/\s+/).filter(w => w.length >= 2 && !genericWords.has(w));
      for (const w of words) domainStems.add(w);
    }
    if ([...domainStems].some(s => ['ai', 'artificial', 'intelligence', 'learning', 'ml'].includes(s))) {
      domainStems.add('llm');
      domainStems.add('llms');
      domainStems.add('gpt');
      domainStems.add('genai');
    }

    const hasDomainMatch = Array.from(domainStems).some(stem => normText.includes(` ${stem} `));
    const hasClientServiceMatch = CLIENT_SERVICE_STEM_REGEX.test(text);

    if (hasDomainMatch && hasClientServiceMatch) {
      return [requirement.acceptableTerms[0] || requirement.description];
    }
  }

  return [];
}

export function structuredProfileEvidence(lead: Record<string, any>, maxChars = 280): string {
  const fields = [
    ['Name', lead.fullName || lead.profile?.fullName],
    ['Title', lead.currentTitle || lead.jobTitle || lead.profile?.currentTitle || lead.headline || lead.profile?.headline],
    ['Company', lead.currentCompany || lead.company || lead.profile?.currentCompany],
    ['Location', lead.location || lead.profile?.location],
    ['Industry', lead.industry || lead.profile?.industry],
    ['Company size', lead.companySizeEst || lead.companySize || lead.profile?.companySizeEst],
  ]
    .map(([label, value]) => value ? `${label}: ${clean(value, 120)}` : '')
    .filter(Boolean);
  return clean(fields.join('\n'), maxChars);
}

/**
 * These are deliberately narrower than retrieval/diagnostic matching. A strict
 * automatic pass may only use the candidate's own structured profile fields.
 * Ambiguous narrative evidence stays with the LLM judge.
 */
export function structuredFieldsForRequirement(
  lead: Record<string, any>,
  requirement: ProspectRequirement,
  options: { includeQueryFallback?: boolean } = {},
): string[] {
  const profile = lead.profile || {};
  const includeQueryFallback = options.includeQueryFallback !== false;
  switch (requirement.scope) {
    case 'person_role':
      return [lead.currentTitle, lead.jobTitle, profile.currentTitle, lead.headline, profile.headline];
    case 'person_location': {
      // The search query that surfaced a candidate is NOT evidence about the candidate.
      // It is exposed for diagnostics, but the strict auto-pass gate must not consume it,
      // so hasStrictStructuredMatch passes includeQueryFallback: false.
      const locationFallback = includeQueryFallback && (!lead.location && !profile.location)
        ? (lead._sourceQuery || lead.evidence?.sourceQuery || lead.sourceQuery)
        : undefined;
      return [lead.location, profile.location, locationFallback];
    }
    case 'company_type':
    case 'company_industry':
      return [lead.currentCompany, lead.company, profile.currentCompany, lead.industry, profile.industry, lead.headline, profile.headline];
    case 'company_size':
      return [lead.companySizeEst, lead.companySize, profile.companySizeEst, lead.companyAccount?.employeeCount, lead.companyAccount?.companySize];
    case 'signal':
      // A signal needs contextual evidence. Never auto-pass it from a loose text match.
      return [];
  }
}

export function hasStrictStructuredMatch(lead: Record<string, any>, requirement: ProspectRequirement): boolean {
  // G2: company-derived location is judge-visible context, never an auto-pass.
  // Mirrors the includeQueryFallback:false precedent -- a company HQ filling a
  // person's location has not demonstrated the person is there.
  if (requirement.scope === 'person_location') {
    const provenance = (lead as any)?._locationProvenance || (lead as any)?.profile?._locationProvenance;
    if (provenance === 'company_site') return false;
  }
  if (requirement.scope === 'company_type' || requirement.scope === 'company_industry') {
    const hasCompany = Boolean(clean(lead.currentCompany || lead.company || lead.profile?.currentCompany || lead.organization || ''));
    const isEntityVerified = Boolean(lead.companyEntityResolution?.verified && lead.companyEntityResolution?.companyName);
    if (!hasCompany && !isEntityVerified) {
      return false;
    }
  }
  // Query-derived location is deliberately excluded: this predicate is an auto-PASS gate
  // (triPartitionCandidatesByEvidence auto-qualifies without the judge), and a candidate
  // surfaced by a query containing "New York" has not thereby demonstrated that they are
  // in New York. Location stays a judge decision unless the profile states it.
  // Also, when the contract names specific sub-national places (e.g. "New York"),
  // never auto-pass solely on a co-listed parent country label like "USA".
  // Similarly, when a specialized company niche exists (e.g. "AI agency"), never
  // auto-pass solely on generic base nouns like "agency" or "studio".
  let matchTerms = requirement.acceptableTerms;
  if (requirement.scope === 'person_location' && matchTerms.length > 0) {
    const specificPlaceTerms = matchTerms.filter((term) => !resolveCountryCode(term));
    if (specificPlaceTerms.length > 0) {
      matchTerms = specificPlaceTerms;
    }
  } else if ((requirement.scope === 'company_type' || requirement.scope === 'company_industry') && matchTerms.length > 0) {
    const genericCompanyNounRe = /^(?:agenc(?:y|ies)|studios?|firms?|partners?|consultanc(?:y|ies)|compan(?:y|ies)|providers?|services?|integrators?|solutions?|consulting\s+firms?|advisory\s+firms?|solutions?\s+firms?|solutions?\s+providers?|services?\s+firms?|businesses?)$/i;
    const specializedCompanyTerms = matchTerms.filter((term) => !genericCompanyNounRe.test(String(term || '').trim()));
    if (specializedCompanyTerms.length > 0) {
      matchTerms = specializedCompanyTerms;
    }
  }
  return structuredFieldsForRequirement(lead, requirement, { includeQueryFallback: false })
    .filter(value => value !== undefined && value !== null)
    .map(value => String(value))
    // "Executive Assistant to the CEO" names the role without holding it.
    .filter(text => requirement.scope !== 'person_role' || !SUBORDINATE_ROLE_REGEX.test(text))
    .some(text => matchTerms.some(term => hasWholeTerm(text, term)));
}

const sourceEvidencePieces = (lead: Record<string, any>, evidenceText?: string) => unique([
  evidenceText || '',
  lead.evidence?.evidenceBlock || '',
  lead.evidence?.rawText || '',
  lead.evidence?.summary || '',
  lead.summary || '',
  ...(Array.isArray(lead.evidence?.snippets) ? lead.evidence.snippets.map((item: any) => typeof item === 'string' ? item : item?.text) : [])
]);

const toSentences = (pieces: string[]) => unique(pieces.flatMap(piece => {
  const withoutComments = String(piece || '')
    .replace(/\b\d+\s+comments?\b[\s\S]*$/i, '')
    .replace(/\bLike\s+Reply\s+\d+\s+Reaction[\s\S]*$/i, '')
    .replace(/\r/g, '');
  if (/\bReport this comment\b/i.test(withoutComments)) return [];
  return withoutComments
    .split(/(?:\n)+|[.!?;]+\s+/)
    .map(sentence => clean(sentence, 520))
    .filter(Boolean);
}));

const crop = (text: string, maxChars: number, terms: string[] = []) => {
  const normalized = clean(text, 2_000);
  if (normalized.length <= maxChars) return normalized;
  const lower = normalized.toLowerCase();
  const matchIndex = terms
    .map(term => lower.indexOf(clean(term).toLowerCase()))
    .filter(index => index >= 0)
    .sort((left, right) => left - right)[0];
  if (matchIndex === undefined) return `${normalized.slice(0, Math.max(1, maxChars - 3)).trim()}...`;
  const start = Math.max(0, matchIndex - Math.floor(maxChars * 0.30));
  const end = Math.min(normalized.length, start + Math.max(1, maxChars - 2));
  return `${start > 0 ? '...' : ''}${normalized.slice(start, end).trim()}${end < normalized.length ? '...' : ''}`;
};

const evidenceBudgetFor = (lead: Record<string, any>, hardRequirementCount: number, profileChars: number) => {
  const coverage = Number(lead.scout?.criteriaCoverageScore);
  const corroboration = Number(lead.scout?.corroborationScore);
  const baseBudget = coverage >= 8 && corroboration >= 7
    ? 2_500
    : coverage >= 5
      ? 3_500
      : 4_500;
  // Every hard requirement deserves room for at least one concise supporting passage.
  return Math.min(8_000, Math.max(baseBudget, profileChars + hardRequirementCount * 400));
};

export function selectEvidenceForFinalist(
  lead: Record<string, any>,
  contract: ProspectContract,
  evidenceText?: string
): SelectedEvidence {
  const profile = structuredProfileEvidence(lead);
  const hardRequirements = contract.requirements.filter(requirement => requirement.importance === 'hard');
  const signalHardReqs = hardRequirements.filter(r =>
    (r.evidenceModality || (r.scope === 'signal' ? 'open_web_signal' : 'structured_profile')) === 'open_web_signal'
  );

  const budgetChars = evidenceBudgetFor(lead, hardRequirements.length, profile.length);
  let remaining = Math.max(0, budgetChars - profile.length);

  // --- Signal evidence reservation ---
  // Extract [OPEN-WEB SIGNAL: ...] blocks before general sentence scoring.
  // These are pinned into their own evidence slot and never evicted by the budget.
  const allPieces = sourceEvidencePieces(lead, evidenceText);
  const signalPieces = signalHardReqs.length > 0
    ? allPieces.filter(piece => piece.includes('[OPEN-WEB SIGNAL:'))
    : [];
  const signalEvidenceText = signalPieces.map(p => clean(p, 600)).join('\n').slice(0, 600);

  const nonSignalPieces = signalPieces.length > 0
    ? allPieces.filter(piece => !piece.includes('[OPEN-WEB SIGNAL:'))
    : allPieces;
  const sentences = toSentences(nonSignalPieces);
  const scored = sentences.map((text, index) => {
    const matchedRequirementIds = contract.requirements
      .filter(requirement => matchingTerms(text, requirement).length > 0)
      .map(requirement => requirement.id);
    const hardMatches = hardRequirements.filter(requirement => matchedRequirementIds.includes(requirement.id)).length;
    let score = hardMatches * 4 + matchedRequirementIds.length;
    if (CLIENT_SERVICE_STEM_REGEX.test(text) && matchedRequirementIds.length > 0) {
      score += 3;
    }
    
    if (isFlagEnabled.evidenceAware()) {
      for (const id of matchedRequirementIds) {
        const req = contract.requirements.find(r => r.id === id);
        if (req?.acceptableEvidenceSources?.length) {
          const sourceMatch = req.acceptableEvidenceSources.some(src => {
            if (src === 'linkedin_profile') return /linkedin\.com|profile/i.test(text);
            if (src === 'company_website') return /website|\.com|\.io|about us/i.test(text);
            if (src === 'job_postings') return /job|hiring|careers|posted/i.test(text);
            if (src === 'news_articles') return /news|press|article|reported/i.test(text);
            return true;
          });
          if (sourceMatch) score += 3;
        }
      }
    }
    
    return { text, index, matchedRequirementIds, score };
  });
  const selected = new Set<number>();
  const evidenceLines: string[] = [];
  const coveredHardRequirementIds = new Set<string>();

  const append = (item: typeof scored[number], preferredTerms: string[] = []) => {
    if (selected.has(item.index) || remaining < 60) return false;
    const line = crop(item.text, Math.min(1500, remaining), preferredTerms);
    if (line.length < 24) return false;
    selected.add(item.index);
    evidenceLines.push(line);
    remaining -= line.length + 1;
    for (const id of item.matchedRequirementIds) {
      if (hardRequirements.some(requirement => requirement.id === id)) coveredHardRequirementIds.add(id);
    }
    return true;
  };

  // First protect coverage: choose the strongest available sentence for each hard requirement.
  for (const requirement of hardRequirements) {
    const candidate = scored
      .filter(item => item.matchedRequirementIds.includes(requirement.id) && !selected.has(item.index))
      .sort((left, right) => right.score - left.score || left.index - right.index)[0];
    if (candidate) append(candidate, matchingTerms(candidate.text, requirement));
  }

  // Then use the remaining space for the densest evidence, including soft requirements.
  for (const candidate of [...scored].sort((left, right) => right.score - left.score || left.index - right.index)) {
    if (remaining < 60) break;
    append(candidate);
  }

  if (!evidenceLines.length) {
    const fallback = nonSignalPieces[0] || allPieces[0];
    if (fallback && remaining >= 60) evidenceLines.push(crop(fallback, Math.min(remaining, 1000)));
  }

  const evidence = [{ id: 'e0', text: profile || 'No structured profile fields were retrieved.' }];
  if (evidenceLines.length) evidence.push({ id: 'e1', text: evidenceLines.join('\n') });
  if (signalEvidenceText) {
    evidence.push({ id: 'e2', text: signalEvidenceText });
    for (const req of signalHardReqs) {
      if (matchingTerms(signalEvidenceText, req).length > 0) {
        coveredHardRequirementIds.add(req.id);
      }
    }
  }

  const totalChars = evidence.reduce((sum, item) => sum + item.text.length, 0);
  return { evidence, budgetChars, totalChars, coveredHardRequirementIds: [...coveredHardRequirementIds] };
}
