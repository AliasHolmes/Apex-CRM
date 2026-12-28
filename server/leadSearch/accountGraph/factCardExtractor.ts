/**
 * Zero-Thinking Schema-Locked Fact-Card Extractor & Escalation Referee (Schema v32).
 *
 * Extracts brief-independent, quote-grounded Company & Person Fact Cards using
 * disableThinking=true (maxTokens <= 600), falling back cleanly to reasoningEffort="low"
 * if a provider rejects "none". Escalates to a reasoning referee ONLY for unknown or
 * low-confidence (< spec.escalationTau) cases.
 */
import { openAIStructured, Type } from "../../services/llm.js";
import { verifyEvidencePassage } from "../finalistJudge.js";
import {
  upsertAccount,
  upsertAccountFacts,
  type StoredAccount,
  type StoredAccountFact,
} from "../../db.js";
import { resolveCanonicalAccountKey } from "./accountKey.js";
import type { IcpSpec, PersonFactCard, RoleSeniority } from "./icpSpec.js";
import type { CompanyBusinessModel } from "../companyAttribution.js";

export const FACT_CARD_EXTRACTOR_VERSION = "card-v1";

export type CompanyFactCard = {
  companyName: string;
  businessModel: CompanyBusinessModel;
  industry: string;
  hqCountry?: string;
  sizeBand?: string;
  offering: string;
  toolsDetected: string[];
  hiringRoles: string[];
  verbatimQuote: string;
  confidence: number;
};

const companyFactCardSchema = {
  type: Type.OBJECT,
  properties: {
    companyName: { type: Type.STRING },
    businessModel: { type: Type.STRING },
    industry: { type: Type.STRING },
    hqCountry: { type: Type.STRING },
    sizeBand: { type: Type.STRING },
    offering: { type: Type.STRING },
    toolsDetected: { type: Type.ARRAY, items: { type: Type.STRING } },
    hiringRoles: { type: Type.ARRAY, items: { type: Type.STRING } },
    verbatimQuote: { type: Type.STRING },
    confidence: { type: Type.NUMBER },
  },
  required: ["companyName", "businessModel", "verbatimQuote", "confidence"],
};

const personFactCardSchema = {
  type: Type.OBJECT,
  properties: {
    fullName: { type: Type.STRING },
    roleSeniority: { type: Type.STRING },
    roleFunction: { type: Type.STRING },
    companyName: { type: Type.STRING },
    companyDomain: { type: Type.STRING },
    location: { type: Type.STRING },
    country: { type: Type.STRING },
    verbatimQuote: { type: Type.STRING },
    confidence: { type: Type.NUMBER },
  },
  required: ["fullName", "roleSeniority", "verbatimQuote", "confidence"],
};

