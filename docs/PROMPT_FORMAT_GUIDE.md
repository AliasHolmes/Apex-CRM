# Apex CRM Session Prompt Format Guide & Experimentation Playbook

This guide is grounded in two sources from this repository:
1. **Empirical analysis of live history** in `.apex-data/apex-crm.sqlite`: **235 completed classic pipeline sessions**, **18 Agent-Brain Harness sessions**, and `query_performance` arm stats.
2. **Direct parser/planner benchmarking** against `server/leadSearch/queryUnderstanding.ts`, `server/leadSearch/prospectContract.ts`, and `server/leadSearch/searchSpec.ts`.

---

## 1. The Golden Prompt Formula

```text
[3+ Executive Titles] of [Full Primary Company Type] with [X-Y employees] in [2-3 Countries] [1 concrete buying trigger: hiring / using <tool>], exclude [1-2 unwanted types]
```

### Copy-Paste Ready Template
```text
Founders, Co-Founders, CEOs, and Managing Directors of [PRIMARY COMPANY TYPE] with [MIN-MAX] employees in [COUNTRY 1] or [COUNTRY 2] actively hiring [ROLE/SIGNAL], using [TOOL 1] or [TOOL 2], exclude [EXCLUDED TYPE 1] and [EXCLUDED TYPE 2]
```

### Verified High-Performing Examples
- **Outbound / Lead Gen Agencies:**
  > `Founders, Co-Founders, and Managing Directors of B2B outbound lead generation agencies with 10-50 employees in the US or UK actively hiring SDRs, using Clay or HubSpot, exclude freelancers and SaaS employees`
- **Ecommerce / Shopify Agencies:**
  > `Founders, CEOs, and Managing Directors of ecommerce performance marketing agencies, Shopify Plus agencies with 10-50 employees in the UK, Canada, or Australia actively hiring media buyers, exclude freelancers and in-house brand employees`
- **AI / Automation Consultancies:**
  > `Founders, Owners, and Managing Directors of AI automation consultancies with 5-25 employees in the US or UK actively hiring Python developers, using n8n or Supabase, exclude solo consultants and SaaS vendors`
- **B2B SaaS / Technical Buyers:**
  > `Founders, CEOs, and CTOs of B2B SaaS companies with 15-100 employees in Germany or the UK actively hiring sales reps, using HubSpot, exclude enterprise corporations and recruiters`

---

## 2. Empirical Benchmarks (235 Classic Sessions)

### Prompt Length (Sweet Spot: 21-80 words)
| Length | Sessions | Full Hit Rate | Avg Fill | Lead/Raw Yield | Qual / Judged | Hard-Fail / Judged | Avg Rounds |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1-10 words | 79 | 41% | 64.6% | 14.5% | 46.7%* | 50.6% | 6.0 |
| 11-20 words | 67 | 36% | 64.2% | 16.2% | 29.9% | 60.8% | 6.6 |
| **21-40 words** | 26 | 38% | **68.8%** | **17.2%** | 33.1% | 59.5% | **5.5** |
| **41-80 words** | 25 | **52%** | **72.3%** | 15.4% | 32.8% | **48.4%** | 5.9 |
| 81+ words | 38 | **26%** | **57.3%** | 13.0% | **27.6%** | 47.1% | 7.3 |

*\*Short prompts show higher `Qual / Judged` only because fewer hard requirements are emitted to fail, reducing precision.*

**Rule:** Stay between **25 and 75 words**. Prompts above 80 words hit an over-specification cliff where full hit rate drops from 52% to 26%.

### Geography (Sweet Spot: 2-3 Countries)
| Geo Type | Sessions | Full Hit Rate | Avg Fill | Qual / Judged | Sec / Lead |
|---|---:|---:|---:|---:|---:|
| Open global (no geo) | 27 | 44% | **78.8%** | 35.2% | **111.8s** |
| **2-3 countries** | 32 | **53%** | **75.4%** | **38.8%** | 232.7s |
| Single country | 77 | 43% | 64.6% | 37.6% | 277.0s |
| 4+ countries | 85 | **27%** | 58.4% | 29.0% | 152.1s |
| City/state locked | 14 | **29%** | **49.5%** | **16.4%** | 2,456s |

**Rule:** Use **2-3 countries**. Avoid locking to a single city unless you explicitly accept low fill and duplicate walls.

### Framing & Constraints
- **Persona-first** (`Founders, CEOs, and Managing Directors of...`): **68.3% avg fill**, **32.8% qual/judged**.
- **Company-first** (`Identify growing companies...`): **25% full hit**, **39.8% avg fill**, hits max rounds (`8.0`). Avoid.
- **3+ explicit role variants**: **57% full hit**, **21.8% ret/raw**, **30.9% hard-fail** (lowest) because `person_role` compiles as `any_of`.
- **Hiring intent** (`hiring`, `recruiting`): lower fill (`60.5%` vs `68.5%`), **higher precision** (`34.5%` vs `30.2%` qual/judged, `16.0%` vs `14.3%` ret/raw).
- **Hyphenated headcount** (`10-50 employees`): **45% full hit**, **71.7% avg fill**, lower hard-fail (`50.6%` vs `54.7%`).
- **Exclusions** (`exclude ...`): **50% full hit**, **70.0% avg fill**, fewer rounds (`4.5` vs `6.4`).

