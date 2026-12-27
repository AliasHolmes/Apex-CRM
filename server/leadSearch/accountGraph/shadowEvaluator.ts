/**
 * Non-Invasive Shadow Evaluator (Account-First Redesign Phase 1).
 *
 * When ACCOUNT_GRAPH_SHADOW_ENABLED=true, evaluates accepted/disqualified
 * candidates from a legacy session using typed IcpSpec + zero-LLM deterministic
 * Fact-Card scoring (plus optional persisted company_profiles) WITHOUT altering
 * session outputs, saved leads, or CRM workflow fields.
 */
import {
  getAccountByCanonicalName,
  getAccountByDomain,
  getAccountFacts,
  upsertMatchScoresBatch,
} from "../../db.js";
import { normalizeCompanyName } from "../../../src/utils/leadDedupe.js";
import { extractRootDomain } from "./accountKey.js";
import {
  compileIcpSpec,
  evaluateAccountAgainstIcp,
  evaluatePersonAgainstIcp,
  type PersonFactCard,
} from "./icpSpec.js";
import { classifyTitleToSeniority } from "./factCardExtractor.js";

export type ShadowEvalSummary = {
  icpId: string;
  totalEvaluated: number;
  agreed: number;
  agreementRate: number;
  falsePasses: number;
  falseFails: number;
  refereeEscalations: number;
  escalationRate: number;
  scoreSpread: { min: number; max: number; avg: number };
};

export async function shadowEvaluateSession(input: {
  brief: string;
  acceptedLeads: any[];
  disqualifiedCandidates: any[];
  sessionId?: string;
  persistMatchScores?: boolean;
  logEvent?: (msg: string) => void;
}): Promise<ShadowEvalSummary> {
  const spec = await compileIcpSpec(input.brief, {
    useLlm: false,
    sessionId: input.sessionId,
  });
  const all: Array<{ lead: any; legacyPass: boolean }> = [
    ...(input.acceptedLeads || []).map((lead) => ({ lead, legacyPass: true })),
    ...(input.disqualifiedCandidates || []).map((lead) => ({
      lead,
      legacyPass: false,
    })),
  ];

  let agreed = 0;
  let falsePasses = 0;
  let falseFails = 0;
  let refereeEscalations = 0;
  const scores: number[] = [];
  const matchRows: Parameters<typeof upsertMatchScoresBatch>[0] = [];

  for (const { lead, legacyPass } of all) {
    if (!lead) continue;
    const rawCompany = String(
      lead.currentCompany || lead.company || lead.profile?.currentCompany || "",
    ).trim();
    const rawDomain = String(
      lead.companyDomain ||
        lead.companyAttribution?.companyDomain ||
        lead.contactDetails?.website ||
        "",
    ).trim();
    const rootDomain = extractRootDomain(rawDomain);
    const account = rootDomain
      ? getAccountByDomain(rootDomain)
      : rawCompany
        ? getAccountByCanonicalName(normalizeCompanyName(rawCompany))
        : null;
    const facts = account ? getAccountFacts(account.accountId) : [];

    const accountEval = evaluateAccountAgainstIcp(account, facts, spec);
    const title = String(
      lead.currentTitle || lead.title || lead.headline || lead.profile?.headline || "",
    ).trim();
    const personCard: PersonFactCard = {
      fullName: String(lead.fullName || lead.profile?.fullName || "").trim(),
      roleSeniority: classifyTitleToSeniority(title),
      companyName: rawCompany || undefined,
      companyDomain: rootDomain || undefined,
      location: String(lead.location || lead.profile?.location || "").trim() || undefined,
      verbatimQuote: String(
        lead.evidence?.evidenceBlock ||
          lead.companyAttribution?.verbatimEvidenceQuote ||
          title ||
          "",
      ).slice(0, 240),
      confidence: accountEval.confidence >= 0.7 ? 0.85 : 0.65,
    };

    const personEval = evaluatePersonAgainstIcp(personCard, accountEval, spec);
    scores.push(personEval.fitScore);
    if (personEval.needsReferee) refereeEscalations++;

    const shadowPass = personEval.hardPass === 1;
    if (shadowPass === legacyPass) {
      agreed++;
    } else if (shadowPass && !legacyPass) {
      falsePasses++;
    } else if (!shadowPass && legacyPass && personEval.hardPass === 0) {
      falseFails++;
    } else {
      // unknown vs legacyPass counts neutrally as escalation rather than false fail
      if (!personEval.needsReferee) refereeEscalations++;
    }

    if (input.persistMatchScores && lead.id) {
      matchRows.push({
        leadId: String(lead.id),
        icpId: spec.icpId,
        accountId: account?.accountId ?? null,
        hardPass: personEval.hardPass,
        fitScore: personEval.fitScore,
        intentScore: personEval.intentScore,
        evidenceCoverage: personEval.evidenceCoverage,
        verdictStatus: personEval.verdictStatus,
        reasons: personEval.reasons,
      });
    }
  }

  if (matchRows.length > 0) {
    try {
      upsertMatchScoresBatch(matchRows);
    } catch {
      // Non-fatal in shadow mode (lead may not yet be persisted)
    }
  }

  const total = all.length || 1;
  const min = scores.length ? Math.min(...scores) : 0;
  const max = scores.length ? Math.max(...scores) : 0;
  const avg = scores.length
    ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2))
    : 0;

  const summary: ShadowEvalSummary = {
    icpId: spec.icpId,
    totalEvaluated: all.length,
    agreed,
    agreementRate: Number((agreed / total).toFixed(3)),
    falsePasses,
    falseFails,
    refereeEscalations,
    escalationRate: Number((refereeEscalations / total).toFixed(3)),
    scoreSpread: { min, max, avg },
  };

  input.logEvent?.(
    `[AccountGraph Shadow] icp=${spec.icpId} evaluated=${summary.totalEvaluated} agree=${(summary.agreementRate * 100).toFixed(1)}% falsePass=${falsePasses} falseFail=${falseFails} escalate=${(summary.escalationRate * 100).toFixed(1)}% score=[${min}..${max}, avg ${avg}]`,
  );
  return summary;
}
