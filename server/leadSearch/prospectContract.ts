import { Type } from '../services/llm.js';
import { isValidTavilySearchDepth, type SearchQueryPlanItem, type SearchSpec } from './searchSpec.js';
import type { IntentSignalSpec } from './intentSignals.js';
import { deriveDomainCluster } from './adaptiveScheduler.js';
import { sanitizeQueryText } from './strategist.js';
import { aliasIncludes, escapeRegex } from './aliasMap.js';
import { DEFAULT_DECISION_MAKER_ROLES, singularizeRole } from './defaultRoles.js';
import { COUNTRY_CANONICAL_MAP, resolveCountryCode } from './geo.js';
export { COUNTRY_CANONICAL_MAP };

// Bumped to v11 to atomically purge the poisoned v8-v10 cache entries (7 of 33
// cached contracts carried inverted requirement scopes - see
// test/fixtures/prospectContractCorpus.ts) and enforce the metro-aware funnels
// and coherence validation below. All contract cache lookups key on this value.
export const PROSPECT_CONTRACT_POLICY_VERSION = 'evidence-contract-v11';
export const CONTRACT_COMPILER_PROMPT_VERSION = 'v1.0.0';

export type RequirementScope =
  | 'person_role'
  | 'person_location'
  | 'company_type'
  | 'company_industry'
  | 'company_size'
  | 'signal';

export type EvidenceModality = 'structured_profile' | 'open_web_signal' | 'inferred';

export type RequirementClass =
  | 'system_invariant'        // Validation guard, never in queries (e.g., URL validity)
  | 'identity_hard'           // Essential; required in every person query (e.g., "owner")
  | 'context_hard'            // Qualifying; distributed round-robin across queries (e.g., "New York")
  | 'evidence_required'       // Routing signal; guides evidence extraction (e.g., company size)
  | 'ranking_signal';         // Soft; for scoring, never in queries (e.g., "nice to have")

export type QueryHardness =
  | 'required_in_every_query'       // Append to every person query (identity_hard)
  | 'distributed_across_queries'   // Append to ~1 per N queries via round-robin (context_hard)
  | 'optional_for_queries';        // Never append (system_invariant, ranking_signal, etc.)

export type EvidenceSource =
  | 'linkedin_profile'
  | 'company_website'
  | 'job_postings'
  | 'news_articles'
  | 'social_media';

export type MatchRule = 'all_of' | 'any_of';

/**
 * Where a requirement's values came from. The compiler has two extraction
 * universes (LLM compile vs deterministic funnels) joined by
 * normalizeProspectContract; this stamp makes the winning source visible in
 * telemetry and in the cache instead of only in console logs.
 */
export type RequirementProvenance = 'llm_compiled' | 'fallback_backfill' | 'deterministic';

export type ProspectRequirement = {
  id: string;
  scope: RequirementScope;
  importance: 'hard' | 'soft';
  evidenceModality: EvidenceModality;
  description: string;
  /** Exact phrase from the user's brief. This prevents invented constraints. */
  sourcePhrase: string;
  acceptableTerms: string[];
  queryable: boolean;
  requirementClass?: RequirementClass;
  queryHardness?: QueryHardness;
  acceptableEvidenceSources?: EvidenceSource[];
  groupId?: string;
  matchRule?: MatchRule;
  /** Which extraction universe produced this requirement (telemetry only). */
  provenance?: RequirementProvenance;
};

export type DecompositionMode = 'single_stream_identity' | 'dual_stream_intent';

export type IdentitySpec = {
  roles: string[];
  locations: string[];
  companyTypes: string[];
  industries: string[];
  seniorities?: string[];
};

export type IntentSpec = {
  toolingKeywords: string[];
  hiringSignals: string[];
  painSignals: string[];
  growthSignals: string[];
};

export type ProspectContract = {
  version: 1;
  policyVersion: typeof PROSPECT_CONTRACT_POLICY_VERSION | 'evidence-contract-v8' | string;
  brief: string;
  decompositionMode?: DecompositionMode;
  identitySpec?: IdentitySpec;
  intentSpec?: IntentSpec;
  authorityRequired: boolean;
  requirements: ProspectRequirement[];
  exclusions: string[];
  initialQueries: SearchQueryPlanItem[];
  intentSignals?: IntentSignalSpec;
  droppedUngroundedRequirements?: Array<{ phrase: string; scope: string }>;
};

const clean = (value: unknown) => String(value || '').replace(/\s+/g, ' ').trim();
const lower = (value: unknown) => clean(value).toLowerCase();
const unique = (items: string[], max = 60) => Array.from(new Set(items.map(clean).filter(Boolean))).slice(0, max);

const permittedScopes = new Set<RequirementScope>([
  'person_role', 'person_location', 'company_type', 'company_industry', 'company_size', 'signal'
]);

const requirementId = (scope: RequirementScope, index: number) => `${scope}-${index + 1}`;

// ============================================================================
// Phase 1: Requirement Classification (Deterministic)
// ============================================================================

const SYSTEM_INVARIANT_PATTERN = /linkedin.*url|duplicate|valid.*url|profile.*validity/i;

/**
 * Classify a requirement into one of five categories based on scope and importance.
 * This classification determines how the requirement is used in queries and routing.
 */
export function classifyRequirement(
  scope: RequirementScope,
  importance: 'hard' | 'soft',
  sourcePhrase: string
): RequirementClass {
  // Soft requirements are never query terms
  if (importance === 'soft') return 'ranking_signal';

  // System invariants: validation guards, never in queries
  if (scope === 'signal' && SYSTEM_INVARIANT_PATTERN.test(sourcePhrase)) {
    return 'system_invariant';
  }

  // Identity requirements: person role (owner, CEO, etc.)
  if (scope === 'person_role') return 'identity_hard';

  // Context requirements: location, industry, company type
  if (['person_location', 'company_type', 'company_industry'].includes(scope)) {
    return 'context_hard';
  }

  // Evidence routing: company size inferred data
  if (scope === 'company_size') return 'evidence_required';

  // Catch-all: default context for unclassified hard requirements
  return 'context_hard';
}

/**
 * Derive query hardness from requirement class.
 * This determines whether the requirement is appended to every query, distributed, or optional.
 */
export function assignQueryHardness(requirementClass: RequirementClass): QueryHardness {
  switch (requirementClass) {
    case 'system_invariant':
    case 'ranking_signal':
      return 'optional_for_queries';
    case 'identity_hard':
      return 'required_in_every_query';
    case 'context_hard':
    case 'evidence_required':
      return 'distributed_across_queries';
  }
}

const sourceAppearsInBrief = (phrase: string, brief: string) => {
  const normalizedPhrase = lower(phrase);
  if (!normalizedPhrase) return false;
  // Exact substring fast path
  if (lower(brief).includes(normalizedPhrase)) return true;
  // Alias-aware grounding: MD<->managing director, US<->united states, VP<->vice president, etc.
  // Prevents silent drops of valid hard requirements expressed as acronyms/paraphrase.
  return aliasIncludes(brief, phrase);
};

const inferredAuthority = (requirements: ProspectRequirement[]) => requirements.some(requirement =>
  requirement.scope === 'person_role' && /\b(owners?|founders?|chief|ceo|president|partners?|vp|vice president|head|directors?|manager)\b/i.test(
    [requirement.description, ...requirement.acceptableTerms].join(' ')
  )
);

const includeTerms = (values: string[], brief: string) => unique(values.filter(value => sourceAppearsInBrief(value, brief)));

export type BusinessArchetype = {
  id: string;
  name: string;
  domainCluster: string;
  defaultRoles: string[];
  mandatoryNegativeFilters: string[];
  companyTypeExpansions: string[];
  roleExpansions: string[];
  exclusions: string[];
  seamDescription: string;
};

export const BUSINESS_ARCHETYPES: Record<string, BusinessArchetype> = {
  b2b_agency: {
    id: 'b2b_agency',
    name: 'B2B Agency & Client Services',
    domainCluster: 'b2b_agency',
    defaultRoles: ['owner', 'owners', 'firm owner', 'agency owner', 'founder', 'founders', 'co-founder', 'cofounder', 'CEO', 'chief executive officer', 'managing partner', 'managing director', 'principal', 'president', 'proprietor'],
    mandatoryNegativeFilters: ['-software', '-saas', '-platform', '-recruiter'],
    companyTypeExpansions: [
      'agency', 'agencies', 'consultancy', 'consulting firm', 'services firm', 'solutions provider',
      'advisory firm', 'studio', 'firm', 'partner', 'integrator', 'AI agency', 'AI agencies',
      'AI consultancy', 'AI consulting firm', 'AI services firm', 'AI solutions provider', 'AI advisory firm',
      'AI studio', 'AI marketing agency', 'AI firm', 'artificial intelligence agency', 'AI-powered agency',
      'AI partner', 'AI integrator'
    ],
    roleExpansions: ['owner', 'owners', 'firm owner', 'agency owner', 'founder', 'founders', 'co-founder', 'cofounder', 'CEO', 'chief executive officer', 'managing partner', 'managing director', 'principal', 'president', 'proprietor'],
    exclusions: ['Staff Engineer', 'Principal Engineer', 'Principal Product Manager', 'SaaS', 'Software Product', 'recruiter'],
    seamDescription: 'client services required; SaaS/products fail'
  },
  b2b_saas: {
    id: 'b2b_saas',
    name: 'B2B SaaS & Software Platform',
    domainCluster: 'b2b_saas',
    defaultRoles: ['founder', 'founders', 'co-founder', 'cofounder', 'CEO', 'chief executive officer', 'CTO', 'chief technology officer', 'VP Engineering', 'vice president engineering', 'VP Product', 'vice president product'],
    mandatoryNegativeFilters: ['-agency', '-consulting', '-devshop', '-freelance'],
    companyTypeExpansions: ['SaaS', 'software company', 'B2B SaaS', 'software platform', 'cloud software', 'enterprise software', 'software vendor'],
    roleExpansions: ['founder', 'founders', 'co-founder', 'cofounder', 'CEO', 'chief executive officer', 'CTO', 'chief technology officer', 'VP Engineering', 'vice president engineering', 'VP Product', 'vice president product'],
    exclusions: ['agency', 'consulting', 'devshop', 'freelance', 'marketing agency'],
    seamDescription: 'software license/SaaS platform required; agencies/client services fail'
  },
  healthcare_life_sciences: {
    id: 'healthcare_life_sciences',
    name: 'Healthcare & Life Sciences Practice',
    domainCluster: 'healthcare_life_sciences',
    defaultRoles: ['practice owner', 'medical director', 'managing physician', 'clinical director', 'CMO', 'chief medical officer', 'clinic owner', 'doctor', 'physician owner'],
    mandatoryNegativeFilters: ['-software', '-saas', '-staffing', '-nurse', '-billing'],
    companyTypeExpansions: ['medical practice', 'private practice', 'clinic', 'healthcare clinic', 'medical center', 'clinical practice', 'healthcare group'],
    roleExpansions: ['practice owner', 'medical director', 'managing physician', 'clinical director', 'CMO', 'chief medical officer', 'clinic owner', 'doctor', 'physician owner'],
    exclusions: ['software', 'saas', 'staffing', 'nurse', 'billing', 'recruiter', 'healthtech'],
    seamDescription: 'clinical/patient practice required; healthtech SaaS fails company_type'
  },
  professional_services: {
    id: 'professional_services',
    name: 'Professional Services (Legal & Accounting)',
    domainCluster: 'professional_services',
    defaultRoles: ['managing partner', 'equity partner', 'founding partner', 'name partner', 'senior partner', 'partner', 'practice leader', 'owner'],
    mandatoryNegativeFilters: ['-software', '-saas', '-paralegal', '-clerk', '-"law student"'],
    companyTypeExpansions: ['law firm', 'legal practice', 'accounting firm', 'cpa firm', 'tax firm', 'advisory firm', 'consulting firm'],
    roleExpansions: ['managing partner', 'equity partner', 'founding partner', 'name partner', 'senior partner', 'partner', 'practice leader', 'owner'],
    exclusions: ['software', 'saas', 'paralegal', 'clerk', 'law student', 'legaltech'],
    seamDescription: 'licensed firm required; legaltech SaaS fails'
  },
  local_services: {
    id: 'local_services',
    name: 'Local Services & Contracting',
    domainCluster: 'local_services',
    defaultRoles: ['owner', 'owners', 'founder', 'president', 'general manager', 'proprietor'],
    mandatoryNegativeFilters: ['-software', '-saas', '-national', '-franchise'],
    companyTypeExpansions: ['contractor', 'clinic', 'dental practice', 'plumbing company', 'hvac contractor', 'roofing contractor', 'electrical contractor', 'local business'],
    roleExpansions: ['owner', 'owners', 'founder', 'president', 'general manager', 'proprietor'],
    exclusions: ['software', 'saas', 'national', 'franchise', 'marketplace'],
    seamDescription: 'local physical service / contractor; national software/platforms fail'
  },
  manufacturing_industrial: {
    id: 'manufacturing_industrial',
    name: 'Manufacturing & Industrial Operations',
    domainCluster: 'manufacturing_industrial',
    defaultRoles: ['plant manager', 'director of manufacturing', 'VP Operations', 'vice president operations', 'president & owner', 'president', 'owner', 'founder'],
    mandatoryNegativeFilters: ['-software', '-saas', '-retail', '-warehouse'],
    companyTypeExpansions: ['manufacturing company', 'manufacturer', 'fabrication facility', 'industrial plant', 'factory', 'production facility'],
    roleExpansions: ['plant manager', 'director of manufacturing', 'VP Operations', 'vice president operations', 'president & owner', 'president', 'owner', 'founder'],
    exclusions: ['software', 'saas', 'retail', 'warehouse', 'drop shipping'],
    seamDescription: 'physical manufacturing, fabrication, industrial production required'
  },
  executive_coaching: {
    id: 'executive_coaching',
    name: 'Executive Coaching & Advisory',
    domainCluster: 'executive_coaching',
    defaultRoles: ['coach', 'executive coach', 'founder', 'CEO', 'principal consultant', 'managing director', 'practice owner', 'advisor', 'mentor'],
    mandatoryNegativeFilters: ['-recruiter', '-staffing', '-therapy', '-counselor'],
    companyTypeExpansions: ['coaching practice', 'coaching firm', 'advisory firm', 'consultancy', 'executive coaching', 'leadership development', 'mastermind', 'mentorship program'],
    roleExpansions: ['coach', 'executive coach', 'founder', 'CEO', 'principal consultant', 'managing director', 'practice owner', 'advisor', 'mentor'],
    exclusions: ['recruiter', 'staffing', 'therapy', 'counselor', 'life coach', 'fitness coach', 'health coach'],
    seamDescription: 'executive/business coaching required; therapy/life coaching fails'
  },
  ecommerce_retail: {
    id: 'ecommerce_retail',
    name: 'E-Commerce & Retail Brand',
    domainCluster: 'ecommerce_retail',
    defaultRoles: ['founder', 'CEO', 'owner', 'co-founder', 'brand owner', 'head of ecommerce', 'director of ecommerce', 'DTC founder'],
    mandatoryNegativeFilters: ['-developer', '-agency', '-marketplace', '-amazon employee'],
    companyTypeExpansions: ['ecommerce brand', 'DTC brand', 'Shopify store', 'online store', 'retail brand', 'consumer brand', 'e-commerce company', 'apparel brand'],
    roleExpansions: ['founder', 'CEO', 'owner', 'co-founder', 'brand owner', 'head of ecommerce', 'director of ecommerce', 'DTC founder'],
    exclusions: ['developer', 'agency', 'marketplace', 'Amazon employee', 'Shopify employee', 'platform engineer'],
    seamDescription: 'brand/store owner required; platform employees/agencies fail'
  }
};

export function resolveBusinessArchetype(briefOrQuery: string): BusinessArchetype | undefined {
  const cluster = deriveDomainCluster(briefOrQuery);
  if (cluster && BUSINESS_ARCHETYPES[cluster]) {
    return BUSINESS_ARCHETYPES[cluster];
  }
  const text = String(briefOrQuery || '').toLowerCase();
  if (/\b(agency|agencies|consulting|studio|client\s+services)\b/i.test(text)) return BUSINESS_ARCHETYPES.b2b_agency;
  if (/\b(saas|software\s+company|platform)\b/i.test(text)) return BUSINESS_ARCHETYPES.b2b_saas;
  if (/\b(coach|coaching|executive coach|mastermind|mentorship)\b/i.test(text)) return BUSINESS_ARCHETYPES.executive_coaching;
  if (/\b(ecommerce|e-commerce|shopify|d2c|apparel|retail|store|brand)\b/i.test(text)) return BUSINESS_ARCHETYPES.ecommerce_retail;
  if (/\b(medical|clinic|doctor|physician|healthcare)\b/i.test(text)) return BUSINESS_ARCHETYPES.healthcare_life_sciences;
  if (/\b(law\s*firm|attorney|lawyer|cpa|accounting|accounting\s+firm)\b/i.test(text)) return BUSINESS_ARCHETYPES.professional_services;
  if (/\b(manufacturing|industrial|factory|fabrication)\b/i.test(text)) return BUSINESS_ARCHETYPES.manufacturing_industrial;
  if (/\b(plumbing|hvac|roofing|electrician|contractor|dental)\b/i.test(text)) return BUSINESS_ARCHETYPES.local_services;
  return undefined;
}