const refereeSchema = {
  type: Type.OBJECT,
  properties: {
    verdict: { type: Type.STRING },
    confidence: { type: Type.NUMBER },
    reason: { type: Type.STRING },
  },
  required: ["verdict", "confidence", "reason"],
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

async function callFactCardStructured<T>(
  prompt: string,
  schema: any,
  sys: string,
  maxTokens: number,
  options: { signal?: AbortSignal; sessionId?: string; stage: string },
): Promise<T> {
  try {
    return await openAIStructured<T>(prompt, schema, sys, {
      maxTokens,
      temperature: 0,
      disableThinking: true,
      stream: false,
      timeoutMs: 25_000,
      metadata: { stage: options.stage, sessionId: options.sessionId },
      signal: options.signal,
    });
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (/reasoning_effort|unsupported|invalid.*none/i.test(msg)) {
      return await openAIStructured<T>(prompt, schema, sys, {
        maxTokens,
        temperature: 0,
        reasoningEffort: "low",
        timeoutMs: 30_000,
        metadata: { stage: options.stage, sessionId: options.sessionId },
        signal: options.signal,
      });
    }
    throw err;
  }
}

export async function extractCompanyFactCard(
  rawEvidence: string,
  companyHint: { companyName?: string; domain?: string; sourceUrl?: string },
  options: { signal?: AbortSignal; sessionId?: string } = {},
): Promise<CompanyFactCard | null> {
  const snippet = String(rawEvidence || "").replace(/\s+/g, " ").trim().slice(0, 3500);
  if (snippet.length < 20) return null;

  const raw = await callFactCardStructured<any>(
    `Extract a factual Company Card from the source text below.\nCompany hint: ${companyHint.companyName || "unknown"} | Domain: ${companyHint.domain || "unknown"}\n\nbusinessModel must be one of: ${Array.from(VALID_MODELS).join(", ")}.\nsizeBand must be one of: 1-10, 11-50, 51-200, 201+, unknown.\nCopy verbatimQuote directly from the source text (5-20 words).\n\nSource:\n${snippet}`,
    companyFactCardSchema,
    "Extract concise verified company facts as strict JSON. No speculation.",
    600,
    { signal: options.signal, sessionId: options.sessionId, stage: "company_attribution" },
  );
  if (!raw) return null;

  const bm: CompanyBusinessModel = VALID_MODELS.has(raw.businessModel)
    ? raw.businessModel
    : "other";
  const quote = String(raw.verbatimQuote || "").trim();
  const quoteOk = quote.length >= 6 && verifyEvidencePassage(snippet, quote).valid;
  const confidence = Math.min(
    Math.max(Number(raw.confidence) || 0.5, 0),
    quoteOk ? 1 : 0.55,
  );

  return {
    companyName: String(raw.companyName || companyHint.companyName || "").trim(),
    businessModel: bm,
    industry: String(raw.industry || "").trim().toLowerCase(),
    hqCountry: raw.hqCountry ? String(raw.hqCountry).trim() : undefined,
    sizeBand: raw.sizeBand ? String(raw.sizeBand).trim() : undefined,
    offering: String(raw.offering || "").trim(),
    toolsDetected: Array.isArray(raw.toolsDetected)
      ? raw.toolsDetected.map((t: any) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 12)
      : [],
    hiringRoles: Array.isArray(raw.hiringRoles)
      ? raw.hiringRoles.map((r: any) => String(r).trim().toLowerCase()).filter(Boolean).slice(0, 10)
      : [],
    verbatimQuote: quote,
    confidence: Number(confidence.toFixed(2)),
  };
}

export function persistCompanyFactCard(
  card: CompanyFactCard,
  meta: { domain?: string | null; sourceUrl?: string | null; rawEvidence?: string },
): { account: StoredAccount; facts: StoredAccountFact[] } | null {
  const resolved = resolveCanonicalAccountKey({
    domain: meta.domain,
    sourceUrl: meta.sourceUrl,
    companyName: card.companyName,
    country: card.hqCountry,
  });
  if (!resolved) return null;

  const quoteVerified = Boolean(
    card.verbatimQuote &&
      meta.rawEvidence &&
      verifyEvidencePassage(meta.rawEvidence, card.verbatimQuote).valid,
  );
  const account = upsertAccount({
    accountId: resolved.accountId,
    rootDomain: resolved.rootDomain,
    canonicalName: resolved.canonicalName,
    displayName: resolved.displayName,
    businessModel: card.businessModel,
    industry: card.industry || null,
    hqCountry: card.hqCountry || resolved.hqCountry,
    sizeBand: card.sizeBand && card.sizeBand !== "unknown" ? card.sizeBand : null,
    orgStatus: quoteVerified ? "verified" : "provisional",
    primaryOffering: card.offering || null,
    sourceUrl: meta.sourceUrl ?? (resolved.rootDomain ? `https://${resolved.rootDomain}` : null),
    ttlDays: 90,
  });

  const rows: Parameters<typeof upsertAccountFacts>[0] = [
    {
      accountId: account.accountId,
      factKey: "business_model",
      factValue: card.businessModel,
      confidence: card.confidence,
      evidenceQuote: card.verbatimQuote,
      quoteVerified,
      sourceUrl: account.sourceUrl,
      extractorVersion: FACT_CARD_EXTRACTOR_VERSION,
      ttlDays: 90,
    },
  ];
  if (card.industry) {
    rows.push({
      accountId: account.accountId,
      factKey: "industry",
      factValue: card.industry,
      confidence: card.confidence,
      evidenceQuote: card.verbatimQuote,
      quoteVerified,
      sourceUrl: account.sourceUrl,
      extractorVersion: FACT_CARD_EXTRACTOR_VERSION,
      ttlDays: 90,
    });
  }
  for (const tool of card.toolsDetected) {
    rows.push({
      accountId: account.accountId,
      factKey: `uses_tool:${tool}`,
      factValue: "true",
      confidence: card.confidence,
      evidenceQuote: card.verbatimQuote,
      quoteVerified,
      sourceUrl: account.sourceUrl,
      extractorVersion: FACT_CARD_EXTRACTOR_VERSION,
      ttlDays: 14,
    });
  }
  for (const role of card.hiringRoles) {
    rows.push({
      accountId: account.accountId,
      factKey: "hiring",
      factValue: role,
      confidence: card.confidence,
      evidenceQuote: card.verbatimQuote,
      quoteVerified,
      sourceUrl: account.sourceUrl,
      extractorVersion: FACT_CARD_EXTRACTOR_VERSION,
      ttlDays: 14,
    });
  }
  upsertAccountFacts(rows);

  const facts: StoredAccountFact[] = rows.map((r, i) => ({
    factId: `mem-${i}`,
    accountId: r.accountId,
    factKey: r.factKey,
    factValue: r.factValue,
    confidence: r.confidence,
    evidenceQuote: r.evidenceQuote,
    quoteVerified: Boolean(r.quoteVerified),
    sourceUrl: r.sourceUrl ?? null,
    extractorVersion: FACT_CARD_EXTRACTOR_VERSION,
    observedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + (r.ttlDays || 90) * 86400000).toISOString(),
  }));

  return { account, facts };
}