### Top Requirement Hard-Fail Killers
Across all judged failures in historical sessions:
- `company_type` (`company_type-1` + `req_company_type`): **2,819 fails**
- `person_role` (`person_role-1`): **1,235 fails**

Every other requirement is minor by comparison. Keep the primary `company_type` phrase accurate and include 3+ synonymous `person_role` titles.

### Top Query Arms (`query_performance`)
Highest qualified leads per run came from identity-anchored person queries:
- `identity_core` (Tavily): **2.38 qual/run**
- `identity_intent_combined` (Tavily): **2.29 qual/run**
- `identity_search` (Tavily): **1.93 qual/run**
- `company_type` (Bright Data): **1.88 qual/run**

---

## 3. Classic Pipeline vs. Agent-Brain Harness

| Engine | Best Prompt Style | Typical Throughput |
|---|---|---|
| **Classic Pipeline Engine** | 25-75 words, persona-first, 2-3 countries, 1 buying trigger, hyphenated size | Fast on 15-50 lead targets |
| **Agent-Brain Harness** | Tolerates broad multi-country lists (`US, UK, Canada, Australia, ...`) and longer descriptions | Successfully hits `50/50`, `100/100`, `200/200`, but large runs take 1.5-10 hours |

---

## 4. Status of the 4 Parser Quirks (Updated 2026-12-24)

All 4 deterministic parser quirks discovered in the initial benchmark have now been patched in code (2026-12-24):

1. **Longest country name wins in multi-country lists (FIXED):**
   - `resolveGeo()` in `server/leadSearch/queryUnderstanding.ts` now collects all matched countries sorted by earliest position in the brief (additive `countries?: string[]`), anchors on the first-stated country, and guards `"British Columbia"` and ambiguous `"Georgia"`.
   - *Best practice:* Still keep to **2-3 countries** with your primary target country first so query budget stays focused.
2. **First segment before `or` becomes the `HARD company_type` (MITIGATED BY DESIGN):**
   - Still place your **complete primary noun phrase first** (e.g., `"ecommerce performance marketing agencies, Shopify Plus agencies"`) because `extractedCompanyTypes[0]` remains the primary phrase pinned by tests.
3. **Only hyphenated headcount matched `company_size` (FIXED):**
   - `sizeMatch` in `server/leadSearch/prospectContract.ts` now matches `"3 to 15 employees"`, en/em dashes, `"10-50"`, and `"20+ employees"` / `"staff"` / `"people"` without malformed alt text.
4. **Conversational filler `"Help us find..."` leaked `USA` (FIXED):**
   - `scanBriefGeoEntities()` in `server/leadSearch/prospectContract.ts` now enforces `PRONOUN_COLLISIONS` and `AMBIGUOUS_METRO_NAMES` guards matching `resolveGeo()`, and `ROLE_HINT`/`INDUSTRY_HINT`/`SENIORITY_HINT` accept plural forms.
   - *Best practice:* Still start directly with persona titles (`"Founders, Co-Founders, and Owners of..."`) for the cleanest `company_type` phrase.

---

## 5. Pre-Flight Checklist

- [ ] Starts directly with 3+ persona titles (no `"Help us"`, `"Can you"`, `"I need"`)
- [ ] Full primary company type placed FIRST (before any `or` or comma)
- [ ] Word count between **25 and 75 words**
- [ ] Headcount written with a hyphen (`5-25 employees`, `10-50 employees`)
- [ ] **2-3 countries** (no single-city lock unless you explicitly accept low fill)
- [ ] **1 concrete buying signal** (`hiring`, `using HubSpot`, `using Clay`)
- [ ] **1-2 short exclusions** (`exclude freelancers, SaaS employees`)
- [ ] Realistic target limit (15-30 for strict hiring/tooling prompts; 30-50 for broader 2-3 country runs)

---

## 6. Experimentation Playbook: More Ways to Test & Optimize

Use controlled A/B runs (same target limit, e.g., `20` leads, holding everything constant except one variable) to systematically discover what converts best for your specific ICP.

### Experiment A: Signal Trigger Isolation (Precision vs. Yield)
Run the exact same base persona + company + geo with 4 different triggers:
1. **Control (No signal):** `... in the US or UK` (tests `single_stream_identity` ceiling)
2. **Hiring signal:** `... in the US or UK actively hiring SDRs`
3. **Tooling signal:** `... in the US or UK using Clay or HubSpot`
4. **Pain/workflow signal:** `... in the US or UK struggling with manual outbound`
- **Compare:** `fill%`, `qual / judged`, `ret/raw`, `rounds`, and time per qualified lead.

### Experiment B: Two-Stage Split (Broad Discovery vs. Signal-First)
Instead of forcing one prompt to do everything:
- **Pass 1 (Volume):** Broad persona + 2-3 countries + headcount, NO hiring trigger (target `50`).
- **Pass 2 (Precision):** Narrow hiring + tooling trigger on the same ICP (target `20`).
- **Compare:** Total unique qualified leads per hour and reply/positive-outcome rate after manual review.

