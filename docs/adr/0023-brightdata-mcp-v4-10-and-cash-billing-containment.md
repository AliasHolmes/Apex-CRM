# 23. Bright Data MCP v4.10.0 Upgrade and Cash-Billing Containment

Date: 2026-12-01

## Status

Accepted (supersedes ADR-0020 Sections 7-9; amends ADR-0020 Sections 1, 8, and 10)

## Scope

This ADR records the upgrade of `@brightdata/mcp` from `4.6.0` to `4.10.0` and the
cost-containment redesign that came with it:

- Tool rename and schema alignment (`scrape_as_markdown` -> `web_fetch`, removal of
  `perplexity_ai_insights`, addition of `business_search`, removal of `final_url`)
- Free 40,000-character cut-page continuation (`next: { snapshot_id, start }`) for
  `web_fetch` and `scrape_batch` in [`server/services/brightdata.ts`](../../server/services/brightdata.ts)
- Credit-covered tool allowlist (`BRIGHTDATA_PRO_SUPPORTED_TOOLS`, `brightDataToolAllowlist`)
  and local `TOOLS` enforcement
- Opt-in gate for the cash-billed Marketplace Dataset API
  (`BRIGHTDATA_DATASET_ENABLED`, `isBrightDataDatasetEnabled`)
- Removal of the agent-facing `brightdata_browser` tool and the `dataset_query`
  action from [`server/leadSearch/agentToolRegistry.ts`](../../server/leadSearch/agentToolRegistry.ts)
- Schema audit of every Apex call site against 4.10.0 `listTools()`: `yandex` engine
  removal, Google `hour`/`month` pass-through, 5-query batch chunking, and the
  `brightdata_scrapers` `method`/`limit` schema fix
- Regression coverage in [`test/brightdataCostGuard.test.ts`](../../test/brightdataCostGuard.test.ts),
  [`test/brightDataUpgrade.test.ts`](../../test/brightDataUpgrade.test.ts), and
  [`test/brightdataProTransport.test.ts`](../../test/brightdataProTransport.test.ts)

---

## Context

### 1. The account bills in two different currencies

The production Bright Data account is pay-as-you-go with a monthly allowance of
5,000 credits and **no payment method on file**. Two independent billing paths exist:

| Lane | Tools | Billing |
| --- | --- | --- |
| SERP API | `search_engine`, `search_engine_batch` | Credits |
| Web Unlocker / Web Fetch | `web_fetch`, `scrape_batch` | Credits |
| Web Scraper API | `run_scraper`, `get_scraper_progress`, `get_scraper_results`, `search_scrapers`, `get_scraper_details` | Credits |
| Local statistics | `session_stats` | Free |
| Marketplace Dataset API | `search_dataset`, `list_dataset_fields` | **Real dollars** |
| Business Search | `business_search` | **Real dollars** |
| Scraping Browser | `scraping_browser_*` | Credits (5 credits/MB) |

November 2026 usage was $4.67 total: $3.17 consumed from the credit pool and
**$1.50 billed as cash**. Every cash cent came from the Marketplace Dataset API.
Because there is no payment method, Bright Data stops serving at credit
exhaustion, so the dataset lane was the only path that could produce a real
invoice.

### 2. The dataset lane was load-bearing but marginal

Instrumentation over 6,869 raw candidates, 2,551 leads, and 44 mining runs:

- 189 raw candidates (2.8%) and 118 leads (4.6%) carried dataset provenance
- Only 16 of 44 runs recorded a dataset hit
- Dataset-sourced leads averaged a final score of 69.2 versus 81.4 for the rest

The lane was therefore an expensive tail, not a core retrieval path. It could be
turned off by default without losing meaningful yield.

### 3. `BRIGHTDATA_PLAN="pro"` had become a proxy for "spend money"

`PRO_MODE` is no longer read anywhere in 4.10.0. Apex still deletes it defensively.
The Pro flag exists to unlock `run_scraper` LinkedIn enrichment, which is
credit-covered. Using the same flag to gate dataset access coupled a free
capability to a cash-billed one.

### 4. `4.10.0` renamed and reshaped the tool surface

- `scrape_as_markdown` was renamed to `web_fetch`. The server still resolves the old
  name through `resolve_tool`, but the advertised name is `web_fetch`.
