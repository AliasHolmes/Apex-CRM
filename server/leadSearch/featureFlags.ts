/**
 * Feature flag reader for Intelligent Hard Term refactor phases.
 * All flags default to ON (true) as standard engine architecture.
 * Flags remain environment-overridable; toggle via process.env.
 *
 * Usage:
 *   if (isFlagEnabled.evidenceAware()) { ... }
 *   if (isFlagEnabled.progressiveQualification()) { ... }
 */

const readFlag = (envName: string, fallback = true): boolean => {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(raw.trim().toLowerCase());
};

export const isFlagEnabled = {
  /**
   * Phase 4: Evidence-Aware Hardness
   * Routes evidence by modality; penalizes missing preferred sources
   */
  evidenceAware: () => readFlag('EVIDENCE_AWARE_HARDNESS_ENABLED'),

  /**
   * Phase 5: Adaptive Scheduler Enhancement
   * Enforces per-class coverage requirements
   */
  classAwareScheduler: () => readFlag('CLASS_AWARE_SCHEDULER_ENABLED'),

  /**
   * Optimization 1: Fuzzy Token-Aligned Quote Grounding
   * Prevents false fabrication flags from whitespace/quote formatting differences
   */
  fuzzyQuoteGrounding: () => readFlag('FUZZY_QUOTE_GROUNDING_ENABLED'),

  /**
   * Optimization 2: Safe Slug Probing & Anti-Hijacking
   * Enforces dual-attribute corroboration on guessed .com domains
   */
  safeSlugProbe: () => readFlag('SAFE_SLUG_PROBE_ENABLED'),

  /**
   * Optimization 3: Company Entity Resolution & Domain Registry
   * Canonical domain-stem clustering and collision protection
   */
  companyEntityRegistry: () => readFlag('COMPANY_ENTITY_REGISTRY_ENABLED'),

  /**
   * Optimization 4: Context-Anchored Reverse Flywheel Queries
   * Anchors intent-discovered accounts with geographic/domain keywords
   */
  anchoredFlywheel: () => readFlag('ANCHORED_FLYWHEEL_QUERIES_ENABLED'),

  /**
   * Optimization 5: Full Jitter Exponential Backoff
   * Eliminates thundering-herd retry bursts on 429s
   */
  fullJitterRetry: () => readFlag('FULL_JITTER_RETRY_ENABLED'),

  /**
   * PIQ-BOS: Progressive Interleaved Qualification with Bounded Multi-Objective Selection
   * Interleaves two-way triage and micro-batch qualification into the discovery loop.
   */
  progressiveQualification: () => readFlag('PROGRESSIVE_QUALIFICATION_ENABLED'),

  /**
   * Phase 4.2: Non-overlapping Beta-cost reward for adaptive scheduler.
   * Default OFF for 100% backwards compatibility; enable via LEAD_ADAPTIVE_REWARD_V2=true.
   */
  adaptiveRewardV2: () => readFlag('LEAD_ADAPTIVE_REWARD_V2', false),

  /**
   * Phase 5.2: Marginal-yield round extension check.
   * Default OFF (shadow mode) for safety; enable via LEAD_MARGINAL_YIELD_STOP_ENABLED=true.
   */
  marginalYieldStop: () => readFlag('LEAD_MARGINAL_YIELD_STOP_ENABLED', false),

  /**
   * Account-First Redesign Phase 1: shadow Fact-Card + IcpSpec evaluation (zero output change).
   * Default OFF; enable via ACCOUNT_GRAPH_SHADOW_ENABLED=true.
   */
  accountGraphShadow: () => readFlag('ACCOUNT_GRAPH_SHADOW_ENABLED', false),

  /**
   * Account-First Redesign Phase 2: route discovery through SQL-first Account Graph engine.
   * Default ON; disable via ACCOUNT_FIRST_ENGINE_ENABLED=false.
   */
  accountFirstEngine: () => readFlag('ACCOUNT_FIRST_ENGINE_ENABLED', true),

  /**
   * Hybrid Cascade Backstop: when Account-First returns fewer leads than targetLimit
   * (or errors unexpectedly), cascade ONLY the remaining gap into the Classic pipeline
   * and sync Classic winners back into the Account Graph.
   * Default ON; disable via ACCOUNT_HYBRID_FALLBACK_ENABLED=false.
   */
  accountHybridFallback: () => readFlag('ACCOUNT_HYBRID_FALLBACK_ENABLED', true),
};