export const COUNTRY_TO_METROS: Record<string, string[]> = {
  australia: ["Sydney", "Melbourne", "Brisbane", "Perth"],
  australian: ["Sydney", "Melbourne", "Brisbane", "Perth"],
  au: ["Sydney", "Melbourne", "Brisbane", "Perth"],
  uk: ["London", "Manchester", "Bristol", "Edinburgh", "Birmingham"],
  "united kingdom": ["London", "Manchester", "Bristol", "Edinburgh", "Birmingham"],
  britain: ["London", "Manchester", "Bristol", "Edinburgh", "Birmingham"],
  british: ["London", "Manchester", "Bristol", "Edinburgh", "Birmingham"],
  england: ["London", "Manchester", "Bristol", "Birmingham"],
  canada: ["Toronto", "Vancouver", "Montreal", "Ottawa", "Calgary"],
  canadian: ["Toronto", "Vancouver", "Montreal", "Ottawa", "Calgary"],
  usa: ["Austin", "San Francisco", "New York", "Seattle", "Chicago", "Boston", "Denver", "Los Angeles", "Miami"],
  "united states": ["Austin", "San Francisco", "New York", "Seattle", "Chicago", "Boston", "Denver", "Los Angeles", "Miami"],
  us: ["Austin", "San Francisco", "New York", "Seattle", "Chicago", "Boston"],
  america: ["Austin", "San Francisco", "New York", "Seattle", "Chicago", "Boston"],
  american: ["Austin", "San Francisco", "New York", "Seattle", "Chicago", "Boston"],
  "new zealand": ["Auckland", "Wellington", "Christchurch", "Tauranga", "Hamilton", "Dunedin", "Palmerston North", "Nelson", "Queenstown"],
  nz: ["Auckland", "Wellington", "Christchurch", "Tauranga", "Hamilton", "Dunedin", "Palmerston North", "Nelson", "Queenstown"],
  germany: ["Berlin", "Munich", "Frankfurt", "Hamburg", "Cologne", "Stuttgart"],
  german: ["Berlin", "Munich", "Frankfurt", "Hamburg", "Cologne", "Stuttgart"],
  de: ["Berlin", "Munich", "Frankfurt", "Hamburg", "Cologne", "Stuttgart"],
  france: ["Paris", "Lyon", "Marseille", "Toulouse", "Bordeaux"],
  french: ["Paris", "Lyon", "Marseille", "Toulouse", "Bordeaux"],
  fr: ["Paris", "Lyon", "Marseille", "Toulouse", "Bordeaux"],
  netherlands: ["Amsterdam", "Rotterdam", "Utrecht", "Eindhoven"],
  dutch: ["Amsterdam", "Rotterdam", "Utrecht", "Eindhoven"],
  nl: ["Amsterdam", "Rotterdam", "Utrecht", "Eindhoven"],
  ireland: ["Dublin", "Cork", "Galway"],
  irish: ["Dublin", "Cork", "Galway"],
  ie: ["Dublin", "Cork", "Galway"],
  spain: ["Madrid", "Barcelona", "Valencia", "Seville"],
  spanish: ["Madrid", "Barcelona", "Valencia", "Seville"],
  es: ["Madrid", "Barcelona", "Valencia", "Seville"],
  italy: ["Milan", "Rome", "Turin", "Bologna"],
  italian: ["Milan", "Rome", "Turin", "Bologna"],
  it: ["Milan", "Rome", "Turin", "Bologna"],
  switzerland: ["Zurich", "Geneva", "Basel", "Lausanne"],
  swiss: ["Zurich", "Geneva", "Basel", "Lausanne"],
  ch: ["Zurich", "Geneva", "Basel", "Lausanne"],
  sweden: ["Stockholm", "Gothenburg", "Malmo"],
  swedish: ["Stockholm", "Gothenburg", "Malmo"],
  se: ["Stockholm", "Gothenburg", "Malmo"],
  singapore: ["Singapore"],
  sg: ["Singapore"],
  japan: ["Tokyo", "Osaka", "Yokohama"],
  japanese: ["Tokyo", "Osaka", "Yokohama"],
  jp: ["Tokyo", "Osaka", "Yokohama"],
};

/**
 * Major cities the query planner routinely emits that COUNTRY_TO_METROS does not list.
 * Kept separate so the replenishment rotation (which iterates COUNTRY_TO_METROS) is unchanged.
 */
const EXTRA_KNOWN_METROS = [
  "Atlanta", "Dallas", "Houston", "Phoenix", "Philadelphia", "Washington", "San Diego",
  "San Jose", "Tampa", "Orlando", "Nashville", "Portland", "Minneapolis", "Detroit",
  "Charlotte", "Raleigh", "Salt Lake City", "Las Vegas", "Pittsburgh", "Columbus",
  "Edmonton", "Winnipeg", "Hamilton", "Quebec City", "Halifax", "Victoria", "Waterloo",
];

export const ALL_KNOWN_METROS: string[] = Array.from(
  new Set([...Object.values(COUNTRY_TO_METROS).flat(), ...EXTRA_KNOWN_METROS]),
);

