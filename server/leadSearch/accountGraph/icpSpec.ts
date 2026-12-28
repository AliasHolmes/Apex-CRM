/**
 * Typed IcpSpec Compiler & 0ms Deterministic Predicate Evaluator (Schema v32).
 *
 * Replaces prose-heavy ProspectContract downstream re-parsing with a single
 * strictly typed predicate AST compiled ONCE per brief, evaluated in 0ms pure
 * TypeScript against reusable Account & Person Fact Cards.
 */
import crypto from "crypto";
import { openAIStructured, Type } from "../../services/llm.js";
import { resolveGeo, classifyQueryComplexity } from "../queryUnderstanding.js";
import { isAgencyContract } from "../prospectContract.js";
import { getIcpSpec, upsertIcpSpec, type StoredAccount, type StoredAccountFact } from "../../db.js";
import type { CompanyBusinessModel } from "../companyAttribution.js";
import {
  isGiantEnterpriseAccount,
  isSynthesizedJunkAccount,
  normalizeGeoCountry,
} from "./accountKey.js";

export const ICP_COMPILER_VERSION = "icp-v2";

export type RoleSeniority =
  | "founder"
  | "c_suite"
  | "owner_partner"
  | "vp"
  | "director"
  | "head"
  | "manager"
  | "ic";

export type IcpSpec = {
  icpId: string;
  version: "icp-v1" | "icp-v2";
  rawBrief: string;
  orgTypes: string[];
  allowedBusinessModels: CompanyBusinessModel[];
  excludedBusinessModels: CompanyBusinessModel[];
  industries: string[];
  geoCountries: string[];
  geoMetros: string[];
  sizeRange?: { min?: number; max?: number };
  roleSeniorities: RoleSeniority[];
  roleFunctions: string[];
  requiredTools: string[];
  signalPredicates: Array<{ key: string; label: string; required: boolean }>;
  exclusions: { orgTerms: string[]; personTerms: string[]; domains: string[] };
  authorityRequired: boolean;
  escalationTau: number;
};

export type AccountEvalResult = {
  status: "pass" | "fail" | "unknown";
  confidence: number;
  fitScore: number;
  intentScore: number;
  evidenceCoverage: number;
  reasons: string[];
  needsReferee: boolean;
};

export type PersonFactCard = {
  fullName: string;
  roleSeniority: RoleSeniority | "unknown";
  roleFunction?: string;
  companyName?: string;
  companyDomain?: string;
  location?: string;
  country?: string;
  verbatimQuote: string;
  confidence: number;
};

export type PersonEvalResult = {
  hardPass: -1 | 0 | 1;
  fitScore: number;
  intentScore: number;
  evidenceCoverage: number;
  verdictStatus: "qualified" | "qualified_partial" | "unknown" | "hard_fail";
  reasons: string[];
  needsReferee: boolean;
};

export function computeIcpId(rawBrief: string): string {
  const norm = String(rawBrief || "").replace(/\s+/g, " ").trim().toLowerCase();
  return crypto
    .createHash("sha1")
    .update(`${ICP_COMPILER_VERSION}::${norm}`)
    .digest("hex")
    .slice(0, 16);
}

const KNOWN_TOOLS = [
  "clay", "instantly", "smartlead", "hubspot", "salesforce", "n8n", "zapier",
  "supabase", "shopify", "klaviyo", "notion", "airtable", "quickbooks", "sap",
  "epic", "clio", "apollo", "make", "langgraph", "python",
];