### Experiment C: Geo Partitioning vs. Combined Multi-Country
Test whether splitting 3 countries yields more unique leads and fewer duplicates than combining them:
- **Combined:** `... in the US, UK, or Canada` (1 session, target `30`)
- **Partitioned:** 3 separate sessions (`US`, `UK`, `Canada`, target `10` each)
- **Hypothesis:** Partitioned runs avoid the longest-country-name anchor bias and let each market get dedicated query budget.

### Experiment D: Company-Type Granularity Sweep
Since `company_type` causes ~70% of hard-fail rejections (`2,819` fails), test 3 specificity levels:
1. **Broad:** `marketing agencies`
2. **Mid (Recommended):** `B2B outbound lead generation agencies`
3. **Hyper-niche:** `cold email appointment setting agencies for B2B SaaS`
- **Watch for:** `company_type` fail counts in `stats_json.queryRuns[].requirementFailCounts` and CRM duplicate rate.

### Experiment E: Exclusion Tuning
Test how exclusions shift precision without starving volume:
- **None:** no exclude clause
- **Tight:** `exclude freelancers, solo consultants, recruiters, SaaS employees`
- **Negative persona:** `exclude directors, managers, and account executives` (keep strictly founder/owner)
- **Compare:** `hardFailedCandidates`, average `rounds`, and manual CRM review accept rate (`lead_outcomes`).

### Experiment F: Engine Head-to-Head (Classic Pipeline vs. Agent-Brain)
Run the exact same 35-word prompt on both engines with target `20`:
- Compare wall-clock duration, raw-to-qualified ratio, `email` / `linkedin` fill rate, and real reply quality.
- Use Classic Pipeline for fast, disciplined 15-50 lead sprints; reserve Agent-Brain for high-volume (50-200) multi-country sweeps.

### Experiment G: Clausal Intent Tail Phrasing (Soft vs. Hard Routing)
Apex CRM isolates clausal tails (`who post about...`, `focused on...`, `scaling with...`, `using...`) as soft `signal` requirements instead of hard `company_type` constraints.
- Test `"agencies using n8n and Supabase"` vs `"n8n automation agencies"` to see whether putting tooling in a soft tail improves recall without diluting fit quality.

### Experiment H: Verify the Patched Parser Fixes (Done 2026-12-24)
Items 1, 3, and 4 below are now patched and verified green via `npm run test:eval` (`13/13` pass):
1. Plural forms (`founders`, `owners`, `ceos`, `vps`, `directors`) added to `ROLE_HINT`/`INDUSTRY_HINT`/`SENIORITY_HINT` in `server/leadSearch/queryUnderstanding.ts`.
2. `"X to Y"`, en/em dash, and `"X+"` employees/staff/people supported in `sizeMatch` (`server/leadSearch/prospectContract.ts`).
3. `PRONOUN_COLLISIONS` and `AMBIGUOUS_METRO_NAMES` guards added to `scanBriefGeoEntities()` (`server/leadSearch/prospectContract.ts`).
4. Earliest-position multi-country anchoring (`countries?: string[]`) added to `resolveGeo()` (`server/leadSearch/queryUnderstanding.ts`).

---

## 7. Quick SQLite Telemetry Check After Any Experiment

Run this read-only snippet from the repo root to compare your latest 10 sessions side by side:

```powershell
@'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('.apex-data/apex-crm.sqlite', { readOnly: true });
const rows = db.prepare(`
  SELECT id, status, requested_limit, started_at, completed_at, prompt, stats_json
  FROM mining_sessions
  ORDER BY started_at DESC
  LIMIT 10
`).all();
for (const r of rows) {
  let s = {};
  try { s = r.stats_json ? JSON.parse(r.stats_json) : {}; } catch {}
  const dur = (r.started_at && r.completed_at)
    ? Math.round((new Date(r.completed_at) - new Date(r.started_at)) / 1000)
    : null;
  const ret = s.returned ?? 0;
  const raw = s.rawCandidates ?? 0;
  const fill = r.requested_limit ? Math.round((ret / r.requested_limit) * 100) : 0;
  const yld = raw ? ((ret / raw) * 100).toFixed(1) : '0.0';
  console.log(`${(r.started_at||'').slice(0,10)} | ${String(ret).padStart(3)}/${String(r.requested_limit).padStart(3)} (${String(fill).padStart(3)}%) | raw=${String(raw).padStart(4)} (${yld}%) | ${String(dur ?? '-').padStart(5)}s | ${r.prompt.slice(0, 75)}`);
}
db.close();
'@ | node -
```

Track these 4 KPIs per experiment in a simple table:
1. **Fill %** (`returned / requested_limit`)
2. **Yield %** (`returned / rawCandidates`)
3. **Qualification Rate** (`qualifiedFinalists / judgedCandidates`)
4. **Sec / Qualified Lead** (wall clock / returned)