const KNOWN_METRO_RE = new RegExp(
  `\\b(?:${ALL_KNOWN_METROS.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
  "i",
);

/** True when the query names a known city (whole-word, case-insensitive). */
export const namesKnownMetro = (query: string): boolean => KNOWN_METRO_RE.test(query || "");

export const AMBIGUOUS_METRO_NAMES = new Set<string>(["hamilton", "nelson"]);

// ============================================================================
// Metro-aware geo / tooling vocabulary (contract coherence remediATE v11)
// ============================================================================
// The requirement funnels below must share this geo vocabulary with the rest of
// the engine (querySignature, spec geo resolution) so a brief like
// "agencies in Austin, Denver, Toronto, and Salt Lake City specializing in
// outbound pipeline" can never again invert person_location to the tooling tail.

const US_STATE_NAMES_SRC =
  'alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming';

// Supranational / continental regions that appear as location predicates but are
// not countries (historical contracts carried them as person_location terms).
const REGION_NAMES_SRC =
  'north america|south america|europe|asia|emea|apac|latam|mena|middle east|southeast asia|benelux|scandinavia|latin america|european union';

const US_STATE_RE = new RegExp(`\\b(?:${US_STATE_NAMES_SRC})\\b`, 'i');

// Vendor tools and tooling-signal phrases. Tool words are SIGNAL material; they
// must never become person_location terms or company_type terms (unless the term
// is an org phrase like "B2B cold email agencies").
const TOOLING_SIGNAL_RE = new RegExp(
  `\\b(?:${[
    'clay', 'instantly', 'smartlead', 'apollo', 'zoominfo', 'gong', 'outreach', 'phantombuster',
    'n8n', 'zapier', 'make\\.com', 'hubspot', 'salesforce', 'supabase', 'airtable', 'notion', 'slack',
    'outbound pipeline', 'cold email', 'data enrichment', 'deliverability',
    'self-hosting', 'self-hosted', 'email infrastructure', 'generative ai',
  ].join('|')})\\b`,
  'i',
);

/** An org-noun phrase (""... agencies", "... firms") is a vertical, not a tool. */
const ORG_NOUN_RE = new RegExp(
  '\\b(?:agenc(?:y|ies)|firms?|company|companies|consultan(?:t|cy|cies|ts)?|consulting|studios?|integrat(?:or|ors)?|businesses?|teams?|practices?|enterprises?|startups?|corporations?)\\b',
  'i',
);

// Exported for the corpus regression test (test/prospectContractCorpus.test.ts)
// so its classifications share this vocabulary instead of drifting.
export const TOOLING_SIGNAL_PHRASE_RE = TOOLING_SIGNAL_RE;
export const ORG_NOUN_PHRASE_RE = ORG_NOUN_RE;

// Slightly wider vocabulary used ONLY to score prepositional location captures
// ("in outbound pipeline, Clay data enrichment, or cold email infrastructure"
// must never win over "in Austin, Denver, Toronto, and Salt Lake City").
// The plan's scoring negatives include "SaaS"/"software"; those are kept out of
// the value guards above so org verticals like "restaurant software" remain
// legal company-type terms.
const TOOLING_SCORING_RE = new RegExp(`${TOOLING_SIGNAL_RE.source}|\\b(?:saas|software)\\b`, 'i');

/** True when the term denotes a place (curated metro, country alias, US state, or region). */
export function isGeoTermCandidate(term: string): boolean {
  const value = String(term || '').trim();
  if (!value) return false;
  if (KNOWN_METRO_RE.test(value)) return true;
  if (resolveCountryCode(value)) return true;
  if (US_STATE_RE.test(value)) return true;
  if (new RegExp(`\\b(?:${REGION_NAMES_SRC})\\b`, 'i').test(value)) return true;
  return false;
}

// Participial/buying-clause tails ("... specializing in outbound pipeline",
// "Australia interested in ...") describe intent, not a place or a vertical.
// Applied to location tokens and company-type candidates alike.
const CLAUSAL_TAIL_RE =
  /\s+(?:specializing|specialises?|specializ(?:ed|ing)|specialis(?:ed|ing)|focusing|focused|concentrating|aiming|targeting|interested|working|looking|who\s+(?:post|share|write|talk|discuss|speak|publish)(?:s|ed|ing)?(?:\s+about)?|post(?:ing|s)?(?:\s+about)?|sharing|discussing)\b[\s\S]*$/i;

/**
 * Geo entities named anywhere in a brief (metros, countries, states, regions).
 * Used by the location funnel as a registry-based rescue so named places are
 * always available as location candidates regardless of prepositional position.
 */
export function scanBriefGeoEntities(brief: string): string[] {
  const text = clean(brief);
  if (!text) return [];
  const matches: string[] = [];
  const nonAmbiguousMetros = ALL_KNOWN_METROS.filter(
    (name) => !AMBIGUOUS_METRO_NAMES.has(name.toLowerCase()),
  );
  if (nonAmbiguousMetros.length > 0) {
    for (const m of text.matchAll(
      new RegExp(
        `\\b(${nonAmbiguousMetros.map((name) => name.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")).join("|")})\\b`,
        "gi",
      ),
    )) {
      matches.push(m[1]);
    }
  }
  for (const m of text.matchAll(new RegExp(`\\b(${US_STATE_NAMES_SRC})\\b`, 'gi'))) {
    // Avoid US state Georgia colliding with unrelated non-US context only when capitalized match is present
    matches.push(m[1]);
  }
  for (const m of text.matchAll(new RegExp(`\\b(${REGION_NAMES_SRC})\\b`, 'gi'))) matches.push(m[1]);
  // Countries: single tokens plus two-word names like "united states".
  // Apply pronoun-collision guards matching resolveGeo() so "Help us find..." never leaks "us" -> USA.
  const PRONOUN_COLLISIONS = new Set(['us', 'me', 'am', 'in', 'is', 'at', 'as', 'an', 'be', 'by', 'do', 'go', 'he', 'if', 'it', 'my', 'no', 'of', 'on', 'or', 'so', 'to', 'up', 'we']);
  const words = lower(text).split(/[^a-z0-9.']+/).filter(Boolean);
  const pairs = words.map((w, i) => (words[i + 1] ? `${w} ${words[i + 1]}` : '')).filter(Boolean);
  for (const token of [...words, ...pairs]) {
    if (!resolveCountryCode(token)) continue;
    if (token === 'british' && /\bbritish\s+columbia\b/i.test(text)) continue;
    if (token.length <= 2 && PRONOUN_COLLISIONS.has(token)) {
      const upperHit = new RegExp(`\\b${token.toUpperCase()}\\b`).test(text);
      const prepHit = new RegExp(`\\b(?:in|from|based\\s+in|located\\s+in|across|near)\\s+${token}\\b`, 'i').test(text);
      if (!upperHit && !prepHit) continue;
    }
    matches.push(token);
  }
  return unique(matches);
}

export function metroWithCountry(metro: string, countryCanonical?: string | null): string {
  if (!countryCanonical) return metro;
  const cLower = countryCanonical.toLowerCase();
  const mLower = metro.toLowerCase();
  if (mLower.includes(cLower)) return metro;
  return `${metro} ${countryCanonical}`.trim();
}

export const expandAcceptableTerms = (
  scope: RequirementScope,
  terms: string[],
  options: { agencyBrief?: boolean } = {}
): string[] => {
  const expanded: string[] = [];
  if (scope === 'person_location') {
    for (const t of terms) {
      const canonical = COUNTRY_CANONICAL_MAP[String(t || '').trim().toLowerCase()];
      if (canonical && !expanded.includes(canonical)) {
        expanded.push(canonical);
      }
      expanded.push(t);
    }
  } else {
    expanded.push(...terms);
  }
  const hasTerm = (list: string[], matches: string[]) =>
    list.some(t => {
      const lowerT = t.toLowerCase().trim();
      return matches.some(m => {
        const lowerM = m.toLowerCase().trim();
        if (lowerT === lowerM) return true;
        const escaped = lowerM.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
        return new RegExp(`(^|[^a-zA-Z0-9])${escaped}([^a-zA-Z0-9]|$)`, 'i').test(lowerT);
      });
    });

  if (scope === 'person_location') {
    const hasExplicitSubnationalPlace = terms.some((t) => {
      const cleanT = String(t || '').trim();
      if (!cleanT) return false;
      if (resolveCountryCode(cleanT)) return false;
      return KNOWN_METRO_RE.test(cleanT) || US_STATE_RE.test(cleanT) || /\bnyc\b/i.test(cleanT);
    });
    if (!hasExplicitSubnationalPlace) {
      if (hasTerm(terms, ['usa', 'united states', 'us', 'america'])) {
        expanded.push('USA', 'United States', 'US', 'U.S.', 'America');
        expanded.push('Austin', 'San Francisco', 'New York', 'Seattle', 'Chicago', 'Boston', 'Denver', 'Los Angeles', 'Miami');
      }
      if (hasTerm(terms, ['uk', 'united kingdom', 'britain', 'england'])) {
        expanded.push('UK', 'United Kingdom', 'Britain', 'England');
        expanded.push('London', 'Manchester', 'Bristol', 'Edinburgh', 'Birmingham');
      }
      if (hasTerm(terms, ['canada', 'canadian'])) {
        expanded.push('Canada', 'Canadian');
        expanded.push('Toronto', 'Vancouver', 'Montreal', 'Ottawa', 'Calgary');
      }
      if (hasTerm(terms, ['australia', 'australian', 'au'])) {
        expanded.push('Australia', 'Australian');
        expanded.push('Sydney', 'Melbourne', 'Brisbane', 'Perth');
      }
      if (hasTerm(terms, ['new zealand', 'newzealand', 'nz'])) {
        expanded.push('New Zealand', 'NZ');
        expanded.push('Auckland', 'Wellington', 'Christchurch');
      }
      if (hasTerm(terms, ['germany', 'german', 'de'])) {
        expanded.push('Germany', 'German');
        expanded.push('Berlin', 'Munich', 'Frankfurt', 'Hamburg', 'Cologne', 'Stuttgart');
      }
      if (hasTerm(terms, ['france', 'french', 'fr'])) {
        expanded.push('France', 'French');
        expanded.push('Paris', 'Lyon', 'Marseille', 'Toulouse', 'Bordeaux');
      }
      if (hasTerm(terms, ['netherlands', 'dutch', 'nl'])) {
        expanded.push('Netherlands', 'Dutch');
        expanded.push('Amsterdam', 'Rotterdam', 'Utrecht', 'Eindhoven');
      }
      if (hasTerm(terms, ['ireland', 'irish', 'ie'])) {
        expanded.push('Ireland', 'Irish');
        expanded.push('Dublin', 'Cork', 'Galway');
      }
      if (hasTerm(terms, ['spain', 'spanish', 'es'])) {
        expanded.push('Spain', 'Spanish');
        expanded.push('Madrid', 'Barcelona', 'Valencia', 'Seville');
      }
      if (hasTerm(terms, ['italy', 'italian', 'it'])) {
        expanded.push('Italy', 'Italian');
        expanded.push('Milan', 'Rome', 'Turin', 'Bologna');
      }
      if (hasTerm(terms, ['switzerland', 'swiss', 'ch'])) {
        expanded.push('Switzerland', 'Swiss');
        expanded.push('Zurich', 'Geneva', 'Basel', 'Lausanne');
      }
      if (hasTerm(terms, ['sweden', 'swedish', 'se'])) {
        expanded.push('Sweden', 'Swedish');
        expanded.push('Stockholm', 'Gothenburg', 'Malmo');
      }
      if (hasTerm(terms, ['singapore', 'sg'])) {
        expanded.push('Singapore');
      }
      if (hasTerm(terms, ['japan', 'japanese', 'jp'])) {
        expanded.push('Japan', 'Japanese');
        expanded.push('Tokyo', 'Osaka', 'Yokohama');
      }
    }
  }

  if (scope === 'person_role') {
    if (terms.some(t => /\b(owners?|firm owner|agency owner|founders?|co-?founder|ceo|chief executive officer|(?<!vice\s+)presidents?|managing partner|managing director|proprietor)\b/i.test(t))) {
      const ownerFamily = ['owner', 'owners', 'firm owner', 'founder', 'founders', 'co-founder', 'cofounder', 'CEO', 'chief executive officer', 'managing partner', 'managing director', 'president', 'proprietor'];
      if (options.agencyBrief || terms.some(t => /\bagency\s+owner\b/i.test(t))) {
        ownerFamily.push('agency owner');
      }
      expanded.push(...ownerFamily);
    }
    if (terms.some(t => /\bheads?\b/i.test(t))) {
      expanded.push('head', 'heads');
    }
    if (terms.some(t => /\bdirectors?\b/i.test(t))) {
      expanded.push('director', 'directors');
    }
    if (terms.some(t => /\b(vps?|vice\s+presidents?)\b/i.test(t))) {
      expanded.push('vp', 'vps', 'vice president', 'vice presidents');
    }
    if (terms.some(t => /\b(cto|chief technology officer|vp engineering|vice president engineering|vp product|vice president product)\b/i.test(t))) {
      expanded.push('CTO', 'chief technology officer', 'VP Engineering', 'vice president engineering', 'VP Product', 'vice president product', 'founder', 'co-founder', 'CEO');
    }
    if (terms.some(t => /\b(practice owner|medical director|managing physician|clinical director|cmo|chief medical officer|clinic owner|doctor|physician)\b/i.test(t))) {
      expanded.push('practice owner', 'medical director', 'managing physician', 'clinical director', 'CMO', 'chief medical officer', 'clinic owner', 'doctor', 'physician owner');
    }
    if (terms.some(t => /\b(managing partner|equity partner|founding partner|name partner|senior partner|practice leader)\b/i.test(t))) {
      expanded.push('managing partner', 'equity partner', 'founding partner', 'name partner', 'senior partner', 'partner', 'practice leader', 'owner');
    }
    if (terms.some(t => /\b(plant manager|director of manufacturing|vp operations|vice president operations)\b/i.test(t))) {
      expanded.push('plant manager', 'director of manufacturing', 'VP Operations', 'vice president operations', 'president & owner', 'president', 'owner', 'founder');
    }
  }

  if (scope === 'company_type' || scope === 'company_industry') {
    if (terms.some(t => /\b(enterprise|mid-to-large\s+enterprise|large\s+enterprise)\b/i.test(t))) {
      expanded.push('enterprise', 'mid-to-large enterprise', 'large enterprise', 'enterprise company', 'Fortune 500', 'corporate');
    }
    const agencyTerms = Boolean(
      options.agencyBrief ||
      terms.some(t => /\b(agenc(?:y|ies)|consultanc(?:y|ies)|studios?|integrators?)\b/i.test(t))
    );
    if (agencyTerms && terms.some(t => /\b(agenc|firm|consult|service|solution|advisory|studio|partner|integrat|business|provider)/i.test(t))) {
      const isAI = terms.some(t => /\b(ai|artificial intelligence|machine learning|ml)\b/i.test(t));
      const hasVerticalModifier = isAI || terms.some(t =>
        /\b(?:marketing|digital|seo|sem|ppc|creative|design|branding|pr|public relations|recruiting|staffing|talent|real estate|property|outbound|lead generation|development|software|web|ecommerce|analytics|data|cloud|cybersecurity|automation)\s+(?:agenc|firm|consult|service|solution|advisory|studio|partner)/i.test(t),
      );
      if (isAI) {
        expanded.push(
          'AI agency',
          'AI integrator',
          'AI solutions provider',
          'AI solutions firm',
          'AI studio',
          'AI automation agency',
          'AI services firm',
          'AI agencies',
          'AI firm',
          'AI partner',
          'AI consultancy',
          'AI consulting firm',
          'AI advisory firm',
          'artificial intelligence agency',
          'AI-powered agency',
          // Keep base agency nouns for query/judge recall; strict auto-pass
          // matching in evidenceSelection filters out generic nouns when
          // specialized AI terms are present.
          'agency',
          'integrator',
          'solutions provider',
          'solutions firm',
          'studio',
          'services firm',
          'agencies',
          'firm',
          'partner',
          'consultancy',
          'consulting firm',
          'advisory firm'
        );
      } else if (!hasVerticalModifier) {
        // Generic agency briefs expand across generic client-services nouns.
        // Specialized vertical briefs keep their niche modifier to prevent
        // deterministic auto-pass on unrelated creative/PR/talent agencies.
        expanded.push(
          'agency',
          'integrator',
          'solutions provider',
          'solutions firm',
          'studio',
          'services firm',
          'agencies',
          'firm',
          'partner',
          'consultancy',
          'consulting firm',
          'advisory firm'
        );
      }
    }
    if (terms.some(t => /\b(saas|software|platform|cloud\s+software)\b/i.test(t))) {
      expanded.push('SaaS', 'software company', 'B2B SaaS', 'software platform', 'cloud software', 'enterprise software', 'software vendor');
    }
    if (terms.some(t => /\bhospitals?\b/i.test(t))) {
      expanded.push('hospital', 'medical center', 'health system');
    }
    if (terms.some(t => /\b(clinics?|medical practices?|private practices?|dental)\b/i.test(t))) {
      expanded.push('medical practice', 'private practice', 'clinic', 'healthcare clinic', 'medical center', 'clinical practice', 'healthcare group');
    }
    if (terms.some(t => /\b(law\s*firms?|legal\s+practices?|attorneys?|lawyers?)\b/i.test(t))) {
      expanded.push('law firm', 'legal practice', 'law practice');
    }
    if (terms.some(t => /\b(accounting|cpa|tax\s*firms?|bookkeeping)\b/i.test(t))) {
      expanded.push('accounting firm', 'cpa firm', 'tax firm');
    }
    if (terms.some(t => /\b(manufacturing|industrial|manufacturer|fabrication|factory|production\s+plant)\b/i.test(t))) {
      expanded.push('manufacturing company', 'manufacturer', 'fabrication facility', 'industrial plant', 'factory', 'production facility');
    }
    if (terms.some(t => /\b(contractor|plumbing|hvac|roofing|electrician)\b/i.test(t))) {
      expanded.push('contractor', 'plumbing company', 'hvac contractor', 'roofing contractor', 'electrical contractor', 'local business');
    }
  }

  return unique(expanded, 60);
};

const INTENT_TRIGGER_PATTERN = /\b(hiring|recruiting|looking\s+for|seeking|using|evaluating|migrating|switching|scaling\s+past|manual\s+process|bottleneck|open\s+role|partner\s+program|white\s*label|subcontract)\b/i;

export function detectDecompositionMode(brief: string): DecompositionMode {
  const text = clean(brief);
  if (!text) return 'single_stream_identity';
  const words = text.split(/\s+/).filter(Boolean);
  if (INTENT_TRIGGER_PATTERN.test(text)) {
    return 'dual_stream_intent';
  }
  if (words.length > 14) {
    return 'dual_stream_intent';
  }
  return 'single_stream_identity';
}

export function isAgencyContract(contractOrBrief: ProspectContract | string): boolean {
  if (!contractOrBrief) return false;
  const text = typeof contractOrBrief === 'string'
    ? contractOrBrief
    : `${contractOrBrief.brief || ''} ${(contractOrBrief.requirements || []).map(r => `${r.description} ${r.acceptableTerms?.join(' ') || ''}`).join(' ')}`;
  return /\b(agenc(y|ies)?|consultan(cy|cies|t|ts)?|consulting|studios?|integrat(or|ors)?|client\s+services?|advisory\s+firm)\b/i.test(text);
}

/**
 * Decision-maker bonuses, penalties and gates only apply when the brief asks for authority.
 * For briefs that target engineers, nurses or buyers they would rank the wrong people first.
 */
export function isAuthorityRelevant(
  contract: { authorityRequired?: boolean } | null | undefined,
): boolean {
  return contract?.authorityRequired !== false;
}

export const TOOL_LEXICONS_BY_CLUSTER: Record<string, RegExp> = {
  b2b_agency: /\b(n8n|zapier|make|hubspot|salesforce|supabase|airtable|notion|clickup|monday|asana|trello|slack|go\s?high\s?level|ghl|semrush|ahrefs|google\s?ads|meta\s?ads|mailchimp|activecampaign|klaviyo|figma|canva|webflow|wordpress)\b/i,
  b2b_saas: /\b(react|python|aws|gcp|azure|docker|kubernetes|terraform|datadog|stripe|segment|amplitude|mixpanel|postman|github|gitlab|jira|confluence|vercel|netlify|supabase|firebase)\b/i,
  executive_coaching: /\b(calendly|zoom|loom|kajabi|teachable|thinkific|circle|mighty\s?networks|convertkit|beehiiv|substack|notion|clickup)\b/i,
  ecommerce_retail: /\b(shopify|woocommerce|magento|bigcommerce|klaviyo|attentive|gorgias|recharge|skio|stamped|yotpo|aftership|shipbob|deliverr|amazon\s?seller|google\s?merchant)\b/i,
  healthcare_life_sciences: /\b(epic|cerner|athenahealth|drchrono|practice\s?fusion|kareo|nextgen|allscripts|meditech|veeva)\b/i,
  professional_services: /\b(clio|mycase|smokeball|practice\s?panther|bill4time|timeslips|quickbooks|xero|sage|thomson\s?reuters|lexisnexis|westlaw)\b/i,
  local_services: /\b(jobber|housecall\s?pro|servicetitan|fieldedge|successware|quickbooks|freshbooks|square|clover|yelp)\b/i,
  manufacturing_industrial: /\b(sap|oracle|epicor|infor|netsuite|syspro|plex|procore|autodesk|solidworks|mastercam)\b/i,
};

export const UNIVERSAL_TOOLS_REGEX = /\b(n8n|zapier|make|hubspot|salesforce|airtable|notion|slack|google\s?sheets|excel|power\s?bi|tableau|chatgpt|openai|anthropic|claude|python|aws)\b/i;

export function isRecognizedTool(term: string, cluster?: string): boolean {
  if (UNIVERSAL_TOOLS_REGEX.test(term)) return true;
  if (cluster && TOOL_LEXICONS_BY_CLUSTER[cluster]?.test(term)) return true;
  for (const regex of Object.values(TOOL_LEXICONS_BY_CLUSTER)) {
    if (regex.test(term)) return true;
  }
  return false;
}

/**
 * The fallback never adds an inferred audience. It keeps a search usable when
 * the contract compiler is unavailable, while still preserving supplied spec
 * constraints as hard requirements.
 */
export function buildDeterministicProspectContract(brief: string, spec: Partial<SearchSpec> = {}): ProspectContract {
  const agencyBrief = isAgencyContract(brief);
  const requirements: ProspectRequirement[] = [];
  const add = (scope: RequirementScope, terms: string[], importance: 'hard' | 'soft' = 'hard') => {
    const accepted = expandAcceptableTerms(scope, includeTerms(terms, brief), { agencyBrief });
    if (!accepted.length) return;
    const reqClass = classifyRequirement(scope, importance, accepted[0]);
    const hardness = assignQueryHardness(reqClass);
    requirements.push({
      id: requirementId(scope, requirements.filter(item => item.scope === scope).length),
      scope,
      importance,
      requirementClass: reqClass,
      queryHardness: hardness,
      evidenceModality: scope === 'signal' ? 'open_web_signal' : scope === 'company_size' ? 'inferred' : 'structured_profile',
      description: accepted.slice(0, 3).join(' or '),
      sourcePhrase: accepted[0],
      acceptableTerms: accepted,
      queryable: reqClass !== 'system_invariant',
      acceptableEvidenceSources: []
    });
  };

  const addWithAlternatives = (
    scope: RequirementScope,
    sourcePhrase: string,
    acceptableTerms: string[],
    importance: 'hard' | 'soft' = 'hard'
  ) => {
    if (!sourceAppearsInBrief(sourcePhrase, brief)) {
      if (importance === 'hard') {
        console.warn(`[prospectContract] Dropping ungrounded hard requirement "${sourcePhrase}" (${scope}) not in brief.`);
      }
      return;
    }
    const accepted = expandAcceptableTerms(scope, unique([sourcePhrase, ...acceptableTerms]), { agencyBrief });
    const reqClass = classifyRequirement(scope, importance, sourcePhrase);
    const hardness = assignQueryHardness(reqClass);
    requirements.push({
      id: requirementId(scope, requirements.filter(item => item.scope === scope).length),
      scope,
      importance,
      requirementClass: reqClass,
      queryHardness: hardness,
      evidenceModality: scope === 'signal' ? 'open_web_signal' : scope === 'company_size' ? 'inferred' : 'structured_profile',
      description: sourcePhrase,
      sourcePhrase,
      acceptableTerms: accepted,
      queryable: reqClass !== 'system_invariant',
      acceptableEvidenceSources: []
    });
  };

  // G22: plural-tolerant role matchers -- "CEOs", "Presidents", "VPs",
  // "co-founders" must resolve to person_role, never leak to company_type.
  const roleHints = ['owner', 'owners', 'founder', 'founders', 'co-founder', 'co-founders', 'cofounder', 'cofounders', 'ceo', 'ceos', 'chief executive officer', 'chief executive officers', 'president', 'presidents', 'partner', 'partners', 'vp', 'vps', 'vice president', 'vice presidents', 'head of', 'director', 'directors'];
  const hintedRoles = roleHints.filter(term => {
    if (term === 'head of') {
      return /\bheads?\s+of\b/i.test(brief);
    }
    return new RegExp(`\\b${term.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}(?:s|es)?\\b`, 'i').test(brief);
  });

  // Guard rails: free-text briefs routinely contain buying-signal timeframes
  // ("from the last 45 days seeking...") and role modifiers ("Managing
  // Partners", "Operations Directors"). The naive extractors below mistake
  // these for geographic locations and company types, producing unsatisfiable
  // hard requirements that silently zero out judge qualification rates.
  const JUNK_TERM_PATTERN = /\b(last|past|within|over|next|during|days?|weeks?|months?|years?|hours?|today|yesterday|seeking|hiring|recruiting|using|tools?|workflows?|signals?|employees|budget)\b/i;
  const isCleanRequirementTerm = (value: unknown) => {
    const v = String(value || '').trim();
    return v.length > 1 && v.length <= 48 && !JUNK_TERM_PATTERN.test(v);
  };

  // G22: plural-tolerant role guard so a bare role ("CEOs") can never be
  // emitted as company_type by the comma/conjunction loop below.
  const ROLE_WORDS_PATTERN = /\b(owners?|founders?|co-founders?|cofounders?|ceos?|presidents?|partners?|directors?|executives?|vps?|vice\s+presidents?|chief\s+executives?(?:\s+officers?)?|heads?|ctos?|cmos?|cros?|cfos?|\bcoo\b|\bcoos\b)\b/i;
  const CONJUNCTION_STOP_PATTERN = /^(?:or|and|with|of|at|in|for|from|to|a|an|the|by|who|which)\b|\b(?:or|and|with|of|at|in|for|from|to|a|an|the|by|who|which)$/i;
  const COMPANY_TITLE_PREFIX_PATTERN = /^(?:managing|senior|junior|lead|principal|chief|executive|vp|vice|deputy|head|director|directors|founder|owner|ceo|president)\b/i;

  const ACTION_VERB_PREFIX_PATTERN = /^(?:find|search|get|locate|look\s+for|target|identify|seek|discover|show\s+me|give\s+me|i\s+want(?:\s+to)?|i\s+need(?:\s+to)?)\s+/i;
  const ACTION_VERB_ALONE_PATTERN = /^(?:find|search|get|locate|look|target|identify|seek|discover|show|want|need)$/i;

  const isCleanCompanyTypeTerm = (value: unknown): boolean => {
    const v = clean(value);
    if (!v || v.length < 2 || v.length > 48) return false;
    // A company type is a noun phrase: a leading count ("40 US AI agency") is a
    // number that leaked from the brief, not a vertical.
    if (/^\d/.test(v)) return false;
    if (ROLE_WORDS_PATTERN.test(v)) return false;
    if (CONJUNCTION_STOP_PATTERN.test(v)) return false;
    if (COMPANY_TITLE_PREFIX_PATTERN.test(v)) return false;
    if (JUNK_TERM_PATTERN.test(v)) return false;
    if (/^exclude(?:s|d|ing)?\b/i.test(v)) return false;
    // Buying-clause fragments ("UK who use Clay", "talk about ... deliverability",
    // "looking to adopt generative AI") are context, not company types.
    if (/\bwho\s+(?:use|talk|need|want|require|adopt|care|post|share|write)\b/i.test(v)) return false;
    if (/\b(?:talk(?:ing)?\s+about|looking\s+(?:to|for)|interested\s+in|post(?:ing|s)?\s+about|sharing\s+about|discussing)\b/i.test(v)) return false;
    if (ACTION_VERB_ALONE_PATTERN.test(v)) return false;
    return true;
  };

  const rawLocMatch = clean(brief).match(
    /\b(?:in|near|from)\s+([A-Za-z0-9 ,.'&/-]{1,120}?)(?=\s+\b(?:in|near|from|located|with|seeking|having|who|where|that|using|for)\b|[;]|$)/gi
  );
  // Fix (v11): score every prepositional capture instead of blindly taking the
  // LAST one. The historic last-match rule (added 8ef4be9 for multi-geo briefs)
  // inverted compound briefs of the shape "agencies in <cities> specializing in
  // <tooling>" to their tooling tail: captured captured "in Austin ... Salt
  // Lake City" was correct but the LAST capture was the tooling list, so
  // person_location became ["outbound pipeline","Clay data enrichment",...].
  // Existing tests pin that "Founders in B2B SaaS in Austin, TX" yields Austin
  // (never "B2B SaaS") - scoring keeps both: +10 per geo token, -10 per tooling
  // token (plan vocabulary includes SaaS/software). A capture scoring > 0 wins;
  // a neutral capture (0) falls back to the historic last-match rule so
  // non-registry places like "Dubai" still resolve; a capture scoring < 0
  // (tooling-poisoned) can never be captured.
  const scoreLocCapture = (capture: string): number => {
    const group = capture.replace(/^\b(?:in|near|from)\s+/i, '').replace(/[.,;]+$/, '');
    let score = 0;
    for (const token of group.split(/,|\band\b|\bor\b|\//)) {
      const term = token.trim().replace(CONJUNCTION_STOP_PATTERN, '').trim();
      if (!term) continue;
      if (isGeoTermCandidate(term)) score += 10;
      if (TOOLING_SCORING_RE.test(term)) score -= 10;
    }
    return score;
  };
  let locCaptureGroup = '';
  if (rawLocMatch && rawLocMatch.length > 0) {
    let bestScore = -Infinity;
    let bestIndex = -1;
    for (let i = 0; i < rawLocMatch.length; i++) {
      const score = scoreLocCapture(rawLocMatch[i]);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    if (bestScore > 0) {
      locCaptureGroup = rawLocMatch[bestIndex].replace(/^\b(?:in|near|from)\s+/i, '').replace(/[.,;]+$/, '');
    } else if (bestScore === 0) {
      // Neutral capture (no geo and no tooling signal): keep the historic
      // last-match behavior for non-registry places ("Dubai", local cities).
      // bestScore < 0 means every capture is tooling-poisoned; never capture.
      locCaptureGroup = rawLocMatch[rawLocMatch.length - 1].replace(/^\b(?:in|near|from)\s+/i, '').replace(/[.,;]+$/, '');
    }
  }
  // Registry rescue: cities/states/countries named anywhere in the brief are
  // always valid location candidates, regardless of prepositional position.
  const briefGeoEntities = scanBriefGeoEntities(brief);
  const briefGeoCaseFolded = new Set(briefGeoEntities.map(lower));
  const capturedLocTokens = locCaptureGroup
    ? locCaptureGroup
        .split(/,|\band\b|\bor\b|\//)
        .map(s => s.trim().replace(CONJUNCTION_STOP_PATTERN, '').replace(CLAUSAL_TAIL_RE, '').trim())
        .filter(isCleanRequirementTerm)
        .filter(token => !briefGeoCaseFolded.has(lower(token)))
    : [];
  const extractedLocations = unique([
    ...briefGeoEntities,
    ...capturedLocTokens,
  ]).filter(term => !TOOLING_SIGNAL_RE.test(term));

  // Strip intent/posting clausal tails so their topics never leak into company_type or role
  const postAboutMatch = clean(brief).match(
    /\b(?:who\s+(?:post|share|write|talk|discuss|speak|publish)(?:s|ed|ing)?(?:\s+about)?|post(?:ing|s)?(?:\s+about)?|sharing|discussing)\s+([^.]+)/i
  );
  let intentClauseTopics: string[] = [];
  let briefForCompanySegmentation = clean(brief)
    .replace(/,?\s*\bexclude(?:s|d|ing)?\s+[^.;]+/gi, '')
    .trim();
  if (postAboutMatch) {
    const clauseText = postAboutMatch[1].trim();
    intentClauseTopics = clauseText
      .split(/,|\band\b|\bor\b/i)
      .map(s => s.trim().replace(CLAUSAL_TAIL_RE, '').trim())
      .filter(s => s.length >= 2 && !isGeoTermCandidate(s));
    briefForCompanySegmentation = briefForCompanySegmentation.slice(0, postAboutMatch.index).trim();
  }

  // Pattern A: Prepositional Postfix "[Role] of/at/in/for (a/an)? [Company Type]"
  // e.g. "Founder or owner of a marketing agency with 5-50 employees" -> "marketing agency"
  const ROLE_ALT = 'owners?|founders?|co-founders?|cofounders?|ceos?|presidents?|partners?|directors?|executives?|vps?|heads?';
  // Business functions ("procurement directors", "sales VPs") belong to the role, not the company type.
  const FUNCTION_ALT = 'procurement|purchasing|sales|marketing|growth|engineering|operations|finance|financial|hr|human resources|people|talent|it|information technology|product|supply chain|logistics|legal|compliance|security|data|analytics|customer success|revenue|partnerships|business development|research|clinical|nursing|medical|quality|facilities|training|learning|risk|treasury|tax|audit|communications|design|innovation|digital|strategy|responsible ai|ai governance|ai strategy|ai safety|data governance|model governance|artificial intelligence|machine learning|ai';
  const FUNCTIONAL_AREA_PATTERN = new RegExp(`^(?:${FUNCTION_ALT})$`, 'i');
  const functionalRoleMatch =
    clean(brief).match(new RegExp(`\\b(?:${FUNCTION_ALT})\\s+(?:${ROLE_ALT}|managers?|leads?|officers?|buyers?)\\b`, 'i'))?.[0] || '';
  const prepAtCompanyMatch = briefForCompanySegmentation.match(
    /\b(?:at|for)\s+(?:an?\s+)?([^,.]+?)(?=\s+(?:with|in|near|from|located|who|having)\b|\s+\d+|[,.]|$)/i
  )?.[1]?.trim() || '';
  const prepOfCompanyMatch = briefForCompanySegmentation.match(
    new RegExp(`\\b(?:${ROLE_ALT})\\b\\s+(?:of)\\s+(?:an?\\s+)?([^,.]+?)(?=\\s+(?:at|for|with|in|near|from|located|who|having)\\b|\\s+\\d+|[,.]|$)`, 'i')
  )?.[1]?.trim() || '';
  const prepCompanyMatch = prepAtCompanyMatch || (
    prepOfCompanyMatch && (
      ORG_NOUN_RE.test(prepOfCompanyMatch) ||
      (!FUNCTIONAL_AREA_PATTERN.test(prepOfCompanyMatch) &&
        !/\b(?:ai|governance|strategy|operations|engineering|sales|marketing|finance|product|hr|compliance|risk|safety)\b/i.test(prepOfCompanyMatch))
    )
      ? prepOfCompanyMatch
      : ''
  );

  const roleOfMatches = Array.from(
    clean(brief).matchAll(new RegExp(`\\b(?:${ROLE_ALT}|managers?|leads?|officers?)\\s+of\\s+([A-Za-z0-9 /&-]+?)(?=\\s+(?:at|for|who|$)|[,.])`, 'gi'))
  ).flatMap(m => {
    const full = m[0].trim();
    const sing = singularizeRole(full);
    const alt = full.replace(/^vps?\b/i, 'Vice President');
    return [full, sing, alt].filter(Boolean);
  });

  // Pattern B: Direct Prefix "[Company Type] [Role]"
  // e.g. "AI agency owner" -> "AI agency"
  const rawPrefixMatch = clean(brief).match(new RegExp(`\\b([^,.]+?)\\s+(?:${ROLE_ALT})\\b`, 'i'))?.[1]?.trim() || '';
  const prefixCompanyCandidate = rawPrefixMatch.replace(ACTION_VERB_PREFIX_PATTERN, '').trim();
  // A role word inside the captured prefix means the capture is a role phrase
  // ("Founder or owner of ..." -> "Founder or"), not a company type. Reject it
  // so it cannot become the primary company_type sourcePhrase.
  const prefixCompanyMatch =
    FUNCTIONAL_AREA_PATTERN.test(prefixCompanyCandidate) ||
    new RegExp(`\\b(?:${ROLE_ALT})\\b`, 'i').test(prefixCompanyCandidate) ||
    /\b(?:or|and)\s*$/i.test(prefixCompanyCandidate)
      ? ''
      : prefixCompanyCandidate;

  // Open-vocabulary role: "<role phrase> at|of|in|for <organizations>" for any title,
  // used only when no known role word matched (engineers, nurses, buyers, principals).
  const OPEN_ROLE_STOP = /\b(?:companies|company|firms?|startups?|agencies|businesses|organizations?|brands?)\b/i;
  const briefBody = clean(brief).replace(ACTION_VERB_PREFIX_PATTERN, '').trim();
  const openRoleMatch =
    briefBody.match(/^(.{2,60}?)\s+(?:at|of|in|for|from|working\s+at|employed\s+at|who)\s+/i)?.[1]?.trim() || '';
  const openRolePhrase =
    openRoleMatch &&
    openRoleMatch.split(/\s+/).length <= 5 &&
    !OPEN_ROLE_STOP.test(openRoleMatch) &&
    isCleanRequirementTerm(openRoleMatch)
      ? openRoleMatch
      : '';
  const openCompanyMatch = openRolePhrase
    ? briefBody.match(/\s(?:at|of|for)\s+(?:an?\s+)?([^,.]+?)(?=\s+(?:in|near|from|located|with|who|having)\b|[,.]|$)/i)?.[1]?.trim() || ''
    : '';

  // Pattern C: Headcount / Employee size
  // e.g. "with 5-50 employees", "3 to 15 employees", "20+ employees"
  const sizeMatch = clean(brief).match(/\b(\d+)(?:\s*(?:[-\u2013\u2014]|\bto\b)\s*(\d+)|\s*\+)?\s+(?:employees?|staff|people|person)\b/i);
  const explicitCompanyKeywords = (spec?.company?.keywords || []).filter(keyword => lower(keyword) !== lower(brief) && isCleanCompanyTypeTerm(keyword));
  const ownerMatch = clean(brief).match(/\b(?:firm\s+)?owners?\b/i)?.[0] || '';
  const professionMatch = clean(brief).match(/\b(?:[a-z]+\s+){0,2}(?:lawyers?|attorneys?|dentists?|doctors?|brokers?|accountants?)\b/i)?.[0] || '';
  const firmMatch = clean(brief).match(/\b(?:[a-z]+\s+){0,3}firm\b/i)?.[0] || '';
  const intentMatch = clean(brief).match(/\b(hiring(?:\s+intent)?|recruiting|scaling|funding)\b/i)?.[0] || '';

  // Consolidate all hinted/extracted roles into a unified person_role requirement
  // with an any_of match rule so candidates with any qualifying executive title
  // (e.g. founder, CEO, owner, managing director) qualify without conjunction failures.
  const knownRoleTerms = unique([
    ...(functionalRoleMatch ? [functionalRoleMatch, singularizeRole(functionalRoleMatch)] : []),
    ...roleOfMatches,
    ...(professionMatch && ownerMatch ? [`${professionMatch} ${ownerMatch}`, `${professionMatch} owner`, `${professionMatch} founder`] : []),
    ...(professionMatch ? [professionMatch, professionMatch.replace(/s\b/i, ''), professionMatch.endsWith('s') ? professionMatch : `${professionMatch}s`] : []),
    ...(spec?.person?.includeTitles || []),
    ...hintedRoles,
    ...(ownerMatch ? ['owner', 'owners', 'firm owner', 'firm owners'] : []),
  ]);
  const combinedRoleTerms = knownRoleTerms.length > 0
    ? knownRoleTerms
    : openRolePhrase
      ? unique([openRolePhrase, singularizeRole(openRolePhrase)])
      : [];

  if (combinedRoleTerms.length > 0) {
    const accepted = expandAcceptableTerms('person_role', combinedRoleTerms, { agencyBrief });
    const sourcePhrase =
      functionalRoleMatch ||
      (professionMatch ? (ownerMatch ? `${professionMatch} ${ownerMatch}` : professionMatch) : '') ||
      ownerMatch ||
      hintedRoles[0] ||
      openRolePhrase ||
      spec?.person?.includeTitles?.[0] ||
      'executive';
    const reqClass = classifyRequirement('person_role', 'hard', sourcePhrase);
    const hardness = assignQueryHardness(reqClass);
    requirements.push({
      id: 'person_role-1',
      scope: 'person_role',
      importance: 'hard',
      requirementClass: reqClass,
      queryHardness: hardness,
      evidenceModality: 'structured_profile',
      description: accepted.slice(0, 3).join(' or '),
      sourcePhrase,
      acceptableTerms: accepted,
      queryable: true,
      groupId: 'person_role_group',
      matchRule: 'any_of',
      acceptableEvidenceSources: []
    });
  }

  add('person_location', [...(spec?.person?.locations || []), ...(spec?.company?.locations || []), ...extractedLocations].filter(isCleanRequirementTerm));

  const extractedCompanyTypes: string[] = [];
  const GEO_PREFIX_RE = new RegExp(
    `^(?:${[
      ...ALL_KNOWN_METROS.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      US_STATE_NAMES_SRC,
      REGION_NAMES_SRC,
    ].join('|')})\\b`,
    'i',
  );
  const addCompanyType = (t: string) => {
    const cleaned = clean(t)
      .replace(CLAUSAL_TAIL_RE, '')
      .replace(/\s+(?:in|near|from|located\s+in)\s+.*$/i, '')
      .trim();
    if (!cleaned || !isCleanCompanyTypeTerm(cleaned) || extractedCompanyTypes.includes(cleaned)) return;
    // Platform/availability status ("LinkedIn active", "Twitter presence") describes
    // a channel, not a vertical.
    if (/\b(?:linkedin|twitter|facebook|instagram|tiktok|x)\s+(?:active|presence|profile|verified|available)\b/i.test(cleaned)) return;
    // Functional-area nouns ("Data", "Engineering") describe the role, not a
    // company vertical ("Head of Data at companies" -> not "Data at companies").
    if (FUNCTIONAL_AREA_PATTERN.test(cleaned)) return;
    // A company type must never begin with a place name ("Salt Lake City
    // specializing" / "Australia interested"): the place belongs to
    // person_location. The cleanup above already reduces bare place names to
    // exactly the place; both shapes are rejected here.
    if (GEO_PREFIX_RE.test(cleaned) || isGeoTermCandidate(cleaned)) return;
    // Raw tool/tooling phrases are signal material ("Clay data enrichment",
    // "outbound pipeline"), not verticals - unless the term is an org phrase
    // ("B2B cold email agencies") where the tooling word qualifies the niche.
    if (TOOLING_SIGNAL_RE.test(cleaned) && !ORG_NOUN_RE.test(cleaned)) return;
    extractedCompanyTypes.push(cleaned);
    if (/\b(?:enterprise|mid-to-large\s+enterprise|large\s+enterprise)\b/i.test(cleaned)) {
      if (!extractedCompanyTypes.includes('enterprise')) extractedCompanyTypes.push('enterprise');
    }
  };

  if (prepCompanyMatch && isCleanCompanyTypeTerm(prepCompanyMatch)) {
    // "[Role] of X at Y" composites: the vertical is the final prepositional
    // piece ("Head of Data at companies" -> "companies"), not the role's
    // functional area ("Data"). The "VP of Engineering" capture self-defeats on
    // the comma lookahead and never enters this branch.
    const prepParts = prepCompanyMatch
      .split(/\s+(?:at|for|from)\s+/i)
      .map((s) => s.trim())
      .filter((s) => s && s.length >= 3);
    const companyParts = prepParts.length ? prepParts : [prepCompanyMatch];
    for (const sub of companyParts.flatMap((part) => part.split(/,|\band\b|\bor\b/i)).map((s) => s.trim())) {
      addCompanyType(sub);
    }
  }
  if (prefixCompanyMatch && isCleanCompanyTypeTerm(prefixCompanyMatch)) {
    for (const sub of prefixCompanyMatch.split(/,|\band\b|\bor\b/i).map(s => s.trim())) {
      addCompanyType(sub);
    }
    addCompanyType(prefixCompanyMatch);
  }
  if (firmMatch && isCleanCompanyTypeTerm(firmMatch)) {
    addCompanyType(firmMatch.replace(/lawyer firm/i, 'law firm'));
  }

  // "[Role] of <verticals>" is the canonical company phrase: emit its parts in
  // order so the leading vertical ("AI agencies") is the primary sourcePhrase.
  if (openCompanyMatch) {
    for (const sub of openCompanyMatch.split(/,|\band\b|\bor\b/i).map((x) => x.trim())) {
      if (sub) addCompanyType(sub);
    }
    addCompanyType(openCompanyMatch);
  }

  const roleStopRegex = /\b(?:owners?|founders?|co-founders?|cofounders?|ceos?|presidents?|partners?|directors?|executives?|vps?|vice\s+presidents?|heads?)\b/i;
  for (const segment of briefForCompanySegmentation.split(/,|\band\b|\bor\b/i).map(s => s.trim())) {
    if (!segment) continue;
    const rawPrefix = segment.match(new RegExp(`\\b([^,.]+?)\\s+(?:${ROLE_ALT})\\b`, 'i'))?.[1]?.trim();
    const prefix = rawPrefix ? rawPrefix.replace(ACTION_VERB_PREFIX_PATTERN, '').trim() : '';
    const cleanSegment = segment.replace(ACTION_VERB_PREFIX_PATTERN, '').trim();
    if (prefix && !FUNCTIONAL_AREA_PATTERN.test(prefix)) {
      addCompanyType(prefix);
    } else if (
      cleanSegment &&
      !prefix &&
      !roleStopRegex.test(cleanSegment) &&
      !(openRolePhrase && cleanSegment.toLowerCase().startsWith(openRolePhrase.toLowerCase()))
    ) {
      // Guard: skip segments that look like bare location names (already captured by rawLocMatch)
      // "consultancies in Manchester" is a vertical followed by a place, not a
      // bare place name: strip the location tail before the location guard.
      const segmentWithoutLoc = cleanSegment.replace(/\s+(?:in|near|from|located\s+in|based\s+in)\s+.*$/i, '').trim();
      const isLikelyLocation =
        namesKnownMetro(cleanSegment) ||
        extractedLocations.some(
          loc => loc.toLowerCase() === cleanSegment.toLowerCase()
        ) ||
        (/^[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?$/.test(cleanSegment.trim()) &&
          !/\b(agency|agencies|firm|firms|studio|studios|consultancy|consultancies|company|companies|startup|startups|platform|platforms|software|services|clinic|clinics|practice|group|labs?|shop|store|brand|brands|tech|fintech|healthtech|edtech|biotech|medtech|martech|proptech|insurtech|legaltech)\b/i.test(cleanSegment));
      if (!isLikelyLocation) {
        addCompanyType(cleanSegment);
      } else if (segmentWithoutLoc && segmentWithoutLoc !== cleanSegment && isCleanCompanyTypeTerm(segmentWithoutLoc)) {
        // The place was stripped; the remainder is still a usable vertical.
        addCompanyType(segmentWithoutLoc);
      }
    }
  }

  const primaryCompanyType = extractedCompanyTypes[0] || prefixCompanyMatch || prepCompanyMatch || firmMatch;
  if (primaryCompanyType && isCleanCompanyTypeTerm(primaryCompanyType)) {
    addWithAlternatives('company_type', primaryCompanyType, extractedCompanyTypes);
  }
  add('company_type', explicitCompanyKeywords);
  add('company_industry', spec?.company?.industries || []);
  if (sizeMatch) {
    const minEmployees = Number(sizeMatch[1]);
    const maxEmployees = sizeMatch[2] ? Number(sizeMatch[2]) : undefined;
    const sizePhrase = maxEmployees ? `${minEmployees}-${maxEmployees} employees` : `${minEmployees}+ employees`;
    const sizeAlts = maxEmployees
      ? [sizePhrase, `${minEmployees} to ${maxEmployees} employees`]
      : [sizePhrase, `${minEmployees} or more employees`];
    addWithAlternatives('company_size', sizePhrase, sizeAlts, 'soft');
  }
  if (intentMatch) {
    addWithAlternatives('signal', intentMatch, ['hiring', 'careers', 'open roles', 'recruiting', 'growing team'], 'soft');
  }
  add('signal', spec?.signals?.include || [], 'soft');
  for (const topic of intentClauseTopics) {
    if (topic && isCleanRequirementTerm(topic)) {
      addWithAlternatives('signal', topic, [topic], 'soft');
    }
  }

  // Extract recognized tools from the brief into soft signal requirements
  const detectedBriefTools: string[] = [];
  const wordsInBrief = clean(brief).split(/[\s,()]+/).map(w => w.trim().toLowerCase()).filter(Boolean);
  const clusterForTools = deriveDomainCluster(brief);
  for (const w of wordsInBrief) {
    if (isRecognizedTool(w, clusterForTools) && !detectedBriefTools.includes(w)) {
      detectedBriefTools.push(w);
    }
  }
  if (detectedBriefTools.length > 0) {
    for (const tool of detectedBriefTools) {
      addWithAlternatives('signal', tool, [tool], 'soft');
    }
  }

  // A brief with no editable spec still needs one non-invented hard target.
  if (!requirements.length && clean(brief)) {
    const reqClass = classifyRequirement('company_type', 'hard', clean(brief));
    const hardness = assignQueryHardness(reqClass);
    requirements.push({
      id: 'brief-1',
      scope: 'company_type',
      importance: 'hard',
      requirementClass: reqClass,
      queryHardness: hardness,
      evidenceModality: 'structured_profile',
      description: clean(brief),
      sourcePhrase: clean(brief),
      acceptableTerms: [clean(brief)],
      queryable: reqClass !== 'system_invariant',
      acceptableEvidenceSources: []
    });
  }

  const archetype = resolveBusinessArchetype(brief);
  const isAgency = isAgencyContract(brief) || archetype?.id === 'b2b_agency';
  const defaultExclusions = archetype
    ? archetype.exclusions.filter(e => !e.startsWith('-'))
    : isAgency
      ? ['Staff Engineer', 'Principal Engineer', 'Principal Product Manager', 'SaaS', 'Software Product']
      : [];

  const exclusions = unique([
    ...defaultExclusions,
    ...(spec?.person?.excludeTitles || []),
    ...(spec?.exclusions?.companies || [])
  ].filter(e => !e.startsWith('-')));

  // Deduplicate requirements of the same scope.
  // For person_role, always merge into a single any_of requirement so candidates
  // never have to satisfy multiple contradictory title criteria simultaneously.
  const deduped: ProspectRequirement[] = [];
  for (const req of requirements) {
    const existing = deduped.find(
      item => item.scope === req.scope &&
        (req.scope === 'person_role' ||
         lower(item.sourcePhrase) === lower(req.sourcePhrase) ||
         lower(item.sourcePhrase).includes(lower(req.sourcePhrase)) ||
         lower(req.sourcePhrase).includes(lower(item.sourcePhrase)))
    );
    if (existing) {
      // Merge acceptableTerms instead of creating a duplicate requirement.
      existing.acceptableTerms = unique([...existing.acceptableTerms, ...req.acceptableTerms]);
      if (req.scope === 'person_role') {
        existing.matchRule = 'any_of';
        existing.groupId = 'person_role_group';
        existing.description = existing.acceptableTerms.slice(0, 4).join(' or ');
      }
    } else {
      if (req.scope === 'person_role') {
        req.matchRule = 'any_of';
        req.groupId = 'person_role_group';
      }
      deduped.push(req);
    }
  }

  const fallback = buildContractFallbackQueries(brief, deduped);
  const decompositionMode = detectDecompositionMode(brief);
  
  // Ensure all requirements have requirementClass and queryHardness (defensive)
  for (const req of deduped) {
    if (!req.requirementClass) {
      req.requirementClass = classifyRequirement(req.scope, req.importance, req.sourcePhrase);
    }
    if (!req.queryHardness) {
      req.queryHardness = assignQueryHardness(req.requirementClass);
    }
    if (!req.acceptableEvidenceSources) {
      req.acceptableEvidenceSources = [];
    }
    if (!req.provenance) {
      req.provenance = 'deterministic';
    }
  }
  
  const identityRoles = unique(deduped.filter(r => r.scope === 'person_role').flatMap(r => r.acceptableTerms));
  const identityLocations = unique(deduped.filter(r => r.scope === 'person_location').flatMap(r => r.acceptableTerms));
  const identityCompanyTypes = unique(deduped.filter(r => r.scope === 'company_type').flatMap(r => r.acceptableTerms));
  const identityIndustries = unique(deduped.filter(r => r.scope === 'company_industry').flatMap(r => r.acceptableTerms));

  const identitySpec: IdentitySpec = {
    roles: identityRoles.length ? identityRoles : (spec?.person?.includeTitles || []),
    locations: identityLocations.length ? identityLocations : (spec?.person?.locations || []),
    companyTypes: identityCompanyTypes.length ? identityCompanyTypes : (spec?.company?.keywords || []),
    industries: identityIndustries.length ? identityIndustries : (spec?.company?.industries || []),
    seniorities: spec?.person?.seniorities
  };

  const intentRequirements = deduped.filter(r => r.scope === 'signal' || r.evidenceModality === 'open_web_signal');
  const intentTerms = intentRequirements.flatMap(r => r.acceptableTerms);

  const domainCluster = deriveDomainCluster(brief);
  const intentSpec: IntentSpec = {
    toolingKeywords: intentTerms.filter(t => isRecognizedTool(t, domainCluster)),
    hiringSignals: intentTerms.filter(t => /\b(hiring|recruiting|role|specialist|developer|engineer|lead)\b/i.test(t)),
    painSignals: intentTerms.filter(t => /\b(manual|scaling|bottleneck|legacy|churn|slow)\b/i.test(t)),
    growthSignals: intentTerms.filter(t => /\b(funded|series|expanding|growing|launch)\b/i.test(t))
  };

  return {
    version: 1,
    policyVersion: PROSPECT_CONTRACT_POLICY_VERSION,
    brief: clean(brief),
    decompositionMode,
    identitySpec,
    intentSpec,
    authorityRequired: inferredAuthority(deduped),
    requirements: deduped,
    exclusions,
    initialQueries: fallback
  };
}

export function buildSignalLaneQueries(
  requirements: ProspectRequirement[],
  identitySpec?: IdentitySpec
): SearchQueryPlanItem[] {
  const companyNiche = identitySpec?.companyTypes?.[0] || requirements.find(r => r.scope === 'company_type')?.acceptableTerms?.[0] || '';
  return requirements
    .filter(r => (r.evidenceModality === 'open_web_signal' || r.scope === 'signal') && r.queryable)
    .map((r, i) => {
      let query = r.acceptableTerms.slice(0, 2).join(' ') || r.sourcePhrase;
      if (companyNiche && !lower(query).includes(lower(companyNiche))) {
        query = `${companyNiche} ${query}`.trim();
      }
      return {
        query: query.slice(0, 240),
        family: 'pain_signal' as const,
        intent: 'find_buying_signal' as const,
        expectedSignal: `Open-web evidence corroborating: ${r.description}`,
        priority: i + 1,
        lane: 'signal' as const,
        providerPreference: 'tavily' as const,
        searchDepth: 'basic' as const,
        coveredRequirementIds: [r.id],
        topic: 'general' as const
      };
    });
}

export const ATS_SEARCH_DOMAINS = [
  'boards.greenhouse.io',
  'jobs.lever.co',
  'jobs.ashbyhq.com',
  'apply.workable.com',
] as const;

export function buildAtsLaneQueries(
  _brief: string,
  requirements: ProspectRequirement[],
  identitySpec?: IdentitySpec
): SearchQueryPlanItem[] {
  const candidateRoles = (
    identitySpec?.roles ||
    requirements
      .filter(r => r.scope === 'person_role')
      .flatMap(r => r.acceptableTerms)
  ).filter(r => !/\b(owners?|firm owner|agency owner|founders?|co-?founders?|cofounders?|ceo|chief executive|proprietors?|partners?|managing partners?|managing directors?|presidents?|principals?)\b/i.test(r));

  const contextTerms = identitySpec?.companyTypes?.slice(0, 1) ||
    identitySpec?.industries?.slice(0, 1) ||
    requirements
      .filter(r => r.scope === 'company_type' || r.scope === 'company_industry')
      .flatMap(r => r.acceptableTerms.slice(0, 1));

  const role = candidateRoles[0] || 'Software Engineer';
  const context = contextTerms[0] || '';

  const atsSiteUnion = '(' + ATS_SEARCH_DOMAINS.map(d => `site:${d}`).join(' OR ') + ')';
  const rawQuery = `${atsSiteUnion} "${role}" ${context}`.trim();

  return [{
    query: rawQuery.slice(0, 240),
    family: 'growth_signal' as const,
    intent: 'find_buying_signal' as const,
    expectedSignal: `Live ATS job requisitions on Greenhouse, Lever, Ashby, or Workable for ${role}`,
    priority: 1,
    lane: 'signal' as const,
    providerPreference: 'tavily' as const,
    searchDepth: 'basic' as const,
    coveredRequirementIds: requirements.filter(r => r.scope === 'signal' || r.scope === 'person_role').map(r => r.id),
    topic: 'general' as const,
  }];
}

export const includesAny = (query: string, terms: string[]) => terms.some(term => lower(query).includes(lower(term)));

export function computeCoveredRequirementIds(
  query: string,
  requirements: ProspectRequirement[],
  isSignalLane: boolean = false
): string[] {
  if (isSignalLane) {
    return requirements
      .filter(r => (r.evidenceModality === 'open_web_signal' || r.scope === 'signal'))
      .filter(r => includesAny(query, r.acceptableTerms) || r.importance === 'hard')
      .map(r => r.id);
  }

  const queryLower = lower(query);
  return requirements
    .filter(item => item.importance === 'hard' && item.queryable && item.scope !== 'signal' && item.evidenceModality !== 'open_web_signal')
    .filter(req => {
      if (includesAny(queryLower, req.acceptableTerms)) return true;
      if (req.scope === 'person_location') {
        for (const term of req.acceptableTerms) {
          const cleanTerm = term.toLowerCase().trim();
          const metros = COUNTRY_TO_METROS[cleanTerm];
          if (metros && includesAny(queryLower, metros)) return true;
        }
      }
      return false;
    })
    .map(req => req.id);
}

export function buildContractFallbackQueries(
  brief: string,
  requirements: ProspectRequirement[],
  identitySpec?: IdentitySpec
): SearchQueryPlanItem[] {
  const isAgencyBrief = isAgencyContract(brief) ||
    requirements.some(r => (r.scope === 'company_type' || r.scope === 'company_industry') && isAgencyContract(`${r.description} ${r.acceptableTerms.join(' ')}`));
  const agencyDisambiguation = isAgencyBrief ? '-software -platform -SaaS' : '';

  // Extract single roles (e.g. founder, owner, CEO, managing director)
  const roleReqs = requirements.filter(r => r.scope === 'person_role');
  const extractedRoles = unique(roleReqs.flatMap(r => r.acceptableTerms || []));
  const defaultRoles = [...DEFAULT_DECISION_MAKER_ROLES];
  const roles = extractedRoles.length > 0 ? extractedRoles : defaultRoles;

  // Extract single locations / geos / metros. Zero default-invention:
  // when no geo is mentioned, locations stay empty (global search).
  const locReqs = requirements.filter(r => r.scope === 'person_location');
  const extractedLocations = unique(locReqs.flatMap(r => r.acceptableTerms || []));
  const defaultLocations: string[] = [];

  // Detect distinct geopolitical countries mentioned in requirements or brief
  const detectedCountries: string[] = [];
  const seenCountryKeys = new Set<string>();

  for (const loc of extractedLocations) {
    const cleanLoc = loc.trim().toLowerCase();
    const canonical = COUNTRY_CANONICAL_MAP[cleanLoc];
    if (canonical && !seenCountryKeys.has(canonical.toLowerCase())) {
      seenCountryKeys.add(canonical.toLowerCase());
      detectedCountries.push(canonical);
    }
  }

  const rawBrief = String(brief || '');
  const briefLower = rawBrief.toLowerCase();
  const ISO_PRONOUN_COLLISIONS = new Set([
    'us', 'me', 'am', 'in', 'is', 'at', 'as', 'an', 'be', 'by', 'do', 'go',
    'he', 'if', 'it', 'my', 'no', 'of', 'on', 'or', 'so', 'to', 'up', 'we',
  ]);
  for (const [key, canonical] of Object.entries(COUNTRY_CANONICAL_MAP)) {
    const escapedKey = key.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const keyRegex = new RegExp(`(^|[^a-zA-Z0-9])${escapedKey}([^a-zA-Z0-9]|$)`, 'i');
    if (seenCountryKeys.has(canonical.toLowerCase()) || !keyRegex.test(briefLower)) {
      continue;
    }
    // Zero default-invention: a bare 2-char ISO code must never anchor a country
    // from lowercase prose ("help us find ... in Canada" -> USA). Mirror the
    // resolveGeo guard so fallback queries and geo resolution agree.
    if (key.length <= 2) {
      const upperHit = new RegExp(`\\b${escapedKey.toUpperCase()}\\b`).test(rawBrief);
      const metroHit = (COUNTRY_TO_METROS[key] || COUNTRY_TO_METROS[canonical.toLowerCase()] || [])
        .filter((m: string) => !AMBIGUOUS_METRO_NAMES.has(m.toLowerCase()))
        .some((m: string) => briefLower.includes(m.toLowerCase()));
      if (ISO_PRONOUN_COLLISIONS.has(key.toLowerCase())) {
        const prepositionalHit = new RegExp(
          `\\b(?:in|from|based\\s+in|located\\s+in|across|near)\\s+${escapedKey}\\b`,
          'i',
        ).test(rawBrief);
        if (!prepositionalHit && !upperHit && !metroHit) continue;
      } else if (!upperHit && !metroHit && briefLower.length < 24) {
        continue;
      }
    }
    seenCountryKeys.add(canonical.toLowerCase());
    detectedCountries.push(canonical);
  }

  // Deduplicate synonym terms (e.g. don't keep United States if USA is present)
  const deduplicatedLocations: string[] = [];
  const seenDedupe = new Set<string>();
  for (const loc of extractedLocations) {
    const cleanLoc = loc.trim().toLowerCase();
    const canonical = COUNTRY_CANONICAL_MAP[cleanLoc] || cleanLoc;
    if (!seenDedupe.has(canonical.toLowerCase())) {
      seenDedupe.add(canonical.toLowerCase());
      deduplicatedLocations.push(COUNTRY_CANONICAL_MAP[cleanLoc] || loc);
    }
  }

  // Use any real detected country anchor (brief scan is now pronoun-safe).
  // The old `>= 2` threshold silently dropped a single explicitly-mentioned
  // country ("...in Canada" with no other geo); zero default-invention is still
  // preserved because an empty detectedCountries falls through to the (empty)
  // defaults, leaving the search global.
  const locations = detectedCountries.length > 0
    ? detectedCountries
    : (deduplicatedLocations.length > 0 ? deduplicatedLocations : defaultLocations);
  const hasGeo = locations.length > 0;

  // Extract core vertical / company type term (e.g. "AI agency")
  const compReq = requirements.find(r => r.scope === 'company_type' || r.scope === 'company_industry');
  let rawVertical = compReq?.acceptableTerms?.[0] || compReq?.sourcePhrase;
  if (!rawVertical) {
    if (isAgencyBrief) {
      rawVertical = 'AI agency';
    } else {
      const cleanedBrief = clean(brief)
        .replace(/^(?:find|search|get|locate|look\s+for|target|identify|seek|discover|show\s+me|give\s+me|i\s+want(?:\s+to)?|i\s+need(?:\s+to)?)\s+/i, '')
        .replace(/\b(?:with\s+)?(?:valid\s+)?(?:linkedin\s+)?(?:profile\s+)?urls?\b/gi, '')
        .replace(/\b(?:duplicate|profile\s+validity)\b/gi, '')
        .replace(/\b(owner|owners|founder|founders|co-founder|cofounder|ceo|president|partner|partners|director|directors|executive|executives|vp|head)\b/gi, '')
        .replace(/\b(?:with|in|at|of|for|from|to|near)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
      rawVertical = cleanedBrief || '';
    }
  }
  // G24: never use a term that resolves to a location as the vertical
  // ("founders in Berlin" must not emit vertical "Berlin"). Fall back to
  // identitySpec.companyTypes[0] or omit the vertical token.
  const verticalResolvesToLocation = (term: string): boolean => {
    const l = String(term || '').trim().toLowerCase().replace(/^"|"$/g, '');
    if (!l) return false;
    if (COUNTRY_CANONICAL_MAP[l]) return true;
    for (const metroList of Object.values(COUNTRY_TO_METROS)) {
      if (metroList.some(m => m.toLowerCase() === l && !AMBIGUOUS_METRO_NAMES.has(m.toLowerCase()))) return true;
    }
    return false;
  };
  if (rawVertical && verticalResolvesToLocation(rawVertical)) {
    rawVertical = identitySpec?.companyTypes?.[0] || '';
  }
  // Do not force quotation marks onto multi-word verticals; unquoted natural tokens
  // permit flexible SERP matches and prevent search engine zero-yield starvation.
  const vertical = rawVertical ? rawVertical.replace(/^"|"$/g, '').trim() : '';

  // Generate Cartesian grid of single roles x single locations (global when no geo).
  // When a country/region with known metros is specified and no explicit city was requested,
  // rotate top unvisited COUNTRY_TO_METROS hubs via metroWithCountry for >=2 of 4 grid slots.
  // Explicit single-city prompts stay verbatim; open_global emits no invented locations.
  const explicitCities = new Set<string>();
  const locTextForCityCheck = `${briefLower} ${extractedLocations.join(' ').toLowerCase()}`;
  for (const metroList of Object.values(COUNTRY_TO_METROS)) {
    for (const metro of metroList) {
      if (AMBIGUOUS_METRO_NAMES.has(metro.toLowerCase())) continue;
      const escaped = metro.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(locTextForCityCheck)) {
        explicitCities.add(metro.toLowerCase());
      }
    }
  }
  const metroLocations: string[] = [];
  if (hasGeo && detectedCountries.length > 0 && explicitCities.size === 0) {
    const perCountryHubs = detectedCountries
      .map((c) => ({
        country: c,
        hubs: (COUNTRY_TO_METROS[c.toLowerCase()] || []).slice(0, 3),
      }))
      .filter((entry) => entry.hubs.length > 0);
    if (perCountryHubs.length > 0) {
      // Slot 0: primary country anchor; slots 1-2+: round-robin unvisited hubs.
      metroLocations.push(detectedCountries[0]);
      const maxHubDepth = Math.max(...perCountryHubs.map((e) => e.hubs.length));
      for (let d = 0; d < maxHubDepth && metroLocations.length < 4; d++) {
        for (const entry of perCountryHubs) {
          if (metroLocations.length >= 4) break;
          const hub = entry.hubs[d];
          if (!hub) continue;
          const qualified = metroWithCountry(hub, entry.country);
          if (!metroLocations.some((m) => m.toLowerCase() === qualified.toLowerCase())) {
            metroLocations.push(qualified);
          }
        }
      }
    }
  }
  const activeLocations = metroLocations.length >= 2 ? metroLocations : locations;

  // Global mode varies by role + discovery modifier to keep 4 unique queries
  // (role cycling alone collapses to 2 when roles=2 and loc='').
  const globalModifiers = ['', 'leadership', 'portfolio', 'team'];
  const gridQueries: string[] = [];
  const maxPairs = 4;
  for (let i = 0; i < maxPairs; i++) {
    const role = roles[i % roles.length];
    const loc = hasGeo ? activeLocations[i % activeLocations.length] : globalModifiers[i % globalModifiers.length];
    const parts = [vertical, role, loc].filter(Boolean);
    let baseQuery = parts.join(' ');
    if (isAgencyBrief && agencyDisambiguation) {
      if ((baseQuery + ' ' + agencyDisambiguation).length <= 240) {
        baseQuery = `${baseQuery} ${agencyDisambiguation}`;
      }
    }
    // Clean up any stray Big Tech negatives (these belong strictly in deterministic qualification)
    baseQuery = baseQuery.replace(/-(?:microsoft|google|meta|apple|amazon|openai|deepmind)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    gridQueries.push(baseQuery);
  }

  const personQueries = unique(gridQueries, 4).map((query, index) => ({
    query: query.slice(0, 240).trim(),
    family: 'persona_title' as const,
    intent: 'find_decision_makers' as const,
    expectedSignal: 'Public profile evidence for distributed hard requirements',
    priority: index + 1,
    lane: 'person' as const,
    providerPreference: index === 0 ? 'tavily' as const : 'corroborate' as const,
    searchDepth: 'basic' as const,
    coveredRequirementIds: computeCoveredRequirementIds(query, requirements, false)
  }));
  const signalQueries = buildSignalLaneQueries(requirements, identitySpec);
  const hasHiringTrigger = /\b(hiring|jobs?|engineer|developer|recruit|growth|headcount|roles?|team|expanding)\b/i.test(brief) || requirements.some(r => r.scope === 'signal');
  const atsQueries = hasHiringTrigger ? buildAtsLaneQueries(brief, requirements, identitySpec) : [];
  return [...personQueries, ...signalQueries, ...atsQueries];
}

export const prospectContractSchema = {
  type: Type.OBJECT,
  properties: {
    decompositionMode: { type: Type.STRING },
    authorityRequired: { type: Type.BOOLEAN },
    exclusions: { type: Type.ARRAY, items: { type: Type.STRING } },
    identitySpec: {
      type: Type.OBJECT,
      properties: {
        roles: { type: Type.ARRAY, items: { type: Type.STRING } },
        locations: { type: Type.ARRAY, items: { type: Type.STRING } },
        companyTypes: { type: Type.ARRAY, items: { type: Type.STRING } },
        industries: { type: Type.ARRAY, items: { type: Type.STRING } }
      }
    },
    intentSpec: {
      type: Type.OBJECT,
      properties: {
        toolingKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
        hiringSignals: { type: Type.ARRAY, items: { type: Type.STRING } },
        painSignals: { type: Type.ARRAY, items: { type: Type.STRING } },
        growthSignals: { type: Type.ARRAY, items: { type: Type.STRING } }
      }
    },
    requirements: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          scope: { type: Type.STRING, enum: ['person_role', 'person_location', 'company_type', 'company_industry', 'company_size', 'signal'] },
          importance: { type: Type.STRING },
          evidenceModality: { type: Type.STRING },
          description: { type: Type.STRING },
          sourcePhrase: { type: Type.STRING },
          acceptableTerms: { type: Type.ARRAY, items: { type: Type.STRING } },
          queryable: { type: Type.BOOLEAN },
          requirementClass: { type: Type.STRING, enum: ['system_invariant', 'identity_hard', 'context_hard', 'evidence_required', 'ranking_signal'] },
          queryHardness: { type: Type.STRING, enum: ['required_in_every_query', 'distributed_across_queries', 'optional_for_queries'] },
          acceptableEvidenceSources: { type: Type.ARRAY, items: { type: Type.STRING, enum: ['linkedin_profile', 'company_website', 'job_postings', 'news_articles', 'social_media'] } },
          groupId: { type: Type.STRING },
          matchRule: { type: Type.STRING, enum: ['all_of', 'any_of'] }
        },
        required: ['scope', 'importance', 'description', 'sourcePhrase', 'acceptableTerms', 'queryable']
      }
    },
    initialQueries: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          query: { type: Type.STRING },
          family: { type: Type.STRING },
          intent: { type: Type.STRING },
          priority: { type: Type.NUMBER },
          lane: { type: Type.STRING },
          providerPreference: { type: Type.STRING },
          searchDepth: { type: Type.STRING },
          coveredRequirementIds: { type: Type.ARRAY, items: { type: Type.STRING } }
        },
        required: ['query']
      }
    }
  },
  required: ['authorityRequired', 'requirements', 'exclusions', 'initialQueries']
};

const AGENCY_CONTRACT_RULE =
  '\n- This brief targets client-services firms (agencies, consultancies, studios, integrators): enforce a strict hard seam against software products. Exclude employees of large technology companies, individual contributor roles (Staff/Principal Engineer, Product Manager), and pure software products/SaaS/apps. Ensure company_type acceptableTerms specify client-services firms.';

export const buildProspectContractPrompt = (brief: string, suppliedSpec?: unknown) => `You compile a strict prospecting contract and first retrieval plan.

User brief:
${clean(brief)}

${suppliedSpec ? `User-supplied editable search spec (these are immutable constraints):\n${JSON.stringify(suppliedSpec)}\n\n` : ''}Rules:
- Understand natural conversational phrasing: The brief may start with conversational command phrases like "Find", "Show me", "Search for", "Get me", "Look for", "Bring up", "Give me", "Target", "I want". These are conversational instructions and are NEVER a company name, company type, or requirement source phrase. Ignore them completely.
- Classify decompositionMode as 'single_stream_identity' (for short/simple persona briefs without explicit buying triggers) or 'dual_stream_intent' (for briefs with hiring, tooling, pain, or expansion triggers).
- For dual_stream_intent briefs: decouple identitySpec (roles, locations, companyTypes, industries) from intentSpec (toolingKeywords, hiringSignals, painSignals, growthSignals).
- In initialQueries, for dual_stream_intent briefs, ensure at least 2 queries combine identity with intent/tooling qualifiers (e.g. "<role> <tool or trigger named in the brief>"), while maintaining person-lane queries for core role/location coverage.
- For open_web_signal / intent requirements (e.g. hiring for a named role, adopting or replacing a named tool, opening a new site, raising funding), generate dedicated signal-lane queries searching the open web.
- When the brief describes active behavior or buying triggers (posting on LinkedIn, seeking help, needing a hand, bottlenecks, evaluating tools, hiring), ALWAYS emit at least one soft requirement with scope 'signal' and evidenceModality 'open_web_signal' capturing those triggers. Never leave a dual_stream_intent brief with zero signal requirements.
- Comma-or-conjunction separated company niches (e.g. "logistics, freight forwarding, or customs brokerage companies") MUST be unified under a single company_type requirement whose acceptableTerms list all distinct expanded forms (e.g. ["logistics company", "freight forwarder", "customs broker"]).${isAgencyContract(brief) ? AGENCY_CONTRACT_RULE : ''}
- Multiple requested roles (e.g. "founders, CEOs, or operations directors") MUST be unified into a single person_role requirement with matchRule: "any_of" and groupId: "person_role_group".
- Headcount / employee size ranges (e.g. "with 2 to 15 employees" or "(3 to 20 employees)") MUST be extracted as a company_size requirement with evidenceModality: "inferred" and importance: "soft".
- A hard requirement must be explicitly stated in the user brief or supplied search spec. Its sourcePhrase must be an exact contiguous phrase from the brief when it comes from the brief.
- At most 4 hard requirements (e.g. person_role, company_type, person_location) and at most 7 soft requirements.
- For each requirement, specify evidenceModality: 'structured_profile' for title/role/location/industry, 'open_web_signal' for hiring/funding/technology/pain triggers, 'inferred' for company size.
- acceptableTerms are short alternatives for the same stated requirement, never broader personas.
- Strict single-role and single-geo query constraint: Each query in initialQueries must target EXACTLY ONE role (e.g. one of the stated titles) and at most ONE location/metro (e.g. one country or one city). NEVER concatenate multiple synonym roles in a single query (e.g. FORBIDDEN: 'procurement director head of procurement purchasing manager'). Distribute different roles and locations across distinct queries instead.
- Use quotes around concise multi-word role or organization phrases (e.g. "managing director", "freight forwarder") and fill metro slots with major country hubs when a country (not a single city) is requested; keep open_global briefs free of invented cities or countries.
- Queries in initialQueries must NEVER contain negative exclusion operators (e.g. -software, -SaaS). Exclusions belong strictly in the contract exclusions list, not in search queries.
- Do not use Google dorks, site:, or the word LinkedIn in initialQueries.
- coveredRequirementIds may reference only the returned requirement ids.
Return only the requested JSON.`;

export const buildRecoveryQueryPrompt = (
  contract: ProspectContract,
  diagnostics: { missingHardRequirementIds: string[]; viableCandidates: number; classSummary?: any; observedNonMatchingAttributes?: any }
) => {
  let bottleneckGuidance = '';
  if (diagnostics.classSummary?.bottleneckClass) {
    const bClass = diagnostics.classSummary.bottleneckClass;
    if (bClass === 'context_hard') {
      bottleneckGuidance = '\n- Bottleneck identified: Context Hard (Location/Industry/CompanyType). Vary geographic and firmographic acceptable terms and synonym phrasing while keeping role/persona identity strictly aligned.';
    } else if (bClass === 'identity_hard') {
      bottleneckGuidance = '\n- Bottleneck identified: Identity Hard (Role/Seniority). Vary role/title acceptable terms and equivalent leadership phrasing while keeping firmographics constant.';
    } else if (bClass === 'evidence_required') {
      bottleneckGuidance = '\n- Bottleneck identified: Evidence Required. Focus queries on open-web sources and company profile sites.';
    }
  }

  let observedContext = '';
  if (diagnostics.observedNonMatchingAttributes?.locations?.length) {
    observedContext += `\n- Observed non-matching locations in prior round: [${diagnostics.observedNonMatchingAttributes.locations.slice(0, 5).join(', ')}]. Steer queries towards target contract locations.`;
  }
  if (diagnostics.observedNonMatchingAttributes?.roles?.length) {
    observedContext += `\n- Observed candidate titles in prior round: [${diagnostics.observedNonMatchingAttributes.roles.slice(0, 5).join(', ')}]. Steer queries towards target authority titles.`;
  }

  return `Generate exactly four distinct recovery retrieval queries for this immutable prospect contract.\n\nContract: ${JSON.stringify({ requirements: contract.requirements, exclusions: contract.exclusions })}\n\nRound evidence: ${JSON.stringify(diagnostics)}${observedContext}\n\nRules:\n- Preserve every hard requirement in every query.\n- Recover missing hard requirements using contract terms, semantic synonyms, and adjacent B2B taxonomy to break through bottlenecks.\n- Do not use Google dorks, site:, or the word LinkedIn.\n- Vary acceptable terms, industry synonyms, and retrieval phrasing such as public profile or professional profile.${bottleneckGuidance}\n- Return exactly four query objects.`;
};

/** Validate all model output before it influences retrieval. */
export function normalizeProspectContract(
  input: unknown,
  brief: string,
  fallback: ProspectContract
): ProspectContract {
  const agencyBrief = isAgencyContract(brief);
  const raw = input && typeof input === 'object' ? input as Record<string, any> : {};
  const rawRequirements = Array.isArray(raw.requirements) ? raw.requirements : [];
  const requirements: ProspectRequirement[] = [];
  const scopeCounts = new Map<RequirementScope, number>();
  const droppedUngroundedRequirements: Array<{ phrase: string; scope: string }> = [];
  for (const item of rawRequirements) {
    const scope = clean(item?.scope) as RequirementScope;
    if (!permittedScopes.has(scope)) continue;
    const sourcePhrase = clean(item?.sourcePhrase);
    const importance = item?.importance === 'soft' ? 'soft' : 'hard';
    if (importance === 'hard' && !sourceAppearsInBrief(sourcePhrase, brief)) {
      console.warn(`[prospectContract] Dropping ungrounded hard requirement "${sourcePhrase}" (${scope}) from LLM contract not in brief.`);
      droppedUngroundedRequirements.push({ phrase: sourcePhrase, scope });
      continue;
    }
    const rawTerms = unique(Array.isArray(item?.acceptableTerms) ? item.acceptableTerms : [sourcePhrase]);
    const terms = expandAcceptableTerms(scope, rawTerms, { agencyBrief });
    if (!terms.length || !sourcePhrase) continue;
    const count = scopeCounts.get(scope) || 0;
    scopeCounts.set(scope, count + 1);
    const rawModality = clean(item?.evidenceModality);
    const evidenceModality: EvidenceModality = rawModality === 'open_web_signal' || rawModality === 'inferred' || rawModality === 'structured_profile'
      ? rawModality
      : (scope === 'signal' ? 'open_web_signal' : scope === 'company_size' ? 'inferred' : 'structured_profile');
    
    // Phase 1: Classify requirement deterministically
    let reqClass: RequirementClass = item?.requirementClass;
    if (!reqClass) {
      reqClass = classifyRequirement(scope, importance, sourcePhrase);
    }
    let hardness: QueryHardness = item?.queryHardness;
    if (!hardness) {
      hardness = assignQueryHardness(reqClass);
    }
    
    // Phase 3: Semantic grouping support
    const rawGroupId = clean(item?.groupId);
    const rawMatchRule = item?.matchRule === 'any_of' ? 'any_of' : (item?.matchRule === 'all_of' ? 'all_of' : undefined);

    requirements.push({
      id: clean(item?.id) || requirementId(scope, count),
      scope,
      importance,
      requirementClass: reqClass,
      queryHardness: hardness,
      evidenceModality,
      description: clean(item?.description) || sourcePhrase,
      sourcePhrase,
      acceptableTerms: terms,
      queryable: reqClass === 'system_invariant' ? false : (item?.queryable !== false),
      acceptableEvidenceSources: Array.isArray(item?.acceptableEvidenceSources) ? item.acceptableEvidenceSources : [],
      groupId: rawGroupId || undefined,
      matchRule: rawMatchRule,
      // Preserve a cached provenance stamp on re-hydration; fresh model output
      // is stamped llm_compiled. Values are allow-listed defensively.
      provenance: (['llm_compiled', 'fallback_backfill', 'deterministic'] as const).includes(clean(item?.provenance) as RequirementProvenance)
        ? clean(item?.provenance) as RequirementProvenance
        : 'llm_compiled'
    });
  }

  const modelHard = requirements.filter(item => item.importance === 'hard');
  const modelSoft = requirements.filter(item => item.importance === 'soft');
  const fallbackHard = fallback.requirements.filter(item => item.importance === 'hard');
  const fallbackSoft = fallback.requirements.filter(item => item.importance === 'soft');

  const hard: ProspectRequirement[] = [];

  // Step 1: Roles from LLM (primary intelligence layer)
  const modelRoleReqs = modelHard.filter(m => m.scope === 'person_role');
  const fallbackRoleReqs = fallbackHard.filter(r => r.scope === 'person_role');

  if (modelRoleReqs.length > 0) {
    const combinedTerms = unique(modelRoleReqs.flatMap(r => r.acceptableTerms));
    const first = modelRoleReqs[0];
    hard.push({
      ...first,
      id: 'person_role-1',
      description: combinedTerms.slice(0, 4).join(' or '),
      acceptableTerms: combinedTerms,
      matchRule: 'any_of',
      groupId: 'person_role_group'
    });
  } else if (fallbackRoleReqs.length > 0) {
    // Emergency supplement: fallback role only if LLM found nothing
    const combinedTerms = unique(fallbackRoleReqs.flatMap(r => r.acceptableTerms));
    const first = fallbackRoleReqs[0];
    hard.push({
      ...first,
      id: 'person_role-1',
      description: combinedTerms.slice(0, 4).join(' or '),
      acceptableTerms: combinedTerms,
      matchRule: 'any_of',
      groupId: 'person_role_group',
      provenance: 'fallback_backfill'
    });
  }

  // Step 2: Fill remaining hard slots (up to 4) from LLM modelHard for non-role scopes
  for (const req of modelHard) {
    if (hard.length >= 4) break;
    if (req.scope === 'person_role') continue;
    const existing = hard.find(h => h.scope === req.scope);
    if (existing) {
      existing.acceptableTerms = unique([...existing.acceptableTerms, ...req.acceptableTerms]);
    } else {
      hard.push(req);
    }
  }

  // Step 3: If LLM produced no hard requirements at all, supplement from fallback
  if (hard.length === 0) {
    hard.push(...fallbackHard.slice(0, 4).map(r => ({ ...r, provenance: 'fallback_backfill' as const })));
  } else {
    // If LLM produced some requirements but missed a location or company type present in fallback,
    // supplement only non-colliding scopes if under the 4-cap
    for (const fbReq of fallbackHard) {
      if (hard.length >= 4) break;
      if (!hard.some(h => h.scope === fbReq.scope)) {
        hard.push({ ...fbReq, provenance: 'fallback_backfill' as const });
      }
    }
    // Note: Do NOT merge fbLocReq.acceptableTerms into an existing LLM locReq,
    // as fallback location regex captures may contain noise.
  }

  // Step 4: Soft requirements (LLM primary, fallback supplement) with theme-merge overflow
  const soft: ProspectRequirement[] = [];
  for (const req of modelSoft) {
    if (soft.length < 7) {
      soft.push(req);
    } else {
      // Merge overflow into existing requirement of the same scope
      const match = soft.find(s => s.scope === req.scope);
      if (match) {
        match.acceptableTerms = unique([...match.acceptableTerms, ...req.acceptableTerms]);
      }
    }
  }

  for (const fbSoft of fallbackSoft) {
    if (soft.length >= 7) {
      const match = soft.find(s => s.scope === fbSoft.scope);
      if (match) {
        match.acceptableTerms = unique([...match.acceptableTerms, ...fbSoft.acceptableTerms]);
      }
      continue;
    }
    if (!soft.some(s => s.scope === fbSoft.scope)) {
      soft.push({ ...fbSoft, provenance: 'fallback_backfill' as const });
    }
  }

  // Deduplicate requirements so person_role and person_location are strictly unified
  const dedupedNormalized: ProspectRequirement[] = [];
  for (const req of [...hard.slice(0, 4), ...soft.slice(0, 7)]) {
    const existing = dedupedNormalized.find(
      item => item.scope === req.scope &&
        (req.scope === 'person_role' || req.scope === 'person_location' || lower(item.sourcePhrase) === lower(req.sourcePhrase))
    );
    if (existing) {
      existing.acceptableTerms = unique([...existing.acceptableTerms, ...req.acceptableTerms]);
      if (req.scope === 'person_role') {
        existing.matchRule = 'any_of';
        existing.groupId = 'person_role_group';
        existing.description = existing.acceptableTerms.slice(0, 4).join(' or ');
      }
    } else {
      if (req.scope === 'person_role') {
        req.matchRule = 'any_of';
        req.groupId = 'person_role_group';
      }
      dedupedNormalized.push(req);
    }
  }
  const normalizedRequirements = dedupedNormalized;
  // A bare employer brand in the exclusions is almost always a model reflex (every agency
  // brief got "Google, Meta, ..."), and a bare brand also matches unrelated text. Drop it
  // unless the user actually named that brand in their brief.
  const BARE_BRAND_NAMES = new Set(['microsoft', 'google', 'meta', 'apple', 'amazon', 'openai', 'deepmind']);
  const briefLower = String(brief || '').toLowerCase();
  // Brands are plain words, so no regex escaping is needed.
  const brandNamedByUser = (brand: string) => new RegExp(`\\b${brand}\\b`).test(briefLower);
  const exclusions = unique([
    ...(Array.isArray(raw.exclusions) ? raw.exclusions : []),
    ...fallback.exclusions
  ].filter(e => {
    const name = String(e).trim().toLowerCase();
    return !BARE_BRAND_NAMES.has(name) || brandNamedByUser(name);
  }), 30);
  const initial = Array.isArray(raw.initialQueries) ? raw.initialQueries : [];
  const initialQueries = enforceContractQueries(initial, {
    ...fallback,
    requirements: normalizedRequirements,
    exclusions
  });

  const rawMode = clean(raw.decompositionMode);
  const decompositionMode: DecompositionMode =
    rawMode === 'dual_stream_intent' || rawMode === 'single_stream_identity'
      ? rawMode
      : fallback.decompositionMode || detectDecompositionMode(brief);

  const rawIdentity = raw.identitySpec && typeof raw.identitySpec === 'object' ? raw.identitySpec : {};
  const identitySpec: IdentitySpec = {
    roles: Array.isArray(rawIdentity.roles) && rawIdentity.roles.length ? unique(rawIdentity.roles) : fallback.identitySpec?.roles || [],
    locations: Array.isArray(rawIdentity.locations) && rawIdentity.locations.length ? unique(rawIdentity.locations) : fallback.identitySpec?.locations || [],
    companyTypes: Array.isArray(rawIdentity.companyTypes) && rawIdentity.companyTypes.length ? unique(rawIdentity.companyTypes) : fallback.identitySpec?.companyTypes || [],
    industries: Array.isArray(rawIdentity.industries) && rawIdentity.industries.length ? unique(rawIdentity.industries) : fallback.identitySpec?.industries || [],
    seniorities: fallback.identitySpec?.seniorities
  };

  const rawIntent = raw.intentSpec && typeof raw.intentSpec === 'object' ? raw.intentSpec : {};
  const intentSpec: IntentSpec = {
    toolingKeywords: Array.isArray(rawIntent.toolingKeywords) && rawIntent.toolingKeywords.length ? unique(rawIntent.toolingKeywords) : fallback.intentSpec?.toolingKeywords || [],
    hiringSignals: Array.isArray(rawIntent.hiringSignals) && rawIntent.hiringSignals.length ? unique(rawIntent.hiringSignals) : fallback.intentSpec?.hiringSignals || [],
    painSignals: Array.isArray(rawIntent.painSignals) && rawIntent.painSignals.length ? unique(rawIntent.painSignals) : fallback.intentSpec?.painSignals || [],
    growthSignals: Array.isArray(rawIntent.growthSignals) && rawIntent.growthSignals.length ? unique(rawIntent.growthSignals) : fallback.intentSpec?.growthSignals || []
  };

  // Ensure all normalized requirements have Phase 1 fields
  for (const req of normalizedRequirements) {
    if (!req.requirementClass) {
      req.requirementClass = classifyRequirement(req.scope, req.importance, req.sourcePhrase);
    }
    if (!req.queryHardness) {
      req.queryHardness = assignQueryHardness(req.requirementClass);
    }
    if (!req.acceptableEvidenceSources) {
      req.acceptableEvidenceSources = [];
    }
  }
  
  const finalRequirements: ProspectRequirement[] = normalizedRequirements.length
    ? normalizedRequirements
    : fallback.requirements.map(r => ({ ...r, provenance: 'fallback_backfill' as const }));

  // Backstop: a brief with buying-intent language but zero signal requirements
  // would otherwise judge on identity alone and fill the target with
  // intent-less leads. Synthesize one soft open_web_signal requirement from
  // the merged intentSpec so the judge scores intent (qualified_partial +
  // discount for uncorroborated signals) and signal-lane queries generate.
  const hasSignalReq = finalRequirements.some(
    (r) => r.scope === "signal" || r.evidenceModality === "open_web_signal",
  );
  const intentTerms = unique([
    ...intentSpec.toolingKeywords,
    ...intentSpec.hiringSignals,
    ...intentSpec.painSignals,
    ...intentSpec.growthSignals,
  ])
    .filter((t) => t && t.length <= 48)
    .slice(0, 12);
  if (!hasSignalReq && intentTerms.length > 0) {
    const signalClass = classifyRequirement("signal", "soft", intentTerms[0]);
    finalRequirements.push({
      id: requirementId(
        "signal",
        finalRequirements.filter((r) => r.scope === "signal").length,
      ),
      scope: "signal",
      importance: "soft",
      requirementClass: signalClass,
      queryHardness: assignQueryHardness(signalClass),
      evidenceModality: "open_web_signal",
      description: `shows active buying-intent signals (${intentTerms.slice(0, 4).join(", ")})`,
      sourcePhrase: intentTerms[0],
      acceptableTerms: expandAcceptableTerms("signal", intentTerms, { agencyBrief }),
      queryable: signalClass !== "system_invariant",
      acceptableEvidenceSources: [],
      provenance: "fallback_backfill",
    });
  }

  return {
    version: 1,
    policyVersion: PROSPECT_CONTRACT_POLICY_VERSION,
    brief: clean(brief),
    decompositionMode,
    identitySpec,
    intentSpec,
    authorityRequired: Boolean(raw.authorityRequired) || inferredAuthority(finalRequirements),
    requirements: finalRequirements,
    exclusions,
    initialQueries: initialQueries.length ? initialQueries : buildContractFallbackQueries(brief, finalRequirements),
    droppedUngroundedRequirements: droppedUngroundedRequirements.length ? droppedUngroundedRequirements : undefined
  };
}

// ============================================================================
// Contract coherence validation (v11)
// ============================================================================

/**
 * The two extraction universes (LLM compile, deterministic funnels) are joined
 * without cross-checking each other. Historic outcome: an LLM contract whose
 * identitySpec held the correct cities while its requirement funnels inverted
 * person_location to tooling ("outbound pipeline") and company_type to a
 * metro+gerund fragment ("Salt Lake City specializing") was cached as canonical.
 * The grounding gate can never catch this - inverted values are literal
 * substrings of the brief, so they are perfectly "grounded" while remaining
 * impossible.
 *
 * This validator reconciles requirements against identitySpec and the curated
 * geo registry before a contract is cached or used. It heals with spec-derived
 * data when available and drops otherwise-impossible hard requirements (an
 * impossible hard gate zero-qualifies every candidate for the whole session).
 */
export function validateAndHealContractCoherence(
  contract: ProspectContract,
  brief: string,
): { valid: boolean; contract: ProspectContract; warnings: string[] } {
  const warnings: string[] = [];
  const cleanTerm = (value: unknown) => String(value || '').replace(/\s+/g, ' ').trim();
  const lowerTerm = (value: unknown) => cleanTerm(value).toLowerCase();

  // Locations the user actually named in the brief (registry-grounded).
  const briefGeo = new Set(scanBriefGeoEntities(brief).map(lowerTerm));
  // identitySpec locations that belong to the brief and denote real places.
  const specLocations = (contract.identitySpec?.locations || [])
    .map(cleanTerm)
    .filter(Boolean)
    .filter((loc) => isGeoTermCandidate(loc))
    .filter((loc) => briefGeo.has(lowerTerm(loc)) || aliasIncludes(brief, loc));
  // Company-type fallback candidates from identitySpec, grounded in the brief.
  const specCompanyTypes = (contract.identitySpec?.companyTypes || [])
    .map(cleanTerm)
    .filter(Boolean)
    .filter((t) => sourceAppearsInBrief(t, brief));

  const corruptClassifier = (term: string): 'digit' | 'tooling' | 'geo' | 'junk-clause' | null => {
    const value = cleanTerm(term);
    if (!value) return 'junk-clause';
    if (/^\d/.test(value)) return 'digit';
    if (/\bwho\s+(?:use|talk|need|want|require|adopt|care)\b/i.test(value)) return 'junk-clause';
    if (/\b(?:talk(?:ing)?\s+about|looking\s+(?:to|for)|interested\s+in)\b/i.test(value)) return 'junk-clause';
    if (isGeoTermCandidate(value) && ORG_NOUN_RE.test(value)) {
      // "New York law firm" - a place is a legitimate qualifier of an org phrase.
      return null;
    }
    if (TOOLING_SIGNAL_RE.test(value) && !ORG_NOUN_RE.test(value)) return 'tooling';
    // A pure place name (or place+gerund residue) is location material, never a
    // company type: "Salt Lake City", "Salt Lake City specializing".
    if (isGeoTermCandidate(value) && !ORG_NOUN_RE.test(value)) return 'geo';
    return null;
  };

  const stripGerundTail = (term: string): string =>
    cleanTerm(term).replace(CLAUSAL_TAIL_RE, '').trim();

  const healed = contract.requirements.map((req): ProspectRequirement => {
    if (req.importance !== 'hard') return req;
    if (req.scope === 'person_role' || req.scope === 'signal' || req.scope === 'company_size') return req;

    if (req.scope === 'person_location') {
      const terms = req.acceptableTerms.map(cleanTerm).filter(Boolean);
      const geoTerms = terms.filter((t) => isGeoTermCandidate(t));
      if (geoTerms.length === 0) {
        if (specLocations.length > 0) {
          warnings.push(
            `${req.id}: no location term names a known place (${terms.slice(0, 3).join(', ')}); healed from brief-grounded identitySpec.locations (${specLocations.slice(0, 4).join(', ')}).`,
          );
          return {
            ...req,
            sourcePhrase: specLocations[0],
            description: specLocations.slice(0, 3).join(' or '),
            acceptableTerms: unique(specLocations),
          };
        }
        warnings.push(
          `${req.id}: dropped - no location term names a known place and identitySpec has no brief-grounded locations (person_location=${terms.slice(0, 3).join(', ')}).`,
        );
        return null as unknown as ProspectRequirement;
      }
      if (geoTerms.length < terms.length) {
        const dropped = terms.filter((t) => !isGeoTermCandidate(t));
        if (dropped.length) {
          warnings.push(`${req.id}: removed non-geo terms (${dropped.join(', ')}).`);
        }
        const keepSource = isGeoTermCandidate(req.sourcePhrase);
        return {
          ...req,
          sourcePhrase: keepSource ? req.sourcePhrase : geoTerms[0],
          description: keepSource ? req.description : geoTerms.slice(0, 3).join(' or '),
          acceptableTerms: unique(geoTerms),
        };
      }
      return req;
    }

    if (req.scope === 'company_type' || req.scope === 'company_industry') {
      const rawTerms = [req.sourcePhrase, ...req.acceptableTerms].map(cleanTerm).filter(Boolean);
      const goodTerms: string[] = [];
      const dropped: string[] = [];
      for (const term of rawTerms) {
        const stripped = stripGerundTail(term) || term;
        if (stripped && corruptClassifier(stripped)) {
          if (!dropped.includes(stripped)) dropped.push(stripped);
          continue;
        }
        if (!goodTerms.includes(stripped)) goodTerms.push(stripped);
      }
      if (dropped.length) {
        const fromSpec = specCompanyTypes.filter((t) => !goodTerms.includes(t));
        const nextTerms = unique([...goodTerms, ...fromSpec]);
        warnings.push(
          `${req.id}: removed invalid company-type terms (${dropped.join(', ')})${fromSpec.length ? `, healed from identitySpec (${fromSpec.slice(0, 3).join(', ')})` : ''}.`,
        );
        if (!nextTerms.length) {
          warnings.push(`${req.id}: dropped - no company_type term survives coherence checks.`);
          return null as unknown as ProspectRequirement;
        }
        return {
          ...req,
          sourcePhrase: nextTerms[0],
          description: nextTerms.slice(0, 3).join(' or '),
          acceptableTerms: nextTerms,
        };
      }
      return req;
    }

    return req;
  }).filter(Boolean) as ProspectRequirement[];

  // Plan requirement: heal person_location when it is EMPTY. An LLM compile can
  // emit a correct identitySpec.locations and no person_location requirement at
  // all; only brief-grounded, registry-recognized locations qualify, so this
  // can never resurrect ungrounded hard gates.
  if (!healed.some((r) => r.scope === 'person_location') && specLocations.length > 0) {
    const healedSource = specLocations[0];
    const healedClass = classifyRequirement('person_location', 'hard', healedSource);
    warnings.push(
      `contract: added person_location from brief-grounded identitySpec.locations (LLM compile emitted none): ${specLocations.slice(0, 4).join(', ')}.`,
    );
    healed.push({
      id: requirementId('person_location', 0),
      scope: 'person_location',
      importance: 'hard',
      evidenceModality: 'structured_profile',
      description: specLocations.slice(0, 3).join(' or '),
      sourcePhrase: healedSource,
      acceptableTerms: unique(specLocations),
      queryable: healedClass !== 'system_invariant',
      requirementClass: healedClass,
      queryHardness: assignQueryHardness(healedClass),
      acceptableEvidenceSources: [],
      provenance: 'llm_compiled',
    });
  }

  if (!healed.length && contract.requirements.length) {
    warnings.push('contract: all hard requirements were dropped by coherence checks.');
  }
  if (contract.requirements.some((r) => r.provenance === 'fallback_backfill')) {
    warnings.push(
      'contract: one or more requirements came from deterministic fallback backfill (LLM compile under-delivered hard requirements).',
    );
  }

  const valid = warnings.length === 0;
  const requirements = warnings.length ? healed : contract.requirements;
  return {
    valid,
    contract: warnings.length ? { ...contract, requirements } : contract,
    warnings,
  };
}

const queryHasPositiveExclusion = (query: string, exclusionTerms: string[]): boolean => {
  const queryWords = lower(query).split(/\s+/).filter(Boolean);
  const positiveWords = queryWords
    .filter(w => !w.startsWith('-'))
    .map(w => w.replace(/^[^a-z0-9_-]+|[^a-z0-9_-]+$/gi, ''))
    .filter(Boolean);
  const positiveText = ` ${positiveWords.join(' ')} `;
  return exclusionTerms.some(term => {
    if (!term) return false;
    const cleanTerm = lower(term).replace(/^[-"]+|["+]+$/g, '').trim();
    return positiveText.includes(` ${cleanTerm} `) || positiveWords.some(w => w === cleanTerm);
  });
};

export function deconcatenateContractQuery(query: string, contract: ProspectContract): string {
  let cleaned = query;

  // 1. Algorithmic de-concatenation of roles:
  // If query contains multiple role titles, retain only the primary role.
  const contractRoles = contract.requirements
    .filter(r => r.scope === 'person_role')
    .flatMap(r => r.acceptableTerms || [])
    .concat(['owner', 'founder', 'ceo', 'managing director', 'co-founder', 'president', 'partner', 'director'])
    .map(r => r.trim().toLowerCase())
    .filter(r => r.length > 1);
  const uniqueRoles = Array.from(new Set(contractRoles));

  const matchedRoles: { role: string; index: number }[] = [];
  for (const role of uniqueRoles) {
    const escaped = escapeRegex(role);
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    const match = regex.exec(cleaned);
    if (match) {
      matchedRoles.push({ role, index: match.index });
    }
  }

  if (matchedRoles.length > 1) {
    matchedRoles.sort((a, b) => a.index - b.index);
    const primaryRole = matchedRoles[0].role;
    for (let i = 1; i < matchedRoles.length; i++) {
      const redundantRole = matchedRoles[i].role;
      if (primaryRole.includes(redundantRole)) continue;
      const escaped = escapeRegex(redundantRole);
      const stripRegex = new RegExp(`(?:\\s*(?:or|and|[\\/,])\\s*)?\\b${escaped}\\b(?:\\s*(?:or|and|[\\/,]))?`, 'gi');
      cleaned = cleaned.replace(stripRegex, ' ');
    }
  }

  // 2. Algorithmic de-concatenation of countries/geos:
  // If multiple countries are concatenated, retain the primary country.
  const contractLocations = contract.requirements
    .filter(r => r.scope === 'person_location')
    .flatMap(r => r.acceptableTerms || [])
    .concat([
      'australia', 'united states', 'usa', 'united kingdom', 'uk',
      'canada', 'germany', 'france', 'netherlands', 'singapore',
      'new zealand', 'ireland', 'spain', 'italy', 'switzerland', 'sweden'
    ])
    .map(l => l.trim().toLowerCase())
    .filter(l => l.length > 1);
  const uniqueLocations = Array.from(new Set(contractLocations));

  const matchedLocations: { loc: string; index: number }[] = [];
  for (const loc of uniqueLocations) {
    const escaped = escapeRegex(loc);
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    const match = regex.exec(cleaned);
    if (match) {
      matchedLocations.push({ loc, index: match.index });
    }
  }

  if (matchedLocations.length > 1) {
    matchedLocations.sort((a, b) => a.index - b.index);
    const primaryLoc = matchedLocations[0].loc;
    for (let i = 1; i < matchedLocations.length; i++) {
      const redundantLoc = matchedLocations[i].loc;
      if (primaryLoc.includes(redundantLoc)) continue;
      const escaped = escapeRegex(redundantLoc);
      const stripRegex = new RegExp(`(?:\\s*(?:or|and|[\\/,])\\s*)?\\b${escaped}\\b(?:\\s*(?:or|and|[\\/,]))?`, 'gi');
      cleaned = cleaned.replace(stripRegex, ' ');
    }
  }

  // Clean up any remaining orphaned conjunctions or punctuation left over from de-concatenation
  cleaned = cleaned
    .replace(/(?:^|\s)(?:or|and|\/|,)+(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned;
}

/** Reject or repair model queries so the retrieval surface cannot drift. */
export function enforceContractQueries(input: unknown, contract: ProspectContract): SearchQueryPlanItem[] {
  const rawItems = Array.isArray(input) ? input : [];
  const exclusions = (contract.exclusions || []).map(lower).filter(Boolean);
  const seen = new Set<string>();
  const hardRequirements = contract.requirements.filter(item => item.importance === 'hard' && item.queryable && item.scope !== 'signal' && item.evidenceModality !== 'open_web_signal');
  const isAgency = isAgencyContract(contract);
  const intentTerms = new Set([
    ...(contract.intentSpec?.toolingKeywords || []).map(lower),
    ...(contract.intentSpec?.hiringSignals || []).map(lower),
    ...(contract.intentSpec?.painSignals || []).map(lower),
    ...(contract.intentSpec?.growthSignals || []).map(lower)
  ]);
  const normalized: SearchQueryPlanItem[] = [];
  for (const raw of rawItems.slice(0, 6)) {
    const candidate = typeof raw === 'string' ? { query: raw } : raw && typeof raw === 'object' ? raw as Record<string, any> : {};
    const isSignalLane = candidate.lane === 'signal' || candidate.family === 'pain_signal' || candidate.family === 'growth_signal' || candidate.family === 'tooling_signal';
    let query = clean(candidate.query);
    // Strip Big Tech negative exclusion operators from search queries (belongs strictly in deterministic judge)
    query = query.replace(/-(?:microsoft|google|meta|apple|amazon|openai|deepmind|netflix|nvidia|bytedance|salesforce|oracle|uber|airbnb|stripe|palantir|cisco|adobe|intel|ibm)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!isSignalLane) {
      query = sanitizeQueryText(query);
      query = deconcatenateContractQuery(query, contract);
    } else {
      query = query.replace(/\s+/g, ' ').trim();
    }
    if (!query || query.length > 240 || queryHasPositiveExclusion(query, exclusions)) continue;
    if (!isSignalLane) {
      const identityReqs = hardRequirements.filter(r => r.queryHardness === 'required_in_every_query' || r.requirementClass === 'identity_hard');
      const contextReqs = hardRequirements.filter(r => r.queryHardness === 'distributed_across_queries' || r.requirementClass === 'context_hard' || r.requirementClass === 'evidence_required');

      // 1. Identity terms: required in every persona query
      for (const req of identityReqs) {
        if (intentTerms.has(lower(req.sourcePhrase))) continue;
        if (!includesAny(query, req.acceptableTerms)) {
          const addition = req.acceptableTerms[0] || req.sourcePhrase;
          if ((query + ' ' + addition).length <= 240) {
            query = `${query} ${addition}`.trim();
          }
        }
      }

      // 2. Context terms: distributed round-robin across candidate queries
      if (contextReqs.length > 0) {
        const alreadyHasContext = contextReqs.some(cr => {
          if (includesAny(query, cr.acceptableTerms)) return true;
          if (cr.scope === 'person_location') {
            // A location is a location: a city from ANY country satisfies the any_of group's
            // slot. Appending acceptableTerms[0] to a query that already names a city produced
            // contradictory strings such as "Dallas Canada" for a "Canada and USA" brief.
            if (namesKnownMetro(query)) return true;
            for (const term of cr.acceptableTerms) {
              const cleanTerm = term.toLowerCase().trim();
              const metros = COUNTRY_TO_METROS[cleanTerm];
              if (metros && includesAny(query, metros)) return true;
            }
          }
          return false;
        });
        if (!alreadyHasContext) {
          const ctxReq = contextReqs[normalized.length % contextReqs.length];
          if (!intentTerms.has(lower(ctxReq.sourcePhrase))) {
            const addition = ctxReq.acceptableTerms[0] || ctxReq.sourcePhrase;
            if ((query + ' ' + addition).length <= 240) {
              query = `${query} ${addition}`.trim();
            }
          }
        }
      }

      // 3. Agency disambiguation: do not clobber queries that already have agency vertical words
      const hasAgencyVertical = /\b(agency|agencies|consult\w*|service\w*|solution\w*|studio\w*|firm\w*|integrat\w*|advisory|business|partner\w*)\b/i.test(query);
      if (isAgency && !hasAgencyVertical && !lower(query).includes('-software') && !lower(query).includes('-saas')) {
        const agencyDisambig = '-software -platform -SaaS';
        if ((query + ' ' + agencyDisambig).length <= 240) {
          query = `${query} ${agencyDisambig}`.trim();
        }
      }
      query = deconcatenateContractQuery(query, contract);
    }
    const key = lower(query);
    if (!query || seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      query,
      family: candidate.family,
      intent: candidate.intent,
      expectedSignal: clean(candidate.expectedSignal) || 'Public evidence for hard requirements',
      priority: Number.isFinite(Number(candidate.priority)) ? Number(candidate.priority) : normalized.length + 1,
      lane: candidate.lane === 'account' || candidate.lane === 'signal' || candidate.lane === 'person' ? candidate.lane : 'person',
      providerPreference: ['tavily', 'brightdata', 'corroborate'].includes(candidate.providerPreference) ? candidate.providerPreference : 'tavily',
      searchDepth: isValidTavilySearchDepth(candidate.searchDepth) ? candidate.searchDepth : 'basic',
      coveredRequirementIds: computeCoveredRequirementIds(query, contract.requirements, isSignalLane)
    });
  }
  // Recovery models sometimes emit a single broad query. Fill that gap with
  // deterministic contract-preserving variants so a thin plan cannot turn a
  // multi-round search into one attempt at a location-only query.
  if (normalized.length < 4) {
    for (const fallback of buildContractFallbackQueries(contract.brief, contract.requirements)) {
      if (normalized.length >= 4) break;
      const cleanedFallback = { ...fallback, query: fallback.query.trim() };
      const key = lower(cleanedFallback.query);
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(cleanedFallback);
    }
  }
  // Also guarantee any hard open_web_signal requirements have their signal queries present
  const signalFallbacks = buildSignalLaneQueries(contract.requirements);
  for (const sigFallback of signalFallbacks) {
    const key = lower(sigFallback.query);
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(sigFallback);
    }
  }

  // Intent Retention Enforcement: when the contract specifies intent/tooling qualifiers
  // and the query plan lacks intent coverage (< 2 signal or intent-qualified queries),
  // deterministically repair at least 2 person-lane queries to include a tooling/intent qualifier.
  // This deterministically guarantees that an LLM cannot emit 4 bare identity queries without repair.
  const toolingQualifiers = [
    ...(contract.intentSpec?.toolingKeywords || []),
    ...(contract.intentSpec?.painSignals || []),
  ]
    .filter(t => Boolean(t) && t.split(/\s+/).length <= 3)
    .map(lower);

  // Signal-lane queries are not interchangeable with person-lane intent coverage:
  // a bare identity query ("agency owner Austin") still needs a qualifier. Count
  // only person-lane intent coverage here so identity queries get repaired.
  if (toolingQualifiers.length > 0) {
    const personQueries = normalized.filter(q => q.lane === 'person');
    const personWithIntent = personQueries.filter(q =>
      toolingQualifiers.some(term => lower(q.query).includes(term))
    );
    const totalIntentCoverage = personWithIntent.length;
    const deficit = Math.max(0, 2 - totalIntentCoverage);
    if (deficit > 0) {
      const bareIdentityQueries = personQueries
        .filter(q => !toolingQualifiers.some(term => lower(q.query).includes(term)))
        .sort((a, b) => (b.priority || 99) - (a.priority || 99));
      for (let j = 0; j < Math.min(deficit, bareIdentityQueries.length); j++) {
        const target = bareIdentityQueries[j];
        const bestTerm = toolingQualifiers[j % toolingQualifiers.length];
        if ((target.query + ' ' + bestTerm).length <= 240) {
          target.query = `${target.query} ${bestTerm}`.trim();
          target.coveredRequirementIds = computeCoveredRequirementIds(target.query, contract.requirements, false);
        }
      }
    }
  }

  return normalized;
}

export function searchSpecFromProspectContract(base: SearchSpec, contract: ProspectContract): SearchSpec {
  const byScope = (scope: RequirementScope) => contract.requirements
    .filter(requirement => requirement.scope === scope)
    .flatMap(requirement => requirement.acceptableTerms);
  const roles = byScope('person_role');
  const locations = byScope('person_location');
  const industries = byScope('company_industry');
  const companyTypes = byScope('company_type').filter(
    (t) =>
      !/\b(owner|owners|founder|founders|ceo|president|director|directors|executive|executives|vp|head)\b/i.test(t) &&
      !/^(or|and|with|of|at|in|for|from|to)\b|\b(or|and|with|of|at|in|for|from|to)$/i.test(t),
  );
  const signals = byScope('signal');
  return {
    ...base,
    person: {
      ...base.person,
      includeTitles: roles.length ? unique(roles) : base.person.includeTitles,
      locations: locations.length ? unique(locations) : base.person.locations,
      excludeTitles: base.person.excludeTitles
    },
    company: {
      ...base.company,
      industries: industries.length ? unique(industries) : base.company.industries,
      keywords: companyTypes.length ? unique(companyTypes) : base.company.keywords,
      locations: locations.length ? unique(locations) : base.company.locations
    },
    signals: { ...base.signals, include: signals.length ? unique(signals) : base.signals.include },
    ...(Array.isArray(contract.exclusions) && contract.exclusions.length > 0
      ? {
          exclusions: {
            ...base.exclusions,
            companies: unique([...(base.exclusions?.companies || []), ...contract.exclusions]),
            domains: base.exclusions?.domains || [],
          },
        }
      : {}),
  };
}

/**
 * Applies a follow-up delta brief on top of a parent session's ProspectContract,
 * merging exclusions and updating/adding requirements targeted by the delta brief.
 */
export function applyContractDelta(
  parentContract: ProspectContract,
  deltaBrief: string,
  _searchSpec?: SearchSpec,
): ProspectContract {
  const cleanDelta = clean(deltaBrief);
  if (!cleanDelta) return parentContract;

  const combinedBrief = `${parentContract.brief} | Follow-up: ${cleanDelta}`;

  const extraExclusions: string[] = [];
  const exclusionClauseRegex = /\b(?:exclude|excluding|without|not|no)\s+([^,.;|]{2,80})/gi;
  const exMatch = cleanDelta.match(exclusionClauseRegex);
  if (exMatch) {
    for (const m of exMatch) {
      const term = m.replace(/^\b(?:exclude|excluding|without|not|no)\s+/i, '').trim();
      if (term) extraExclusions.push(term);
    }
  }

  const positiveDelta = clean(
    cleanDelta
      .replace(exclusionClauseRegex, ' ')
      .replace(/^[,.;|\s]+|[,.;|\s]+$/g, ''),
  );

  // Parse positiveDelta directly without inheriting a fallback SearchSpec that
  // might have been built from unstripped exclusion clauses or parent locations.
  const deltaContract = positiveDelta
    ? buildDeterministicProspectContract(positiveDelta)
    : null;

  const explicitRoleInDelta = positiveDelta
    ? /\b(founder|co-founder|owner|ceo|cto|cmo|cfo|coo|cro|president|partner|director|vp|vice president|head|chief|manager|managing director|principal)\b/i.test(positiveDelta)
    : false;
  const explicitLocInDelta = positiveDelta
    ? /\b(?:in|near|from|based in|located in|focus on)\s+[A-Za-z]/i.test(positiveDelta) ||
      Object.keys(COUNTRY_CANONICAL_MAP).some((k) => k.length > 2 && new RegExp(`\\b${escapeRegex(k)}\\b`, 'i').test(positiveDelta))
    : false;

  const mergedRequirements: ProspectRequirement[] = parentContract.requirements.map(r => ({
    ...r,
    acceptableTerms: [...(r.acceptableTerms || [])],
  }));

  if (deltaContract) {
    for (const deltaReq of deltaContract.requirements) {
      if (deltaReq.scope === 'person_role' && !explicitRoleInDelta) continue;
      if (deltaReq.scope === 'person_location' && !explicitLocInDelta) continue;

      const existingIdx = mergedRequirements.findIndex(r => r.scope === deltaReq.scope);
      if (existingIdx >= 0) {
        if (deltaReq.scope === 'person_location') {
          mergedRequirements[existingIdx] = {
            ...deltaReq,
            id: mergedRequirements[existingIdx].id,
          };
        } else {
          mergedRequirements[existingIdx] = {
            ...mergedRequirements[existingIdx],
            description: `${mergedRequirements[existingIdx].description}; ${deltaReq.description}`,
            acceptableTerms: unique([
              ...(mergedRequirements[existingIdx].acceptableTerms || []),
              ...(deltaReq.acceptableTerms || []),
            ]),
          };
        }
      } else {
        mergedRequirements.push({ ...deltaReq });
      }
    }
  }

  const hardReqs = mergedRequirements.filter(r => r.importance === 'hard').slice(0, 4);
  const softReqs = mergedRequirements.filter(r => r.importance === 'soft').slice(0, 7);
  const cappedRequirements = [...hardReqs, ...softReqs];

  const mergedContract: ProspectContract = {
    ...parentContract,
    brief: combinedBrief,
    requirements: cappedRequirements,
    exclusions: unique([
      ...(parentContract.exclusions || []),
      ...(deltaContract?.exclusions || []),
      ...extraExclusions,
    ]),
    initialQueries: [],
  };
  mergedContract.initialQueries = enforceContractQueries(
    [...(deltaContract?.initialQueries || []), ...(parentContract.initialQueries || [])],
    mergedContract,
  );
  return mergedContract;
}

