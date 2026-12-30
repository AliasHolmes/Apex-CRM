/**
 * Two-Tier Location Resolution (Preserves _locationProvenance = 'company_site' ADR).
 *
 * Tier 1: inferred_from_qualification - extracts exact city/country from a passing
 *         non-company-attribution person_location quote (e.g. e1). Rejects service-area
 *         phrases ("clients in the UK", "serving US teams").
 * Tier 2: company_site - if still empty and companyAttribution.hqCountry is
 *         quote-verified, populates location strictly tagged '_locationProvenance = "company_site"'
 *         so evidenceSelection.ts never auto-passes person_location from HQ country.
 */
import type { Qualification } from "./finalistJudge.js";
import { isValidLocationFragment } from "./stages/extractStage.js";

export type LocationResolutionResult = {
  location: string;
  provenance: "inferred_from_qualification" | "company_site";
};

const SERVICE_AREA_RE =
  /\b(?:clients?\s+in|serving|helping|working\s+with|across|worldwide|remote\s+for|target(?:ing)?)\b/i;

const ROLE_PREFIX_RE =
  /^(?:(?:ai\s+automation|automation|ai|digital|marketing|growth|sales|revenue|product|technical|fractional|independent|senior|lead)\s+)*(?:strategist|specialist|consultant|developer|architect|engineer|founder|co-?founder|owner|ceo|cto|coo|cmo|cfo|cro|director|president|partner|manager|advisor|adviser|lead|practitioner|agency)\b[\s\-|,.;:]*/i;

const NON_LOCATION_WORD_RE =
  /\b(?:founder|ceo|director|owner|engineer|manager|agency|consulting|strategist|specialist|consultant|developer|architect|ai\s+automation)\b/i;

function stripCompanyAndRolePrefix(raw: string, currentCompany?: string): string {
  let s = raw.trim();
  const comp = String(currentCompany || "").trim();
  if (comp && comp.length >= 2) {
    const escaped = comp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(`^${escaped}\\b[\\s\\-|,.;:]*`, "i"), "").trim();
  }
  // Strip repeated leading role/title phrases ("AI Automation Strategist United Kingdom" -> "United Kingdom")
  for (let i = 0; i < 3; i++) {
    const next = s.replace(ROLE_PREFIX_RE, "").trim();
    if (next === s || !next) break;
    s = next;
  }
  return s;
}

function cleanPlaceQuote(raw: string, currentCompany?: string): string {
  let s = String(raw || "")
    .replace(/\r?\n/g, " ")
    .replace(/^location:\s*/i, "")
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\s*(?:[-\u2013\u2014]|\bto\b)\s*(?:present|\w+\.?\s+\d{4})/gi, "")
    .replace(/\b\d[\d,]*\+?\s*(?:followers?|connections?)\b/gi, "")
    .replace(/^[\s\-|,.;:]+|[\s\-|,.;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // Strip trailing redundant 2-letter ISO code after full country name ("Australia, AU" -> "Australia")
  s = s.replace(/(United States|United Kingdom|Australia|Canada|Germany|France|Netherlands|Ireland|New Zealand|India|Singapore),\s*(?:US|UK|GB|AU|CA|DE|FR|NL|IE|NZ|IN|SG)$/i, "$1").trim();
  if (SERVICE_AREA_RE.test(s)) return "";
  s = stripCompanyAndRolePrefix(s, currentCompany);
  s = s.replace(/^[\s\-|,.;:]+|[\s\-|,.;:]+$/g, "").trim();
  if (s.length < 2 || s.length > 80) return "";
  if (!isValidLocationFragment(s)) return "";
  if (SERVICE_AREA_RE.test(s)) return "";
  if (NON_LOCATION_WORD_RE.test(s)) return "";
  if (!/[a-zA-Z]{2,}/.test(s)) return "";
  return s;
}

export function resolveLocationFromQualification(input: {
  lead: Record<string, any>;
  qualification?: Pick<Qualification, "requirements"> | null;
}): LocationResolutionResult | null {
  const { lead, qualification } = input;
  if (!lead) return null;

  const existingLoc = String(lead.location || lead.profile?.location || "").trim();
  if (existingLoc) return null;

  const currentCompany = String(lead.currentCompany || lead.company || lead.profile?.currentCompany || "").trim();

  // Tier 1: personal location quote from e1 (never e_company_attr)
  const reqs = Array.isArray(qualification?.requirements) ? qualification!.requirements : [];
  for (const r of reqs as any[]) {
    const scope = String(r?.scope || "");
    const reqId = String(r?.requirementId || "");
    const isLoc = scope === "person_location" || reqId.startsWith("person_location") || reqId.startsWith("req_location");
    if (!isLoc || r?.status !== "pass") continue;
    if (r?.evidenceId === "e_company_attr") continue;
    const cleaned = cleanPlaceQuote(String(r?.evidenceQuote || ""), currentCompany);
    if (cleaned) {
      return { location: cleaned, provenance: "inferred_from_qualification" };
    }
  }

  // Tier 2: quote-verified structured companyAttribution.hqCountry (strictly 'company_site')
  const attr = lead.companyAttribution || lead.profile?.companyAttribution;
  const hq = String(attr?.hqCountry || "").trim();
  if (hq && attr?.quoteVerified === true && !SERVICE_AREA_RE.test(hq) && hq.length <= 48) {
    return { location: hq, provenance: "company_site" };
  }

  return null;
}