- `perplexity_ai_insights` was removed; `chatgpt_ai_insights` and
  `ask_brightdata_assistant` remain. Apex never wrapped the insights tools.
- `business_search` was added in 4.9.0 and bills cash.
- `final_url` was removed from fetch results.
- `web_fetch` and `scrape_batch` now cut output at 40,000 characters. `scrape_batch`
  splits that budget across its items with `fair_shares`. Each cut item returns
  `next: { snapshot_id, start }`, and reading the remainder costs nothing.
- The unrestricted server exposes 30 tools. `TOOLS` and `GROUPS` are **allowlists
  when non-empty** and expose everything when empty.

### 5. Hosted transport needs literal commas in the selector

Probing `https://mcp.brightdata.com/mcp` with the production token showed that the
hosted endpoint splits `tools` on literal commas: `tools=search_engine,scrape_batch`
returns both tools. A selector built with `URLSearchParams` encodes the comma as
`%2C`, which the endpoint does not split, so that form collapses to its first entry.
The hosted `groups` default still exposes all 30 tools, so the selector must always
be sent explicitly.

---

## Decision

### 1. Pin the credit-covered allowlist

`BRIGHTDATA_PRO_SUPPORTED_TOOLS` is now exactly ten tools:

```
search_engine, search_engine_batch, web_fetch, scrape_batch,
search_scrapers, get_scraper_details, run_scraper,
get_scraper_progress, get_scraper_results, session_stats
```

`brightDataToolAllowlist()` returns that list, plus `search_dataset` and
`list_dataset_fields` only when `BRIGHTDATA_DATASET_ENABLED` is the literal string
`"true"` (case-insensitive, trimmed). The local stdio transport always passes a
non-empty `TOOLS` value, defaulting to the allowlist, so an unconfigured deployment
cannot reach a cash-billed tool. `resolveBrightDataTools()` applies operator
`BRIGHTDATA_TOOLS`/`TOOLS` overrides by intersection with that allowlist: an
override can narrow the surface but can never add an unknown or cash-billed name,
and a value that resolves to nothing falls back to the full allowlist.

### 2. Gate the dataset lane at the single choke point

`brightDataSearchDataset` returns `null` before it opens a client, reads config, or
touches the network when the flag is off. That function is the only path to the
Marketplace Dataset API from the retrieval lane, the enrichment dossiers, and the
agent tool, so one guard covers all three. The retrieval lane
(`hasDatasetCapability`, `executeBrightDataDatasetLane`) and the enrichment dossier
paths (`lookupPersonDatasetDossier`, Tier 2, parked candidates) also short-circuit
earlier to avoid wasted work, but those checks are advisory; the service guard is
authoritative.

### 3. Keep `BRIGHTDATA_PLAN="pro"` and decouple it from billing

Pro remains the production setting because it enables `run_scraper` LinkedIn
enrichment. It no longer implies dataset access. `"free"` is still rejected for this
deployment because it disables that enrichment.

### 4. Intersect discovery with the allowlist

`getBrightDataCapabilities()` filters `runtimeDiscoveredTools` through the allowlist
before reporting `supportedTools`, and reports the difference as `unavailableTools`
only when discovery actually returned something. A tool removed from the allowlist
can therefore never reappear in the agent-facing capability surface, even if a
future MCP release re-adds it.

### 5. Follow cut-page cursors instead of paying twice

`scrapeAsMarkdown` calls `web_fetch` and, while a `next.snapshot_id` is present and
the accumulated content is below `BRIGHTDATA_WEB_FETCH_MAX_CHARS` (default 200,000,
clamped 40,000-200,000), re-reads the saved snapshot with `snapshot_id` and `start`.
It stops after 5 parts. `scrapeBatchAsMarkdown` does the same per item, because
`scrape_batch` shares one 40,000-character budget across the batch and marks each
cut item individually. Continuations never trigger a new provider fetch.

### 6. Remove agent-facing surface that cannot be made safe

- `brightdata_browser` was removed from `APEX_HARNESS_TOOLS` and from the harness
  instructions in [`scripts/apex-mcp.ts`](../../scripts/apex-mcp.ts). It was unused,
  and browser sessions bill 5 credits per MB. The service wrappers stay exported
  because [`test/brightDataUpgrade.test.ts`](../../test/brightDataUpgrade.test.ts)
  exercises them and they are still credit-covered if a future feature needs them.