export function buildDeterministicIcpSpec(brief: string): IcpSpec {
  const rawBrief = String(brief || "").replace(/\s+/g, " ").trim();
  // Strip explicit "exclude ..." clauses before extracting positive predicates so
  // e.g. "exclude solo consultants and SaaS vendors" never pollutes industries/orgTypes.
  const excludeMatches = Array.from(rawBrief.matchAll(/\bexclude(?:s|d|ing)?\s+([^.;]+)/gi));
  const excludeTokens = excludeMatches.flatMap((m) =>
    m[1]
      .split(/,|\band\b|\bor\b/i)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length >= 2),
  );
  const positiveBrief = rawBrief
    .replace(/,?\s*\bexclude(?:s|d|ing)?\s+[^.;]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const lower = positiveBrief.toLowerCase();
  const icpId = computeIcpId(rawBrief);
  const agency = isAgencyContract(positiveBrief);
  const geo = resolveGeo(positiveBrief);
  const geoCountries = geo.countries && geo.countries.length > 0
    ? geo.countries
    : geo.countryAnchor
      ? [geo.countryAnchor]
      : [];

  const roleSeniorities: RoleSeniority[] = [];
  if (/\b(founders?|co-?founders?)\b/i.test(positiveBrief)) roleSeniorities.push("founder");
  if (/\b(ceos?|ctos?|cmos?|coos?|cfos?|cros?|c-?suite|chief\s+\w+)\b/i.test(positiveBrief)) roleSeniorities.push("c_suite");
  if (/\b(owners?|managing\s+partners?|partners?|proprietors?|presidents?)\b/i.test(positiveBrief)) roleSeniorities.push("owner_partner");
  if (/\b(vps?|vice\s+presidents?)\b/i.test(positiveBrief)) roleSeniorities.push("vp");
  if (/\b(managing\s+directors?|directors?)\b/i.test(positiveBrief)) roleSeniorities.push("director");
  if (/\bheads?\s+of\b/i.test(positiveBrief)) roleSeniorities.push("head");
  if (roleSeniorities.length === 0) {
    roleSeniorities.push("founder", "c_suite", "owner_partner", "director");
  }

  const sizeMatch = positiveBrief.match(
    /\b(\d+)(?:\s*(?:[-\u2013\u2014]|\bto\b)\s*(\d+)|\s*\+)?\s+(?:employees?|staff|people|person)\b/i,
  );
  const sizeRange = sizeMatch
    ? {
        min: Number(sizeMatch[1]),
        ...(sizeMatch[2] ? { max: Number(sizeMatch[2]) } : {}),
      }
    : undefined;

  const requiredTools = KNOWN_TOOLS.filter((tool) =>
    new RegExp(`\\b${tool}\\b`, "i").test(positiveBrief),
  );

  const signalPredicates: IcpSpec["signalPredicates"] = [];
  if (/\b(hiring|recruiting|open\s+roles?)\b/i.test(lower)) {
    signalPredicates.push({ key: "hiring", label: "Actively hiring", required: false });
  }
  for (const tool of requiredTools) {
    signalPredicates.push({ key: `uses_tool:${tool}`, label: `Uses ${tool}`, required: false });
  }

  const allowedBusinessModels: CompanyBusinessModel[] = agency
    ? ["b2b_services"]
    : [];
  const excludedBusinessModels: CompanyBusinessModel[] = agency
    ? ["software_product", "physical_goods", "retail_ecommerce", "public_education_nonprofit"]
    : [];

  const orgTypes: string[] = [];
  if (/\blead\s+gen(?:eration)?\b/i.test(lower)) orgTypes.push("lead_generation_agency");
  if (/\boutbound\b/i.test(lower)) orgTypes.push("outbound_agency");
  if (/\bai\b/i.test(lower) && agency) orgTypes.push("ai_agency");
  if (/\bshopify|ecommerce|e-commerce\b/i.test(lower)) orgTypes.push("ecommerce_agency");
  if (/\bmanaged\s+it\b/i.test(lower)) orgTypes.push("managed_it_services");
  if (/\bsaas\b/i.test(lower) && !agency) orgTypes.push("b2b_saas");
  if (orgTypes.length === 0 && agency) orgTypes.push("b2b_agency");

  const complexity = classifyQueryComplexity(positiveBrief);
  const industries: string[] = [];
  for (const ind of ["b2b", "saas", "fintech", "healthcare", "dental", "legal", "ecommerce", "ai", "marketing", "biotech", "manufacturing", "managed it"]) {
    if (new RegExp(`\\b${ind}\\b`, "i").test(lower)) industries.push(ind);
  }
  if (industries.length === 0 && complexity.tier !== "vague") {
    industries.push("b2b");
  }

  const authorityRequired = roleSeniorities.every((s) => s !== "ic" && s !== "manager");

  return {
    icpId,
    version: "icp-v2",
    rawBrief,
    orgTypes,
    allowedBusinessModels,
    excludedBusinessModels,
    industries,
    geoCountries,
    geoMetros: geo.metros.length > 0 && geo.metros.length <= 2 ? geo.metros : [],
    sizeRange,
    roleSeniorities,
    roleFunctions: [],
    requiredTools,
    signalPredicates,
    exclusions: {
      orgTerms: excludeTokens.filter((t) => /saas|vendor|platform|hospital|enterprise|agency/.test(t)),
      personTerms: excludeTokens.filter((t) => /freelanc|solo|student|recruiter|consultant|intern|director|manager/.test(t)),
      domains: [],
    },
    authorityRequired,
    escalationTau: 0.8,
  };
}