export async function extractPersonFactCard(
  rawEvidence: string,
  personHint: { fullName?: string; title?: string; companyName?: string; location?: string },
  options: { signal?: AbortSignal; sessionId?: string } = {},
): Promise<PersonFactCard | null> {
  const snippet = String(rawEvidence || "").replace(/\s+/g, " ").trim().slice(0, 2000);
  if (snippet.length < 15) return null;

  const raw = await callFactCardStructured<any>(
    `Extract a factual Person Card from the snippet.\nHint: Name=${personHint.fullName || "?"} | Title=${personHint.title || "?"} | Company=${personHint.companyName || "?"} | Location=${personHint.location || "?"}\n\nroleSeniority must be one of: ${Array.from(VALID_SENIORITIES).join(", ")}, unknown.\nCopy verbatimQuote directly from the snippet.\n\nSnippet:\n${snippet}`,
    personFactCardSchema,
    "Extract concise verified person role facts as strict JSON. No speculation.",
    400,
    { signal: options.signal, sessionId: options.sessionId, stage: "extraction" },
  );
  if (!raw) return null;

  const seniority: PersonFactCard["roleSeniority"] = VALID_SENIORITIES.has(raw.roleSeniority)
    ? raw.roleSeniority
    : "unknown";
  const quote = String(raw.verbatimQuote || "").trim();
  const quoteOk = quote.length >= 6 && verifyEvidencePassage(snippet, quote).valid;

  return {
    fullName: String(raw.fullName || personHint.fullName || "").trim(),
    roleSeniority: seniority,
    roleFunction: raw.roleFunction ? String(raw.roleFunction).trim() : undefined,
    companyName: raw.companyName ? String(raw.companyName).trim() : personHint.companyName,
    companyDomain: raw.companyDomain ? String(raw.companyDomain).trim().toLowerCase() : undefined,
    location: raw.location ? String(raw.location).trim() : personHint.location,
    country: raw.country ? String(raw.country).trim() : undefined,
    verbatimQuote: quote,
    confidence: Number(
      Math.min(Math.max(Number(raw.confidence) || 0.5, 0), quoteOk ? 1 : 0.55).toFixed(2),
    ),
  };
}

export function classifyTitleToSeniority(title?: string | null): PersonFactCard["roleSeniority"] {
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

export async function runRefereeEscalation(
  account: StoredAccount | null,
  person: PersonFactCard,
  spec: IcpSpec,
  reasons: string[],
  options: { signal?: AbortSignal; sessionId?: string } = {},
): Promise<{ verdict: "qualified" | "hard_fail" | "unknown"; confidence: number; reason: string }> {
  try {
    const res = await openAIStructured<any>(
      `ICP Brief: "${spec.rawBrief}"\nOrg: ${account?.displayName || person.companyName || "unknown"} | model=${account?.businessModel || "unknown"} | industry=${account?.industry || "unknown"} | offering=${account?.primaryOffering || "unknown"}\nPerson: ${person.fullName} | seniority=${person.roleSeniority} | loc=${person.location || "unknown"}\nQuote: "${person.verbatimQuote}"\nAmbiguity reasons: ${reasons.join(", ")}\n\nDecide verdict: "qualified", "hard_fail", or "unknown".`,
      refereeSchema,
      "You are a concise tie-breaker referee. Decide strictly from the provided evidence.",
      {
        maxTokens: 1024,
        temperature: 0,
        reasoningEffort: "medium",
        timeoutMs: 45_000,
        metadata: { stage: "post_finalist_judge", sessionId: options.sessionId },
        signal: options.signal,
      },
    );
    const v = res?.verdict === "qualified" || res?.verdict === "hard_fail" ? res.verdict : "unknown";
    return {
      verdict: v,
      confidence: Number(Math.min(Math.max(Number(res?.confidence) || 0.6, 0), 1).toFixed(2)),
      reason: String(res?.reason || ""),
    };
  } catch {
    return { verdict: "unknown", confidence: 0.4, reason: "referee_error" };
  }
}