- The `dataset_query` action was removed from the `brightdata_scrapers` agent tool
  entirely rather than gated, because it only ever called the cash-billed lane.

### 7. Send the allowlist on both transports

`connectHostedClient` sends the effective allowlist as `tools=...`, built as a raw
query string so the commas stay literal; `URLSearchParams` would encode them as
`%2C` and collapse the session to a single tool. Local and hosted sessions now expose
the same ten credit-covered tools. The in-code `isBrightDataDatasetEnabled` guard
remains as a transport-independent backstop, and `.env.example` documents both.

### 8. Align the remaining agent tool contracts with 4.10.0

A schema-by-schema audit of `listTools()` against every Apex call site found three
more mismatches, all fixed:

- **Engine enum**: 4.10.0 declares `engine: z.enum(["bing", "google"])`, but
  `brightdata_search` advertised and forwarded `"yandex"`, which would fail Zod
  validation at runtime. `yandex` is removed from the tool enum and from
  `BrightDataSearchOptions`; an unknown `BRIGHTDATA_DEFAULT_SEARCH_ENGINE` value now
  falls back to Google instead of being sent.
- **Time range**: the `time_range` enum is now `hour|day|week|month|year|any`, and
  only Bing rejects `hour`/`month` through `superRefine`. Apex still clamps those two
  values for Bing but now passes them through for Google, which supports them.
- **Batch size**: `search_engine_batch` accepts at most 5 queries per call, while
  `brightdata_search` advertises up to 10. The handler now dispatches two sequential
  5-query batches instead of silently dropping queries 6-10 inside
  `brightDataSearchBatch`.
- **Scraper tool schema**: `brightdata_scrapers` read `args.method` and `args.limit`
  without declaring them, so a caller could not select a non-default collection
  method even though `get_scraper_details` and `run_scraper` both require one. Both
  properties are now declared, and the description points at the
  `collection_methods` returned by `search`.

Verified as already aligned: `run_scraper` (`dataset_id`, `method: "collect_by_url"`,
`input: [{url}]`, `limit_per_input`), `get_scraper_details` (`dataset_id`, `method`),
`scrape_batch` (`urls` max 5, `format`), `web_fetch` (`url`, `format`, `snapshot_id`,
`start`), and `search_dataset` (`dataset_id`, `filter: {name, operator, value}`,
`size`, `sort`, `search_after`). A live catalog lookup confirmed `collect_by_url` is
the published method for `gd_l1viktl72bvl7bjuj0` and `gd_l1vikfnt1wgvvqz95w`.

---

## Consequences

- **No real-dollar spend**: with `BRIGHTDATA_DATASET_ENABLED` unset or `"false"`, the
  only reachable Bright Data lanes draw on the monthly credit pool. The account has
  no payment method, so credit exhaustion halts service rather than creating debt.
- **Small quality cost**: roughly 4.6% of leads previously carried dataset
  provenance. Operators who want it back set one variable and accept cash billing.
- **Restored page depth**: the 40,000-character cut introduced in 4.8+ is transparent
  to callers; `scrapeAsMarkdown` and `scrapeBatchAsMarkdown` return the same depth
  they did before the rename, at no extra credit.
- **Smaller capability surface**: 10 advertised tools instead of 30, with no
  browser, insights, dataset, or business-search tools reachable from the agent.
- **Verification**: `tsc --noEmit` reports 0 errors. The local 4.10.0 server started
  with the allowlist advertises exactly the 10 tools; the alias `scrape_as_markdown`
  resolves to `web_fetch`; an empty `TOOLS` value exposes all 30; and a live hosted
  discovery with the same literal-comma selector also returns exactly the 10 tools.
  New regression
  tests assert that a disabled dataset lane performs zero `connect` and zero
  `callTool` calls, that opt-in restores the lane, and that cut-page cursors are
  followed for both `web_fetch` and `scrape_batch`; `brightDataUpgrade`,
  `brightdataProTransport`, and `brightdataCostGuard` pass 69/69, and the dataset
  lane suites (`throughputUpgrade`, `withheldCandidates`) pass after opting their
  dataset-specific cases into the new flag.
- **Known limit**: `business_search` is cash-billed but is not exposed by Apex and is
  not part of the allowlist, so it is unreachable by construction. If a future
  release ever makes a cash-billed tool mandatory for a credit-covered path, the
  allowlist must be revisited rather than widened silently.