const icpSpecSchema = {
  type: Type.OBJECT,
  properties: {
    orgTypes: { type: Type.ARRAY, items: { type: Type.STRING } },
    allowedBusinessModels: { type: Type.ARRAY, items: { type: Type.STRING } },
    excludedBusinessModels: { type: Type.ARRAY, items: { type: Type.STRING } },
    industries: { type: Type.ARRAY, items: { type: Type.STRING } },
    geoCountries: { type: Type.ARRAY, items: { type: Type.STRING } },
    roleSeniorities: { type: Type.ARRAY, items: { type: Type.STRING } },
    requiredTools: { type: Type.ARRAY, items: { type: Type.STRING } },
    excludeOrgTerms: { type: Type.ARRAY, items: { type: Type.STRING } },
    excludePersonTerms: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ["orgTypes", "roleSeniorities"],
};

const VALID_MODELS = new Set<CompanyBusinessModel>([
  "b2b_services",
  "consumer_services",
  "software_product",
  "physical_goods",
  "retail_ecommerce",
  "healthcare_provider",
  "financial_services",
  "public_education_nonprofit",
  "other",
]);

const VALID_SENIORITIES = new Set<RoleSeniority>([
  "founder",
  "c_suite",
  "owner_partner",
  "vp",
  "director",
  "head",
  "manager",
  "ic",
]);

export async function compileIcpSpec(
  brief: string,
  options: { useLlm?: boolean; signal?: AbortSignal; sessionId?: string } = {},
): Promise<IcpSpec> {
  const icpId = computeIcpId(brief);
  const cached = getIcpSpec(icpId);
  if (cached?.spec?.version === ICP_COMPILER_VERSION) {
    return cached.spec as IcpSpec;
  }

  const fallback = buildDeterministicIcpSpec(brief);
  if (options.useLlm === false) {
    upsertIcpSpec(icpId, brief, fallback, ICP_COMPILER_VERSION);
    return fallback;
  }

  try {
    const compiled = await openAIStructured<any>(
      `Compile this B2B prospecting brief into a typed IcpSpec JSON predicate:\n"${brief}"\n\nAllowed business models: ${Array.from(VALID_MODELS).join(", ")}.\nAllowed roleSeniorities: ${Array.from(VALID_SENIORITIES).join(", ")}.\nDo NOT invent countries when none are specified.`,
      icpSpecSchema,
      "You are a precise ICP compiler. Emit compact typed predicates grounded strictly in the user brief.",
      {
        maxTokens: 1200,
        temperature: 0,
        reasoningEffort: "medium",
        metadata: { stage: "contract", sessionId: options.sessionId },
        signal: options.signal,
      },
    );

    const spec: IcpSpec = {
      ...fallback,
      orgTypes: Array.isArray(compiled?.orgTypes) && compiled.orgTypes.length > 0
        ? compiled.orgTypes.map((s: any) => String(s).trim().toLowerCase()).filter(Boolean)
        : fallback.orgTypes,
      allowedBusinessModels: Array.isArray(compiled?.allowedBusinessModels)
        ? compiled.allowedBusinessModels.filter((m: any) => VALID_MODELS.has(m))
        : fallback.allowedBusinessModels,
      excludedBusinessModels: Array.isArray(compiled?.excludedBusinessModels)
        ? compiled.excludedBusinessModels.filter((m: any) => VALID_MODELS.has(m))
        : fallback.excludedBusinessModels,
      industries: Array.isArray(compiled?.industries) && compiled.industries.length > 0
        ? compiled.industries.map((s: any) => String(s).trim().toLowerCase()).filter(Boolean)
        : fallback.industries,
      geoCountries: fallback.geoCountries.length > 0
        ? fallback.geoCountries
        : Array.isArray(compiled?.geoCountries)
          ? compiled.geoCountries
              .map((s: any) => normalizeGeoCountry(String(s || "")))
              .filter((s: string | null): s is string => Boolean(s))
          : [],
      roleSeniorities: Array.isArray(compiled?.roleSeniorities)
        ? compiled.roleSeniorities.filter((s: any) => VALID_SENIORITIES.has(s))
        : fallback.roleSeniorities,
      requiredTools: Array.isArray(compiled?.requiredTools) && compiled.requiredTools.length > 0
        ? compiled.requiredTools.map((s: any) => String(s).trim().toLowerCase()).filter(Boolean)
        : fallback.requiredTools,
      exclusions: {
        orgTerms: Array.from(new Set([...fallback.exclusions.orgTerms, ...(compiled?.excludeOrgTerms || []).map((s: any) => String(s).toLowerCase())])),
        personTerms: Array.from(new Set([...fallback.exclusions.personTerms, ...(compiled?.excludePersonTerms || []).map((s: any) => String(s).toLowerCase())])),
        domains: fallback.exclusions.domains,
      },
    };
    if (spec.roleSeniorities.length === 0) spec.roleSeniorities = fallback.roleSeniorities;
    upsertIcpSpec(icpId, brief, spec, ICP_COMPILER_VERSION);
    return spec;
  } catch {
    upsertIcpSpec(icpId, brief, fallback, ICP_COMPILER_VERSION);
    return fallback;
  }
}

function parseSizeBand(sizeBand?: string | null): { min: number; max?: number } | null {
  if (!sizeBand) return null;
  const m = String(sizeBand).match(/(\d+)(?:\s*-\s*(\d+)|\s*\+)?/);
  if (!m) return null;
  return { min: Number(m[1]), ...(m[2] ? { max: Number(m[2]) } : {}) };
}

function countryMatches(specCountries: string[], actual?: string | null): boolean | null {
  if (specCountries.length === 0) return true;
  if (!actual) return null;
  const normRaw = actual.trim().toLowerCase();
  const actCanon = (normalizeGeoCountry(actual) || actual).trim().toLowerCase();
  return specCountries.some((c) => {
    const specCanon = (normalizeGeoCountry(c) || c).trim().toLowerCase();
    return (
      specCanon === actCanon ||
      normRaw.includes(c.trim().toLowerCase()) ||
      normRaw.includes(specCanon)
    );
  });
}

export function evaluateAccountAgainstIcp(
  account: StoredAccount | null,
  facts: StoredAccountFact[],
  spec: IcpSpec,
): AccountEvalResult {
  if (!account) {
    return {
      status: "unknown",
      confidence: 0,
      fitScore: 3.0,
      intentScore: 0,
      evidenceCoverage: 0,
      reasons: ["no_account_record"],
      needsReferee: true,
    };
  }
  if (account.orgStatus === "blocked") {
    return {
      status: "fail",
      confidence: 1,
      fitScore: 0,
      intentScore: 0,
      evidenceCoverage: 1,
      reasons: ["account_blocked"],
      needsReferee: false,
    };
  }
  if (isSynthesizedJunkAccount(account.displayName, account.rootDomain)) {
    return {
      status: "fail",
      confidence: 0.95,
      fitScore: 0,
      intentScore: 0,
      evidenceCoverage: 1,
      reasons: ["synthesized_junk_account"],
      needsReferee: false,
    };
  }
  if (
    spec.sizeRange?.max !== undefined &&
    spec.sizeRange.max <= 250 &&
    isGiantEnterpriseAccount(account.displayName, account.rootDomain)
  ) {
    return {
      status: "fail",
      confidence: 0.98,
      fitScore: 0.5,
      intentScore: 0,
      evidenceCoverage: 1,
      reasons: ["enterprise_exceeds_size_range"],
      needsReferee: false,
    };
  }

  const reasons: string[] = [];
  let checksTotal = 0;
  let checksGrounded = 0;
  let minConf = 1.0;

  const modelFact = facts.find((f) => f.factKey === "business_model");
  const model = account.businessModel || modelFact?.factValue || null;
  const textBlob = [
    account.displayName,
    account.industry || "",
    account.primaryOffering || "",
    ...facts.map((f) => `${f.factKey}:${f.factValue}`),
  ]
    .join(" ")
    .toLowerCase();

  // Explicit org exclusion check
  for (const term of spec.exclusions.orgTerms) {
    if (term && term.length >= 3 && textBlob.includes(term) && model === "software_product") {
      return {
        status: "fail",
        confidence: 0.9,
        fitScore: 1.0,
        intentScore: 0,
        evidenceCoverage: 0.8,
        reasons: [`excluded_org_term:${term}`],
        needsReferee: false,
      };
    }
  }

  // Business model predicate
  let bmScore = 0.5;
  if (spec.allowedBusinessModels.length > 0 || spec.excludedBusinessModels.length > 0) {
    checksTotal++;
    if (!model) {
      reasons.push("business_model:unknown");
      minConf = Math.min(minConf, 0.3);
    } else if (spec.excludedBusinessModels.includes(model as CompanyBusinessModel)) {
      return {
        status: "fail",
        confidence: modelFact?.confidence ?? 0.9,
        fitScore: 1.0,
        intentScore: 0,
        evidenceCoverage: 1.0,
        reasons: [`business_model_excluded:${model}`],
        needsReferee: false,
      };
    } else if (spec.allowedBusinessModels.length > 0 && !spec.allowedBusinessModels.includes(model as CompanyBusinessModel)) {
      if (model === "other") {
        reasons.push("business_model:ambiguous_other");
        minConf = Math.min(minConf, 0.5);
      } else {
        return {
          status: "fail",
          confidence: modelFact?.confidence ?? 0.85,
          fitScore: 1.5,
          intentScore: 0,
          evidenceCoverage: 0.9,
          reasons: [`business_model_mismatch:${model}`],
          needsReferee: false,
        };
      }
    } else {
      checksGrounded++;
      bmScore = 1.0;
      minConf = Math.min(minConf, modelFact?.confidence ?? 0.85);
      reasons.push(`business_model_pass:${model}`);
    }
  }

  // Industry / orgType lexical grounding (strict word boundaries so "ai" never matches "training" or "email")
  let indScore = 0.6;
  if (spec.industries.length > 0) {
    checksTotal++;
    const hit = spec.industries.some((i) => {
      const escaped = i.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
      return new RegExp(`\\b${escaped}\\b`, "i").test(textBlob);
    });
    if (hit) {
      checksGrounded++;
      indScore = 1.0;
      reasons.push("industry_pass");
    } else {
      indScore = 0.35;
      reasons.push("industry_unknown");
      minConf = Math.min(minConf, 0.55);
    }
  }

  // Headcount overlap (soft, honest when missing)
  let sizeScore = 0.25;
  if (spec.sizeRange) {
    const parsedBand = parseSizeBand(account.sizeBand);
    if (parsedBand) {
      const overlaps =
        (spec.sizeRange.max === undefined || parsedBand.min <= spec.sizeRange.max) &&
        (parsedBand.max === undefined || spec.sizeRange.min === undefined || parsedBand.max >= spec.sizeRange.min);
      sizeScore = overlaps ? 1.0 : 0.25;
      reasons.push(overlaps ? "size_pass" : "size_mismatch_soft");
    } else {
      reasons.push("size_unknown");
    }
  } else {
    sizeScore = 0.7;
  }

  // Intent signals (freshness-weighted facts)
  let signalHits = 0;
  for (const sig of spec.signalPredicates) {
    const hit = facts.some(
      (f) => f.factKey === sig.key || f.factKey.startsWith(`${sig.key}:`),
    );
    if (hit) {
      signalHits++;
      reasons.push(`signal_hit:${sig.key}`);
    }
  }
  const hasUnverifiedSignals = spec.signalPredicates.length > 0 && signalHits === 0;
  if (hasUnverifiedSignals) {
    reasons.push("signals_unverified");
  }
  const intentScore =
    spec.signalPredicates.length > 0
      ? Number(Math.min(10, (signalHits / spec.signalPredicates.length) * 8 + (signalHits > 0 ? 2 : 0)).toFixed(2))
      : 5.0;

  const coverage = checksTotal > 0 ? Number((checksGrounded / checksTotal).toFixed(2)) : 1.0;
  const signalPenalty = hasUnverifiedSignals ? 0.9 : 0;
  const fitScore = Number(
    Math.min(10, Math.max(0, bmScore * 4.5 + indScore * 3.5 + sizeScore * 2.0 - signalPenalty)).toFixed(2),
  );

  const hasUnknown = reasons.some((r) => r.includes(":unknown") || r.includes("ambiguous"));
  const status: AccountEvalResult["status"] =
    !hasUnknown && checksGrounded === checksTotal ? "pass" : "unknown";
  const needsReferee = status === "unknown" || minConf < spec.escalationTau;

  return {
    status,
    confidence: Number(minConf.toFixed(2)),
    fitScore,
    intentScore,
    evidenceCoverage: coverage,
    reasons,
    needsReferee,
  };
}

export function evaluatePersonAgainstIcp(
  person: PersonFactCard,
  accountEval: AccountEvalResult,
  spec: IcpSpec,
): PersonEvalResult {
  const reasons: string[] = [...accountEval.reasons];
  if (accountEval.status === "fail") {
    return {
      hardPass: 0,
      fitScore: Number((accountEval.fitScore * 0.4).toFixed(2)),
      intentScore: accountEval.intentScore,
      evidenceCoverage: accountEval.evidenceCoverage,
      verdictStatus: "hard_fail",
      reasons,
      needsReferee: false,
    };
  }

  // Role seniority check
  let rolePass: -1 | 0 | 1 = -1;
  if (person.roleSeniority !== "unknown") {
    if (spec.roleSeniorities.includes(person.roleSeniority)) {
      rolePass = 1;
      reasons.push(`role_pass:${person.roleSeniority}`);
    } else if (spec.authorityRequired && (person.roleSeniority === "ic" || person.roleSeniority === "manager")) {
      rolePass = 0;
      reasons.push(`role_fail:${person.roleSeniority}`);
    } else {
      rolePass = -1;
      reasons.push(`role_ambiguous:${person.roleSeniority}`);
    }
  } else {
    reasons.push("role_unknown");
  }

  if (rolePass === 0) {
    return {
      hardPass: 0,
      fitScore: Number(Math.min(3.5, accountEval.fitScore * 0.45).toFixed(2)),
      intentScore: accountEval.intentScore,
      evidenceCoverage: accountEval.evidenceCoverage,
      verdictStatus: "hard_fail",
      reasons,
      needsReferee: false,
    };
  }

  // Geography check
  const geoMatch = countryMatches(spec.geoCountries, person.country || person.location);
  let geoScore = 0.6;
  if (geoMatch === false) {
    reasons.push(`geo_fail:${person.country || person.location}`);
    return {
      hardPass: 0,
      fitScore: Number(Math.min(3.0, accountEval.fitScore * 0.4).toFixed(2)),
      intentScore: accountEval.intentScore,
      evidenceCoverage: accountEval.evidenceCoverage,
      verdictStatus: "hard_fail",
      reasons,
      needsReferee: false,
    };
  } else if (geoMatch === true && spec.geoCountries.length > 0) {
    geoScore = 1.0;
    reasons.push("geo_pass");
  } else if (spec.geoCountries.length > 0) {
    reasons.push("geo_unknown");
  }

  const roleScore = rolePass === 1 ? 1.0 : 0.45;
  const quoteBonus = person.verbatimQuote && person.verbatimQuote.length >= 12 ? 0.5 : 0;
  const fitScore = Number(
    Math.min(
      10,
      Math.max(0, accountEval.fitScore * 0.45 + roleScore * 3.5 + geoScore * 1.5 + quoteBonus),
    ).toFixed(2),
  );
  const coverage = Number(
    Math.min(
      1,
      (accountEval.evidenceCoverage + (rolePass === 1 ? 1 : 0) + (geoMatch === true ? 1 : 0.5)) / 3,
    ).toFixed(2),
  );

  const needsReferee =
    accountEval.needsReferee ||
    rolePass === -1 ||
    (spec.geoCountries.length > 0 && geoMatch === null) ||
    person.confidence < spec.escalationTau;

  const hardPass: -1 | 0 | 1 =
    accountEval.status === "pass" && rolePass === 1 ? 1 : -1;

  const hasUnverifiedSoft =
    accountEval.reasons.includes("size_unknown") ||
    accountEval.reasons.includes("signals_unverified") ||
    (spec.geoCountries.length > 0 && geoMatch === null);
  const verdictStatus: PersonEvalResult["verdictStatus"] =
    hardPass === 1 && coverage >= 0.85 && !needsReferee && !hasUnverifiedSoft
      ? "qualified"
      : hardPass === 1
        ? "qualified_partial"
        : "unknown";

  return {
    hardPass,
    fitScore,
    intentScore: accountEval.intentScore,
    evidenceCoverage: coverage,
    verdictStatus,
    reasons,
    needsReferee,
  };
}
