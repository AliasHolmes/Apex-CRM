import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import dotenv from "dotenv";
import {
  clampSearchLogRetentionLimit,
  setLlmStageLogger,
  type LlmStageLogEntry,
} from "./leadSearch/telemetry.js";
import { COMMON_PUBLIC_DOMAINS } from "./leadSearch/domainBlocklists.js";
import {
  REVIEW_STATUS_SET as REVIEW_STATUSES,
  NEXT_ACTION_SET as NEXT_ACTIONS,
} from "../src/types.js";
import {
  canonicalLinkedInIdentity,
  normalizeDedupeValue,
  normalizeCompanyName,
  getLeadLinkedInUrl,
  isSamePersonSlugVariant,
} from "../src/utils/leadDedupe.js";

// Captured BEFORE dotenv.config() so an explicitly-provided path (shell, CI, or a test
// spawning a child process) can be distinguished from one that merely came from `.env`.
// The distinction matters below: test isolation must not override an explicit choice.
const explicitDbPath = process.env.APEX_DB_PATH;

if (!process.env.NODE_TEST_CONTEXT) {
  dotenv.config();
}

const DEFAULT_DATA_DIR = path.join(process.cwd(), ".apex-data");
export const LATEST_SCHEMA_VERSION = 32;

/**
 * Test isolation. `node --test` (and `tsx --test`) sets NODE_TEST_CONTEXT in each test
 * process, and test files run in parallel - so without this every test file would open the
 * SAME real `.apex-data/apex-crm.sqlite`. That mutates live data and intermittently fails
 * with "database is locked" under concurrent writes. Under the test runner we give each
 * process its own throwaway database instead. Set APEX_DB_PATH to override explicitly.
 */
const isTestRunnerProcess = Boolean(process.env.NODE_TEST_CONTEXT);
const TEST_DB_DIR = path.join(os.tmpdir(), "apex-crm-tests");
// Escape hatch for deliberately running the suite against a real database.
const useRealDbUnderTest =
  process.env.APEX_TEST_USE_REAL_DB === "1" ||
  process.env.APEX_TEST_USE_REAL_DB === "true";

// Order matters:
//  1. An explicit APEX_DB_PATH in the real environment always wins (lets a test point a
//     child process at a fixture database even though NODE_TEST_CONTEXT is inherited).
//  2. Otherwise, under the test runner use a per-process throwaway database - note this must
//     beat the `.env` value, which points at the real database.
//  3. Otherwise fall back to APEX_DB_PATH from `.env`, then the default data dir.
export const LEADS_DB_PATH =
  explicitDbPath
    ? path.resolve(explicitDbPath)
    : isTestRunnerProcess && !useRealDbUnderTest
      ? path.join(TEST_DB_DIR, `test-${process.pid}.sqlite`)
      : process.env.APEX_DB_PATH
        ? path.resolve(process.env.APEX_DB_PATH)
        : path.join(DEFAULT_DATA_DIR, "apex-crm.sqlite");

// Each test process removes its own throwaway database on exit so the temp directory does
// not grow unbounded across runs. Only touches the file this process created.
if (LEADS_DB_PATH.startsWith(TEST_DB_DIR)) {
  const removeQuietly = (file: string) => {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Best effort: the OS temp cleaner will reclaim anything we miss.
    }
  };
  process.once("exit", () => {
    // Close first: on Windows an open SQLite file cannot be deleted, so without this the
    // main database file would survive every run.
    try {
      leadsDb?.close();
    } catch {
      // Ignore: we are already shutting down.
    }
    removeQuietly(LEADS_DB_PATH);
    removeQuietly(`${LEADS_DB_PATH}-wal`);
    removeQuietly(`${LEADS_DB_PATH}-shm`);
  });
}

let leadsDb: DatabaseSync | null = null;
const statementCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

function getCachedStatement(db: DatabaseSync, sql: string): StatementSync {
  let cache = statementCache.get(db);
  if (!cache) {
    cache = new Map();
    statementCache.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

let pruneEnrichmentCounter = 0;

const isUsableEmail = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
};

function normalizeStoredLead(lead: Record<string, any>) {
  if (!lead) return lead;

  const profile =
    lead.profile && typeof lead.profile === "object" ? lead.profile : undefined;
  const contactDetails =
    profile?.contactDetails && typeof profile.contactDetails === "object"
      ? profile.contactDetails
      : undefined;
  const hasLegacyEmail = Boolean(
    lead.emailDiscovery || profile?.emailDiscovery,
  );
  const hasLegacyContactStatus = Boolean(
    contactDetails &&
    ("emailStatus" in contactDetails ||
      "emailConfidence" in contactDetails ||
      "emailSources" in contactDetails ||
      "fallbackChannels" in contactDetails),
  );

  // Fast path: if already normalized without legacy emailDiscovery / status fields
  if (
    !hasLegacyEmail &&
    !hasLegacyContactStatus &&
    REVIEW_STATUSES.has(lead.reviewStatus) &&
    NEXT_ACTIONS.has(lead.nextAction)
  ) {
    return lead;
  }

  const cleanProfile = profile ? { ...profile } : {};
  const cleanContactDetails = contactDetails ? { ...contactDetails } : {};
  const legacyEmail =
    lead.emailDiscovery?.bestEmail || cleanProfile.emailDiscovery?.bestEmail;
  if (!isUsableEmail(cleanContactDetails.email) && isUsableEmail(legacyEmail)) {
    cleanContactDetails.email = legacyEmail.trim().toLowerCase();
  } else if (isUsableEmail(cleanContactDetails.email)) {
    cleanContactDetails.email = cleanContactDetails.email.trim().toLowerCase();
  }

  delete cleanContactDetails.emailStatus;
  delete cleanContactDetails.emailConfidence;
  delete cleanContactDetails.emailSources;
  delete cleanContactDetails.fallbackChannels;
  delete cleanProfile.emailDiscovery;

  const normalized: Record<string, any> = {
    ...lead,
    profile: { ...cleanProfile, contactDetails: cleanContactDetails },
    reviewStatus: REVIEW_STATUSES.has(lead.reviewStatus)
      ? lead.reviewStatus
      : "UNREVIEWED",
    nextAction: NEXT_ACTIONS.has(lead.nextAction) ? lead.nextAction : "NONE",
  };
  delete normalized.emailDiscovery;
  return normalized;
}

export function extractPromotedLeadColumns(storedLead: Record<string, any>) {
  const profile =
    storedLead.profile && typeof storedLead.profile === "object"
      ? storedLead.profile
      : {};
  const contactDetails =
    profile.contactDetails && typeof profile.contactDetails === "object"
      ? profile.contactDetails
      : {};
  const fullName =
    typeof profile.fullName === "string" && profile.fullName.trim()
      ? profile.fullName.trim()
      : typeof storedLead.fullName === "string" && storedLead.fullName.trim()
        ? storedLead.fullName.trim()
        : null;
  const company =
    typeof profile.currentCompany === "string" && profile.currentCompany.trim()
      ? profile.currentCompany.trim()
      : typeof profile.company === "string" && profile.company.trim()
        ? profile.company.trim()
        : typeof profile.companyName === "string" && profile.companyName.trim()
          ? profile.companyName.trim()
          : typeof storedLead.company === "string" && storedLead.company.trim()
            ? storedLead.company.trim()
            : typeof storedLead.currentCompany === "string" &&
                storedLead.currentCompany.trim()
              ? storedLead.currentCompany.trim()
              : typeof storedLead.companyName === "string" &&
                  storedLead.companyName.trim()
                ? storedLead.companyName.trim()
                : null;
  const title =
    typeof profile.currentTitle === "string" && profile.currentTitle.trim()
      ? profile.currentTitle.trim()
      : typeof profile.title === "string" && profile.title.trim()
        ? profile.title.trim()
        : typeof profile.headline === "string" && profile.headline.trim()
          ? profile.headline.trim()
          : typeof profile.jobTitle === "string" && profile.jobTitle.trim()
            ? profile.jobTitle.trim()
            : typeof storedLead.title === "string" && storedLead.title.trim()
              ? storedLead.title.trim()
              : typeof storedLead.currentTitle === "string" &&
                  storedLead.currentTitle.trim()
                ? storedLead.currentTitle.trim()
                : typeof storedLead.headline === "string" &&
                    storedLead.headline.trim()
                  ? storedLead.headline.trim()
                  : null;
  const stage =
    typeof storedLead.stage === "string" && storedLead.stage.trim()
      ? storedLead.stage.trim()
      : "SCRAPED";
  const reviewStatus =
    typeof storedLead.reviewStatus === "string" &&
    storedLead.reviewStatus.trim()
      ? storedLead.reviewStatus.trim()
      : "UNREVIEWED";
  const nextAction =
    typeof storedLead.nextAction === "string" && storedLead.nextAction.trim()
      ? storedLead.nextAction.trim()
      : "NONE";
  const rawScore =
    storedLead.qualificationScore ??
    storedLead.predictiveScore ??
    storedLead.compositeScore ??
    storedLead.score;
  const score =
    typeof rawScore === "number" && Number.isFinite(rawScore) ? rawScore : null;
  const email =
    typeof contactDetails.email === "string" && contactDetails.email.trim()
      ? contactDetails.email.trim().toLowerCase()
      : typeof storedLead.email === "string" && storedLead.email.trim()
        ? storedLead.email.trim().toLowerCase()
        : null;

  return {
    fullName,
    company,
    title,
    stage,
    reviewStatus,
    nextAction,
    score,
    email,
  };
}

const SAFE_SQL_IDENTIFIER = /^[a-zA-Z0-9_]+$/;

function getTableColumns(db: DatabaseSync, tableName: string) {
  if (!SAFE_SQL_IDENTIFIER.test(tableName)) {
    throw new Error(`Invalid table name for schema inspection: ${tableName}`);
  }
  return new Set(
    (
      db.prepare(`PRAGMA table_info(${tableName})`).all() as { name: string }[]
    ).map((column) => column.name),
  );
}

function tableExists(db: DatabaseSync, tableName: string) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(tableName);
  return Boolean(row);
}

function addColumnIfMissing(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
  definition: string,
) {
  if (!SAFE_SQL_IDENTIFIER.test(tableName)) {
    throw new Error(`Invalid table name for column addition: ${tableName}`);
  }
  if (!SAFE_SQL_IDENTIFIER.test(columnName)) {
    throw new Error(`Invalid column name for column addition: ${columnName}`);
  }
  if (
    tableExists(db, tableName) &&
    !getTableColumns(db, tableName).has(columnName)
  ) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${definition}`);
  }
}

function backupDatabaseBeforeMigration(previousVersion: number) {
  if (previousVersion >= LATEST_SCHEMA_VERSION || !fs.existsSync(LEADS_DB_PATH))
    return;

  const stats = fs.statSync(LEADS_DB_PATH);
  if (stats.size === 0) return;

  const backupDir = path.join(path.dirname(LEADS_DB_PATH), "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(
    backupDir,
    `apex-crm.pre-migration-v${previousVersion}.${timestamp}.sqlite`,
  );

  // Use VACUUM INTO instead of fs.copyFileSync. When SQLite is in WAL mode,
  // a raw file copy may miss pages that are in the .wal sidecar but not yet
  // checkpointed into the main file, producing a corrupt backup. VACUUM INTO
  // always produces a complete, self-contained snapshot regardless of WAL state.
  try {
    const srcDb = new DatabaseSync(LEADS_DB_PATH, { open: true });
    srcDb.exec("PRAGMA busy_timeout = 10000;");
    srcDb.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    srcDb.close();
    console.log(
      `WAL-safe database backup created before migration: ${backupPath}`,
    );
  } catch (vacuumError) {
    // Fallback to raw copy if VACUUM INTO is unavailable (very old Node.js versions).
    console.warn(
      "VACUUM INTO failed, falling back to file copy for backup:",
      vacuumError,
    );
    fs.copyFileSync(LEADS_DB_PATH, backupPath);
    const walFile = LEADS_DB_PATH + "-wal";
    const shmFile = LEADS_DB_PATH + "-shm";
    if (fs.existsSync(walFile)) fs.copyFileSync(walFile, backupPath + "-wal");
    if (fs.existsSync(shmFile)) fs.copyFileSync(shmFile, backupPath + "-shm");
    console.log(
      `(Fallback) Database backup created before migration: ${backupPath}`,
    );
  }
}

export function pruneOldBackups(backupDir: string, maxToKeep = 3) {
  try {
    if (!fs.existsSync(backupDir)) return;
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("apex-crm.pre-migration-") && f.endsWith(".sqlite"))
      .map((f) => ({
        name: f,
        fullPath: path.join(backupDir, f),
        mtime: fs.statSync(path.join(backupDir, f)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime);
    const toDelete = files.slice(maxToKeep);
    for (const file of toDelete) {
      try {
        fs.unlinkSync(file.fullPath);
        if (fs.existsSync(file.fullPath + "-wal")) fs.unlinkSync(file.fullPath + "-wal");
        if (fs.existsSync(file.fullPath + "-shm")) fs.unlinkSync(file.fullPath + "-shm");
        console.log(`Pruned old database backup: ${file.name}`);
      } catch {}
    }
  } catch {}
}

/**
 * Run a row-by-row backfill in bounded sub-transactions so a large leads table
 * cannot hold the write lock (and block WAL readers) for one long pass.
 * Runs inside the outer migration transaction via SAVEPOINT semantics.
 */
function batchedBackfill(
  db: DatabaseSync,
  rows: { id: string }[],
  applyRow: (row: any) => void,
  batchSize = 500,
) {
  for (let i = 0; i < rows.length; i += batchSize) {
    db.exec("SAVEPOINT backfill_batch");
    try {
      for (const row of rows.slice(i, i + batchSize)) {
        applyRow(row);
      }
      db.exec("RELEASE backfill_batch");
    } catch (error) {
      try {
        db.exec("ROLLBACK TO backfill_batch");
      } catch {
        /* ignore */
      }
      throw error;
    }
  }
}

function runMigrations(db: DatabaseSync) {
  const currentVersion = Number(
    (db.prepare("PRAGMA user_version").get() as { user_version?: number })
      .user_version || 0,
  );
  if (currentVersion >= LATEST_SCHEMA_VERSION) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    if (currentVersion < 1) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS leads (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          created_at TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mcp_profile_cache (
          username TEXT PRIMARY KEY,
          enriched_data TEXT NOT NULL,
          timestamp TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS enrichment_cache (
          id TEXT PRIMARY KEY,
          normalized_url TEXT,
          linkedin_username TEXT,
          person_name TEXT,
          company_name TEXT,
          public_email TEXT,
          evidence_block TEXT NOT NULL,
          scrape_quality TEXT NOT NULL,
          source_provider TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_enrichment_cache_url ON enrichment_cache(normalized_url);
        CREATE INDEX IF NOT EXISTS idx_enrichment_cache_username ON enrichment_cache(linkedin_username);
        CREATE INDEX IF NOT EXISTS idx_enrichment_cache_person_company ON enrichment_cache(person_name, company_name);
        CREATE INDEX IF NOT EXISTS idx_enrichment_cache_expires ON enrichment_cache(expires_at);

        CREATE TABLE IF NOT EXISTS llm_completion_cache (
          prompt_hash TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          response TEXT NOT NULL,
          usage_json TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_llm_cache_expires ON llm_completion_cache(expires_at);

        CREATE TABLE IF NOT EXISTS search_logs (
          id TEXT PRIMARY KEY,
          timestamp TEXT NOT NULL,
          prompt TEXT NOT NULL,
          generated_queries TEXT NOT NULL,
          status TEXT NOT NULL,
          error_message TEXT,
          raw_results_count INTEGER,
          leads_found INTEGER,
          detailed_logs TEXT,
          debug_logs TEXT,
          trace_events TEXT,
          provider_summary TEXT,
          cost_summary TEXT,
          phase_timeline TEXT,
          schema_version INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_search_logs_timestamp ON search_logs(timestamp DESC);
      `);
    }

    if (currentVersion < 2) {
      addColumnIfMissing(
        db,
        "search_logs",
        "detailed_logs",
        "detailed_logs TEXT",
      );
      addColumnIfMissing(db, "search_logs", "debug_logs", "debug_logs TEXT");
      addColumnIfMissing(
        db,
        "search_logs",
        "trace_events",
        "trace_events TEXT",
      );
      addColumnIfMissing(
        db,
        "search_logs",
        "provider_summary",
        "provider_summary TEXT",
      );
      addColumnIfMissing(
        db,
        "search_logs",
        "cost_summary",
        "cost_summary TEXT",
      );
      addColumnIfMissing(
        db,
        "search_logs",
        "phase_timeline",
        "phase_timeline TEXT",
      );
      addColumnIfMissing(
        db,
        "search_logs",
        "schema_version",
        "schema_version INTEGER",
      );
      db.exec(`
        INSERT OR IGNORE INTO enrichment_cache (
          id, normalized_url, linkedin_username, person_name, company_name,
          evidence_block, scrape_quality, source_provider, created_at, expires_at
        )
        SELECT
          'legacy-mcp-' || username, NULL, lower(username), NULL, NULL,
          enriched_data, 'partial', 'brightdata', timestamp, datetime(timestamp, '+7 days')
        FROM mcp_profile_cache
        WHERE username IS NOT NULL AND enriched_data IS NOT NULL;
      `);
    }

    if (currentVersion < 3) {
      addColumnIfMissing(
        db,
        "leads",
        "revision",
        "revision INTEGER NOT NULL DEFAULT 1",
      );
      db.exec(`
        CREATE TABLE IF NOT EXISTS mining_sessions (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          prompt TEXT NOT NULL,
          requested_limit INTEGER NOT NULL,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          cancellation_requested_at TEXT,
          error_message TEXT,
          stats_json TEXT,
          trace_summary_json TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_mining_sessions_updated_at ON mining_sessions(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_mining_sessions_status ON mining_sessions(status);

        UPDATE mining_sessions
        SET status = 'interrupted',
            error_message = COALESCE(error_message, 'The local process stopped before this mining session completed.'),
            completed_at = COALESCE(completed_at, updated_at),
            updated_at = datetime('now')
        WHERE status IN ('running', 'cancellation_requested');
      `);
    }

    if (currentVersion < 4) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lead_activities (
          id         TEXT    PRIMARY KEY,
          lead_id    TEXT    NOT NULL,
          type       TEXT    NOT NULL,
          from_value TEXT,
          to_value   TEXT    NOT NULL,
          actor      TEXT    NOT NULL DEFAULT 'user',
          created_at TEXT    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_lead_activities_lead_id
          ON lead_activities(lead_id);
        CREATE INDEX IF NOT EXISTS idx_lead_activities_created_at
          ON lead_activities(created_at DESC);

        CREATE TABLE IF NOT EXISTS outreach_drafts (
          id            TEXT    PRIMARY KEY,
          lead_id       TEXT    NOT NULL,
          lead_name     TEXT    NOT NULL,
          company_name  TEXT,
          tone          TEXT    NOT NULL,
          medium        TEXT    NOT NULL,
          sequence_step TEXT    NOT NULL,
          word_count    INTEGER NOT NULL DEFAULT 0,
          body          TEXT    NOT NULL,
          created_at    TEXT    NOT NULL,
          updated_at    TEXT    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_outreach_drafts_lead_id
          ON outreach_drafts(lead_id);
        CREATE INDEX IF NOT EXISTS idx_outreach_drafts_created_at
          ON outreach_drafts(created_at DESC);
      `);
    }

    if (currentVersion < 5) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS saved_searches (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          query TEXT NOT NULL,
          spec_json TEXT NOT NULL,
          mode TEXT NOT NULL,
          max_per_company INTEGER NOT NULL DEFAULT 2,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_run_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_saved_searches_updated_at
          ON saved_searches(updated_at DESC);

        CREATE TABLE IF NOT EXISTS query_performance (
          scope_key TEXT PRIMARY KEY,
          family TEXT NOT NULL,
          lane TEXT NOT NULL,
          provider TEXT NOT NULL,
          runs INTEGER NOT NULL DEFAULT 0,
          raw_candidates INTEGER NOT NULL DEFAULT 0,
          unique_candidates INTEGER NOT NULL DEFAULT 0,
          extracted_candidates INTEGER NOT NULL DEFAULT 0,
          accepted_candidates INTEGER NOT NULL DEFAULT 0,
          duplicate_candidates INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_query_performance_updated_at
          ON query_performance(updated_at DESC);

        CREATE TABLE IF NOT EXISTS provider_usage (
          provider TEXT NOT NULL,
          period TEXT NOT NULL,
          units INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(provider, period)
        );
      `);
    }

    if (currentVersion < 6) {
      addColumnIfMissing(
        db,
        "enrichment_cache",
        "public_email",
        "public_email TEXT",
      );
      const rows = db.prepare("SELECT id, payload FROM leads").all() as {
        id: string;
        payload: string;
      }[];
      const updatePayload = db.prepare(
        "UPDATE leads SET payload = ? WHERE id = ?",
      );
      batchedBackfill(db, rows, (row) => {
        try {
          updatePayload.run(
            JSON.stringify(normalizeStoredLead(JSON.parse(row.payload))),
            row.id,
          );
        } catch (error) {
          console.warn(`Skipping legacy lead cleanup for ${row.id}:`, error);
        }
      });
      db.exec("DROP TABLE IF EXISTS email_discovery_cache");
    }

    if (currentVersion < 7) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS llm_stage_logs (
          id TEXT PRIMARY KEY,
          search_log_id TEXT,
          stage TEXT NOT NULL,
          round INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          latency_ms INTEGER NOT NULL DEFAULT 0,
          queue_wait_ms INTEGER NOT NULL DEFAULT 0,
          model_name TEXT,
          provider TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_llm_stage_logs_search
          ON llm_stage_logs(search_log_id);
        CREATE INDEX IF NOT EXISTS idx_llm_stage_logs_stage
          ON llm_stage_logs(stage);
      `);
    }

    if (currentVersion < 8) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS prospect_contract_cache (
          cache_key TEXT PRIMARY KEY,
          raw_brief TEXT NOT NULL,
          policy_version TEXT NOT NULL,
          contract_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_prospect_contract_cache_expires
          ON prospect_contract_cache(expires_at);
      `);
    }

    if (currentVersion < 9) {
      addColumnIfMissing(
        db,
        "query_performance",
        "outcome_runs",
        "outcome_runs INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "query_performance",
        "qualified_candidates",
        "qualified_candidates INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "query_performance",
        "rescued_candidates",
        "rescued_candidates INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "query_performance",
        "returned_candidates",
        "returned_candidates INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "query_performance",
        "search_latency_ms",
        "search_latency_ms INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "query_performance",
        "provider_units",
        "provider_units INTEGER NOT NULL DEFAULT 0",
      );
    }

    if (currentVersion < 10) {
      addColumnIfMissing(
        db,
        "query_performance",
        "judged_candidates",
        "judged_candidates INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "query_performance",
        "hard_failed_candidates",
        "hard_failed_candidates INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "query_performance",
        "unknown_candidates",
        "unknown_candidates INTEGER NOT NULL DEFAULT 0",
      );
    }

    if (currentVersion < 11) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lead_identities (
          identity_key TEXT PRIMARY KEY,
          lead_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_lead_identities_lead_id ON lead_identities(lead_id);

        CREATE TABLE IF NOT EXISTS lead_identity_conflicts (
          identity_key TEXT NOT NULL,
          canonical_lead_id TEXT NOT NULL,
          duplicate_lead_id TEXT NOT NULL,
          detected_at TEXT NOT NULL,
          PRIMARY KEY (identity_key, duplicate_lead_id)
        );
      `);

      const rows = db
        .prepare(
          `
        SELECT id, payload, created_at
        FROM leads
        ORDER BY datetime(COALESCE(created_at, '9999-12-31T23:59:59.999Z')) ASC, id ASC
      `,
        )
        .all() as { id: string; payload: string; created_at?: string }[];
      const insertIdentity = db.prepare(`
        INSERT OR IGNORE INTO lead_identities (identity_key, lead_id, created_at)
        VALUES (?, ?, ?)
      `);
      const findIdentity = db.prepare(
        "SELECT lead_id FROM lead_identities WHERE identity_key = ?",
      );
      const recordConflict = db.prepare(`
        INSERT OR IGNORE INTO lead_identity_conflicts
          (identity_key, canonical_lead_id, duplicate_lead_id, detected_at)
        VALUES (?, ?, ?, ?)
      `);
      const detectedAt = new Date().toISOString();

      for (const row of rows) {
        try {
          const lead = JSON.parse(row.payload) as Record<string, any>;
          const identityKey = canonicalLinkedInIdentity(
            lead?.profile?.contactDetails?.linkedinUrl ||
              lead?.contactDetails?.linkedinUrl ||
              lead?.linkedinUrl ||
              lead?.sourceUrl,
          );
          if (!identityKey) continue;
          insertIdentity.run(identityKey, row.id, row.created_at || detectedAt);
          const mapped = findIdentity.get(identityKey) as
            | { lead_id?: string }
            | undefined;
          if (mapped?.lead_id && mapped.lead_id !== row.id) {
            recordConflict.run(identityKey, mapped.lead_id, row.id, detectedAt);
          }
        } catch (error) {
          console.error("[db:migration] Failed to record identity mapping or conflict:", error);
        }
      }
    }

    if (currentVersion < 12) {
      addColumnIfMissing(
        db,
        "enrichment_cache",
        "intent_fingerprint",
        "intent_fingerprint TEXT",
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_enrichment_cache_intent ON enrichment_cache(normalized_url, intent_fingerprint) WHERE intent_fingerprint IS NOT NULL;`,
      );
    }

    if (currentVersion < 13) {
      addColumnIfMissing(db, "leads", "full_name", "full_name TEXT");
      addColumnIfMissing(db, "leads", "company", "company TEXT");
      addColumnIfMissing(db, "leads", "title", "title TEXT");
      addColumnIfMissing(
        db,
        "leads",
        "stage",
        "stage TEXT NOT NULL DEFAULT 'NEW'",
      );
      addColumnIfMissing(
        db,
        "leads",
        "review_status",
        "review_status TEXT NOT NULL DEFAULT 'UNREVIEWED'",
      );
      addColumnIfMissing(
        db,
        "leads",
        "next_action",
        "next_action TEXT NOT NULL DEFAULT 'NONE'",
      );
      addColumnIfMissing(db, "leads", "score", "score REAL");
      addColumnIfMissing(db, "leads", "email", "email TEXT");

      db.exec(`
        DROP INDEX IF EXISTS idx_leads_stage;
        CREATE INDEX IF NOT EXISTS idx_leads_review_status ON leads(review_status);
        CREATE INDEX IF NOT EXISTS idx_leads_next_action ON leads(next_action);
        CREATE INDEX IF NOT EXISTS idx_leads_email ON leads(email);
        CREATE INDEX IF NOT EXISTS idx_leads_created_updated ON leads(created_at DESC, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_leads_stage_updated ON leads(stage, datetime(updated_at) DESC);
        CREATE INDEX IF NOT EXISTS idx_leads_score ON leads(score DESC, created_at DESC);
      `);

      const rows = db.prepare("SELECT id, payload FROM leads").all() as {
        id: string;
        payload: string;
      }[];
      const updateStmt = db.prepare(`
        UPDATE leads
        SET full_name = ?, company = ?, title = ?, stage = ?, review_status = ?, next_action = ?, score = ?, email = ?
        WHERE id = ?
      `);

      batchedBackfill(db, rows, (row) => {
        try {
          const lead = JSON.parse(row.payload);
          const cols = extractPromotedLeadColumns(lead);
          updateStmt.run(
            cols.fullName,
            cols.company,
            cols.title,
            cols.stage,
            cols.reviewStatus,
            cols.nextAction,
            cols.score,
            cols.email,
            row.id,
          );
        } catch {
          // ignore corrupted payload on backfill
        }
      });
    }

    if (currentVersion < 14) {
      addColumnIfMissing(
        db,
        "mining_sessions",
        "checkpoint_json",
        "checkpoint_json TEXT",
      );
    }

    if (currentVersion < 15) {
      scrubRateLimitPollution(db);
    }

    if (currentVersion < 16) {
      addColumnIfMissing(
        db,
        "query_performance",
        "requirement_fail_digest",
        "requirement_fail_digest TEXT",
      );
      addColumnIfMissing(
        db,
        "saved_searches",
        "exclude_list_json",
        "exclude_list_json TEXT",
      );
    }

    if (currentVersion < 17) {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS leads_fts USING fts5(
          id UNINDEXED,
          full_name,
          company,
          title,
          email,
          notes,
          tags,
          tokenize='porter unicode61'
        );

        CREATE TRIGGER IF NOT EXISTS leads_ai AFTER INSERT ON leads BEGIN
          INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
          VALUES (
            new.id,
            COALESCE(new.full_name, ''),
            COALESCE(new.company, ''),
            COALESCE(new.title, ''),
            COALESCE(new.email, ''),
            COALESCE(json_extract(new.payload, '$.notes'), ''),
            COALESCE(json_extract(new.payload, '$.tags'), '')
          );
        END;

        CREATE TRIGGER IF NOT EXISTS leads_ad AFTER DELETE ON leads BEGIN
          DELETE FROM leads_fts WHERE id = old.id;
        END;

        CREATE TRIGGER IF NOT EXISTS leads_au AFTER UPDATE ON leads BEGIN
          DELETE FROM leads_fts WHERE id = old.id;
          INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
          VALUES (
            new.id,
            COALESCE(new.full_name, ''),
            COALESCE(new.company, ''),
            COALESCE(new.title, ''),
            COALESCE(new.email, ''),
            COALESCE(json_extract(new.payload, '$.notes'), ''),
            COALESCE(json_extract(new.payload, '$.tags'), '')
          );
        END;
      `);

      const rows = db
        .prepare(
          "SELECT id, full_name, company, title, email, payload FROM leads",
        )
        .all() as {
        id: string;
        full_name?: string;
        company?: string;
        title?: string;
        email?: string;
        payload: string;
      }[];
      const insertFts = db.prepare(`
        INSERT OR REPLACE INTO leads_fts(id, full_name, company, title, email, notes, tags)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      batchedBackfill(db, rows, (row) => {
        try {
          let notes = "";
          let tags = "";
          try {
            const parsed = JSON.parse(row.payload);
            notes = typeof parsed.notes === "string" ? parsed.notes : "";
            tags = Array.isArray(parsed.tags) ? parsed.tags.join(" ") : "";
          } catch {}
          insertFts.run(
            row.id,
            row.full_name || "",
            row.company || "",
            row.title || "",
            row.email || "",
            notes,
            tags,
          );
        } catch {}
      });
    }

    if (currentVersion < 18) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS discovered_companies (
          normalized_name TEXT PRIMARY KEY,
          company_name TEXT NOT NULL,
          signal_count INTEGER NOT NULL DEFAULT 1,
          strongest_signal TEXT NOT NULL,
          source_urls_json TEXT NOT NULL DEFAULT '[]',
          confidence REAL NOT NULL DEFAULT 0.7,
          last_seen_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_discovered_companies_last_seen
          ON discovered_companies(last_seen_at DESC);
      `);
    }

    if (currentVersion < 19) {
      addColumnIfMissing(
        db,
        "query_performance",
        "domain_cluster",
        "domain_cluster TEXT NOT NULL DEFAULT 'global'",
      );
      const qpTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'query_performance'").get();
      if (qpTable) {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_query_performance_domain_cluster
            ON query_performance(domain_cluster, updated_at DESC);
        `);
      }
    }

    if (currentVersion < 20) {
      const leadsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'leads'").get();
      if (leadsTable) {
        db.exec(`
          DROP INDEX IF EXISTS idx_leads_stage_updated;
          CREATE INDEX IF NOT EXISTS idx_leads_stage_created
            ON leads(stage, created_at DESC, updated_at DESC);
        `);
      }
      const llmTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'llm_stage_logs'").get();
      if (llmTable) {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_llm_stage_logs_created_at
            ON llm_stage_logs(created_at DESC);
        `);
      }
    }

    if (currentVersion < 21) {
      // FTS maintenance was O(N): the v17 triggers deleted from leads_fts by `id`, which is
      // UNINDEXED and is not the fts5 rowid, so every lead UPDATE/DELETE full-scanned the
      // whole index. Measured: 500 updates against 20k leads took 13.3s; with the rowid map
      // below it takes 16ms (~830x). A mining run persisting a few hundred leads into a
      // large inventory previously paid that cost on every upsert.
      //
      // SQLite cannot create triggers on virtual tables, so the id -> fts rowid map is
      // maintained from the `leads` triggers instead (last_insert_rowid() does reflect an
      // fts5 insert, which is what makes this work).
      const ftsTable = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'leads_fts'",
        )
        .get();
      if (ftsTable) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS leads_fts_map (
            id TEXT PRIMARY KEY,
            fts_rowid INTEGER NOT NULL
          );

          INSERT OR REPLACE INTO leads_fts_map(id, fts_rowid)
            SELECT id, rowid FROM leads_fts WHERE id IS NOT NULL;

          DROP TRIGGER IF EXISTS leads_ai;
          DROP TRIGGER IF EXISTS leads_ad;
          DROP TRIGGER IF EXISTS leads_au;

          CREATE TRIGGER leads_ai AFTER INSERT ON leads BEGIN
            INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
            VALUES (
              new.id,
              COALESCE(new.full_name, ''),
              COALESCE(new.company, ''),
              COALESCE(new.title, ''),
              COALESCE(new.email, ''),
              COALESCE(json_extract(new.payload, '$.notes'), ''),
              COALESCE(json_extract(new.payload, '$.tags'), '')
            );
            -- Explicit ON CONFLICT, not INSERT OR REPLACE: OR REPLACE does not apply as
            -- expected inside a trigger fired by an INSERT .. ON CONFLICT DO UPDATE and
            -- raises "UNIQUE constraint failed" instead (verified against node:sqlite).
            INSERT INTO leads_fts_map(id, fts_rowid)
              VALUES (new.id, last_insert_rowid())
            ON CONFLICT(id) DO UPDATE SET fts_rowid = excluded.fts_rowid;
          END;

          CREATE TRIGGER leads_ad AFTER DELETE ON leads BEGIN
            DELETE FROM leads_fts
              WHERE rowid = (SELECT fts_rowid FROM leads_fts_map WHERE id = old.id);
            -- Same defensive sweep as leads_au: if a row somehow has no map entry, deleting
            -- by rowid alone would leave an orphaned FTS row behind. Runs before the map
            -- entry is removed so it is a no-op in the normal (mapped) case.
            DELETE FROM leads_fts
              WHERE id = old.id
                AND NOT EXISTS (SELECT 1 FROM leads_fts_map WHERE id = old.id);
            DELETE FROM leads_fts_map WHERE id = old.id;
          END;

          -- The WHEN clause skips FTS work entirely when no indexed column changed, so the
          -- most frequent edits (stage, review status, revision) cost nothing.
          CREATE TRIGGER leads_au AFTER UPDATE ON leads
          WHEN new.full_name IS NOT old.full_name
            OR new.company IS NOT old.company
            OR new.title IS NOT old.title
            OR new.email IS NOT old.email
            OR COALESCE(json_extract(new.payload, '$.notes'), '') IS NOT COALESCE(json_extract(old.payload, '$.notes'), '')
            OR COALESCE(json_extract(new.payload, '$.tags'), '') IS NOT COALESCE(json_extract(old.payload, '$.tags'), '')
          BEGIN
            DELETE FROM leads_fts
              WHERE rowid = (SELECT fts_rowid FROM leads_fts_map WHERE id = old.id);
            -- Defensive: rows predating the map. The backfill above should make this a no-op,
            -- but without it a missing map entry would leave a duplicate FTS row behind.
            DELETE FROM leads_fts
              WHERE id = old.id
                AND NOT EXISTS (SELECT 1 FROM leads_fts_map WHERE id = old.id);
            INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
            VALUES (
              new.id,
              COALESCE(new.full_name, ''),
              COALESCE(new.company, ''),
              COALESCE(new.title, ''),
              COALESCE(new.email, ''),
              COALESCE(json_extract(new.payload, '$.notes'), ''),
              COALESCE(json_extract(new.payload, '$.tags'), '')
            );
            -- Explicit ON CONFLICT, not INSERT OR REPLACE: OR REPLACE does not apply as
            -- expected inside a trigger fired by an INSERT .. ON CONFLICT DO UPDATE and
            -- raises "UNIQUE constraint failed" instead (verified against node:sqlite).
            INSERT INTO leads_fts_map(id, fts_rowid)
              VALUES (new.id, last_insert_rowid())
            ON CONFLICT(id) DO UPDATE SET fts_rowid = excluded.fts_rowid;
          END;
        `);
      }
    }

    if (currentVersion < 22) {
      db.exec("CREATE INDEX IF NOT EXISTS idx_leads_company ON leads(company);");

      const ftsExists = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'leads_fts'",
        )
        .get();
      if (ftsExists) {
        db.exec(`
          DROP TRIGGER IF EXISTS leads_ai;
          DROP TRIGGER IF EXISTS leads_ad;
          DROP TRIGGER IF EXISTS leads_au;

          DELETE FROM leads_fts;
          DELETE FROM leads_fts_map;

          INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
            SELECT id, COALESCE(full_name,''), COALESCE(company,''), COALESCE(title,''), COALESCE(email,''),
                   COALESCE(json_extract(payload, '$.notes'), ''), COALESCE(json_extract(payload, '$.tags'), '')
            FROM leads;

          INSERT OR REPLACE INTO leads_fts_map(id, fts_rowid)
            SELECT id, rowid FROM leads_fts WHERE id IS NOT NULL;

          CREATE TRIGGER leads_ai AFTER INSERT ON leads BEGIN
            INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
            VALUES (
              new.id,
              COALESCE(new.full_name, ''),
              COALESCE(new.company, ''),
              COALESCE(new.title, ''),
              COALESCE(new.email, ''),
              COALESCE(json_extract(new.payload, '$.notes'), ''),
              COALESCE(json_extract(new.payload, '$.tags'), '')
            );
            INSERT INTO leads_fts_map(id, fts_rowid)
              VALUES (new.id, last_insert_rowid())
            ON CONFLICT(id) DO UPDATE SET fts_rowid = excluded.fts_rowid;
          END;

          CREATE TRIGGER leads_ad AFTER DELETE ON leads BEGIN
            DELETE FROM leads_fts WHERE rowid = (SELECT fts_rowid FROM leads_fts_map WHERE id = old.id);
            DELETE FROM leads_fts_map WHERE id = old.id;
            DELETE FROM leads_fts WHERE id = old.id;
          END;

          CREATE TRIGGER leads_au AFTER UPDATE ON leads
          WHEN new.full_name IS NOT old.full_name
            OR new.company IS NOT old.company
            OR new.title IS NOT old.title
            OR new.email IS NOT old.email
            OR COALESCE(json_extract(new.payload, '$.notes'), '') IS NOT COALESCE(json_extract(old.payload, '$.notes'), '')
            OR COALESCE(json_extract(new.payload, '$.tags'), '') IS NOT COALESCE(json_extract(old.payload, '$.tags'), '')
          BEGIN
            DELETE FROM leads_fts WHERE rowid = (SELECT fts_rowid FROM leads_fts_map WHERE id = old.id);
            DELETE FROM leads_fts WHERE id = old.id;
            INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
            VALUES (
              new.id,
              COALESCE(new.full_name, ''),
              COALESCE(new.company, ''),
              COALESCE(new.title, ''),
              COALESCE(new.email, ''),
              COALESCE(json_extract(new.payload, '$.notes'), ''),
              COALESCE(json_extract(new.payload, '$.tags'), '')
            );
            INSERT INTO leads_fts_map(id, fts_rowid)
              VALUES (new.id, last_insert_rowid())
            ON CONFLICT(id) DO UPDATE SET fts_rowid = excluded.fts_rowid;
          END;
        `);
      }
    }

    // G17 (v23): binary outcome feedback. Starts with {positive, negative}
    // + outcome_detail (the stage: KEEP/MEETING/CONVERTED/REJECT/LOST/REPLIED);
    // graduates to graded weights once >=100 feedback events calibrate them.
    if (currentVersion < 23) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lead_outcomes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          lead_id TEXT NOT NULL,
          outcome_type TEXT NOT NULL,
          outcome_detail TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_lead_outcomes_lead_id
          ON lead_outcomes(lead_id);
        CREATE INDEX IF NOT EXISTS idx_lead_outcomes_type
          ON lead_outcomes(outcome_type);
      `);
    }

    // Phase 4.3 (v24): scope_key attribution for lead_outcomes.
    // Backfill scope_key ONLY from json_extract(l.payload, '$.discoveryScopeKey').
    if (currentVersion < 24) {
      addColumnIfMissing(db, "lead_outcomes", "scope_key", "scope_key TEXT");
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_lead_outcomes_scope_key
          ON lead_outcomes(scope_key);
      `);
      if (tableExists(db, "leads")) {
        db.exec(`
          UPDATE lead_outcomes
          SET scope_key = (
            SELECT json_extract(l.payload, '$.discoveryScopeKey')
            FROM leads l
            WHERE l.id = lead_outcomes.lead_id
          )
          WHERE scope_key IS NULL
            AND EXISTS (
              SELECT 1 FROM leads l
              WHERE l.id = lead_outcomes.lead_id
                AND json_extract(l.payload, '$.discoveryScopeKey') IS NOT NULL
                AND json_extract(l.payload, '$.discoveryScopeKey') != ''
            );
        `);
      }
    }

    if (currentVersion < 25) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS candidate_verdicts (
          identity_key TEXT NOT NULL,
          requirement_hash TEXT NOT NULL,
          verdict TEXT NOT NULL,
          reason TEXT,
          failed_requirement_id TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          PRIMARY KEY (identity_key, requirement_hash)
        );
        CREATE INDEX IF NOT EXISTS idx_candidate_verdicts_lookup
          ON candidate_verdicts(identity_key, requirement_hash);
        CREATE INDEX IF NOT EXISTS idx_candidate_verdicts_expires
          ON candidate_verdicts(expires_at);
      `);
    }

    if (currentVersion < 26) {
      addColumnIfMissing(db, "candidate_verdicts", "evidence_hash", "evidence_hash TEXT");
      addColumnIfMissing(db, "candidate_verdicts", "qualification_json", "qualification_json TEXT");
      db.exec(`
        CREATE TABLE IF NOT EXISTS company_profiles (
          company_key TEXT PRIMARY KEY,
          company_name TEXT NOT NULL,
          business_model TEXT NOT NULL,
          industry TEXT NOT NULL DEFAULT '',
          primary_offering TEXT NOT NULL DEFAULT '',
          evidence_quote TEXT NOT NULL DEFAULT '',
          quote_verified INTEGER NOT NULL DEFAULT 0,
          source_length INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS company_attribution_verdicts (
          company_key TEXT NOT NULL,
          requirement_hash TEXT NOT NULL,
          result_json TEXT NOT NULL,
          source_length INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT NOT NULL,
          PRIMARY KEY (company_key, requirement_hash)
        );
      `);
    }

    if (currentVersion < 27) {
      // Slot-queue wait time per LLM call: separates provider starvation from generation
      // time in latency analysis (see docs/adr/0012-*).
      addColumnIfMissing(
        db,
        "llm_stage_logs",
        "queue_wait_ms",
        "queue_wait_ms INTEGER NOT NULL DEFAULT 0",
      );
    }

    if (currentVersion < 28) {
      if (tableExists(db, "mcp_profile_cache") && tableExists(db, "enrichment_cache")) {
        db.exec(`
          INSERT OR IGNORE INTO enrichment_cache (
            id, normalized_url, linkedin_username, person_name, company_name,
            evidence_block, scrape_quality, source_provider, created_at, expires_at
          )
          SELECT
            'legacy-mcp-' || username, NULL, lower(username), NULL, NULL,
            enriched_data, 'partial', 'brightdata', timestamp, datetime(timestamp, '+7 days')
          FROM mcp_profile_cache
          WHERE username IS NOT NULL AND enriched_data IS NOT NULL;
        `);
      }
      if (getTableColumns(db, "leads").has("stage")) {
        db.exec(`
          DROP INDEX IF EXISTS idx_leads_stage_updated;
          DROP INDEX IF EXISTS idx_leads_stage_created;
          CREATE INDEX IF NOT EXISTS idx_leads_stage_created
            ON leads(stage, created_at DESC, updated_at DESC);
        `);
      }
    }

    if (currentVersion < 29) {
      // Re-key pre-v29 `name_company:` identity rows to the canonical spelling
      // produced by normalizeCompanyName() (legal suffixes stripped), matching the
      // current identity-key writers. Rows whose canonical key is already owned by
      // another identity row are dropped as legacy duplicates. lead_identity_conflicts
      // is re-keyed identically.
      const identityRows = db
        .prepare(
          "SELECT identity_key, lead_id, created_at FROM lead_identities WHERE identity_key LIKE 'name_company:%'",
        )
        .all() as { identity_key: string; lead_id: string; created_at: string }[];
      const findKey = db.prepare(
        "SELECT lead_id FROM lead_identities WHERE identity_key = ?",
      );
      const updateKey = db.prepare(
        "UPDATE lead_identities SET identity_key = ? WHERE identity_key = ?",
      );
      const deleteKey = db.prepare(
        "DELETE FROM lead_identities WHERE identity_key = ?",
      );
      const rekeyPart = (key: string): string | null => {
        const sep = key.indexOf("::", "name_company:".length);
        if (sep === -1) return null;
        const name = normalizeDedupeValue(key.slice("name_company:".length, sep));
        const company = normalizeCompanyName(key.slice(sep + 2));
        if (!name || !company) return null;
        return `name_company:${name}::${company}`;
      };
      for (const row of identityRows) {
        const newKey = rekeyPart(row.identity_key);
        if (!newKey || newKey === row.identity_key) continue;
        const holder = findKey.get(newKey) as { lead_id?: string } | undefined;
        if (holder) deleteKey.run(row.identity_key);
        else updateKey.run(newKey, row.identity_key);
      }
      const conflictRows = db
        .prepare(
          "SELECT identity_key, duplicate_lead_id FROM lead_identity_conflicts WHERE identity_key LIKE 'name_company:%'",
        )
        .all() as { identity_key: string; duplicate_lead_id: string }[];
      const findConflict = db.prepare(
        "SELECT 1 FROM lead_identity_conflicts WHERE identity_key = ? AND duplicate_lead_id = ?",
      );
      const updateConflict = db.prepare(
        "UPDATE lead_identity_conflicts SET identity_key = ? WHERE identity_key = ? AND duplicate_lead_id = ?",
      );
      const deleteConflict = db.prepare(
        "DELETE FROM lead_identity_conflicts WHERE identity_key = ? AND duplicate_lead_id = ?",
      );
      for (const row of conflictRows) {
        const newKey = rekeyPart(row.identity_key);
        if (!newKey || newKey === row.identity_key) continue;
        const holder = findConflict.get(newKey, row.duplicate_lead_id);
        if (holder) deleteConflict.run(row.identity_key, row.duplicate_lead_id);
        else updateConflict.run(newKey, row.identity_key, row.duplicate_lead_id);
      }
    }

    if (currentVersion < 30) {
      addColumnIfMissing(
        db,
        "llm_stage_logs",
        "cost_usd",
        "cost_usd REAL NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "llm_stage_logs",
        "reasoning_tokens",
        "reasoning_tokens INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "llm_stage_logs",
        "cached_tokens",
        "cached_tokens INTEGER NOT NULL DEFAULT 0",
      );
      addColumnIfMissing(
        db,
        "llm_stage_logs",
        "prompt_version",
        "prompt_version TEXT",
      );
    }

    if (currentVersion < 31) {
      // v22 recreated the FTS triggers with an UNGUARDED `DELETE FROM leads_fts WHERE id =
      // old.id` sweep inside leads_ad / leads_au. `id` is UNINDEXED in the fts5 table and is
      // not the fts5 rowid, so that sweep full-scans the whole index on every lead
      // UPDATE/DELETE - the O(N) cost the v21 note above documents (500 updates against 20k
      // leads: 13.3s vs 16ms). Databases already at version >= 22 kept those slow bodies, so
      // re-create the three triggers here with the v21 guarded sweep while keeping the v22
      // insert/map semantics.
      const ftsTableV31 = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'leads_fts'",
        )
        .get();
      if (ftsTableV31) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS leads_fts_map (
            id TEXT PRIMARY KEY,
            fts_rowid INTEGER NOT NULL
          );

          DROP TRIGGER IF EXISTS leads_ai;
          DROP TRIGGER IF EXISTS leads_ad;
          DROP TRIGGER IF EXISTS leads_au;

          CREATE TRIGGER leads_ai AFTER INSERT ON leads BEGIN
            INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
            VALUES (
              new.id,
              COALESCE(new.full_name, ''),
              COALESCE(new.company, ''),
              COALESCE(new.title, ''),
              COALESCE(new.email, ''),
              COALESCE(json_extract(new.payload, '$.notes'), ''),
              COALESCE(json_extract(new.payload, '$.tags'), '')
            );
            INSERT INTO leads_fts_map(id, fts_rowid)
              VALUES (new.id, last_insert_rowid())
            ON CONFLICT(id) DO UPDATE SET fts_rowid = excluded.fts_rowid;
          END;

          CREATE TRIGGER leads_ad AFTER DELETE ON leads BEGIN
            DELETE FROM leads_fts
              WHERE rowid = (SELECT fts_rowid FROM leads_fts_map WHERE id = old.id);
            -- Guarded sweep (v21): only rows without a map entry are deleted by id, so the
            -- normal (mapped) case never pays the UNINDEXED full scan.
            DELETE FROM leads_fts
              WHERE id = old.id
                AND NOT EXISTS (SELECT 1 FROM leads_fts_map WHERE id = old.id);
            DELETE FROM leads_fts_map WHERE id = old.id;
          END;

          CREATE TRIGGER leads_au AFTER UPDATE ON leads
          WHEN new.full_name IS NOT old.full_name
            OR new.company IS NOT old.company
            OR new.title IS NOT old.title
            OR new.email IS NOT old.email
            OR COALESCE(json_extract(new.payload, '$.notes'), '') IS NOT COALESCE(json_extract(old.payload, '$.notes'), '')
            OR COALESCE(json_extract(new.payload, '$.tags'), '') IS NOT COALESCE(json_extract(old.payload, '$.tags'), '')
          BEGIN
            DELETE FROM leads_fts
              WHERE rowid = (SELECT fts_rowid FROM leads_fts_map WHERE id = old.id);
            -- Guarded sweep (v21): rows predating the map only.
            DELETE FROM leads_fts
              WHERE id = old.id
                AND NOT EXISTS (SELECT 1 FROM leads_fts_map WHERE id = old.id);
            INSERT INTO leads_fts(id, full_name, company, title, email, notes, tags)
            VALUES (
              new.id,
              COALESCE(new.full_name, ''),
              COALESCE(new.company, ''),
              COALESCE(new.title, ''),
              COALESCE(new.email, ''),
              COALESCE(json_extract(new.payload, '$.notes'), ''),
              COALESCE(json_extract(new.payload, '$.tags'), '')
            );
            INSERT INTO leads_fts_map(id, fts_rowid)
              VALUES (new.id, last_insert_rowid())
            ON CONFLICT(id) DO UPDATE SET fts_rowid = excluded.fts_rowid;
          END;
        `);
      }
    }

    if (currentVersion < 32) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
          account_id TEXT PRIMARY KEY,
          root_domain TEXT,
          canonical_name TEXT NOT NULL,
          display_name TEXT NOT NULL,
          business_model TEXT,
          industry TEXT,
          hq_country TEXT,
          size_band TEXT,
          org_status TEXT NOT NULL DEFAULT 'verified',
          primary_offering TEXT,
          source_url TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_root_domain
          ON accounts(root_domain) WHERE root_domain IS NOT NULL AND root_domain != '';
        CREATE INDEX IF NOT EXISTS idx_accounts_model_geo
          ON accounts(business_model, hq_country, expires_at);
        CREATE INDEX IF NOT EXISTS idx_accounts_canonical_name
          ON accounts(canonical_name);

        CREATE TABLE IF NOT EXISTS account_facts (
          fact_id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          fact_key TEXT NOT NULL,
          fact_value TEXT NOT NULL,
          confidence REAL NOT NULL,
          evidence_quote TEXT NOT NULL,
          quote_verified INTEGER NOT NULL DEFAULT 0,
          source_url TEXT,
          extractor_version TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_account_facts_unique
          ON account_facts(account_id, fact_key, fact_value);
        CREATE INDEX IF NOT EXISTS idx_account_facts_lookup
          ON account_facts(fact_key, fact_value, expires_at);

        CREATE TABLE IF NOT EXISTS icp_specs (
          icp_id TEXT PRIMARY KEY,
          raw_brief TEXT NOT NULL,
          spec_json TEXT NOT NULL,
          compiler_version TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS match_scores (
          lead_id TEXT NOT NULL,
          icp_id TEXT NOT NULL,
          account_id TEXT,
          hard_pass INTEGER NOT NULL,
          fit_score REAL NOT NULL,
          intent_score REAL NOT NULL,
          evidence_coverage REAL NOT NULL,
          verdict_status TEXT NOT NULL,
          reason_json TEXT,
          evaluated_at TEXT NOT NULL,
          PRIMARY KEY (lead_id, icp_id),
          FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_match_scores_icp_rank
          ON match_scores(icp_id, hard_pass, fit_score DESC, intent_score DESC);
      `);
      if (tableExists(db, "leads") && !getTableColumns(db, "leads").has("account_id")) {
        db.exec(`ALTER TABLE leads ADD COLUMN account_id TEXT;`);
      }
      if (tableExists(db, "leads") && getTableColumns(db, "leads").has("account_id")) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_leads_account_id ON leads(account_id);`);
      }
    }

    db.exec(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch (rollbackError) {
      console.error("SQLite migration rollback failed:", rollbackError);
    }
    throw error;
  }
}

export function scrubRateLimitPollution(db: DatabaseSync): {
  leadsScrubbed: number;
  cacheDeleted: number;
} {
  let cacheDeleted = 0;
  let leadsScrubbed = 0;

  // 1. Delete polluted enrichment_cache entries
  if (tableExists(db, "enrichment_cache")) {
    const cacheResult = db
      .prepare(
        `
      DELETE FROM enrichment_cache
      WHERE LOWER(evidence_block) LIKE '%your system is sending too many%'
         OR LOWER(evidence_block) LIKE '%sending too many of this type%'
         OR LOWER(evidence_block) LIKE '%contact your account manager%'
    `,
      )
      .run();
    cacheDeleted = Number(cacheResult.changes || 0);
  }

  // 2. Scrub polluted strings in leads table payloads
  if (tableExists(db, "leads")) {
    const rows = db.prepare("SELECT id, payload FROM leads").all() as {
      id: string;
      payload: string;
    }[];
    const updateLead = db.prepare(
      "UPDATE leads SET payload = ?, full_name = ?, company = ?, title = ? WHERE id = ?",
    );

    const noticeRegex1 = /your system is sending too many[^."\n]*(\.|\s|$)/gi;
    const noticeRegex2 = /if you need to send more[^."\n]*(\.|\s|$)/gi;
    const noticeRegex3 = /contact your account manager[^."\n]*(\.|\s|$)/gi;

    const scrubValue = (val: any): any => {
      if (typeof val === "string") {
        if (
          /your system is sending too many|sending too many of this type|contact your account manager/i.test(
            val,
          )
        ) {
          return val
            .replace(noticeRegex1, "")
            .replace(noticeRegex2, "")
            .replace(noticeRegex3, "")
            .trim();
        }
        return val;
      }
      if (Array.isArray(val)) {
        return val.map(scrubValue);
      }
      if (val !== null && typeof val === "object") {
        const cleanedObj: Record<string, any> = {};
        for (const [k, v] of Object.entries(val)) {
          cleanedObj[k] = scrubValue(v);
        }
        return cleanedObj;
      }
      return val;
    };

    for (const row of rows) {
      if (
        /your system is sending too many|sending too many of this type|contact your account manager/i.test(
          row.payload,
        )
      ) {
        try {
          const parsed = JSON.parse(row.payload);
          const cleaned = scrubValue(parsed);
          const newPayload = JSON.stringify(cleaned);
          if (newPayload !== row.payload) {
            const cols = extractPromotedLeadColumns(cleaned);
            updateLead.run(
              newPayload,
              cols.fullName,
              cols.company,
              cols.title,
              row.id,
            );
            leadsScrubbed++;
          }
        } catch {
          // ignore malformed payloads
        }
      }
    }
  }

  return { leadsScrubbed, cacheDeleted };
}

export type EnrichmentCacheQuality = "good" | "partial" | "weak" | "bad";

export type EnrichmentCacheEntry = {
  id?: string;
  normalizedUrl?: string;
  linkedinUsername?: string;
  personName?: string;
  companyName?: string;
  publicEmail?: string;
  evidenceBlock: string;
  scrapeQuality: EnrichmentCacheQuality;
  sourceProvider: "brightdata" | "tavily" | "site_probe" | string;
  intentFingerprint?: string;
  createdAt?: string;
  expiresAt?: string;
};

export type EnrichmentCacheLookup = {
  normalizedUrl?: string;
  linkedinUsername?: string;
  personName?: string;
  companyName?: string;
};

export function getLeadsDb() {
  if (!leadsDb) {
    fs.mkdirSync(path.dirname(LEADS_DB_PATH), { recursive: true });
    if (fs.existsSync(LEADS_DB_PATH)) {
      try {
        const probeDb = new DatabaseSync(LEADS_DB_PATH);
        const currentVersion = Number(
          (
            probeDb.prepare("PRAGMA user_version").get() as {
              user_version?: number;
            }
          ).user_version || 0,
        );
        probeDb.close();
        backupDatabaseBeforeMigration(currentVersion);
      } catch {
        // Fallback: if probe fails, proceed to open database normally
      }
    }
    leadsDb = new DatabaseSync(LEADS_DB_PATH);
    try {
    leadsDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 10000;
      PRAGMA foreign_keys = ON;
      PRAGMA optimize;
      PRAGMA cache_size = -16000;
      PRAGMA mmap_size = 268435456;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS leads (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        full_name TEXT,
        company TEXT,
        title TEXT,
        stage TEXT NOT NULL DEFAULT 'NEW',
        review_status TEXT NOT NULL DEFAULT 'UNREVIEWED',
        next_action TEXT NOT NULL DEFAULT 'NONE',
        score REAL,
        email TEXT
      );

      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_profile_cache (
        username TEXT PRIMARY KEY,
        enriched_data TEXT NOT NULL,
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS enrichment_cache (
        id TEXT PRIMARY KEY,
        normalized_url TEXT,
        linkedin_username TEXT,
        person_name TEXT,
        company_name TEXT,
        public_email TEXT,
        evidence_block TEXT NOT NULL,
        scrape_quality TEXT NOT NULL,
        source_provider TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_leads_created_updated ON leads(created_at DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_enrichment_cache_url ON enrichment_cache(normalized_url);
      CREATE INDEX IF NOT EXISTS idx_enrichment_cache_username ON enrichment_cache(linkedin_username);
      CREATE INDEX IF NOT EXISTS idx_enrichment_cache_person_company ON enrichment_cache(person_name, company_name);
      CREATE INDEX IF NOT EXISTS idx_enrichment_cache_expires ON enrichment_cache(expires_at);

      CREATE TABLE IF NOT EXISTS llm_completion_cache (
        prompt_hash TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        response TEXT NOT NULL,
        usage_json TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_llm_cache_expires ON llm_completion_cache(expires_at);

      CREATE TABLE IF NOT EXISTS search_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        prompt TEXT NOT NULL,
        generated_queries TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        raw_results_count INTEGER,
        leads_found INTEGER,
        detailed_logs TEXT,
        debug_logs TEXT,
        trace_events TEXT,
        provider_summary TEXT,
        cost_summary TEXT,
        phase_timeline TEXT,
        schema_version INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_search_logs_timestamp ON search_logs(timestamp DESC);

      CREATE TABLE IF NOT EXISTS llm_stage_logs (
        id TEXT PRIMARY KEY,
        search_log_id TEXT,
        stage TEXT NOT NULL,
        round INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        queue_wait_ms INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        prompt_version TEXT,
        model_name TEXT,
        provider TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_llm_stage_logs_search
        ON llm_stage_logs(search_log_id);
      CREATE INDEX IF NOT EXISTS idx_llm_stage_logs_stage
        ON llm_stage_logs(stage);

      CREATE TABLE IF NOT EXISTS icp_hypothesis_cache (
        query_hash TEXT PRIMARY KEY,
        raw_query TEXT NOT NULL,
        hypothesis_json TEXT NOT NULL,
        synthesized_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_icp_hypothesis_expires
        ON icp_hypothesis_cache(expires_at);

      CREATE TABLE IF NOT EXISTS prospect_contract_cache (
        cache_key TEXT PRIMARY KEY,
        raw_brief TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_prospect_contract_cache_expires
        ON prospect_contract_cache(expires_at);

      CREATE TABLE IF NOT EXISTS candidate_verdicts (
        identity_key TEXT NOT NULL,
        requirement_hash TEXT NOT NULL,
        verdict TEXT NOT NULL,
        reason TEXT,
        failed_requirement_id TEXT,
        evidence_hash TEXT,
        qualification_json TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (identity_key, requirement_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_candidate_verdicts_lookup
        ON candidate_verdicts(identity_key, requirement_hash);
      CREATE INDEX IF NOT EXISTS idx_candidate_verdicts_expires
        ON candidate_verdicts(expires_at);

      CREATE TABLE IF NOT EXISTS company_profiles (
        company_key TEXT PRIMARY KEY,
        company_name TEXT NOT NULL,
        business_model TEXT NOT NULL,
        industry TEXT NOT NULL DEFAULT '',
        primary_offering TEXT NOT NULL DEFAULT '',
        evidence_quote TEXT NOT NULL DEFAULT '',
        quote_verified INTEGER NOT NULL DEFAULT 0,
        source_length INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS company_attribution_verdicts (
        company_key TEXT NOT NULL,
        requirement_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        source_length INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (company_key, requirement_hash)
      );
      CREATE TABLE IF NOT EXISTS accounts (
        account_id TEXT PRIMARY KEY,
        root_domain TEXT,
        canonical_name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        business_model TEXT,
        industry TEXT,
        hq_country TEXT,
        size_band TEXT,
        org_status TEXT NOT NULL DEFAULT 'verified',
        primary_offering TEXT,
        source_url TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_root_domain
        ON accounts(root_domain) WHERE root_domain IS NOT NULL AND root_domain != '';
      CREATE INDEX IF NOT EXISTS idx_accounts_model_geo
        ON accounts(business_model, hq_country, expires_at);
      CREATE INDEX IF NOT EXISTS idx_accounts_canonical_name
        ON accounts(canonical_name);
      CREATE TABLE IF NOT EXISTS account_facts (
        fact_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        fact_key TEXT NOT NULL,
        fact_value TEXT NOT NULL,
        confidence REAL NOT NULL,
        evidence_quote TEXT NOT NULL,
        quote_verified INTEGER NOT NULL DEFAULT 0,
        source_url TEXT,
        extractor_version TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_account_facts_unique
        ON account_facts(account_id, fact_key, fact_value);
      CREATE INDEX IF NOT EXISTS idx_account_facts_lookup
        ON account_facts(fact_key, fact_value, expires_at);
      CREATE TABLE IF NOT EXISTS icp_specs (
        icp_id TEXT PRIMARY KEY,
        raw_brief TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        compiler_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS match_scores (
        lead_id TEXT NOT NULL,
        icp_id TEXT NOT NULL,
        account_id TEXT,
        hard_pass INTEGER NOT NULL,
        fit_score REAL NOT NULL,
        intent_score REAL NOT NULL,
        evidence_coverage REAL NOT NULL,
        verdict_status TEXT NOT NULL,
        reason_json TEXT,
        evaluated_at TEXT NOT NULL,
        PRIMARY KEY (lead_id, icp_id),
        FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_match_scores_icp_rank
        ON match_scores(icp_id, hard_pass, fit_score DESC, intent_score DESC);
    `);
    runMigrations(leadsDb);
    pruneOldBackups(path.join(path.dirname(LEADS_DB_PATH), "backups"));
    if (getTableColumns(leadsDb, "leads").has("stage")) {
      leadsDb.exec(
        "CREATE INDEX IF NOT EXISTS idx_leads_stage_created ON leads(stage, created_at DESC, updated_at DESC);",
      );
    }
    setLlmStageLogger(insertLlmStageLog);
    } catch (error) {
      // A partially-initialised database must not wedge the process: reset the
      // module-level handle so the next getLeadsDb() retries from scratch.
      try {
        leadsDb.close();
      } catch {}
      leadsDb = null;
      throw error;
    }
  }

  return leadsDb;
}

export function closeLeadsDb() {
  if (leadsDb) {
    try {
      leadsDb.close();
    } catch {}
    leadsDb = null;
  }
  invalidateLeadsStatsCache();
  cachedExistingIdentityKeys = null;
  cachedIdentityKeysMutationCounter = -1;
  cachedStoredCompanyNames = null;
  cachedStoredCompanyDomains = null;
  cachedStoredMetroSaturation = null;
  leadsInitializedCached = false;
  dbMutationCounter = 0;
}

export function normalizeIncomingLeads(input: unknown) {
  if (!Array.isArray(input)) {
    return null;
  }

  return input
    .filter(
      (lead): lead is Record<string, any> => !!lead && typeof lead === "object",
    )
    .map((lead) =>
      normalizeStoredLead({
        ...lead,
        id:
          typeof lead.id === "string" && lead.id.trim()
            ? lead.id
            : crypto.randomUUID(),
        createdAt:
          typeof lead.createdAt === "string" && lead.createdAt
            ? lead.createdAt
            : new Date().toISOString(),
      }),
    );
}

export function sanitizeFtsQuery(search: string): string | null {
  if (!search || typeof search !== "string") return null;
  const cleaned = search
    .replace(/[^\p{L}\p{N}\s_@.-]/gu, " ")
    .replace(/\b(AND|OR|NOT|MATCH|NEAR)\b/gi, " ")
    .trim();
  if (!cleaned) return null;
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").trim())
    .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t));
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" ");
}

export type ReadLeadsOptions = {
  stage?: string;
  reviewStatus?: string;
  nextAction?: string;
  search?: string;
  limit?: number;
  offset?: number;
  summaryOnly?: boolean;
  orderBy?: "score" | "recency";
};

export type LeadSummary = {
  id: string;
  fullName: string | null;
  company: string | null;
  title: string | null;
  stage: string;
  reviewStatus: string;
  nextAction: string;
  score: number | null;
  email: string | null;
  revision: number;
  createdAt?: string;
  updatedAt: string;
};

export function readLeadsSummary(options: ReadLeadsOptions = {}): {
  leads: any[];
  total: number;
} {
  const db = getLeadsDb();
  const {
    stage,
    reviewStatus,
    nextAction,
    search,
    limit,
    offset,
    summaryOnly,
    orderBy,
  } = options;
  const conditions: string[] = [];
  const params: any[] = [];

  if (stage && stage !== "All") {
    conditions.push("leads.stage = ?");
    params.push(stage);
  }
  if (reviewStatus && reviewStatus !== "All") {
    conditions.push("leads.review_status = ?");
    params.push(reviewStatus);
  }
  if (nextAction && nextAction !== "All") {
    conditions.push("leads.next_action = ?");
    params.push(nextAction);
  }

  let fromClause = "FROM leads";
  const ftsQuery = search && search.trim() ? sanitizeFtsQuery(search) : null;
  if (search && search.trim()) {
    if (ftsQuery) {
      fromClause =
        "FROM leads JOIN leads_fts_map ON leads.id = leads_fts_map.id JOIN leads_fts ON leads_fts.rowid = leads_fts_map.fts_rowid";
      conditions.push("leads_fts MATCH ?");
      params.push(ftsQuery);
    } else {
      conditions.push("0 = 1");
    }
  }

  const where =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS total ${fromClause} ${where}`)
    .get(...params) as { total?: number } | undefined;
  const total = Number(totalRow?.total || 0);

  let orderClause = "leads.created_at DESC, leads.updated_at DESC";
  if (orderBy === "score") {
    orderClause = "leads.score DESC, leads.created_at DESC";
  } else if (ftsQuery) {
    orderClause = "leads_fts.rank, leads.created_at DESC, leads.updated_at DESC";
  }

  const selectCols = summaryOnly
    ? "leads.id, leads.full_name, leads.company, leads.title, leads.stage, leads.review_status, leads.next_action, leads.score, leads.email, leads.revision, leads.created_at, leads.updated_at"
    : "leads.payload, leads.revision";

  let query = `SELECT ${selectCols} ${fromClause} ${where} ORDER BY ${orderClause}`;

  const safeLimit =
    Number.isFinite(limit) && (limit as number) > 0
      ? Math.min(Math.floor(limit as number), 5000)
      : undefined;
  const safeOffset =
    Number.isFinite(offset) && (offset as number) > 0
      ? Math.floor(offset as number)
      : undefined;

  const queryParams = [...params];
  if (safeLimit !== undefined) {
    query += " LIMIT ?";
    queryParams.push(safeLimit);
    if (safeOffset !== undefined) {
      query += " OFFSET ?";
      queryParams.push(safeOffset);
    }
  } else if (safeOffset !== undefined) {
    query += " LIMIT -1 OFFSET ?";
    queryParams.push(safeOffset);
  }

  const rows = db.prepare(query).all(...queryParams) as any[];

  if (summaryOnly) {
    return {
      leads: rows.map((r) => ({
        id: r.id,
        fullName: r.full_name,
        company: r.company,
        title: r.title,
        stage: r.stage,
        reviewStatus: r.review_status,
        nextAction: r.next_action,
        score: r.score,
        email: r.email,
        revision: Number(r.revision || 1),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
      total,
    };
  }

  const leads = rows
    .map((row) => {
      try {
        const parsed = JSON.parse(row.payload);
        parsed.revision = Number(row.revision || parsed.revision || 1);
        return normalizeStoredLead(parsed);
      } catch (error) {
        console.warn("Skipping unreadable lead record from SQLite:", error);
        return null;
      }
    })
    .filter(Boolean);

  return { leads, total };
}

export type LeadsStats = {
  total: number;
  stageCounts: Record<string, number>;
  averageQualification: number;
  conversionRate: number;
  initialized: boolean;
};

let cachedLeadsStats: LeadsStats | null = null;
let cachedLeadsStatsExpiresAt = 0;
let dbMutationCounter = 0;
let dbDeleteCounter = 0;
let cachedExistingIdentityKeys: Set<string> | null = null;
let cachedIdentityKeysMutationCounter = -1;

export function invalidateLeadsStatsCache() {
  cachedLeadsStats = null;
  cachedLeadsStatsExpiresAt = 0;
  cachedExistingIdentityKeys = null;
  cachedIdentityKeysMutationCounter = -1;
  cachedStoredCompanyNames = null;
  cachedStoredCompanyDomains = null;
  cachedStoredMetroSaturation = null;
  dbMutationCounter++;
}

export function getLeadsDbMutationCounter(): number {
  return dbMutationCounter;
}

/**
 * Monotonic count of lead-row deletions (single delete, bulk delete, merge duplicate, full
 * replace). The client delta path queries `updated_at > ?`, which can never return a deleted
 * row, so it compares this counter to decide when a full refetch is required. Unlike
 * getLeadsDbMutationCounter it does not move on upserts, so ordinary edits keep the cheap
 * delta response.
 */
export function getLeadsDeleteCounter(): number {
  return dbDeleteCounter;
}

/** Record that lead rows were removed so delta hydration can detect the deletion. */
export function bumpLeadsDeleteCounter(): void {
  dbDeleteCounter++;
}

export function getLeadsETag(queryParams?: Record<string, any>): string {
  const db = getLeadsDb();
  const row = getCachedStatement(
    db,
    "SELECT MAX(updated_at) as max_updated, COUNT(*) as count, COALESCE(SUM(revision), 0) as rev_sum FROM leads",
  ).get() as { max_updated?: string; count?: number; rev_sum?: number } | undefined;
  const maxUpdated = row?.max_updated || "0";
  const count = Number(row?.count || 0);
  const revSum = Number(row?.rev_sum || 0);
  const initialized = hasLeadStoreBeenInitialized() ? "1" : "0";
  let qStr = "";
  if (queryParams && typeof queryParams === "object") {
    const ignoredKeys = new Set(["_t", "_", "timestamp", "t", "cachebuster", "_cachebuster"]);
    const sortedKeys = Object.keys(queryParams)
      .filter((k) => !ignoredKeys.has(k.toLowerCase()))
      .sort();
    const sortedObj: Record<string, any> = {};
    for (const k of sortedKeys) {
      sortedObj[k] = queryParams[k];
    }
    qStr = JSON.stringify(sortedObj);
  }
  const hash = crypto
    .createHash("md5")
    .update(`${maxUpdated}:${count}:${revSum}:${initialized}:${qStr}`)
    .digest("hex")
    .slice(0, 16);
  return `W/"${hash}"`;
}

export function readLeadsStats(): LeadsStats {
  const now = Date.now();
  if (cachedLeadsStats && now < cachedLeadsStatsExpiresAt) {
    return cachedLeadsStats;
  }

  const db = getLeadsDb();
  // `leads.score` is the promoted composite/predictive score, which every writer produces
  // on a 0-100 scale (leadMapping.mapCandidateToPersistedLead, predictiveScoreFromComposite,
  // scoreLeadDeterministically). The previous `CASE WHEN score <= 10 THEN score * 10` was
  // therefore a pure 10x inflation of the weakest leads - a composite of 10 (10%) counted as
  // 100 in `averageQualification`. Verified against .apex-data: 2,273 scored leads, min 0,
  // max 92, and zero rows on a 0-10 scale, so the branch only ever misfired.
  const summaryRow = db
    .prepare(
      `SELECT 
        COUNT(*) AS total,
        AVG(CASE WHEN score IS NOT NULL AND score > 0 THEN score ELSE NULL END) AS avgScore
      FROM leads`,
    )
    .get() as { total?: number; avgScore?: number | null } | undefined;

  const total = Number(summaryRow?.total || 0);
  const rawAvg = Number(summaryRow?.avgScore || 0);
  const averageQualification = Math.round(rawAvg * 10) / 10;

  const stageRows = db
    .prepare("SELECT stage, COUNT(*) as count FROM leads GROUP BY stage")
    .all() as { stage: string; count: number }[];

  const stageCounts: Record<string, number> = {};
  for (const s of [
    "SCRAPED",
    "ENRICHED",
    "SEQUENCE ACTIVE",
    "REPLIED",
    "MEETING BOOKED",
    "NEGOTIATING",
    "CONVERTED",
    "LOST",
    "NURTURE",
  ]) {
    stageCounts[s] = 0;
  }
  for (const row of stageRows) {
    if (row.stage) {
      stageCounts[row.stage] = Number(row.count || 0);
    }
  }

  const convertedCount = stageCounts["CONVERTED"] || 0;
  const conversionRate =
    total > 0 ? Math.round((convertedCount / total) * 100) : 0;

  const stats: LeadsStats = {
    total,
    stageCounts,
    averageQualification,
    conversionRate,
    initialized: hasLeadStoreBeenInitialized(),
  };

  cachedLeadsStats = stats;
  cachedLeadsStatsExpiresAt = now + 60_000;
  return stats;
}

export function readExistingIdentityKeys(): Set<string> {
  if (
    cachedExistingIdentityKeys &&
    cachedIdentityKeysMutationCounter === dbMutationCounter
  ) {
    return new Set(cachedExistingIdentityKeys);
  }

  const db = getLeadsDb();
  const keys = new Set<string>();

  const idRows = db
    .prepare("SELECT identity_key FROM lead_identities")
    .all() as { identity_key: string }[];
  for (const r of idRows) {
    if (r.identity_key) keys.add(r.identity_key);
  }

  const leadRows = db
    .prepare(
      "SELECT email, full_name, company FROM leads WHERE email IS NOT NULL OR full_name IS NOT NULL",
    )
    .all() as {
    email: string | null;
    full_name: string | null;
    company: string | null;
  }[];
  for (const row of leadRows) {
    if (row.email) {
      const normEmail = normalizeDedupeValue(row.email);
      if (normEmail) keys.add(`email:${normEmail}`);
    }
    const name = normalizeDedupeValue(row.full_name || undefined);
    // Match the identity-key writer's normalization (legal-suffix-stripped), so the
    // rebuilt set agrees with lead_identities rows written via buildLeadIdentityKeys.
    const comp = normalizeCompanyName(row.company || undefined);
    if (name && comp) {
      keys.add(`name_company:${name}::${comp}`);
    }
  }

  cachedExistingIdentityKeys = keys;
  cachedIdentityKeysMutationCounter = dbMutationCounter;
  return new Set(cachedExistingIdentityKeys);
}

export function readLeadsStageSummary(): {
  count: number;
  stageCounts: Record<string, number>;
} {
  const rows = getLeadsDb()
    .prepare("SELECT stage, COUNT(*) as n FROM leads GROUP BY stage")
    .all() as { stage: string; n: number }[];
  const stageCounts = Object.fromEntries(
    rows.map((r) => [r.stage, Number(r.n)]),
  );
  return { count: rows.reduce((s, r) => s + Number(r.n), 0), stageCounts };
}

export function readStoredLeadById(id: string) {
  const row = getLeadsDb()
    .prepare("SELECT payload, revision FROM leads WHERE id = ?")
    .get(id) as { payload: string; revision: number } | undefined;

  if (!row) return null;
  try {
    return {
      ...normalizeStoredLead(JSON.parse(row.payload)),
      revision: Number(row.revision || 1),
    } as Record<string, any>;
  } catch (error) {
    console.warn(`Skipping unreadable lead ${id} from SQLite:`, error);
    return null;
  }
}

export function hasLeadStoreBeenInitialized() {
  const row = getLeadsDb()
    .prepare("SELECT value FROM app_meta WHERE key = 'leads_initialized'")
    .get() as { value: string } | undefined;

  return row?.value === "true";
}

export function replaceStoredLeads(leads: Record<string, any>[]) {
  const db = getLeadsDb();
  const now = new Date().toISOString();
  const insertLead = db.prepare(`
    INSERT INTO leads (
      id, payload, created_at, updated_at, revision,
      full_name, company, title, stage, review_status, next_action, score, email
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM leads").run();
    bumpLeadsDeleteCounter();
    db.prepare("DELETE FROM lead_identities").run();
    db.prepare("DELETE FROM lead_identity_conflicts").run();
    db.prepare("DELETE FROM lead_activities").run();
    db.prepare("DELETE FROM outreach_drafts").run();

    const claimIdentity = db.prepare(`
      INSERT OR IGNORE INTO lead_identities (identity_key, lead_id, created_at)
      VALUES (?, ?, ?)
    `);
    const findIdentity = db.prepare(
      "SELECT lead_id FROM lead_identities WHERE identity_key = ?",
    );
    const recordConflict = db.prepare(`
      INSERT OR IGNORE INTO lead_identity_conflicts
        (identity_key, canonical_lead_id, duplicate_lead_id, detected_at)
      VALUES (?, ?, ?, ?)
    `);

    for (const lead of leads) {
      const revision =
        Number.isInteger(lead.revision) && lead.revision > 0
          ? lead.revision
          : 1;
      const storedLead: Record<string, any> = {
        ...normalizeStoredLead(lead),
        revision,
      };
      const cols = extractPromotedLeadColumns(storedLead);
      insertLead.run(
        storedLead.id,
        JSON.stringify(storedLead),
        typeof storedLead.createdAt === "string" ? storedLead.createdAt : now,
        now,
        revision,
        cols.fullName,
        cols.company,
        cols.title,
        cols.stage,
        cols.reviewStatus,
        cols.nextAction,
        cols.score,
        cols.email,
      );
      const identityKeys = buildLeadIdentityKeys(storedLead);
      for (const identityKey of identityKeys) {
        const mapped = findIdentity.get(identityKey) as
          | { lead_id?: string }
          | undefined;
        if (mapped?.lead_id && mapped.lead_id !== storedLead.id) {
          recordConflict.run(identityKey, mapped.lead_id, storedLead.id, now);
        } else {
          claimIdentity.run(
            identityKey,
            storedLead.id,
            typeof storedLead.createdAt === "string" ? storedLead.createdAt : now,
          );
        }
      }
    }

    db.prepare(
      `
      INSERT INTO app_meta (key, value, updated_at)
      VALUES ('leads_initialized', 'true', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `,
    ).run(now);

    db.exec("COMMIT");
    invalidateLeadsStatsCache();
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch (rollbackError) {
      console.error("SQLite rollback failed:", rollbackError);
    }
    throw error;
  }
}

export class LeadRevisionConflictError extends Error {
  constructor(public readonly currentLead: Record<string, any>) {
    super(
      "This lead was changed by a newer request. Reload it before saving again.",
    );
    this.name = "LeadRevisionConflictError";
  }
}

export class LeadNotFoundError extends Error {
  constructor(public readonly leadId: string) {
    super("This lead was removed before the update completed.");
    this.name = "LeadNotFoundError";
  }
}

export type LeadWriteDisposition = "created" | "updated" | "duplicate" | "conflict";

export type LeadWriteResult = {
  disposition: LeadWriteDisposition;
  lead: Record<string, any>;
  incomingLeadId: string;
  identityKey?: string;
};

export type LeadWriteOptions = {
  requireExisting?: boolean;
  perItemConflict?: boolean;
  forceOverwrite?: boolean;
  isEngineWrite?: boolean;
  /**
   * When set, an update to an EXISTING lead without an integer `revision` is rejected
   * as a per-item conflict (mirrors PATCH /leads/:id, which hard-requires revision).
   * Creates are unaffected. Used by client-writable bulk endpoints so stale or
   * revision-less payloads cannot silently overwrite server state. Bypassed by
   * `forceOverwrite`.
   */
  requireRevisionIfExists?: boolean;
};

export function buildLeadIdentityKeys(lead: Record<string, any>): Set<string> {
  const keys = new Set<string>();
  const rawUrl = getLeadLinkedInUrl(lead);
  const linkedinIdentity = canonicalLinkedInIdentity(rawUrl);
  if (linkedinIdentity) keys.add(linkedinIdentity);

  const email = normalizeDedupeValue(
    lead?.profile?.contactDetails?.email ||
    lead?.contactDetails?.email ||
    lead?.email
  );
  if (email) keys.add(`email:${email}`);

  const name = normalizeDedupeValue(lead?.profile?.fullName || lead?.fullName);
  const company = normalizeCompanyName(
    lead?.profile?.currentCompany || lead?.currentCompany || lead?.company
  );
  if (name && company) {
    keys.add(`name_company:${name}::${company}`);
  }
  return keys;
}

const readLeadFromRow = (
  row: { payload: string; revision: number } | undefined,
) => {
  if (!row) return null;
  try {
    return {
      ...normalizeStoredLead(JSON.parse(row.payload)),
      revision: Number(row.revision || 1),
    } as Record<string, any>;
  } catch (error) {
    console.warn(
      "Skipping unreadable canonical lead record from SQLite:",
      error,
    );
    return null;
  }
};

let leadsInitializedCached = false;

export function hasGroundedQualification(lead: Record<string, any>): boolean {
  if (!lead || typeof lead !== "object") return false;
  const q = lead.qualification;
  if (!q || typeof q !== "object") return false;
  if (q.sourceVerdict === "candidate_verdicts") return true;
  const v = String(q.verdict || "").toLowerCase();
  const isQualified = v === "qualified" || v === "qualified_partial";
  if (!isQualified) return false;
  const reqs = Array.isArray(q.requirements) ? q.requirements : [];
  return reqs.some(
    (r: any) =>
      typeof (r?.quote || r?.evidenceQuote) === "string" &&
      (r.quote || r.evidenceQuote).trim().length > 0,
  );
}

export function upsertLeadInExistingTransaction(
  db: DatabaseSync,
  lead: Record<string, any>,
  options: LeadWriteOptions = {},
): LeadWriteResult {
  const now = new Date().toISOString();
  const incomingLeadId = String(lead.id || "");
  const existing = getCachedStatement(
    db,
    "SELECT payload, revision FROM leads WHERE id = ?",
  ).get(incomingLeadId) as { payload: string; revision: number } | undefined;
  if (!existing && options.requireExisting) {
    throw new LeadNotFoundError(incomingLeadId);
  }

  const identityKeys = buildLeadIdentityKeys(lead);
  // name_company keys owned by a different person (conflicting LinkedIn identity). The
  // incoming lead is not a duplicate of that owner, and must not take the key from it.
  const keysOwnedByOtherPerson = new Set<string>();
  for (const identityKey of identityKeys) {
    const identity = getCachedStatement(
      db,
      "SELECT lead_id FROM lead_identities WHERE identity_key = ?",
    ).get(identityKey) as { lead_id?: string } | undefined;
    if (identity?.lead_id && identity.lead_id !== incomingLeadId) {
      // B23: Skip name_company duplicate if LinkedIn URLs conflict
      if (identityKey.startsWith('name_company:')) {
        const canonicalRow = getCachedStatement(
          db,
          "SELECT payload FROM leads WHERE id = ?",
        ).get(identity.lead_id) as { payload: string } | undefined;
        if (canonicalRow) {
          let canonicalLead: any = null;
          try {
            canonicalLead = JSON.parse(canonicalRow.payload);
          } catch {
            canonicalLead = null;
          }
          const incomingLinkedIn = canonicalLinkedInIdentity(
            lead?.profile?.contactDetails?.linkedinUrl || lead?.contactDetails?.linkedinUrl || lead?.linkedinUrl || lead?.sourceUrl || lead?.url
          );
          const existingLinkedIn = canonicalLinkedInIdentity(
            canonicalLead?.profile?.contactDetails?.linkedinUrl || canonicalLead?.contactDetails?.linkedinUrl || canonicalLead?.linkedinUrl || canonicalLead?.sourceUrl || canonicalLead?.url
          );
          if (incomingLinkedIn && existingLinkedIn && incomingLinkedIn !== existingLinkedIn) {
            const incomingName = lead?.profile?.fullName || lead?.fullName;
            const incomingCompany =
              lead?.profile?.currentCompany || lead?.currentCompany || lead?.company;
            if (!isSamePersonSlugVariant(incomingName, incomingCompany, incomingLinkedIn, existingLinkedIn)) {
              keysOwnedByOtherPerson.add(identityKey);
              continue; // Different people at the same company with the same name
            }
          }
        }
      }
      const canonicalRow = getCachedStatement(
        db,
        "SELECT payload, revision FROM leads WHERE id = ?",
      ).get(identity.lead_id) as
        | { payload: string; revision: number }
        | undefined;
      const canonicalLead = readLeadFromRow(canonicalRow);
      if (canonicalLead) {
        return {
          disposition: "duplicate",
          lead: canonicalLead,
          incomingLeadId,
          identityKey,
        };
      }
      // A stale mapping should never survive a normal delete, but recovering it
      // here keeps a corrupted legacy database from blocking the valid lead.
      getCachedStatement(
        db,
        "DELETE FROM lead_identities WHERE identity_key = ?",
      ).run(identityKey);
    }
  }

  const expectedRevision = Number.isInteger(lead.revision)
    ? Number(lead.revision)
    : undefined;
  if (
    existing &&
    ((expectedRevision !== undefined &&
      expectedRevision !== Number(existing.revision || 1)) ||
      (options?.requireExisting && expectedRevision === undefined) ||
      (options?.requireRevisionIfExists && expectedRevision === undefined))
  ) {
    throw new LeadRevisionConflictError(
      readLeadFromRow(existing) || {
        ...lead,
        revision: Number(existing.revision || 1),
      },
    );
  }

  const existingLead = existing ? readLeadFromRow(existing) : undefined;
  const revision = existing ? Number(existing.revision || 1) + 1 : 1;
  const storedLead: Record<string, any> = {
    ...normalizeStoredLead(lead),
    revision,
  };
  // G15: On same-id update, preserve CRM-owned workflow fields unless explicit forceOverwrite is set.
  // Prevents engine resumptions or re-scrapes from wiping human stage, review status, next action, or notes.
  if (existingLead && !options.forceOverwrite) {
    if (existingLead.stage && existingLead.stage !== "SCRAPED" && (!lead.stage || lead.stage === "SCRAPED")) {
      storedLead.stage = existingLead.stage;
    }
    if (existingLead.reviewStatus && existingLead.reviewStatus !== "UNREVIEWED" && (!lead.reviewStatus || lead.reviewStatus === "UNREVIEWED")) {
      storedLead.reviewStatus = existingLead.reviewStatus;
    }
    if (existingLead.nextAction && existingLead.nextAction !== "NONE" && (!lead.nextAction || lead.nextAction === "NONE")) {
      storedLead.nextAction = existingLead.nextAction;
    }
    if (existingLead.notes && !lead.notes) {
      storedLead.notes = existingLead.notes;
    }
    // B22: Engine writes always preserve existing human notes
    if (options.isEngineWrite && existingLead.notes && !isEngineBoilerplateNote(existingLead.notes)) {
      storedLead.notes = existingLead.notes;
    }
  }

  // ADR-0015: Grounded engine-write invariant.
  // Engine writes without verified qualification quotes or cached verdict demote to UNREVIEWED.
  if (options.isEngineWrite && !hasGroundedQualification(lead)) {
    const originalStatus = lead.reviewStatus || "UNREVIEWED";
    const wasHeuristicPositive =
      originalStatus === "KEEP" ||
      originalStatus === "CONNECT" ||
      lead.nextAction === "CONNECT" ||
      lead.tier === "TIER 1: PRIORITY";

    storedLead.reviewStatus = "UNREVIEWED";
    storedLead.nextAction = "NONE";
    if (storedLead.tier === "TIER 1: PRIORITY") {
      storedLead.tier = "TIER 3: WATCH";
    }

    const ungroundedNote = "[ungrounded-write]";
    if (!storedLead.notes) {
      storedLead.notes = ungroundedNote;
    } else if (!storedLead.notes.includes(ungroundedNote)) {
      storedLead.notes = `${storedLead.notes} ${ungroundedNote}`;
    }

    if (wasHeuristicPositive) {
      try {
        getCachedStatement(
          db,
          `INSERT OR IGNORE INTO lead_activities (id, lead_id, type, from_value, to_value, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          crypto.randomUUID(),
          storedLead.id,
          "ungrounded_write_demotion",
          String(originalStatus),
          "UNREVIEWED",
          "engine",
          now,
        );
      } catch (error) {
        console.error("[db:demotion] Failed to record ungrounded_write_demotion activity:", error);
      }
    }
  }

  const cols = extractPromotedLeadColumns(storedLead);

  getCachedStatement(
    db,
    `
    INSERT INTO leads (
      id, payload, created_at, updated_at, revision,
      full_name, company, title, stage, review_status, next_action, score, email
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      payload = excluded.payload,
      updated_at = excluded.updated_at,
      revision = excluded.revision,
      full_name = excluded.full_name,
      company = excluded.company,
      title = excluded.title,
      stage = excluded.stage,
      review_status = excluded.review_status,
      next_action = excluded.next_action,
      score = excluded.score,
      email = excluded.email
  `,
  ).run(
    storedLead.id,
    JSON.stringify(storedLead),
    typeof storedLead.createdAt === "string" ? storedLead.createdAt : now,
    now,
    revision,
    cols.fullName,
    cols.company,
    cols.title,
    cols.stage,
    cols.reviewStatus,
    cols.nextAction,
    cols.score,
    cols.email,
  );

  const storedKeys = Array.from(buildLeadIdentityKeys(storedLead));
  if (storedKeys.length > 0) {
    const placeholders = storedKeys.map(() => "?").join(",");
    db.prepare(
      `DELETE FROM lead_identities WHERE lead_id = ? AND identity_key NOT IN (${placeholders})`,
    ).run(storedLead.id, ...storedKeys);
    for (const key of storedKeys) {
      if (keysOwnedByOtherPerson.has(key)) {
        // Keep the existing owner; record the key for this lead only if it is free.
        getCachedStatement(
          db,
          `
          INSERT INTO lead_identities (identity_key, lead_id, created_at)
          VALUES (?, ?, ?)
          ON CONFLICT(identity_key) DO NOTHING
        `,
        ).run(key, storedLead.id, now);
        continue;
      }
      getCachedStatement(
        db,
        `
        INSERT INTO lead_identities (identity_key, lead_id, created_at)
        VALUES (?, ?, ?)
        ON CONFLICT(identity_key) DO UPDATE SET lead_id = excluded.lead_id
      `,
      ).run(key, storedLead.id, now);
    }
  } else {
    getCachedStatement(
      db,
      "DELETE FROM lead_identities WHERE lead_id = ?",
    ).run(storedLead.id);
  }

  if (!leadsInitializedCached) {
    getCachedStatement(
      db,
      `
      INSERT INTO app_meta (key, value, updated_at)
      VALUES ('leads_initialized', 'true', ?)
      ON CONFLICT(key) DO NOTHING
    `,
    ).run(now);
    leadsInitializedCached = true;
  }

  return {
    disposition: existing ? "updated" : "created",
    lead: storedLead,
    incomingLeadId,
    identityKey: storedKeys[0],
  };
}

export function upsertLeadWithIdentity(
  lead: Record<string, any>,
  options: LeadWriteOptions = {},
): LeadWriteResult {
  const db = getLeadsDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = upsertLeadInExistingTransaction(db, lead, options);
    db.exec("COMMIT");
    invalidateLeadsStatsCache();
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore rollback failure */
    }
    throw error;
  }
}

export function upsertLead(
  lead: Record<string, any>,
  options: LeadWriteOptions = {},
) {
  return upsertLeadWithIdentity(lead, options).lead;
}

export function deleteLeadInExistingTransaction(
  db: DatabaseSync,
  id: string,
): void {
  // lead_outcomes rows are intentionally retained: they are scope-level learning signal
  // (a rejected-then-deleted prospect should still teach the scheduler), not lead data.
  getCachedStatement(
    db,
    "DELETE FROM lead_activities WHERE lead_id = ?",
  ).run(id);
  getCachedStatement(
    db,
    "DELETE FROM outreach_drafts WHERE lead_id = ?",
  ).run(id);
  getCachedStatement(
    db,
    "DELETE FROM lead_identities WHERE lead_id = ?",
  ).run(id);
  getCachedStatement(
    db,
    "DELETE FROM lead_identity_conflicts WHERE canonical_lead_id = ? OR duplicate_lead_id = ?",
  ).run(id, id);
  getCachedStatement(
    db,
    "DELETE FROM leads WHERE id = ?",
  ).run(id);
  bumpLeadsDeleteCounter();
}

export function deleteLead(id: string) {
  const db = getLeadsDb();
  // node:sqlite exposes `isTransaction` (`inTransaction` is the better-sqlite3 spelling and
  // is always undefined here, which made every call attempt a nested BEGIN).
  const shouldManageTransaction = !db.isTransaction;
  let startedTransaction = false;
  if (shouldManageTransaction) {
    try {
      db.exec("BEGIN IMMEDIATE");
      startedTransaction = true;
    } catch (e: any) {
      if (!e?.message?.includes("cannot start a transaction within a transaction")) {
        throw e;
      }
    }
  }

  try {
    deleteLeadInExistingTransaction(db, id);

    if (startedTransaction) {
      db.exec("COMMIT");
      invalidateLeadsStatsCache();
    }
  } catch (error) {
    if (startedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error;
  }
}

export function transferLeadIdentities(
  db: DatabaseSync,
  fromLeadId: string,
  toLeadId: string,
) {
  db.prepare("UPDATE lead_identities SET lead_id = ? WHERE lead_id = ?").run(
    toLeadId,
    fromLeadId,
  );
  // Preserve Account-First graph links & ICP match_scores across lead merges.
  if (tableExists(db, "match_scores")) {
    db.prepare(
      "UPDATE OR IGNORE match_scores SET lead_id = ? WHERE lead_id = ?",
    ).run(toLeadId, fromLeadId);
    db.prepare("DELETE FROM match_scores WHERE lead_id = ?").run(fromLeadId);
  }
  if (tableExists(db, "leads") && getTableColumns(db, "leads").has("account_id")) {
    db.prepare(`
      UPDATE leads
      SET account_id = (SELECT account_id FROM leads WHERE id = ?)
      WHERE id = ? AND account_id IS NULL
    `).run(fromLeadId, toLeadId);
  }
}

export function upsertLeadsWithIdentity(
  leads: Record<string, any>[],
  options: LeadWriteOptions = {},
): LeadWriteResult[] {
  const db = getLeadsDb();
  const results: LeadWriteResult[] = [];

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const lead of leads) {
      try {
        results.push(upsertLeadInExistingTransaction(db, lead, options));
      } catch (err) {
        if (options.perItemConflict && err instanceof LeadRevisionConflictError) {
          results.push({
            disposition: "conflict",
            lead: err.currentLead,
            incomingLeadId: String(lead.id || ""),
          });
        } else {
          throw err;
        }
      }
    }
    db.exec("COMMIT");
    invalidateLeadsStatsCache();
    return results;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch (rollbackError) {
      console.error("SQLite rollback failed:", rollbackError);
    }
    throw error;
  }
}

export function upsertLeads(
  leads: Record<string, any>[],
  options: LeadWriteOptions = {},
) {
  return upsertLeadsWithIdentity(leads, options).map((result) => result.lead);
}

export interface PastUserDecision {
  outcome: "KEEP" | "REJECT";
  title?: string;
  company?: string;
  location?: string;
  userNotes?: string;
  reason?: string;
}

const ENGINE_BOILERPLATE_NOTE_PREFIXES = [
  "discovered via",
  "linkedin-indexed lead",
  "imported from",
  "added via csv",
];

function isEngineBoilerplateNote(note: string): boolean {
  const lower = note.toLowerCase().trim();
  return (
    ENGINE_BOILERPLATE_NOTE_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    /^discovered via (?:tavily|bright data|\S+) linkedin-indexed search\.?$/i.test(lower)
  );
}

export function readPastUserDecisions(options: {
  requirementsFingerprint?: string;
  domainCluster?: string;
  limit?: number;
} = {}): PastUserDecision[] {
  const { requirementsFingerprint, domainCluster, limit = 10 } = options;
  try {
    const db = getLeadsDb();
    const fetchDecisions = (whereClause: string, params: any[]) => {
      return db
        .prepare(`
          SELECT company, title, review_status, payload
          FROM leads
          WHERE review_status IN ('KEEP', 'REJECT')
            ${whereClause}
          ORDER BY updated_at DESC
          LIMIT ?
        `)
        .all(...params, limit) as Array<{
          company?: string;
          title?: string;
          review_status?: string;
          payload?: string;
        }>;
    };

    let rows: Array<{ company?: string; title?: string; review_status?: string; payload?: string }> = [];
    if (requirementsFingerprint && requirementsFingerprint !== "default") {
      rows = fetchDecisions(
        "AND json_extract(payload, '$.discoveryRequirementsFingerprint') = ?",
        [requirementsFingerprint],
      );
    }
    if (rows.length === 0 && domainCluster && domainCluster !== "global") {
      rows = fetchDecisions(
        "AND json_extract(payload, '$.domainCluster') = ?",
        [domainCluster],
      );
    }
    if (rows.length === 0 && (!requirementsFingerprint || requirementsFingerprint === "default")) {
      rows = fetchDecisions("", []);
    }

    const decisions: PastUserDecision[] = [];
    for (const row of rows) {
      if (!row) continue;
      let title = (row.title || "").trim();
      let company = (row.company || "").trim();
      let location: string | undefined;
      let userNotes: string | undefined;
      let reason: string | undefined;

      if (row.payload) {
        try {
          const lead = JSON.parse(row.payload);
          if (!title) {
            title = (lead.profile?.currentTitle || lead.currentTitle || lead.title || "").trim();
          }
          if (!company) {
            company = (lead.profile?.currentCompany || lead.currentCompany || lead.company || "").trim();
          }
          location = (lead.profile?.location || lead.location || "").trim() || undefined;
          const rawNotes = typeof lead.notes === "string" ? lead.notes.trim() : "";
          if (rawNotes && !isEngineBoilerplateNote(rawNotes)) {
            userNotes = rawNotes;
          }
          const rawReason = typeof lead.qualification?.reason === "string"
            ? lead.qualification.reason.trim()
            : typeof lead.whyThisLead === "string"
              ? lead.whyThisLead.trim()
              : "";
          if (rawReason) reason = rawReason;
        } catch {}
      }

      if (title || company) {
        decisions.push({
          outcome: row.review_status === "KEEP" ? "KEEP" : "REJECT",
          title: title || undefined,
          company: company || undefined,
          location,
          userNotes,
          reason,
        });
      }
    }
    return decisions;
  } catch (err) {
    console.warn("[db] Failed to read past user decisions:", err);
    return [];
  }
}

export function computeRequirementsFingerprint(
  requirements?: Array<{ id?: string; text?: string; description?: string; acceptableTerms?: string[]; mustMatch?: boolean; importance?: string }>,
): string {
  if (!requirements || requirements.length === 0) {
    return "default";
  }
  const normalized = requirements
    .map((r) => ({
      id: r.id || "",
      text: (r.text || r.description || "").trim().toLowerCase(),
      mustMatch: Boolean(r.mustMatch || r.importance === "hard"),
      acceptableTerms: (r.acceptableTerms || [])
        .map((t) => t.trim().toLowerCase())
        .sort(),
    }))
    .sort((a, b) => (a.id || "").localeCompare(b.id || "") || a.text.localeCompare(b.text));

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(normalized))
    .digest("hex")
    .slice(0, 16);
}

export function upsertCandidateVerdict(input: {
  identityKey: string;
  requirementHash: string;
  verdict: "hard_fail" | "pass";
  reason?: string;
  failedRequirementId?: string;
  evidenceHash?: string;
  qualification?: Record<string, any>;
  ttlDays?: number;
}): void {
  const { identityKey, requirementHash, verdict, reason, failedRequirementId, evidenceHash, qualification, ttlDays = 30 } = input;
  if (!identityKey || !requirementHash) return;
  try {
    const db = getLeadsDb();
    const now = new Date();
    const expires = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);
    getCachedStatement(
      db,
      `
      INSERT INTO candidate_verdicts (
        identity_key, requirement_hash, verdict, reason, failed_requirement_id,
        evidence_hash, qualification_json, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(identity_key, requirement_hash) DO UPDATE SET
        verdict = excluded.verdict,
        reason = excluded.reason,
        failed_requirement_id = excluded.failed_requirement_id,
        evidence_hash = excluded.evidence_hash,
        qualification_json = excluded.qualification_json,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `,
    ).run(
      identityKey,
      requirementHash,
      verdict,
      reason || null,
      failedRequirementId || null,
      evidenceHash || null,
      qualification ? JSON.stringify(qualification) : null,
      now.toISOString(),
      expires.toISOString(),
    );
  } catch (err) {
    console.warn("[db] Failed to upsert candidate verdict:", err);
  }
}

export function getCandidateVerdict(
  identityKey: string,
  requirementHash: string,
  now = new Date(),
): {
  verdict: string;
  reason?: string;
  failedRequirementId?: string;
  evidenceHash?: string;
  qualification?: Record<string, any>;
} | null {
  if (!identityKey || !requirementHash) return null;
  try {
    const row = getCachedStatement(
      getLeadsDb(),
      `
      SELECT verdict, reason, failed_requirement_id AS failedRequirementId,
             evidence_hash AS evidenceHash, qualification_json AS qualificationJson
      FROM candidate_verdicts
      WHERE identity_key = ? AND requirement_hash = ? AND expires_at > ?
    `,
    ).get(identityKey, requirementHash, now.toISOString()) as
      | { verdict: string; reason?: string; failedRequirementId?: string; evidenceHash?: string; qualificationJson?: string }
      | undefined;
    if (!row) return null;
    let qualification: Record<string, any> | undefined;
    try {
      qualification = row.qualificationJson ? JSON.parse(row.qualificationJson) : undefined;
    } catch {}
    return {
      verdict: row.verdict,
      reason: row.reason || undefined,
      failedRequirementId: row.failedRequirementId || undefined,
      evidenceHash: row.evidenceHash || undefined,
      qualification,
    };
  } catch {
    return null;
  }
}

export type StoredCompanyProfile = {
  companyKey: string;
  companyName: string;
  businessModel: string;
  industry: string;
  primaryOffering: string;
  evidenceQuote: string;
  quoteVerified: boolean;
  sourceLength: number;
};

const normalizeCompanyKey = (key: string) => String(key || "").trim().toLowerCase();
const addDaysIso = (now: Date, days: number) => new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();

export function upsertCompanyProfile(profile: StoredCompanyProfile, ttlDays = 90, now = new Date()): void {
  const key = normalizeCompanyKey(profile.companyKey);
  if (!key) return;
  try {
    getCachedStatement(
      getLeadsDb(),
      `
      INSERT INTO company_profiles (
        company_key, company_name, business_model, industry, primary_offering, evidence_quote,
        quote_verified, source_length, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(company_key) DO UPDATE SET
        company_name = excluded.company_name,
        business_model = excluded.business_model,
        industry = excluded.industry,
        primary_offering = excluded.primary_offering,
        evidence_quote = excluded.evidence_quote,
        quote_verified = excluded.quote_verified,
        source_length = excluded.source_length,
        updated_at = excluded.updated_at,
        expires_at = excluded.expires_at
    `,
    ).run(
      key,
      profile.companyName || key,
      profile.businessModel,
      profile.industry || "",
      profile.primaryOffering || "",
      profile.evidenceQuote || "",
      profile.quoteVerified ? 1 : 0,
      Math.max(0, Math.floor(profile.sourceLength || 0)),
      now.toISOString(),
      addDaysIso(now, ttlDays),
    );
  } catch (err) {
    console.warn("[db] Failed to upsert company profile:", err);
  }
}

export function getCompanyProfile(companyKey: string, now = new Date()): StoredCompanyProfile | null {
  const key = normalizeCompanyKey(companyKey);
  if (!key) return null;
  try {
    const row = getCachedStatement(
      getLeadsDb(),
      `SELECT company_key, company_name, business_model, industry, primary_offering, evidence_quote,
              quote_verified, source_length
       FROM company_profiles WHERE company_key = ? AND expires_at > ?`,
    ).get(key, now.toISOString()) as Record<string, any> | undefined;
    if (!row) return null;
    return {
      companyKey: row.company_key,
      companyName: row.company_name,
      businessModel: row.business_model,
      industry: row.industry || "",
      primaryOffering: row.primary_offering,
      evidenceQuote: row.evidence_quote,
      quoteVerified: Number(row.quote_verified) === 1,
      sourceLength: Number(row.source_length || 0),
    };
  } catch {
    return null;
  }
}

export function upsertCompanyAttributionVerdict(
  companyKey: string,
  requirementHash: string,
  result: Record<string, any>,
  sourceLength: number,
  ttlDays = 30,
  now = new Date(),
): void {
  const key = normalizeCompanyKey(companyKey);
  if (!key || !requirementHash) return;
  try {
    getCachedStatement(
      getLeadsDb(),
      `
      INSERT INTO company_attribution_verdicts (company_key, requirement_hash, result_json, source_length, expires_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(company_key, requirement_hash) DO UPDATE SET
        result_json = excluded.result_json,
        source_length = excluded.source_length,
        expires_at = excluded.expires_at
    `,
    ).run(key, requirementHash, JSON.stringify(result), Math.max(0, Math.floor(sourceLength || 0)), addDaysIso(now, ttlDays));
  } catch (err) {
    console.warn("[db] Failed to upsert company attribution verdict:", err);
  }
}

export function getCompanyAttributionVerdict(
  companyKey: string,
  requirementHash: string,
  now = new Date(),
): { result: Record<string, any>; sourceLength: number } | null {
  const key = normalizeCompanyKey(companyKey);
  if (!key || !requirementHash) return null;
  try {
    const row = getCachedStatement(
      getLeadsDb(),
      `SELECT result_json, source_length FROM company_attribution_verdicts
       WHERE company_key = ? AND requirement_hash = ? AND expires_at > ?`,
    ).get(key, requirementHash, now.toISOString()) as { result_json: string; source_length: number } | undefined;
    if (!row) return null;
    return { result: JSON.parse(row.result_json), sourceLength: Number(row.source_length || 0) };
  } catch {
    return null;
  }
}

const normalizeCacheValue = (value?: string) =>
  (value || "").trim().toLowerCase();

const toCacheRow = (row: any): EnrichmentCacheEntry | null => {
  if (!row) return null;
  return {
    id: row.id,
    normalizedUrl: row.normalized_url || undefined,
    linkedinUsername: row.linkedin_username || undefined,
    personName: row.person_name || undefined,
    companyName: row.company_name || undefined,
    publicEmail: row.public_email || undefined,
    evidenceBlock: row.evidence_block,
    scrapeQuality: row.scrape_quality,
    sourceProvider: row.source_provider,
    intentFingerprint: row.intent_fingerprint || undefined,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
};

export function pruneExpiredEnrichmentCache(now = new Date()) {
  const db = getLeadsDb();
  const cutoff = now.toISOString();
  const result = db
    .prepare("DELETE FROM enrichment_cache WHERE expires_at <= ?")
    .run(cutoff);
  return Number(result.changes || 0);
}

export function pruneExpiredProspectContractCache(now = new Date()): number {
  const db = getLeadsDb();
  const cutoff = now.toISOString();
  const result = db
    .prepare("DELETE FROM prospect_contract_cache WHERE expires_at <= ?")
    .run(cutoff);
  return Number(result.changes || 0);
}

/**
 * Prunes the schema v26 knowledge-graph tables by their expires_at columns. These tables
 * had no pruner of their own (only enrichment_cache did), so candidate verdicts, company
 * profiles, and attribution verdicts grew monotonically across sessions (ADR-0013).
 * Returns the total rows removed across the tables.
 */
export function pruneExpiredKnowledgeGraph(now = new Date()) {
  const db = getLeadsDb();
  const cutoff = now.toISOString();
  const verdicts = db
    .prepare("DELETE FROM candidate_verdicts WHERE expires_at <= ?")
    .run(cutoff);
  const companyProfiles = db
    .prepare("DELETE FROM company_profiles WHERE expires_at <= ?")
    .run(cutoff);
  const attribution = db
    .prepare("DELETE FROM company_attribution_verdicts WHERE expires_at <= ?")
    .run(cutoff);
  const contracts = pruneExpiredProspectContractCache(now);
  const accountFacts = tableExists(db, "account_facts")
    ? Number(db.prepare("DELETE FROM account_facts WHERE expires_at <= ?").run(cutoff).changes || 0)
    : 0;
  // Prune only expired provisional accounts not linked by any CRM lead.
  const orphanAccounts =
    tableExists(db, "accounts") && tableExists(db, "leads") && getTableColumns(db, "leads").has("account_id")
      ? Number(
          db
            .prepare(
              `DELETE FROM accounts
               WHERE org_status = 'provisional'
                 AND expires_at <= ?
                 AND NOT EXISTS (SELECT 1 FROM leads WHERE leads.account_id = accounts.account_id)`,
            )
            .run(cutoff).changes || 0,
        )
      : 0;
  return (
    Number(verdicts.changes || 0) +
    Number(companyProfiles.changes || 0) +
    Number(attribution.changes || 0) +
    contracts +
    accountFacts +
    orphanAccounts
  );
}

/**
 * One-time hygiene for rows written before ADR-0013: a session that later completed
 * successfully could keep the error message from an earlier interrupted run (the persist
 * path did not clear it). Terminal sessions no longer need that text.
 */
export function clearStaleSessionErrorMessages(): number {
  const db = getLeadsDb();
  const result = db
    .prepare(
      `UPDATE mining_sessions
       SET error_message = NULL
       WHERE error_message IS NOT NULL
         AND status IN ('success', 'partial_success')`,
    )
    .run();
  return Number(result.changes || 0);
}

export function getEnrichmentCacheEntry(
  lookup: EnrichmentCacheLookup,
  now = new Date(),
) {
  const db = getLeadsDb();
  const cutoff = now.toISOString();
  const normalizedUrl = normalizeCacheValue(lookup.normalizedUrl);
  const linkedinUsername = normalizeCacheValue(lookup.linkedinUsername);
  const personName = normalizeCacheValue(lookup.personName);
  const companyName = normalizeCacheValue(lookup.companyName);

  if (normalizedUrl || linkedinUsername) {
    const row = getCachedStatement(
      db,
      `
      SELECT * FROM enrichment_cache
      WHERE expires_at > ?
        AND scrape_quality IN ('good', 'partial')
        AND (
          (? != '' AND normalized_url = ?)
          OR (? != '' AND linkedin_username = ?)
        )
      ORDER BY created_at DESC
      LIMIT 1
    `,
    ).get(
      cutoff,
      normalizedUrl,
      normalizedUrl,
      linkedinUsername,
      linkedinUsername,
    );
    const match = toCacheRow(row);
    if (match) return match;
  }

  if (personName && companyName) {
    const row = getCachedStatement(
      db,
      `
      SELECT * FROM enrichment_cache
      WHERE expires_at > ?
        AND scrape_quality IN ('good', 'partial')
        AND person_name = ?
        AND company_name = ?
      ORDER BY created_at DESC
      LIMIT 1
    `,
    ).get(cutoff, personName, companyName);
    return toCacheRow(row);
  }

  return null;
}

export function upsertEnrichmentCacheEntry(
  entry: EnrichmentCacheEntry,
  ttlDays = 7,
  now = new Date(),
) {
  if (!entry.evidenceBlock) return null;

  const db = getLeadsDb();
  const createdAt = entry.createdAt || now.toISOString();
  const expiresAt =
    entry.expiresAt ||
    new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
  const normalizedUrl = normalizeCacheValue(entry.normalizedUrl);
  const linkedinUsername = normalizeCacheValue(entry.linkedinUsername);
  const personName = normalizeCacheValue(entry.personName);
  const companyName = normalizeCacheValue(entry.companyName);
  const intentFingerprint = entry.intentFingerprint
    ? entry.intentFingerprint.trim()
    : null;
  const id =
    entry.id ||
    crypto
      .createHash("sha256")
      .update(
        [
          normalizedUrl,
          linkedinUsername,
          personName,
          companyName,
          intentFingerprint,
        ]
          .filter(Boolean)
          .join("|") || crypto.randomUUID(),
      )
      .digest("hex");

  db.prepare(
    `
    INSERT INTO enrichment_cache (
      id,
      normalized_url,
      linkedin_username,
      person_name,
      company_name,
      public_email,
      evidence_block,
      scrape_quality,
      source_provider,
      intent_fingerprint,
      created_at,
      expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      normalized_url = excluded.normalized_url,
      linkedin_username = excluded.linkedin_username,
      person_name = excluded.person_name,
      company_name = excluded.company_name,
      public_email = excluded.public_email,
      evidence_block = excluded.evidence_block,
      scrape_quality = excluded.scrape_quality,
      source_provider = excluded.source_provider,
      intent_fingerprint = excluded.intent_fingerprint,
      created_at = excluded.created_at,
      expires_at = excluded.expires_at
  `,
  ).run(
    id,
    normalizedUrl || null,
    linkedinUsername || null,
    personName || null,
    companyName || null,
    isUsableEmail(entry.publicEmail)
      ? entry.publicEmail.trim().toLowerCase()
      : null,
    entry.evidenceBlock,
    entry.scrapeQuality,
    entry.sourceProvider,
    intentFingerprint,
    createdAt,
    expiresAt,
  );

  if (++pruneEnrichmentCounter % 50 === 0) {
    pruneExpiredEnrichmentCache(now);
  }
  return { ...entry, id, createdAt, expiresAt };
}

export function getIntentCacheEntry(
  normalizedUrl: string,
  intentFingerprint: string,
  now = new Date(),
): EnrichmentCacheEntry | null {
  const db = getLeadsDb();
  const cutoff = now.toISOString();
  const cleanUrl = normalizeCacheValue(normalizedUrl);
  const cleanFp = (intentFingerprint || "").trim();

  if (!cleanUrl || !cleanFp) return null;

  const row = db
    .prepare(
      `
    SELECT * FROM enrichment_cache
    WHERE expires_at > ?
      AND normalized_url = ?
      AND intent_fingerprint = ?
    ORDER BY created_at DESC
    LIMIT 1
  `,
    )
    .get(cutoff, cleanUrl, cleanFp);

  return toCacheRow(row);
}

export function upsertIntentCacheEntry(
  entry: EnrichmentCacheEntry & { intentFingerprint: string },
  ttlDays = 7,
  now = new Date(),
) {
  return upsertEnrichmentCacheEntry(entry, ttlDays, now);
}

export function getIntentCacheEntriesBatch(
  keys: Array<{ normalizedUrl: string; intentFingerprint: string }>,
  now = new Date(),
): Map<string, EnrichmentCacheEntry> {
  const result = new Map<string, EnrichmentCacheEntry>();
  if (!keys.length) return result;

  const validKeys = keys
    .map((k) => ({
      url: normalizeCacheValue(k.normalizedUrl),
      fp: (k.intentFingerprint || "").trim(),
    }))
    .filter((k) => k.url && k.fp);

  if (!validKeys.length) return result;

  const CHUNK_SIZE = 200;
  for (let i = 0; i < validKeys.length; i += CHUNK_SIZE) {
    const chunk = validKeys.slice(i, i + CHUNK_SIZE);
    const urls = Array.from(new Set(chunk.map((k) => k.url)));
    const fps = Array.from(new Set(chunk.map((k) => k.fp)));

    const rows = getLeadsDb()
      .prepare(
        `
      SELECT * FROM enrichment_cache
      WHERE expires_at > ?
        AND normalized_url IN (${urls.map(() => "?").join(",")})
        AND intent_fingerprint IN (${fps.map(() => "?").join(",")})
      ORDER BY created_at DESC
    `,
      )
      .all(now.toISOString(), ...urls, ...fps) as any[];

    for (const row of rows) {
      const entry = toCacheRow(row);
      if (!entry || !entry.normalizedUrl || !row.intent_fingerprint) continue;
      const compoundKey = `${entry.normalizedUrl}::${row.intent_fingerprint}`;
      if (!result.has(compoundKey)) {
        result.set(compoundKey, entry);
      }
    }
  }
  return result;
}

export type SearchCacheEntry = {
  query: string;
  results: any[];
  provider: string;
  createdAt: string;
  expiresAt: string;
};

const SERP_CACHE_FINGERPRINT = "serp_query_cache";

export function getSearchCacheEntry(
  query: string,
  now = new Date(),
): SearchCacheEntry | null {
  const cleanQuery = String(query || "").trim().toLowerCase();
  if (!cleanQuery) return null;
  try {
    const entry = getIntentCacheEntry(
      `serp:${cleanQuery}`,
      SERP_CACHE_FINGERPRINT,
      now,
    );
    if (!entry || !entry.evidenceBlock) return null;
    const parsed = JSON.parse(entry.evidenceBlock);
    if (!Array.isArray(parsed)) return null;
    return {
      query: cleanQuery,
      results: parsed,
      provider: entry.sourceProvider || "brightdata",
      createdAt: entry.createdAt || now.toISOString(),
      expiresAt: entry.expiresAt || now.toISOString(),
    };
  } catch {
    return null;
  }
}

export function upsertSearchCacheEntry(
  query: string,
  results: any[],
  provider: "brightdata" | "tavily" | "brightdata_search" | "site_probe" = "brightdata",
  ttlDays = 7,
  now = new Date(),
): void {
  const cleanQuery = String(query || "").trim().toLowerCase();
  if (!cleanQuery || !Array.isArray(results) || results.length === 0) return;
  try {
    upsertIntentCacheEntry(
      {
        normalizedUrl: `serp:${cleanQuery}`,
        evidenceBlock: JSON.stringify(results),
        scrapeQuality: "good",
        sourceProvider: provider,
        intentFingerprint: SERP_CACHE_FINGERPRINT,
      },
      ttlDays,
      now,
    );
  } catch {
    // Non-fatal cache write failure
  }
}

export type LlmCacheEntry = {
  response: string;
  usage?: any;
};

export function getLlmCacheEntry(
  promptHash: string,
  now = new Date(),
): LlmCacheEntry | null {
  try {
    const db = getLeadsDb();
    const row = db
      .prepare(
        "SELECT response, usage_json, expires_at FROM llm_completion_cache WHERE prompt_hash = ?",
      )
      .get(promptHash) as
      | { response: string; usage_json?: string; expires_at: string }
      | undefined;
    if (!row) return null;
    if (new Date(row.expires_at).getTime() < now.getTime()) {
      return null;
    }
    let usage: any = undefined;
    if (row.usage_json) {
      try {
        const raw = JSON.parse(row.usage_json);
        if (raw && typeof raw === "object") {
          const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? 0);
          const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? 0);
          const totalTokens = Number(raw.totalTokens ?? raw.total_tokens ?? (inputTokens + outputTokens));
          usage = {
            ...raw,
            inputTokens,
            outputTokens,
            totalTokens,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            total_tokens: totalTokens,
          };
        }
      } catch {}
    }
    return { response: row.response, usage };
  } catch {
    return null;
  }
}

export function upsertLlmCacheEntry(
  promptHash: string,
  provider: string,
  model: string,
  response: string,
  usage?: any,
  ttlHours = 24,
  now = new Date(),
): void {
  try {
    const db = getLeadsDb();
    const expiresAt = new Date(
      now.getTime() + ttlHours * 3600 * 1000,
    ).toISOString();
    db.prepare(
      `
      INSERT INTO llm_completion_cache (prompt_hash, provider, model, response, usage_json, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(prompt_hash) DO UPDATE SET
        provider = excluded.provider,
        model = excluded.model,
        response = excluded.response,
        usage_json = excluded.usage_json,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `,
    ).run(
      promptHash,
      provider,
      model,
      response,
      usage ? JSON.stringify(usage) : null,
      now.toISOString(),
      expiresAt,
    );
  } catch {
    // Non-fatal cache write failure
  }
}

export function purgeLlmCacheExpired(now = new Date()): number {
  try {
    const db = getLeadsDb();
    const result = db
      .prepare("DELETE FROM llm_completion_cache WHERE expires_at < ?")
      .run(now.toISOString());
    return Number((result as any)?.changes || 0);
  } catch {
    return 0;
  }
}

/**
 * Batch positive-cache lookup: one query for many targets. Returns a map
 * keyed by both normalized_url and linkedin_username forms pointing at the
 * best (newest) entry per key. Semantically equivalent to calling
 * getEnrichmentCacheEntry per lookup, minus the N+1 round-trips.
 */
export function getEnrichmentCacheEntriesBatch(
  lookups: EnrichmentCacheLookup[],
  now = new Date(),
): Map<string, EnrichmentCacheEntry> {
  const result = new Map<string, EnrichmentCacheEntry>();
  if (!lookups.length) return result;

  const CHUNK_SIZE = 200;
  for (let i = 0; i < lookups.length; i += CHUNK_SIZE) {
    const chunk = lookups.slice(i, i + CHUNK_SIZE);
    const urls = Array.from(
      new Set(
        chunk.map((l) => normalizeCacheValue(l.normalizedUrl)).filter(Boolean),
      ),
    );
    const usernames = Array.from(
      new Set(
        chunk
          .map((l) => normalizeCacheValue(l.linkedinUsername))
          .filter(Boolean),
      ),
    );
    if (!urls.length && !usernames.length) continue;

    const clauses: string[] = [];
    const params: any[] = [now.toISOString()];
    if (urls.length) {
      clauses.push(`normalized_url IN (${urls.map(() => "?").join(",")})`);
      params.push(...urls);
    }
    if (usernames.length) {
      clauses.push(
        `linkedin_username IN (${usernames.map(() => "?").join(",")})`,
      );
      params.push(...usernames);
    }

    const rows = getLeadsDb()
      .prepare(
        `
        SELECT * FROM enrichment_cache
        WHERE expires_at > ?
          AND scrape_quality IN ('good', 'partial')
          AND (${clauses.join(" OR ")})
        ORDER BY created_at DESC
      `,
      )
      .all(...params) as any[];

    for (const row of rows) {
      const entry = toCacheRow(row);
      if (!entry) continue;
      // Rows are newest-first; first write per key wins.
      if (entry.normalizedUrl && !result.has(entry.normalizedUrl)) {
        result.set(entry.normalizedUrl, entry);
      }
      if (entry.linkedinUsername && !result.has(entry.linkedinUsername)) {
        result.set(entry.linkedinUsername, entry);
      }
    }
  }
  return result;
}

/**
 * Batch negative-cache lookup: one query for many targets, keyed the same way
 * as getEnrichmentCacheEntriesBatch.
 */
export function getNegativeEnrichmentCacheEntriesBatch(
  lookups: EnrichmentCacheLookup[],
  now = new Date(),
  sourceProvider = "brightdata",
): Map<string, EnrichmentCacheEntry> {
  const result = new Map<string, EnrichmentCacheEntry>();
  if (!lookups.length) return result;

  const CHUNK_SIZE = 200;
  for (let i = 0; i < lookups.length; i += CHUNK_SIZE) {
    const chunk = lookups.slice(i, i + CHUNK_SIZE);
    const urls = Array.from(
      new Set(
        chunk.map((l) => normalizeCacheValue(l.normalizedUrl)).filter(Boolean),
      ),
    );
    const usernames = Array.from(
      new Set(
        chunk
          .map((l) => normalizeCacheValue(l.linkedinUsername))
          .filter(Boolean),
      ),
    );
    if (!urls.length && !usernames.length) continue;

    const clauses: string[] = [];
    const params: any[] = [now.toISOString(), sourceProvider];
    if (urls.length) {
      clauses.push(`normalized_url IN (${urls.map(() => "?").join(",")})`);
      params.push(...urls);
    }
    if (usernames.length) {
      clauses.push(
        `linkedin_username IN (${usernames.map(() => "?").join(",")})`,
      );
      params.push(...usernames);
    }

    const rows = getLeadsDb()
      .prepare(
        `
        SELECT * FROM enrichment_cache
        WHERE expires_at > ?
          AND scrape_quality = 'bad'
          AND source_provider = ?
          AND (${clauses.join(" OR ")})
        ORDER BY created_at DESC
      `,
      )
      .all(...params) as any[];

    for (const row of rows) {
      const entry = toCacheRow(row);
      if (!entry) continue;
      if (entry.normalizedUrl && !result.has(entry.normalizedUrl)) {
        result.set(entry.normalizedUrl, entry);
      }
      if (entry.linkedinUsername && !result.has(entry.linkedinUsername)) {
        result.set(entry.linkedinUsername, entry);
      }
    }
  }
  return result;
}

export function getNegativeEnrichmentCacheEntry(
  lookup: EnrichmentCacheLookup,
  now = new Date(),
  sourceProvider = "brightdata",
) {
  const db = getLeadsDb();
  const cutoff = now.toISOString();
  const normalizedUrl = normalizeCacheValue(lookup.normalizedUrl);
  const linkedinUsername = normalizeCacheValue(lookup.linkedinUsername);

  if (normalizedUrl || linkedinUsername) {
    const row = db
      .prepare(
        `
      SELECT * FROM enrichment_cache
      WHERE expires_at > ?
        AND scrape_quality = 'bad'
        AND source_provider = ?
        AND (
          (? != '' AND normalized_url = ?)
          OR (? != '' AND linkedin_username = ?)
        )
      ORDER BY created_at DESC
      LIMIT 1
    `,
      )
      .get(
        cutoff,
        sourceProvider,
        normalizedUrl,
        normalizedUrl,
        linkedinUsername,
        linkedinUsername,
      );
    const match = toCacheRow(row);
    if (match) return match;
  }

  return null;
}

export function upsertNegativeEnrichmentCacheEntry(
  entry: EnrichmentCacheEntry,
  ttlHours = 24,
  now = new Date(),
) {
  let effectiveHours = ttlHours;
  const anyEntry = entry as any;
  const reason = String(anyEntry.rawPayload?.error || anyEntry.rawPayload?.reason || entry.evidenceBlock || '').toLowerCase();
  const isTransient = /rate.?limit|429|timeout|etimedout|econnreset|5\d\d|service unavailable|overloaded/i.test(reason);

  if (isTransient) {
    // If transient error, only cache for 15 minutes (0.25 hours) instead of 24h/14d
    effectiveHours = Math.min(ttlHours, 0.25);
  }

  return upsertEnrichmentCacheEntry(
    {
      ...entry,
      scrapeQuality: "bad",
      sourceProvider: entry.sourceProvider || "brightdata",
    },
    effectiveHours / 24,
    now,
  );
}

/** Resumable checkpoints older than this many days (default 30) are cleared. */
function resumableCheckpointCutoffIso(): string {
  const configured = Number(process.env.MINING_CHECKPOINT_RETENTION_DAYS);
  const days = Number.isFinite(configured) && configured > 0 ? configured : 30;
  return new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
}

export function insertSearchLog(log: any) {
  try {
    const db = getLeadsDb();
    const insertStmt = getCachedStatement(
      db,
      `
      INSERT INTO search_logs (
        id,
        timestamp,
        prompt,
        generated_queries,
        status,
        error_message,
        raw_results_count,
        leads_found,
        detailed_logs,
        debug_logs,
        trace_events,
        provider_summary,
        cost_summary,
        phase_timeline,
        schema_version
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        timestamp = excluded.timestamp,
        prompt = excluded.prompt,
        generated_queries = excluded.generated_queries,
        status = excluded.status,
        error_message = excluded.error_message,
        raw_results_count = excluded.raw_results_count,
        leads_found = excluded.leads_found,
        detailed_logs = excluded.detailed_logs,
        debug_logs = excluded.debug_logs,
        trace_events = excluded.trace_events,
        provider_summary = excluded.provider_summary,
        cost_summary = excluded.cost_summary,
        phase_timeline = excluded.phase_timeline,
        schema_version = excluded.schema_version
    `,
    );
    insertStmt.run(
      log.id,
      log.timestamp,
      log.prompt,
      JSON.stringify(log.generatedQueries || []),
      log.status,
      log.errorMessage || "",
      log.rawResultsCount || 0,
      log.leadsFound || 0,
      log.detailedLogs || "",
      log.debugLogs || "",
      JSON.stringify(log.traceEvents || []),
      JSON.stringify(log.providerSummary || {}),
      JSON.stringify(log.costSummary || {}),
      JSON.stringify(log.phaseTimeline || []),
      Number(log.schemaVersion || 1),
    );

    const retentionLimit = clampSearchLogRetentionLimit();
    const cullStmt = getCachedStatement(
      db,
      `
      DELETE FROM search_logs
      WHERE id NOT IN (
        SELECT id FROM search_logs
        ORDER BY timestamp DESC
        LIMIT ?
      )
    `,
    );
    cullStmt.run(retentionLimit);

    // P12: Prune llm_stage_logs beyond retention. Only logs tied to a pruned
    // search log are removed by membership; orphan logs (e.g. agent-brain runs
    // with no search-log row) are kept for a week so a live session does not
    // lose its stage logs mid-run.
    const stageLogCutoffIso = new Date(
      Date.now() - 7 * 24 * 3600 * 1000,
    ).toISOString();
    getCachedStatement(
      db,
      `
      DELETE FROM llm_stage_logs
      WHERE (
        search_log_id IS NOT NULL AND search_log_id NOT IN (
          SELECT id FROM search_logs
          ORDER BY timestamp DESC
          LIMIT ?
        )
      ) OR (
        search_log_id IS NULL AND created_at < ?
      )
    `,
    ).run(retentionLimit, stageLogCutoffIso);

    // Finished sessions follow the search-log retention count. Resumable sessions
    // (interrupted/error/cancelled, see readResumableMiningSessions) keep their checkpoint
    // until the user resumes or deletes them, or until it ages past the resume horizon.
    getCachedStatement(
      db,
      `
      UPDATE mining_sessions
      SET checkpoint_json = NULL
      WHERE status IN ('success', 'partial_success')
        AND checkpoint_json IS NOT NULL
        AND id NOT IN (
          SELECT id FROM mining_sessions
          ORDER BY updated_at DESC
          LIMIT ?
        )
    `,
    ).run(retentionLimit);

    getCachedStatement(
      db,
      `
      UPDATE mining_sessions
      SET checkpoint_json = NULL
      WHERE status IN ('interrupted', 'error', 'cancelled')
        AND checkpoint_json IS NOT NULL
        AND updated_at < ?
    `,
    ).run(resumableCheckpointCutoffIso());
  } catch (err) {
    console.error("Failed to write search log to DB:", err);
  }
}

const parseJSONField = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== "string" || !value.trim()) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

const toSearchLogRecord = (row: any) => ({
  id: row.id,
  timestamp: row.timestamp,
  prompt: row.prompt,
  generatedQueries: parseJSONField<string[]>(row.generated_queries, []),
  status: row.status,
  errorMessage: row.error_message,
  rawResultsCount: Number(row.raw_results_count || 0),
  leadsFound: Number(row.leads_found || 0),
  detailedLogs: row.detailed_logs || "",
  debugLogs: row.debug_logs || "",
  traceEvents: parseJSONField<any[]>(row.trace_events, []),
  providerSummary: parseJSONField<Record<string, any>>(
    row.provider_summary,
    {},
  ),
  costSummary: parseJSONField<Record<string, any>>(row.cost_summary, {}),
  phaseTimeline: parseJSONField<any[]>(row.phase_timeline, []),
  schemaVersion: Number(row.schema_version || 1),
});

export function readSearchLogs(limit = 30) {
  const rows = getLeadsDb()
    .prepare(
      "SELECT id, timestamp, prompt, generated_queries, status, error_message, raw_results_count, leads_found, detailed_logs, debug_logs, trace_events, provider_summary, cost_summary, phase_timeline, schema_version FROM search_logs ORDER BY timestamp DESC LIMIT ?",
    )
    .all(limit) as any[];
  return rows.map(toSearchLogRecord);
}

/**
 * List view for the session history: the light columns only. detailed_logs / debug_logs /
 * trace_events are ~430KB per row and the history route drops them, so reading them cost
 * ~10MB of SQLite work per dialog open for nothing (ADR-0013).
 */
export function readSearchLogDigests(limit = 30) {
  const rows = getLeadsDb()
    .prepare(
      "SELECT id, timestamp, prompt, generated_queries, status, error_message, raw_results_count, leads_found, provider_summary, cost_summary, phase_timeline, schema_version FROM search_logs ORDER BY timestamp DESC LIMIT ?",
    )
    .all(limit) as any[];
  return rows.map(toSearchLogRecord);
}

export function readSearchLogById(id: string) {
  const row = getLeadsDb()
    .prepare("SELECT * FROM search_logs WHERE id = ?")
    .get(id) as any | undefined;
  return row ? toSearchLogRecord(row) : null;
}

export function insertLlmStageLog(entry: LlmStageLogEntry) {
  try {
    const db = getLeadsDb();
    const insertStmt = getCachedStatement(
      db,
      `
      INSERT INTO llm_stage_logs (
        id, search_log_id, stage, round, status,
        input_tokens, output_tokens, latency_ms, queue_wait_ms,
        cost_usd, reasoning_tokens, cached_tokens, prompt_version,
        model_name, provider, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    );
    insertStmt.run(
      crypto.randomUUID(),
      entry.searchLogId || null,
      entry.stage || "unknown",
      Number(entry.round || 1),
      entry.status || "unknown",
      Number(entry.inputTokens || 0),
      Number(entry.outputTokens || 0),
      Number(entry.latencyMs || 0),
      Number(entry.queueWaitMs || 0),
      Number(entry.costUsd || 0),
      Number(entry.reasoningTokens || 0),
      Number(entry.cachedTokens || 0),
      entry.promptVersion || null,
      entry.modelName || null,
      entry.provider || "llm",
      entry.createdAt || new Date().toISOString(),
    );
  } catch (error) {
    console.warn("Failed to insert llm_stage_log:", error);
  }
}

/**
 * Per-session stage logs are embedded whole in the token-stats payload, so an unbounded
 * read made a long run serialise thousands of rows into one response. Cap the per-session
 * branch (the unfiltered branch is already capped at 500) and report whether rows were
 * dropped so callers can tell the client.
 */
const PER_SESSION_STAGE_LOG_LIMIT = 2000;

function readLlmStageLogsPage(searchLogId: string): {
  logs: LlmStageLogEntry[];
  truncated: boolean;
} {
  const db = getLeadsDb();
  // One extra row tells us whether the cap actually dropped anything.
  const rows = db
    .prepare(
      "SELECT * FROM llm_stage_logs WHERE search_log_id = ? ORDER BY created_at ASC LIMIT ?",
    )
    .all(searchLogId, PER_SESSION_STAGE_LOG_LIMIT + 1) as any[];
  const truncated = rows.length > PER_SESSION_STAGE_LOG_LIMIT;
  return {
    logs: (
      truncated ? rows.slice(0, PER_SESSION_STAGE_LOG_LIMIT) : rows
    ).map(mapLlmStageLogRow),
    truncated,
  };
}

export function readLlmStageLogs(searchLogId?: string): LlmStageLogEntry[] {
  const db = getLeadsDb();
  if (searchLogId) {
    return readLlmStageLogsPage(searchLogId).logs;
  }
  const rows = db
    .prepare("SELECT * FROM llm_stage_logs ORDER BY created_at DESC LIMIT 500")
    .all() as any[];
  return rows.map(mapLlmStageLogRow);
}

function mapLlmStageLogRow(row: any): LlmStageLogEntry {
  return {
    searchLogId: row.search_log_id || undefined,
    stage: row.stage,
    round: Number(row.round || 1),
    status: row.status,
    inputTokens: Number(row.input_tokens || 0),
    outputTokens: Number(row.output_tokens || 0),
    latencyMs: Number(row.latency_ms || 0),
    queueWaitMs: Number(row.queue_wait_ms || 0),
    costUsd: Number(row.cost_usd || 0),
    reasoningTokens: Number(row.reasoning_tokens || 0),
    cachedTokens: Number(row.cached_tokens || 0),
    promptVersion: row.prompt_version || undefined,
    modelName: row.model_name || undefined,
    provider: row.provider || undefined,
    createdAt: row.created_at,
  };
}

export type MiningSessionTokenStats = {
  sessionId: string;
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalLatencyMs: number;
  estimatedCostUsd: number;
  stages: Record<
    string,
    {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      latencyMs: number;
      avgLatencyMs: number;
    }
  >;
  models: Record<
    string,
    {
      calls: number;
      tokens: number;
    }
  >;
  logs: LlmStageLogEntry[];
  /** True when the per-session log read hit PER_SESSION_STAGE_LOG_LIMIT and dropped rows. */
  truncated: boolean;
};

export function readMiningSessionTokenStats(sessionId: string): MiningSessionTokenStats {
  const { logs, truncated } = readLlmStageLogsPage(sessionId);
  let totalInput = 0;
  let totalOutput = 0;
  let totalLatency = 0;
  const stages: MiningSessionTokenStats["stages"] = {};
  const models: MiningSessionTokenStats["models"] = {};

  for (const log of logs) {
    const inTok = Number(log.inputTokens || 0);
    const outTok = Number(log.outputTokens || 0);
    const lat = Number(log.latencyMs || 0);

    totalInput += inTok;
    totalOutput += outTok;
    totalLatency += lat;

    const stageKey = log.stage || "unknown";
    if (!stages[stageKey]) {
      stages[stageKey] = {
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 0,
        avgLatencyMs: 0,
      };
    }
    stages[stageKey].calls++;
    stages[stageKey].inputTokens += inTok;
    stages[stageKey].outputTokens += outTok;
    stages[stageKey].totalTokens += inTok + outTok;
    stages[stageKey].latencyMs += lat;

    const modelKey = log.modelName || log.provider || "default";
    if (!models[modelKey]) {
      models[modelKey] = { calls: 0, tokens: 0 };
    }
    models[modelKey].calls++;
    models[modelKey].tokens += inTok + outTok;
  }

  for (const s of Object.values(stages)) {
    s.avgLatencyMs = s.calls > 0 ? Math.round(s.latencyMs / s.calls) : 0;
  }

  // Sum the per-call cost that was actually recorded; a hardcoded $/M rate
  // ignored provider/model pricing and contradicted logs[].costUsd.
  const estimatedCostUsd = logs.reduce(
    (sum, log) => sum + Number(log.costUsd || 0),
    0,
  );

  return {
    sessionId,
    totalCalls: logs.length,
    totalInputTokens: totalInput,
    totalOutputTokens: totalOutput,
    totalTokens: totalInput + totalOutput,
    totalLatencyMs: totalLatency,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(4)),
    stages,
    models,
    logs,
    truncated,
  };
}

export function getProspectContractCache(
  cacheKey: string,
  policyVersion: string,
): any | null {
  try {
    const db = getLeadsDb();
    const row = db
      .prepare(
        `
      SELECT contract_json FROM prospect_contract_cache
      WHERE cache_key = ? AND policy_version = ? AND expires_at > ?
    `,
      )
      .get(cacheKey, policyVersion, new Date().toISOString()) as
      | { contract_json?: string }
      | undefined;
    return row?.contract_json ? JSON.parse(row.contract_json) : null;
  } catch (error) {
    return null;
  }
}

export function getRecentProspectContractByBrief(
  rawBrief: string,
  policyVersion?: string,
): any | null {
  try {
    const db = getLeadsDb();
    const nowIso = new Date().toISOString();
    const row = (
      policyVersion
        ? db
            .prepare(
              `SELECT contract_json FROM prospect_contract_cache WHERE raw_brief = ? AND policy_version = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
            )
            .get(rawBrief, policyVersion, nowIso)
        : db
            .prepare(
              `SELECT contract_json FROM prospect_contract_cache WHERE raw_brief = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
            )
            .get(rawBrief, nowIso)
    ) as { contract_json?: string } | undefined;
    return row?.contract_json ? JSON.parse(row.contract_json) : null;
  } catch (error) {
    return null;
  }
}

export function upsertProspectContractCache(
  cacheKey: string,
  rawBrief: string,
  policyVersion: string,
  contract: any,
  ttlDays = 7,
) {
  try {
    const db = getLeadsDb();
    const createdAt = new Date();
    const expiresAt = new Date(
      createdAt.getTime() +
        Math.min(Math.max(ttlDays, 1), 30) * 24 * 60 * 60 * 1000,
    );
    db.prepare(
      `
      INSERT INTO prospect_contract_cache (cache_key, raw_brief, policy_version, contract_json, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        raw_brief = excluded.raw_brief,
        policy_version = excluded.policy_version,
        contract_json = excluded.contract_json,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `,
    ).run(
      cacheKey,
      rawBrief.slice(0, 2000),
      policyVersion,
      JSON.stringify(contract),
      createdAt.toISOString(),
      expiresAt.toISOString(),
    );
  } catch (error) {
    console.warn("[db] Failed to cache prospect contract:", error);
  }
}

export type SavedSearchRecord = {
  id: string;
  name: string;
  query: string;
  spec: Record<string, unknown>;
  mode: string;
  maxPerCompany: number;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
};

const toSavedSearchRecord = (row: any): SavedSearchRecord => ({
  id: row.id,
  name: row.name,
  query: row.query,
  spec: parseJSONField<Record<string, unknown>>(row.spec_json, {}),
  mode: row.mode,
  maxPerCompany: Math.max(1, Number(row.max_per_company || 2)),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastRunAt: row.last_run_at || undefined,
});

export function readSavedSearches(limit = 50) {
  const rows = getLeadsDb()
    .prepare(
      `
    SELECT * FROM saved_searches ORDER BY updated_at DESC LIMIT ?
  `,
    )
    .all(Math.min(Math.max(Math.floor(limit) || 50, 1), 100)) as any[];
  return rows.map(toSavedSearchRecord);
}

export function readSavedSearchById(id: string) {
  const row = getLeadsDb()
    .prepare("SELECT * FROM saved_searches WHERE id = ?")
    .get(id) as any | undefined;
  return row ? toSavedSearchRecord(row) : null;
}

export function upsertSavedSearch(
  input: Omit<
    SavedSearchRecord,
    "id" | "createdAt" | "updatedAt" | "lastRunAt"
  > & { id?: string },
) {
  const db = getLeadsDb();
  const now = new Date().toISOString();
  const existing = input.id ? readSavedSearchById(input.id) : null;
  const record: SavedSearchRecord = {
    id: input.id || crypto.randomUUID(),
    name: String(input.name || "")
      .trim()
      .slice(0, 120),
    query: String(input.query || "")
      .trim()
      .slice(0, 1000),
    spec: input.spec && typeof input.spec === "object" ? input.spec : {},
    mode: String(input.mode || "person_first")
      .trim()
      .slice(0, 40),
    maxPerCompany: Math.min(
      Math.max(Math.floor(Number(input.maxPerCompany) || 2), 1),
      10,
    ),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    lastRunAt: existing?.lastRunAt,
  };
  if (!record.name || !record.query)
    throw new Error("A saved search needs a name and a query.");

  db.prepare(
    `
    INSERT INTO saved_searches (
      id, name, query, spec_json, mode, max_per_company, created_at, updated_at, last_run_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      query = excluded.query,
      spec_json = excluded.spec_json,
      mode = excluded.mode,
      max_per_company = excluded.max_per_company,
      updated_at = excluded.updated_at
  `,
  ).run(
    record.id,
    record.name,
    record.query,
    JSON.stringify(record.spec),
    record.mode,
    record.maxPerCompany,
    record.createdAt,
    record.updatedAt,
    record.lastRunAt || null,
  );
  return record;
}

export function deleteSavedSearch(id: string) {
  return Number(
    getLeadsDb().prepare("DELETE FROM saved_searches WHERE id = ?").run(id)
      .changes || 0,
  );
}

export function markSavedSearchRun(id: string, now = new Date().toISOString()) {
  getLeadsDb()
    .prepare(
      `
    UPDATE saved_searches SET last_run_at = ?, updated_at = ? WHERE id = ?
  `,
    )
    .run(now, now, id);
}

export function getSavedSearchExcludeList(id: string): string[] {
  try {
    const row = getLeadsDb()
      .prepare("SELECT exclude_list_json FROM saved_searches WHERE id = ?")
      .get(id) as { exclude_list_json?: string } | undefined;
    if (!row?.exclude_list_json) return [];
    const parsed = JSON.parse(row.exclude_list_json);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function updateSavedSearchExcludeList(
  id: string,
  newIdentities: string[],
  maxLimit = 5000,
) {
  try {
    const existing = getSavedSearchExcludeList(id);
    const set = new Set(existing);
    for (const identity of newIdentities) {
      if (identity && typeof identity === "string") {
        set.add(identity.trim().toLowerCase());
      }
    }
    const combined = Array.from(set).slice(-maxLimit);
    getLeadsDb()
      .prepare(
        "UPDATE saved_searches SET exclude_list_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(combined), new Date().toISOString(), id);
  } catch (error) {
    console.warn("Failed to update saved search exclude list:", error);
  }
}

export type QueryPerformanceUpdate = {
  domainCluster?: string;
  scopeKey?: string;
  family?: string;
  lane?: string;
  provider?: string;
  runs?: number;
  rawCandidates?: number;
  uniqueCandidates?: number;
  extractedCandidates?: number;
  acceptedCandidates?: number;
  duplicateCandidates?: number;
  outcomeRuns?: number;
  qualifiedCandidates?: number;
  rescuedCandidates?: number;
  returnedCandidates?: number;
  judgedCandidates?: number;
  hardFailedCandidates?: number;
  unknownCandidates?: number;
  searchLatencyMs?: number;
  providerUnits?: number;
  requirementFailDigest?: string;
};

export function recordQueryPerformance(update: QueryPerformanceUpdate) {
  const domainCluster = String(update.domainCluster || "global").trim().toLowerCase().slice(0, 80) || "global";
  const family = String(update.family || "general").slice(0, 80);
  const lane = String(update.lane || "person").slice(0, 80);
  const provider = String(update.provider || "tavily").slice(0, 80);
  const scopeKey = update.scopeKey && update.scopeKey.includes("|")
    ? update.scopeKey.toLowerCase()
    : [domainCluster !== "global" ? domainCluster : "", family, lane, provider].filter(Boolean).join("|").toLowerCase();

  const db = getLeadsDb();
  let effectiveDigest = update.requirementFailDigest || null;
  if (effectiveDigest) {
    const existingRow = getCachedStatement(
      db,
      `SELECT requirement_fail_digest FROM query_performance WHERE scope_key = ?`,
    ).get(scopeKey) as { requirement_fail_digest?: string | null } | undefined;
    const existingRaw = existingRow?.requirement_fail_digest;
    const merged: Record<string, any> = {};
    if (existingRaw) {
      let parsedWhole: unknown = null;
      try {
        parsedWhole = JSON.parse(existingRaw);
      } catch {
        parsedWhole = null;
      }
      if (
        parsedWhole &&
        typeof parsedWhole === "object" &&
        !Array.isArray(parsedWhole)
      ) {
        Object.assign(merged, parsedWhole);
      } else {
        // Legacy: '; '-delimited concatenated JSON objects written by early
        // recordQueryPerformance versions. Preserve every segment (later
        // segments override earlier keys) before applying the additive digest.
        for (const seg of existingRaw.split(";")) {
          const trimmed = seg.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              Object.assign(merged, parsed);
            }
          } catch {
            /* ignore non-JSON segment */
          }
        }
      }
    }
    if (effectiveDigest) {
      try {
        const parsed = JSON.parse(effectiveDigest);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            merged[k] = (merged[k] || 0) + Number(v || 0);
          }
        }
      } catch {}
    }
    if (Object.keys(merged).length > 0) {
      let serialized = JSON.stringify(merged);
      if (serialized.length > 2000) {
        const sortedEntries = Object.entries(merged).sort(
          (a, b) => Number(b[1] || 0) - Number(a[1] || 0),
        );
        const bounded: Record<string, any> = {};
        for (const [k, v] of sortedEntries) {
          bounded[k] = v;
          const candidateStr = JSON.stringify(bounded);
          if (candidateStr.length > 2000) {
            delete bounded[k];
            break;
          }
          serialized = candidateStr;
        }
      }
      effectiveDigest = serialized;
    }
  }

  getCachedStatement(
    db,
    `
    INSERT INTO query_performance (
      scope_key, domain_cluster, family, lane, provider, runs, raw_candidates, unique_candidates,
      extracted_candidates, accepted_candidates, duplicate_candidates, outcome_runs,
      qualified_candidates, rescued_candidates, returned_candidates, search_latency_ms,
      provider_units, judged_candidates, hard_failed_candidates, unknown_candidates,
      requirement_fail_digest, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_key) DO UPDATE SET
      domain_cluster = excluded.domain_cluster,
      runs = CASE WHEN excluded.runs > 0 THEN CAST(ROUND(query_performance.runs * 0.95 + excluded.runs) AS INTEGER) ELSE query_performance.runs END,
      raw_candidates = CASE WHEN excluded.runs > 0 THEN CAST(ROUND(query_performance.raw_candidates * 0.95 + excluded.raw_candidates) AS INTEGER) ELSE query_performance.raw_candidates END,
      unique_candidates = CASE WHEN excluded.runs > 0 THEN CAST(ROUND(query_performance.unique_candidates * 0.95 + excluded.unique_candidates) AS INTEGER) ELSE query_performance.unique_candidates END,
      extracted_candidates = CASE WHEN excluded.runs > 0 THEN CAST(ROUND(query_performance.extracted_candidates * 0.95 + excluded.extracted_candidates) AS INTEGER) ELSE query_performance.extracted_candidates END,
      accepted_candidates = CASE WHEN excluded.runs > 0 THEN CAST(ROUND(query_performance.accepted_candidates * 0.95 + excluded.accepted_candidates) AS INTEGER) ELSE query_performance.accepted_candidates END,
      duplicate_candidates = CASE WHEN excluded.runs > 0 THEN CAST(ROUND(query_performance.duplicate_candidates * 0.95 + excluded.duplicate_candidates) AS INTEGER) ELSE query_performance.duplicate_candidates END,
      outcome_runs = CASE WHEN (excluded.runs > 0 OR excluded.outcome_runs > 0) THEN CAST(ROUND(query_performance.outcome_runs * 0.95 + excluded.outcome_runs) AS INTEGER) ELSE query_performance.outcome_runs END,
      qualified_candidates = CASE WHEN (excluded.runs > 0 OR excluded.outcome_runs > 0) THEN CAST(ROUND(query_performance.qualified_candidates * 0.95 + excluded.qualified_candidates) AS INTEGER) ELSE query_performance.qualified_candidates END,
      rescued_candidates = CASE WHEN (excluded.runs > 0 OR excluded.outcome_runs > 0) THEN CAST(ROUND(query_performance.rescued_candidates * 0.95 + excluded.rescued_candidates) AS INTEGER) ELSE query_performance.rescued_candidates END,
      returned_candidates = CASE WHEN (excluded.runs > 0 OR excluded.outcome_runs > 0) THEN CAST(ROUND(query_performance.returned_candidates * 0.95 + excluded.returned_candidates) AS INTEGER) ELSE query_performance.returned_candidates END,
      search_latency_ms = CASE WHEN excluded.search_latency_ms > 0 THEN CAST(ROUND(query_performance.search_latency_ms * 0.95 + excluded.search_latency_ms) AS INTEGER) ELSE query_performance.search_latency_ms END,
      provider_units = CASE WHEN excluded.runs > 0 THEN CAST(ROUND(query_performance.provider_units * 0.95 + excluded.provider_units) AS INTEGER) ELSE query_performance.provider_units END,
      judged_candidates = CASE WHEN (excluded.runs > 0 OR excluded.outcome_runs > 0) THEN CAST(ROUND(query_performance.judged_candidates * 0.95 + excluded.judged_candidates) AS INTEGER) ELSE query_performance.judged_candidates END,
      hard_failed_candidates = CASE WHEN (excluded.runs > 0 OR excluded.outcome_runs > 0) THEN CAST(ROUND(query_performance.hard_failed_candidates * 0.95 + excluded.hard_failed_candidates) AS INTEGER) ELSE query_performance.hard_failed_candidates END,
      unknown_candidates = CASE WHEN (excluded.runs > 0 OR excluded.outcome_runs > 0) THEN CAST(ROUND(query_performance.unknown_candidates * 0.95 + excluded.unknown_candidates) AS INTEGER) ELSE query_performance.unknown_candidates END,
      requirement_fail_digest = CASE
        WHEN excluded.requirement_fail_digest IS NOT NULL AND excluded.requirement_fail_digest != ''
         AND query_performance.requirement_fail_digest IS NOT NULL AND query_performance.requirement_fail_digest != ''
         AND json_valid(query_performance.requirement_fail_digest)
         AND json_valid(excluded.requirement_fail_digest)
          THEN substr(json_patch(query_performance.requirement_fail_digest, excluded.requirement_fail_digest), 1, 2000)
        ELSE COALESCE(excluded.requirement_fail_digest, query_performance.requirement_fail_digest)
      END,
      updated_at = excluded.updated_at
  `,
  ).run(
    scopeKey,
    domainCluster,
    family,
    lane,
    provider,
    Math.max(0, Math.floor(update.runs ?? 1)),
    Math.max(0, Math.floor(update.rawCandidates || 0)),
    Math.max(0, Math.floor(update.uniqueCandidates || 0)),
    Math.max(0, Math.floor(update.extractedCandidates || 0)),
    Math.max(0, Math.floor(update.acceptedCandidates || 0)),
    Math.max(0, Math.floor(update.duplicateCandidates || 0)),
    Math.max(0, Math.floor(update.outcomeRuns || 0)),
    Math.max(0, Math.floor(update.qualifiedCandidates || 0)),
    Math.max(0, Math.floor(update.rescuedCandidates || 0)),
    Math.max(0, Math.floor(update.returnedCandidates || 0)),
    Math.max(0, Math.floor(update.searchLatencyMs || 0)),
    Math.max(0, Math.floor(update.providerUnits || 0)),
    Math.max(0, Math.floor(update.judgedCandidates || 0)),
    Math.max(0, Math.floor(update.hardFailedCandidates || 0)),
    Math.max(0, Math.floor(update.unknownCandidates || 0)),
    effectiveDigest,
    new Date().toISOString(),
  );
}

export function recordQueryPerformanceBatch(updates: QueryPerformanceUpdate[]) {
  if (!updates || updates.length === 0) return;
  const db = getLeadsDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const update of updates) {
      recordQueryPerformance(update);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* no-op */
    }
    throw error;
  }
}

export function readQueryPerformance(limit = 100, domainCluster?: string) {
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 100, 1), 500);
  const db = getLeadsDb();
  if (domainCluster && domainCluster !== "global") {
    try {
      const clusterRows = db
        .prepare(
          `SELECT * FROM query_performance WHERE domain_cluster = ? OR domain_cluster = 'global' ORDER BY updated_at DESC LIMIT ?`
        )
        .all(domainCluster.toLowerCase(), safeLimit) as any[];
      if (clusterRows.length > 0) return clusterRows;
    } catch {}
  }
  return db
    .prepare(
      `SELECT * FROM query_performance ORDER BY updated_at DESC LIMIT ?`
    )
    .all(safeLimit) as any[];
}

/**
 * G17: binary outcome feedback ({positive, negative} + detail stage).
 * Written on every PATCH stage/review transition (api.ts), including REPLIED
 * which previously produced no signal.
 */
export type LeadOutcomeType = 'positive' | 'negative';

export function recordLeadOutcome(
  leadId: string,
  outcomeType: LeadOutcomeType,
  outcomeDetail: string,
  scopeKey?: string,
): boolean {
  try {
    const db = getLeadsDb();
    const normalizedLeadId = String(leadId);
    const existing = db
      .prepare(
        `SELECT 1 FROM lead_outcomes WHERE lead_id = ? AND outcome_type = ? LIMIT 1`,
      )
      .get(normalizedLeadId, outcomeType);
    if (existing) {
      return false;
    }
    let effectiveScopeKey = scopeKey ? String(scopeKey).toLowerCase() : null;
    if (!effectiveScopeKey && tableExists(db, "leads")) {
      const row = db
        .prepare(`SELECT json_extract(payload, '$.discoveryScopeKey') as sk FROM leads WHERE id = ?`)
        .get(normalizedLeadId) as { sk?: string } | undefined;
      if (row?.sk) effectiveScopeKey = String(row.sk).toLowerCase();
    }
    db.prepare(
      `INSERT INTO lead_outcomes (lead_id, outcome_type, outcome_detail, scope_key, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      normalizedLeadId,
      outcomeType,
      String(outcomeDetail || '').slice(0, 80),
      effectiveScopeKey,
      new Date().toISOString(),
    );
    return true;
  } catch (err) {
    console.warn('[lead-outcomes] Failed to record outcome:', err);
    return false;
  }
}

export function readOutcomeRate(): { positive: number; total: number; rate: number } {
  try {
    const rows = getLeadsDb().prepare(
      `SELECT outcome_type, COUNT(*) AS n FROM lead_outcomes GROUP BY outcome_type`
    ).all() as { outcome_type?: string; n?: number }[];
    let positive = 0, total = 0;
    for (const r of rows) {
      const n = Number(r.n || 0);
      total += n;
      if (String(r.outcome_type) === 'positive') positive += n;
    }
    return { positive, total, rate: total > 0 ? positive / total : 0 };
  } catch {
    return { positive: 0, total: 0, rate: 0 };
  }
}

export type ScopeOutcomeRate = {
  positive: number;
  total: number;
  rawRate: number;
  shrunkRate: number;
};

export function readOutcomeRateByScope(
  priorStrength = 10,
): Map<string, ScopeOutcomeRate> {
  const result = new Map<string, ScopeOutcomeRate>();
  try {
    const db = getLeadsDb();
    const globalStats = readOutcomeRate();
    const globalRate = globalStats.rate;

    const rows = db
      .prepare(
        `SELECT scope_key, outcome_type, COUNT(*) AS n
         FROM lead_outcomes
         WHERE scope_key IS NOT NULL AND scope_key != ''
         GROUP BY scope_key, outcome_type`,
      )
      .all() as { scope_key?: string; outcome_type?: string; n?: number }[];

    const countsByScope = new Map<string, { positive: number; total: number }>();
    for (const r of rows) {
      const key = String(r.scope_key || "").toLowerCase();
      if (!key) continue;
      const current = countsByScope.get(key) || { positive: 0, total: 0 };
      const n = Number(r.n || 0);
      current.total += n;
      if (String(r.outcome_type) === "positive") current.positive += n;
      countsByScope.set(key, current);
    }

    const kappa = Math.max(0, priorStrength);
    for (const [key, counts] of countsByScope) {
      const rawRate = counts.total > 0 ? counts.positive / counts.total : 0;
      const shrunkRate = (counts.positive + kappa * globalRate) / (counts.total + kappa);
      result.set(key, {
        positive: counts.positive,
        total: counts.total,
        rawRate,
        shrunkRate,
      });
    }
  } catch (err) {
    console.warn("[lead-outcomes] Failed to read outcome rate by scope:", err);
  }
  return result;
}

const usagePeriod = (date = new Date()) => date.toISOString().slice(0, 7);

export function readProviderUsage(provider?: string, period = usagePeriod()) {
  const db = getLeadsDb();
  if (provider) {
    const row = db
      .prepare("SELECT * FROM provider_usage WHERE provider = ? AND period = ?")
      .get(provider, period) as any | undefined;
    return row
      ? {
          provider: row.provider,
          period: row.period,
          units: Number(row.units || 0),
          updatedAt: row.updated_at,
        }
      : null;
  }
  return (
    db
      .prepare(
        "SELECT * FROM provider_usage WHERE period = ? ORDER BY provider",
      )
      .all(period) as any[]
  ).map((row) => ({
    provider: row.provider,
    period: row.period,
    units: Number(row.units || 0),
    updatedAt: row.updated_at,
  }));
}

/**
 * Record provider units after a chargeable call. Never blocks discovery -
 * multi-key rotation handles exhausted credits.
 */
export function recordProviderUsage(provider: string, units: number) {
  const requested = Math.max(0, Math.floor(units || 0));
  const db = getLeadsDb();
  const period = usagePeriod();
  if (!requested) {
    const used = Number(
      (
        getCachedStatement(
          db,
          "SELECT units FROM provider_usage WHERE provider = ? AND period = ?",
        ).get(provider, period) as { units?: number } | undefined
      )?.units || 0,
    );
    return { recorded: false, used, requested };
  }
  const row = getCachedStatement(
    db,
    `
      INSERT INTO provider_usage (provider, period, units, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(provider, period) DO UPDATE SET
        units = provider_usage.units + excluded.units,
        updated_at = excluded.updated_at
      RETURNING units
    `,
  ).get(provider, period, requested, new Date().toISOString()) as
    | { units?: number }
    | undefined;
  const used = Number(row?.units || requested);
  return { recorded: true, used, requested };
}

/**
 * Prefer recordProviderUsage. Hard monthly caps apply only when
 * PROVIDER_CREDIT_RESERVATION=true and monthlyLimit is set; otherwise always
 * allows and records so multi-key rotation can run.
 */
export function reserveProviderUsage(
  provider: string,
  units: number,
  monthlyLimit?: number,
) {
  const reservationEnabled =
    String(process.env.PROVIDER_CREDIT_RESERVATION || "")
      .trim()
      .toLowerCase() === "true";
  const requested = Math.max(0, Math.floor(units || 0));
  if (
    !reservationEnabled ||
    monthlyLimit === undefined ||
    monthlyLimit === null
  ) {
    const recorded = recordProviderUsage(provider, requested);
    return {
      allowed: true,
      used: recorded.used - (recorded.recorded ? requested : 0),
      requested,
      remaining: undefined as number | undefined,
    };
  }
  const period = usagePeriod();
  const db = getLeadsDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db
      .prepare(
        "SELECT units FROM provider_usage WHERE provider = ? AND period = ?",
      )
      .get(provider, period) as { units?: number } | undefined;
    const used = Number(current?.units || 0);
    const allowed = used + requested <= monthlyLimit;
    if (allowed && requested) {
      db.prepare(
        `
        INSERT INTO provider_usage (provider, period, units, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(provider, period) DO UPDATE SET
          units = excluded.units,
          updated_at = excluded.updated_at
      `,
      ).run(provider, period, used + requested, new Date().toISOString());
    }
    db.exec("COMMIT");
    return {
      allowed,
      used,
      requested,
      remaining: Math.max(0, monthlyLimit - used - (allowed ? requested : 0)),
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* no-op */
    }
    throw error;
  }
}

export type MiningSessionStatus =
  | "running"
  | "cancellation_requested"
  | "success"
  | "partial_success"
  | "error"
  | "cancelled"
  | "interrupted";

export type MiningSessionCheckpoint = {
  sessionId: string;
  round: number;
  stage: string;
  promptQuery: string;
  targetLimit: number;
  contract: any;
  searchSpec?: any;
  queryRuns: any[];
  acceptedLeads: any[];
  qualifiedLeads: any[];
  disqualifiedCandidates?: any[];
  finalLeads: any[];
  rejectionCounts: Record<string, number>;
  failureCounts: Record<string, number>;
  brightDataStats: any;
  existingCrmLeadsSkipped?: number;
  previousRoundSummary?: any;
  roundHistory?: any[];
  evidenceByUrl?: Record<string, any>;
  leadQueryRunMap?: Record<string, any>;
  /** Runs added since the previous checkpoint (delta serialization). */
  queryRunsDelta?: any[];
  /** Last N debug-log entries, persisted so crash context survives resume. */
  debugLogsTail?: any[];
  signalStoreState?: any;
  recoveryAttempts?: number;
  datasetSearchAfter?: any[];
  /** Capped seen-key snapshot so resumed rounds skip already-rejected profiles. */
  seenCandidateKeys?: string[];
  /** Request-scoped inputs (saved search, exclusions, mode) replayed when the session resumes. */
  requestContext?: {
    savedSearchId?: string;
    excludeList?: string[];
    discoveryMode?: string;
    discoveryProviderMode?: string;
    parentSessionId?: string;
    deltaBrief?: string;
  };
  parkedCandidates?: any[];
  parkedRecheckHistory?: Record<string, any>;
  updatedAt: string;
};

export type MiningSessionRecord = {
  id: string;
  status: MiningSessionStatus;
  prompt: string;
  requestedLimit: number;
  startedAt: string;
  completedAt?: string;
  cancellationRequestedAt?: string;
  errorMessage?: string;
  fulfillmentStatus?: string;
  stats?: Record<string, unknown>;
  traceSummary?: Record<string, unknown>;
  checkpoint?: MiningSessionCheckpoint;
  updatedAt: string;
};

const toMiningSessionRecord = (row: any): MiningSessionRecord => {
  const parsedStats = parseJSONField<Record<string, unknown> | undefined>(
    row.stats_json,
    undefined,
  );
  return {
    id: row.id,
    status: row.status,
    prompt: row.prompt,
    requestedLimit: Number(row.requested_limit || 0),
    startedAt: row.started_at,
    completedAt: row.completed_at || undefined,
    cancellationRequestedAt: row.cancellation_requested_at || undefined,
    errorMessage: row.error_message || undefined,
    fulfillmentStatus: (parsedStats?.fulfillmentStatus as string) || undefined,
    stats: parsedStats,
    traceSummary: parseJSONField<Record<string, unknown> | undefined>(
      row.trace_summary_json,
      undefined,
    ),
    checkpoint: parseJSONField<MiningSessionCheckpoint | undefined>(
      row.checkpoint_json,
      undefined,
    ),
    updatedAt: row.updated_at,
  };
};

export function readMiningSessionById(id: string) {
  const row = getLeadsDb()
    .prepare("SELECT * FROM mining_sessions WHERE id = ?")
    .get(id) as any | undefined;
  return row ? toMiningSessionRecord(row) : null;
}

export function readMiningSessionSummaryById(id: string): MiningSessionRecord | null {
  const row = getLeadsDb()
    .prepare(
      "SELECT id, status, prompt, requested_limit, started_at, completed_at, cancellation_requested_at, error_message, stats_json, trace_summary_json, updated_at FROM mining_sessions WHERE id = ?",
    )
    .get(id) as any | undefined;
  return row ? toMiningSessionRecord(row) : null;
}

export function readMiningSessions(limit = 25) {
  const boundedLimit = Math.min(Math.max(Math.floor(limit) || 25, 1), 100);
  const rows = getLeadsDb()
    .prepare(
      "SELECT id, status, prompt, requested_limit, started_at, completed_at, cancellation_requested_at, error_message, stats_json, trace_summary_json, updated_at FROM mining_sessions ORDER BY updated_at DESC LIMIT ?",
    )
    .all(boundedLimit) as any[];
  return rows.map(toMiningSessionRecord);
}

export function readResumableMiningSessions(): MiningSessionRecord[] {
  const rows = getLeadsDb()
    .prepare(
      `
      SELECT id, status, prompt, requested_limit, started_at, completed_at, cancellation_requested_at, error_message, stats_json, trace_summary_json, updated_at,
             json_extract(checkpoint_json, '$.round') AS cp_round,
             json_extract(checkpoint_json, '$.stage') AS cp_stage,
             COALESCE(json_array_length(checkpoint_json, '$.acceptedLeads'), 0) AS cp_accepted_count,
             json_extract(checkpoint_json, '$.agentHarnessState.stage') AS cp_harness_stage,
             COALESCE(json_array_length(checkpoint_json, '$.agentHarnessState.persistedIds'), 0) AS cp_harness_persisted_count,
             json_extract(checkpoint_json, '$.updatedAt') AS cp_updated_at
      FROM mining_sessions
      WHERE status IN ('interrupted', 'error', 'cancelled') AND checkpoint_json IS NOT NULL
      ORDER BY updated_at DESC
      LIMIT 20
    `,
    )
    .all() as any[];
  return rows.map((row) => {
    const record = toMiningSessionRecord(row);
    // Agent-harness checkpoints keep their progress under `agentHarnessState` (no top-level
    // stage / acceptedLeads), so without this they were listed with a bogus "enrich" stage and
    // "0 leads saved".
    const isHarnessCheckpoint =
      row.cp_harness_stage !== null && row.cp_harness_stage !== undefined;
    record.checkpoint = {
      round: Number(row.cp_round || 1),
      stage: row.cp_stage || (isHarnessCheckpoint ? "agent_harness" : "enrich"),
      acceptedLeadsCount: Number(
        row.cp_accepted_count || row.cp_harness_persisted_count || 0,
      ),
      updatedAt: row.cp_updated_at || row.updated_at,
    } as any;
    return record;
  });
}

export class CheckpointBudgetExceededError extends Error {
  constructor(size: number, limit: number) {
    super(
      `Checkpoint size ${size} bytes exceeds budget limit of ${limit} bytes even after dropping diagnostics and bulky per-lead fields.`,
    );
    this.name = "CheckpointBudgetExceededError";
  }
}

const stripBulkyCheckpointLeadFields = (lead: any) => {
  if (!lead || typeof lead !== "object") return lead;
  const {
    error,
    summary,
    headline,
    rawDescription,
    whyThisLead,
    evidence,
    evidenceList,
    scout,
    audit,
    rawExperience,
    searchHistory,
    sourcePayload,
    qualification,
    ...rest
  } = lead;
  return rest;
};

export function enforceCheckpointByteBudgetWithPayload(
  checkpoint: MiningSessionCheckpoint,
  maxBytes = 512_000,
): { checkpoint: MiningSessionCheckpoint; payload: string } {
  let cp = { ...checkpoint };
  let payload = JSON.stringify(cp);
  if (Buffer.byteLength(payload, "utf8") <= maxBytes) {
    return { checkpoint: cp, payload };
  }

  // Step 1: Strip evidenceByUrl
  if (cp.evidenceByUrl && Object.keys(cp.evidenceByUrl).length > 0) {
    cp.evidenceByUrl = {};
    payload = JSON.stringify(cp);
    if (Buffer.byteLength(payload, "utf8") <= maxBytes) {
      return { checkpoint: cp, payload };
    }
  }

  // Step 2: Trim queryRunsDelta, debugLogsTail, signalStoreState, seen keys
  if (cp.queryRunsDelta && cp.queryRunsDelta.length > 10) {
    cp.queryRunsDelta = cp.queryRunsDelta.slice(-10);
  }
  if (cp.debugLogsTail && cp.debugLogsTail.length > 0) {
    // Truncate each log entry string to 250 characters and keep at most 10
    cp.debugLogsTail = cp.debugLogsTail
      .slice(-10)
      .map((item) => (typeof item === "string" ? item.slice(0, 250) : item));
  }
  if (Array.isArray(cp.seenCandidateKeys) && cp.seenCandidateKeys.length > 2000) {
    cp.seenCandidateKeys = cp.seenCandidateKeys.slice(-2000);
  }
  cp.signalStoreState = undefined;
  payload = JSON.stringify(cp);
  if (Buffer.byteLength(payload, "utf8") <= maxBytes) {
    return { checkpoint: cp, payload };
  }

  // Step 2.5: Drop debugLogsTail and leadQueryRunMap entirely if still exceeding budget
  cp.debugLogsTail = undefined;
  cp.leadQueryRunMap = undefined;
  if (Array.isArray(cp.seenCandidateKeys) && cp.seenCandidateKeys.length > 500) {
    cp.seenCandidateKeys = cp.seenCandidateKeys.slice(-500);
  }
  payload = JSON.stringify(cp);
  if (Buffer.byteLength(payload, "utf8") <= maxBytes) {
    return { checkpoint: cp, payload };
  }

  // Step 3: Candidate lists are never sliced to satisfy the budget. Dropping accepted,
  // qualified, or held-back candidates silently destroys resumable work; the persistence
  // wrapper stores the compacted payload even when it exceeds the soft limit instead.
  // Only diagnostics and bulky per-lead fields below are shed.

  // Step 4: Drop bulky candidate fields (evidence, scout, audit, rawExperience, searchHistory)
  if (Array.isArray(cp.acceptedLeads)) cp.acceptedLeads = cp.acceptedLeads.map(stripBulkyCheckpointLeadFields);
  if (Array.isArray(cp.qualifiedLeads)) cp.qualifiedLeads = cp.qualifiedLeads.map(stripBulkyCheckpointLeadFields);
  if (Array.isArray(cp.disqualifiedCandidates)) cp.disqualifiedCandidates = cp.disqualifiedCandidates.map(stripBulkyCheckpointLeadFields);
  if (Array.isArray(cp.finalLeads)) cp.finalLeads = cp.finalLeads.map(stripBulkyCheckpointLeadFields);
  if (Array.isArray((cp as any).finalistPool)) (cp as any).finalistPool = (cp as any).finalistPool.map(stripBulkyCheckpointLeadFields);
  if (Array.isArray((cp as any).rescuedLeads)) (cp as any).rescuedLeads = (cp as any).rescuedLeads.map(stripBulkyCheckpointLeadFields);
  payload = JSON.stringify(cp);
  let currentBytes = Buffer.byteLength(payload, "utf8");
  if (currentBytes <= maxBytes) {
    return { checkpoint: cp, payload };
  }

  // Step 5: Drop diagnostics only. Never slice accepted/qualified lists here: losing most of
  // the accepted work is worse than persisting an oversized checkpoint, and the persistence
  // helper below can store the compacted payload even if it exceeds the soft budget.
  cp.seenCandidateKeys = undefined;
  cp.queryRunsDelta = undefined;
  cp.evidenceByUrl = {};
  cp.debugLogsTail = [];
  cp.leadQueryRunMap = {};
  cp.signalStoreState = undefined;
  if (Array.isArray(cp.roundHistory)) cp.roundHistory = cp.roundHistory.slice(-10);
  payload = JSON.stringify(cp);
  currentBytes = Buffer.byteLength(payload, "utf8");
  if (currentBytes <= maxBytes) {
    return { checkpoint: cp, payload };
  }

  // Step 6: Throw typed error only if budget is impossible to satisfy (e.g. maxBytes is trivially small)
  throw new CheckpointBudgetExceededError(currentBytes, maxBytes);
}

/**
 * Persistence-safe checkpoint preparation. The hard budget function intentionally throws when
 * even the minimal checkpoint exceeds the soft limit; dropping the checkpoint (or slicing the
 * accepted leads to a handful) would silently lose resumable work. This wrapper keeps every
 * accepted/qualified lead, strips diagnostics, and persists the compacted payload even when it
 * is larger than the soft budget.
 */
export function prepareCheckpointForPersistence(
  checkpoint: MiningSessionCheckpoint,
  maxBytes = 512_000,
): { checkpoint: MiningSessionCheckpoint; payload: string } {
  try {
    return enforceCheckpointByteBudgetWithPayload(checkpoint, maxBytes);
  } catch (budgetError) {
    const compacted: MiningSessionCheckpoint = {
      ...checkpoint,
      evidenceByUrl: {},
      debugLogsTail: [],
      leadQueryRunMap: {},
      signalStoreState: undefined,
      queryRunsDelta: [],
      acceptedLeads: Array.isArray(checkpoint.acceptedLeads)
        ? checkpoint.acceptedLeads.map(stripBulkyCheckpointLeadFields)
        : checkpoint.acceptedLeads,
      qualifiedLeads: Array.isArray(checkpoint.qualifiedLeads)
        ? checkpoint.qualifiedLeads.map(stripBulkyCheckpointLeadFields)
        : checkpoint.qualifiedLeads,
      disqualifiedCandidates: Array.isArray(checkpoint.disqualifiedCandidates)
        ? checkpoint.disqualifiedCandidates.map(stripBulkyCheckpointLeadFields)
        : checkpoint.disqualifiedCandidates,
      finalLeads: Array.isArray(checkpoint.finalLeads)
        ? checkpoint.finalLeads.map(stripBulkyCheckpointLeadFields)
        : checkpoint.finalLeads,
      roundHistory: Array.isArray(checkpoint.roundHistory)
        ? checkpoint.roundHistory.slice(-10)
        : checkpoint.roundHistory,
    };
    const payload = JSON.stringify(compacted);
    console.warn(
      `[checkpoint] ${checkpoint.sessionId}: payload ${Buffer.byteLength(payload, "utf8")} bytes exceeds the ${maxBytes} byte soft budget after compaction; persisting without dropping accepted leads (${budgetError instanceof Error ? budgetError.message : String(budgetError)}).`,
    );
    return { checkpoint: compacted, payload };
  }
}

export function enforceCheckpointByteBudget(
  checkpoint: MiningSessionCheckpoint,
  maxBytes = 512_000,
): MiningSessionCheckpoint {
  return enforceCheckpointByteBudgetWithPayload(checkpoint, maxBytes).checkpoint;
}

export function saveMiningSessionCheckpoint(
  sessionId: string,
  checkpoint: MiningSessionCheckpoint,
) {
  try {
    const db = getLeadsDb();
    const { checkpoint: budgetedCheckpoint, payload } =
      prepareCheckpointForPersistence(checkpoint);
    const now = budgetedCheckpoint.updatedAt || new Date().toISOString();

    getCachedStatement(
      db,
      `
      UPDATE mining_sessions
      SET checkpoint_json = ?,
          updated_at = ?
      WHERE id = ?
    `,
    ).run(payload, now, sessionId);
  } catch (checkpointError) {
    console.warn(
      `[checkpoint] ${sessionId}: non-fatal checkpoint persistence warning:`,
      checkpointError instanceof Error ? checkpointError.message : checkpointError,
    );
  }
}

export type EngineMetrics = {
  sessionsAnalyzed: number;
  stopReasons: Record<string, number>;
  persistenceStatuses: Record<string, number>;
  avgLeadsFound: number;
  stageTotals: {
    stage: string;
    calls: number;
    totalLatencyMs: number;
    inputTokens: number;
    outputTokens: number;
  }[];
};

/**
 * Aggregate engine health over the last N search logs + their LLM stage
 * entries. Pure SQL over existing tables; no new tables required.
 */
export function readEngineMetrics(limit = 20): EngineMetrics {
  const db = getLeadsDb();
  const boundedLimit = Math.min(Math.max(Math.floor(limit) || 20, 1), 100);

  const sessionRows = db
    .prepare(
      `
    SELECT status, error_message, stats_json, trace_summary_json
    FROM mining_sessions
    ORDER BY updated_at DESC
    LIMIT ?
  `,
    )
    .all(boundedLimit) as any[];

  const stopReasons: Record<string, number> = {};
  const persistenceStatuses: Record<string, number> = {};
  let leadsSum = 0;
  let analyzed = 0;

  for (const row of sessionRows) {
    analyzed++;
    const status = String(row.status || "unknown");
    persistenceStatuses[status] = (persistenceStatuses[status] || 0) + 1;
    try {
      const stats = parseJSONField<Record<string, any>>(row.stats_json, {});
      const stopReason = String(stats?.stopReason || "unknown");
      stopReasons[stopReason] = (stopReasons[stopReason] || 0) + 1;
      leadsSum += Number(stats?.persistedCount || 0);
    } catch {
      // skip malformed stats
    }
  }

  const stageRows = db
    .prepare(
      `
    SELECT stage,
           COUNT(*) AS calls,
           SUM(latency_ms) AS total_latency_ms,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens
    FROM llm_stage_logs
    WHERE created_at >= COALESCE(
      (SELECT MIN(created_at) FROM (
        SELECT created_at FROM llm_stage_logs ORDER BY created_at DESC LIMIT ?
      )),
      datetime('now')
    )
    GROUP BY stage
    ORDER BY calls DESC
  `,
    )
    .all(boundedLimit * 50) as any[];

  return {
    sessionsAnalyzed: analyzed,
    stopReasons,
    persistenceStatuses,
    avgLeadsFound:
      analyzed > 0 ? Math.round((leadsSum / analyzed) * 10) / 10 : 0,
    stageTotals: stageRows.map((row) => ({
      stage: String(row.stage || "unknown"),
      calls: Number(row.calls || 0),
      totalLatencyMs: Number(row.total_latency_ms || 0),
      inputTokens: Number(row.input_tokens || 0),
      outputTokens: Number(row.output_tokens || 0),
    })),
  };
}

export function readMiningSessionCheckpoint(
  sessionId: string,
): MiningSessionCheckpoint | null {
  const db = getLeadsDb();
  const row = db
    .prepare("SELECT checkpoint_json FROM mining_sessions WHERE id = ?")
    .get(sessionId) as { checkpoint_json: string | null } | undefined;
  return row?.checkpoint_json
    ? parseJSONField<MiningSessionCheckpoint | null>(row.checkpoint_json, null)
    : null;
}

export function upsertMiningSession(
  update: Pick<MiningSessionRecord, "id"> &
    Partial<
      Omit<
        MiningSessionRecord,
        | "id"
        | "updatedAt"
        | "completedAt"
        | "errorMessage"
        | "cancellationRequestedAt"
        | "checkpoint"
      >
    > & {
      updatedAt?: string;
      /** `null` clears the stored value (a resumed/fresh session is no longer completed/failed). */
      completedAt?: string | null;
      errorMessage?: string | null;
      cancellationRequestedAt?: string | null;
      /** `null` clears the stored checkpoint when a session id is reused for a fresh run. */
      checkpoint?: MiningSessionCheckpoint | null;
    },
) {
  const db = getLeadsDb();
  const existing = readMiningSessionSummaryById(update.id);
  const now = update.updatedAt || new Date().toISOString();
  const record: MiningSessionRecord = {
    id: update.id,
    status: update.status || existing?.status || "running",
    prompt: update.prompt ?? existing?.prompt ?? "",
    requestedLimit: Number(
      update.requestedLimit ?? existing?.requestedLimit ?? 0,
    ),
    startedAt: update.startedAt ?? existing?.startedAt ?? now,
    completedAt:
      update.completedAt === null
        ? undefined
        : (update.completedAt ?? existing?.completedAt),
    cancellationRequestedAt:
      update.cancellationRequestedAt === null
        ? undefined
        : (update.cancellationRequestedAt ?? existing?.cancellationRequestedAt),
    errorMessage:
      update.errorMessage === null
        ? undefined
        : (update.errorMessage ?? existing?.errorMessage),
    stats: update.stats ?? existing?.stats,
    traceSummary: update.traceSummary ?? existing?.traceSummary,
    checkpoint: update.checkpoint ?? existing?.checkpoint,
    updatedAt: now,
  };

  const hasCheckpointUpdate = update.checkpoint !== undefined ? 1 : 0;
  let budgetedCheckpoint: MiningSessionCheckpoint | undefined;
  let checkpointJsonParam: string | null = null;
  if (update.checkpoint === null) {
    budgetedCheckpoint = undefined;
    checkpointJsonParam = null;
  } else if (update.checkpoint) {
    const prepared = prepareCheckpointForPersistence(update.checkpoint);
    budgetedCheckpoint = prepared.checkpoint;
    checkpointJsonParam = prepared.payload;
  }
  record.checkpoint =
    update.checkpoint === null
      ? undefined
      : (budgetedCheckpoint ?? existing?.checkpoint);

  getCachedStatement(
    db,
    `
    INSERT INTO mining_sessions (
      id, status, prompt, requested_limit, started_at, completed_at,
      cancellation_requested_at, error_message, stats_json, trace_summary_json, checkpoint_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      prompt = excluded.prompt,
      requested_limit = excluded.requested_limit,
      started_at = excluded.started_at,
      completed_at = excluded.completed_at,
      cancellation_requested_at = excluded.cancellation_requested_at,
      error_message = excluded.error_message,
      stats_json = excluded.stats_json,
      trace_summary_json = excluded.trace_summary_json,
      checkpoint_json = CASE WHEN ? = 1 THEN excluded.checkpoint_json ELSE mining_sessions.checkpoint_json END,
      updated_at = excluded.updated_at
  `,
  ).run(
    record.id,
    record.status,
    record.prompt,
    record.requestedLimit,
    record.startedAt,
    record.completedAt || null,
    record.cancellationRequestedAt || null,
    record.errorMessage || null,
    record.stats ? JSON.stringify(record.stats) : null,
    record.traceSummary ? JSON.stringify(record.traceSummary) : null,
    checkpointJsonParam,
    record.updatedAt,
    hasCheckpointUpdate,
  );

  return record;
}

export function reconcileOrphanedMiningSessions(reason?: string): number {
  const db = getLeadsDb();
  const defaultMessage =
    "Session was active when server process stopped (interrupted).";
  const rows = db
    .prepare(
      `
    SELECT id, checkpoint_json, error_message
    FROM mining_sessions
    WHERE status IN ('running', 'cancellation_requested')
  `,
    )
    .all() as {
    id: string;
    checkpoint_json: string | null;
    error_message: string | null;
  }[];

  const reconciledAt = new Date().toISOString();
  for (const row of rows) {
    let msg = reason || row.error_message || defaultMessage;
    if (!reason && row.checkpoint_json) {
      try {
        const cp = JSON.parse(row.checkpoint_json);
        if (cp?.round) {
          msg = `${defaultMessage} Resumable from round ${cp.round}.`;
        }
      } catch {
        // ignore parse error
      }
    }
    getCachedStatement(
      db,
      `
      UPDATE mining_sessions
      SET status = 'interrupted',
          error_message = ?,
          completed_at = COALESCE(completed_at, ?),
          updated_at = ?
      WHERE id = ?
    `,
    ).run(msg, reconciledAt, reconciledAt, row.id);
  }

  return rows.length;
}

export function deleteMiningSession(sessionId: string): boolean {
  const db = getLeadsDb();
  const info = db
    .prepare("DELETE FROM mining_sessions WHERE id = ?")
    .run(sessionId);
  return Number(info.changes) > 0;
}

export function deleteMiningSessions(sessionIds: string[]): number {
  if (!sessionIds.length) return 0;
  const db = getLeadsDb();
  const placeholders = sessionIds.map(() => "?").join(",");
  const info = db
    .prepare(`DELETE FROM mining_sessions WHERE id IN (${placeholders})`)
    .run(...sessionIds);
  return Number(info.changes);
}

export function clearResumableMiningSessions(): number {
  const db = getLeadsDb();
  const info = db
    .prepare(
      "DELETE FROM mining_sessions WHERE status IN ('interrupted', 'error', 'cancelled') AND checkpoint_json IS NOT NULL",
    )
    .run();
  return Number(info.changes);
}

export const clearInterruptedMiningSessions = clearResumableMiningSessions;

// -- Lead Activities ----------------------------------------------------------

export type LeadActivityType =
  | "stage_change"
  | "note"
  | "enrichment"
  | "import"
  | "merge"
  | "review_status_change"
  | "ungrounded_write_demotion";

export type LeadActivityRecord = {
  id: string;
  leadId: string;
  type: LeadActivityType;
  fromValue?: string;
  toValue: string;
  actor: string;
  createdAt: string;
};

// -- Lead Activity Helpers ----------------------------------------------------

export function insertLeadActivity(
  entry: Omit<LeadActivityRecord, "id" | "createdAt"> & {
    id?: string;
    createdAt?: string;
  },
): void {
  try {
    const db = getLeadsDb();
    const id = entry.id || crypto.randomUUID();
    db.prepare(
      `
      INSERT OR IGNORE INTO lead_activities (id, lead_id, type, from_value, to_value, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      entry.leadId,
      entry.type,
      entry.fromValue || null,
      entry.toValue,
      entry.actor || "user",
      entry.createdAt || new Date().toISOString(),
    );
  } catch (err) {
    // Activity logging must never fail silently in a way that breaks the main write path.
    console.warn(
      "[db] Failed to insert lead activity:",
      err instanceof Error ? err.message : err,
    );
  }
}

export function readLeadActivities(
  leadId: string,
  limit = 100,
): LeadActivityRecord[] {
  const db = getLeadsDb();
  const safeLimit =
    Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 50;
  const rows = db
    .prepare(
      `
    SELECT * FROM lead_activities WHERE lead_id = ? ORDER BY created_at DESC LIMIT ?
  `,
    )
    .all(leadId, safeLimit) as any[];
  return rows.map((row) => ({
    id: row.id,
    leadId: row.lead_id,
    type: row.type as LeadActivityType,
    fromValue: row.from_value || undefined,
    toValue: row.to_value,
    actor: row.actor,
    createdAt: row.created_at,
  }));
}

// -- Outreach Draft Helpers ---------------------------------------------------

export type OutreachDraftRecord = {
  id: string;
  leadId: string;
  leadName: string;
  companyName?: string;
  tone: string;
  medium: string;
  sequenceStep: string;
  wordCount: number;
  body: string;
  createdAt: string;
  updatedAt: string;
};

export function upsertOutreachDraft(
  draft: OutreachDraftRecord,
): OutreachDraftRecord {
  const db = getLeadsDb();
  const now = new Date().toISOString();
  db.prepare(
    `
    INSERT INTO outreach_drafts (id, lead_id, lead_name, company_name, tone, medium, sequence_step, word_count, body, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      lead_name     = excluded.lead_name,
      company_name  = excluded.company_name,
      tone          = excluded.tone,
      medium        = excluded.medium,
      sequence_step = excluded.sequence_step,
      word_count    = excluded.word_count,
      body          = excluded.body,
      updated_at    = excluded.updated_at
  `,
  ).run(
    draft.id,
    draft.leadId,
    draft.leadName,
    draft.companyName || null,
    draft.tone,
    draft.medium,
    draft.sequenceStep,
    Math.round(draft.wordCount || 0),
    draft.body,
    draft.createdAt || now,
    now,
  );
  return { ...draft, updatedAt: now };
}

export function readOutreachDrafts(limit = 50): OutreachDraftRecord[] {
  const db = getLeadsDb();
  const safeLimit =
    Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 50;
  const rows = db
    .prepare(
      `
    SELECT * FROM outreach_drafts ORDER BY created_at DESC LIMIT ?
  `,
    )
    .all(safeLimit) as any[];
  return rows.map((row) => ({
    id: row.id,
    leadId: row.lead_id,
    leadName: row.lead_name,
    companyName: row.company_name || undefined,
    tone: row.tone,
    medium: row.medium,
    sequenceStep: row.sequence_step,
    wordCount: Number(row.word_count || 0),
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export function readOutreachDraftsByLeadId(leadId: string): OutreachDraftRecord[] {
  if (!leadId) return [];
  const db = getLeadsDb();
  const rows = db
    .prepare(
      `
    SELECT * FROM outreach_drafts WHERE lead_id = ? ORDER BY created_at ASC
  `,
    )
    .all(leadId) as any[];
  return rows.map((row) => ({
    id: row.id,
    leadId: row.lead_id,
    leadName: row.lead_name,
    companyName: row.company_name || undefined,
    tone: row.tone,
    medium: row.medium,
    sequenceStep: row.sequence_step,
    wordCount: Number(row.word_count || 0),
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export function deleteOutreachDraft(id: string): void {
  getLeadsDb().prepare("DELETE FROM outreach_drafts WHERE id = ?").run(id);
}

export function upsertDiscoveredCompanies(
  companies: Array<{
    companyName: string;
    signalCount?: number;
    strongestSignal?: string;
    sourceUrls?: string[];
    confidence?: number;
  }>,
) {
  if (!Array.isArray(companies) || companies.length === 0) return;
  try {
    const db = getLeadsDb();
    const now = new Date().toISOString();
    const stmt = getCachedStatement(
      db,
      `
      INSERT INTO discovered_companies (
        normalized_name, company_name, signal_count, strongest_signal, source_urls_json, confidence, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(normalized_name) DO UPDATE SET
        signal_count = discovered_companies.signal_count + excluded.signal_count,
        strongest_signal = CASE WHEN length(excluded.strongest_signal) > length(discovered_companies.strongest_signal) THEN excluded.strongest_signal ELSE discovered_companies.strongest_signal END,
        source_urls_json = excluded.source_urls_json,
        confidence = MAX(discovered_companies.confidence, excluded.confidence),
        last_seen_at = excluded.last_seen_at
    `,
    );
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const c of companies) {
        const cleanName = String(c.companyName || '').trim();
        const norm = cleanName.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!norm || norm.length < 2) continue;
        stmt.run(
          norm,
          cleanName,
          Math.max(1, c.signalCount || 1),
          String(c.strongestSignal || '').slice(0, 300),
          JSON.stringify(c.sourceUrls || []),
          c.confidence ?? 0.7,
          now,
        );
      }
      db.exec("COMMIT");
    } catch (innerErr) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw innerErr;
    }
  } catch (err) {
    console.warn("Failed to upsert discovered companies:", err);
  }
}

export function readDiscoveredCompanyNames(limit = 20): string[] {
  try {
    const db = getLeadsDb();
    const rows = db.prepare(`
      SELECT company_name FROM discovered_companies
      ORDER BY signal_count DESC, last_seen_at DESC
      LIMIT ?
    `).all(limit) as { company_name?: string }[];
    return rows.map(r => r.company_name).filter((n): n is string => Boolean(n));
  } catch {
    return [];
  }
}

let cachedStoredCompanyNames: {
  db: DatabaseSync;
  counter: number;
  limit: number;
  values: string[];
} | null = null;

let cachedStoredCompanyDomains: {
  db: DatabaseSync;
  counter: number;
  limit: number;
  values: string[];
} | null = null;

let cachedStoredMetroSaturation: {
  db: DatabaseSync;
  counter: number;
  values: Record<string, number>;
} | null = null;

export function readStoredCompanyNames(limit = 100): string[] {
  try {
    const db = getLeadsDb();
    const cappedLimit = Math.min(Math.max(Math.floor(limit) || 100, 1), 500);
    if (
      cachedStoredCompanyNames &&
      cachedStoredCompanyNames.db === db &&
      cachedStoredCompanyNames.counter === dbMutationCounter &&
      cachedStoredCompanyNames.limit >= cappedLimit
    ) {
      return cachedStoredCompanyNames.values.slice(0, cappedLimit);
    }
    const rows = getCachedStatement(
      db,
      `
      SELECT company
      FROM leads
      WHERE company IS NOT NULL AND trim(company) != ''
      GROUP BY company
      ORDER BY MAX(updated_at) DESC
      LIMIT ?
    `,
    ).all(cappedLimit) as { company?: string }[];
    const values = rows
      .map((r) => r.company?.trim())
      .filter((n): n is string => Boolean(n));
    cachedStoredCompanyNames = {
      db,
      counter: dbMutationCounter,
      limit: cappedLimit,
      values,
    };
    return [...values];
  } catch {
    return [];
  }
}


export function extractValidCompanyDomain(rawUrlOrDomain?: string): string | null {
  if (!rawUrlOrDomain || typeof rawUrlOrDomain !== 'string') return null;
  const raw = rawUrlOrDomain.trim().toLowerCase();
  if (!raw || raw.length < 4) return null;
  try {
    const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const parsed = new URL(withProto);
    const host = parsed.hostname.replace(/^www\./, '').trim();
    if (!host || !host.includes('.') || host.split('.').length < 2) return null;
    if (COMMON_PUBLIC_DOMAINS.has(host) || COMMON_PUBLIC_DOMAINS.has(`www.${host}`)) return null;
    return host;
  } catch {
    return null;
  }
}

export function readStoredCompanyDomains(limit = 100): string[] {
  try {
    const db = getLeadsDb();
    const cappedLimit = Math.min(Math.max(Math.floor(limit) || 100, 1), 500);
    if (
      cachedStoredCompanyDomains &&
      cachedStoredCompanyDomains.db === db &&
      cachedStoredCompanyDomains.counter === dbMutationCounter &&
      cachedStoredCompanyDomains.limit >= cappedLimit
    ) {
      return cachedStoredCompanyDomains.values.slice(0, cappedLimit);
    }
    const rows = getCachedStatement(
      db,
      `
      SELECT payload
      FROM leads
      WHERE json_extract(payload, '$.website') IS NOT NULL
         OR json_extract(payload, '$.companyWebsite') IS NOT NULL
         OR json_extract(payload, '$.companyDomain') IS NOT NULL
         OR company IS NOT NULL
      ORDER BY updated_at DESC
      LIMIT ?
    `,
    ).all(cappedLimit * 3) as { payload: string }[];

    const domains = new Set<string>();
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload);
        const candidates = [
          p.website,
          p.companyWebsite,
          p.companyDomain,
          p.domain,
          p.profile?.website,
          p.profile?.companyWebsite,
          p.profile?.companyDomain,
          p.profile?.contactDetails?.website,
        ];
        for (const cand of candidates) {
          const domain = extractValidCompanyDomain(cand);
          if (domain) domains.add(domain);
        }
      } catch {}
      if (domains.size >= cappedLimit) break;
    }
    const values = Array.from(domains).slice(0, cappedLimit);
    cachedStoredCompanyDomains = {
      db,
      counter: dbMutationCounter,
      limit: cappedLimit,
      values,
    };
    return [...values];
  } catch {
    return [];
  }
}

export function readStoredMetroSaturation(): Record<string, number> {
  try {
    const db = getLeadsDb();
    if (
      cachedStoredMetroSaturation &&
      cachedStoredMetroSaturation.db === db &&
      cachedStoredMetroSaturation.counter === dbMutationCounter
    ) {
      return { ...cachedStoredMetroSaturation.values };
    }
    // G13: engine-persisted leads store location under profile.*, so the
    // WHERE clause must match those paths too -- otherwise the
    // profile.location branch in the loop below is unreachable for them.
    const rows = getCachedStatement(
      db,
      `
      SELECT payload
      FROM leads
      WHERE json_extract(payload, '$.location') IS NOT NULL
         OR json_extract(payload, '$.city') IS NOT NULL
         OR json_extract(payload, '$.profile.location') IS NOT NULL
         OR json_extract(payload, '$.profile.city') IS NOT NULL
      ORDER BY updated_at DESC
      LIMIT 1000
    `,
    ).all() as { payload: string }[];

    const counts: Record<string, number> = {};
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload);
        const loc = String(p.location || p.profile?.location || p.city || p.profile?.city || '').toLowerCase().trim();
        if (!loc) continue;
        const tokens = loc.split(/[,|\/\-]/).map(t => t.trim()).filter(Boolean);
        for (const token of tokens) {
          if (token.length >= 3 && token.length <= 25 && !/\d/.test(token)) {
            counts[token] = (counts[token] || 0) + 1;
          }
        }
      } catch {}
    }
    cachedStoredMetroSaturation = {
      db,
      counter: dbMutationCounter,
      values: counts,
    };
    return { ...counts };
  } catch {
    return {};
  }
}

// =============================================================================
// Schema v32: Account-First Entity Graph, Typed IcpSpecs & Match Scores
// =============================================================================

export type StoredAccount = {
  accountId: string;
  rootDomain: string | null;
  canonicalName: string;
  displayName: string;
  businessModel: string | null;
  industry: string | null;
  hqCountry: string | null;
  sizeBand: string | null;
  orgStatus: "verified" | "provisional" | "blocked";
  primaryOffering: string | null;
  sourceUrl: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
};

export type StoredAccountFact = {
  factId: string;
  accountId: string;
  factKey: string;
  factValue: string;
  confidence: number;
  evidenceQuote: string;
  quoteVerified: boolean;
  sourceUrl: string | null;
  extractorVersion: string;
  observedAt: string;
  expiresAt: string;
};

export type StoredIcpSpec = {
  icpId: string;
  rawBrief: string;
  spec: any;
  compilerVersion: string;
  createdAt: string;
  lastUsedAt: string;
};

export type StoredMatchScore = {
  leadId: string;
  icpId: string;
  accountId: string | null;
  hardPass: -1 | 0 | 1;
  fitScore: number;
  intentScore: number;
  evidenceCoverage: number;
  verdictStatus: "qualified" | "qualified_partial" | "unknown" | "hard_fail";
  reasons: any;
  evaluatedAt: string;
};

function mapAccountRow(row: any): StoredAccount {
  return {
    accountId: String(row.account_id),
    rootDomain: row.root_domain ? String(row.root_domain) : null,
    canonicalName: String(row.canonical_name),
    displayName: String(row.display_name),
    businessModel: row.business_model ? String(row.business_model) : null,
    industry: row.industry ? String(row.industry) : null,
    hqCountry: row.hq_country ? String(row.hq_country) : null,
    sizeBand: row.size_band ? String(row.size_band) : null,
    orgStatus: (row.org_status || "verified") as StoredAccount["orgStatus"],
    primaryOffering: row.primary_offering ? String(row.primary_offering) : null,
    sourceUrl: row.source_url ? String(row.source_url) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    expiresAt: String(row.expires_at),
  };
}

function mapAccountFactRow(row: any): StoredAccountFact {
  return {
    factId: String(row.fact_id),
    accountId: String(row.account_id),
    factKey: String(row.fact_key),
    factValue: String(row.fact_value),
    confidence: Number(row.confidence) || 0,
    evidenceQuote: String(row.evidence_quote || ""),
    quoteVerified: Boolean(row.quote_verified),
    sourceUrl: row.source_url ? String(row.source_url) : null,
    extractorVersion: String(row.extractor_version || ""),
    observedAt: String(row.observed_at),
    expiresAt: String(row.expires_at),
  };
}

export function upsertAccount(account: {
  accountId: string;
  rootDomain?: string | null;
  canonicalName: string;
  displayName: string;
  businessModel?: string | null;
  industry?: string | null;
  hqCountry?: string | null;
  sizeBand?: string | null;
  orgStatus?: "verified" | "provisional" | "blocked";
  primaryOffering?: string | null;
  sourceUrl?: string | null;
  ttlDays?: number;
}): StoredAccount {
  const db = getLeadsDb();
  const now = new Date();
  const nowIso = now.toISOString();
  const ttl = Math.min(Math.max(Number(account.ttlDays ?? 90), 1), 365);
  const expiresIso = new Date(now.getTime() + ttl * 24 * 60 * 60 * 1000).toISOString();
  const rootDomain = account.rootDomain ? account.rootDomain.trim().toLowerCase() : null;
  const targetId = (() => {
    if (rootDomain) {
      const existing = db
        .prepare("SELECT account_id FROM accounts WHERE root_domain = ?")
        .get(rootDomain) as { account_id?: string } | undefined;
      if (existing?.account_id) return existing.account_id;
    }
    return account.accountId;
  })();
  db.prepare(`
    INSERT INTO accounts (
      account_id, root_domain, canonical_name, display_name, business_model,
      industry, hq_country, size_band, org_status, primary_offering, source_url,
      created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET
      root_domain = COALESCE(excluded.root_domain, accounts.root_domain),
      canonical_name = COALESCE(NULLIF(excluded.canonical_name, ''), accounts.canonical_name),
      display_name = COALESCE(NULLIF(excluded.display_name, ''), accounts.display_name),
      business_model = COALESCE(excluded.business_model, accounts.business_model),
      industry = COALESCE(NULLIF(excluded.industry, ''), accounts.industry),
      hq_country = COALESCE(NULLIF(excluded.hq_country, ''), accounts.hq_country),
      size_band = COALESCE(NULLIF(excluded.size_band, ''), accounts.size_band),
      org_status = excluded.org_status,
      primary_offering = COALESCE(NULLIF(excluded.primary_offering, ''), accounts.primary_offering),
      source_url = COALESCE(NULLIF(excluded.source_url, ''), accounts.source_url),
      updated_at = excluded.updated_at,
      expires_at = excluded.expires_at
  `).run(
    targetId,
    rootDomain,
    account.canonicalName,
    account.displayName,
    account.businessModel ?? null,
    account.industry ?? null,
    account.hqCountry ?? null,
    account.sizeBand ?? null,
    account.orgStatus || "verified",
    account.primaryOffering ?? null,
    account.sourceUrl ?? null,
    nowIso,
    nowIso,
    expiresIso,
  );
  const row = db.prepare("SELECT * FROM accounts WHERE account_id = ?").get(targetId);
  return mapAccountRow(row);
}

export function getAccountById(accountId: string): StoredAccount | null {
  if (!accountId) return null;
  const db = getLeadsDb();
  const row = db.prepare("SELECT * FROM accounts WHERE account_id = ?").get(accountId);
  return row ? mapAccountRow(row) : null;
}

export function getAccountByDomain(rootDomain: string): StoredAccount | null {
  const clean = String(rootDomain || "").trim().toLowerCase();
  if (!clean) return null;
  const db = getLeadsDb();
  const row = db.prepare("SELECT * FROM accounts WHERE root_domain = ?").get(clean);
  return row ? mapAccountRow(row) : null;
}

export function getAccountByCanonicalName(canonicalName: string): StoredAccount | null {
  const clean = String(canonicalName || "").trim().toLowerCase();
  if (!clean) return null;
  const db = getLeadsDb();
  const row = db
    .prepare("SELECT * FROM accounts WHERE canonical_name = ? ORDER BY (root_domain IS NOT NULL) DESC, updated_at DESC LIMIT 1")
    .get(clean);
  return row ? mapAccountRow(row) : null;
}

export function listAccounts(options: {
  businessModel?: string;
  hqCountry?: string;
  orgStatus?: string;
  limit?: number;
} = {}): StoredAccount[] {
  const db = getLeadsDb();
  const clauses: string[] = [];
  const params: any[] = [];
  if (options.businessModel) {
    clauses.push("business_model = ?");
    params.push(options.businessModel);
  }
  if (options.hqCountry) {
    clauses.push("LOWER(hq_country) = LOWER(?)");
    params.push(options.hqCountry);
  }
  if (options.orgStatus) {
    clauses.push("org_status = ?");
    params.push(options.orgStatus);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const lim = Math.min(Math.max(Number(options.limit) || 100, 1), 500);
  params.push(lim);
  const rows = db
    .prepare(`SELECT * FROM accounts ${where} ORDER BY updated_at DESC LIMIT ?`)
    .all(...params);
  return rows.map(mapAccountRow);
}

export function queryAccountsForIcp(params: {
  allowedBusinessModels?: string[];
  excludedBusinessModels?: string[];
  countries?: string[];
  limit?: number;
}): StoredAccount[] {
  const db = getLeadsDb();
  const nowIso = new Date().toISOString();
  const clauses: string[] = ["org_status != 'blocked'", "expires_at > ?"];
  const args: any[] = [nowIso];
  if (params.allowedBusinessModels && params.allowedBusinessModels.length > 0) {
    clauses.push(`business_model IN (${params.allowedBusinessModels.map(() => "?").join(",")})`);
    args.push(...params.allowedBusinessModels);
  }
  if (params.excludedBusinessModels && params.excludedBusinessModels.length > 0) {
    clauses.push(`(business_model IS NULL OR business_model NOT IN (${params.excludedBusinessModels.map(() => "?").join(",")}))`);
    args.push(...params.excludedBusinessModels);
  }
  if (params.countries && params.countries.length > 0) {
    const expanded = new Set<string>();
    for (const raw of params.countries) {
      const clean = String(raw || "").trim();
      if (!clean) continue;
      expanded.add(clean);
      const lower = clean.toLowerCase();
      if (["us", "usa", "united states", "united states of america", "u.s."].includes(lower)) {
        expanded.add("USA");
        expanded.add("US");
        expanded.add("United States");
      } else if (["uk", "gb", "united kingdom", "great britain", "britain", "england", "scotland", "wales"].includes(lower)) {
        expanded.add("UK");
        expanded.add("GB");
        expanded.add("United Kingdom");
      }
    }
    const countryList = Array.from(expanded);
    if (countryList.length > 0) {
      clauses.push(`(UPPER(hq_country) IN (${countryList.map(() => "UPPER(?)").join(",")}))`);
      args.push(...countryList);
    }
  }
  const lim = Math.min(Math.max(Number(params.limit) || 100, 1), 500);
  args.push(lim);
  const rows = db
    .prepare(`SELECT * FROM accounts WHERE ${clauses.join(" AND ")} ORDER BY (org_status = 'verified') DESC, updated_at DESC LIMIT ?`)
    .all(...args);
  return rows.map(mapAccountRow);
}

export function upsertAccountFacts(
  facts: Array<{
    accountId: string;
    factKey: string;
    factValue: string;
    confidence: number;
    evidenceQuote: string;
    quoteVerified?: boolean;
    sourceUrl?: string | null;
    extractorVersion?: string;
    ttlDays?: number;
  }>,
): number {
  if (!Array.isArray(facts) || facts.length === 0) return 0;
  const db = getLeadsDb();
  const now = new Date();
  const nowIso = now.toISOString();
  const stmt = db.prepare(`
    INSERT INTO account_facts (
      fact_id, account_id, fact_key, fact_value, confidence, evidence_quote,
      quote_verified, source_url, extractor_version, observed_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, fact_key, fact_value) DO UPDATE SET
      confidence = MAX(account_facts.confidence, excluded.confidence),
      evidence_quote = CASE WHEN length(excluded.evidence_quote) > 0 THEN excluded.evidence_quote ELSE account_facts.evidence_quote END,
      quote_verified = MAX(account_facts.quote_verified, excluded.quote_verified),
      source_url = COALESCE(excluded.source_url, account_facts.source_url),
      extractor_version = excluded.extractor_version,
      observed_at = excluded.observed_at,
      expires_at = excluded.expires_at
  `);
  let written = 0;
  db.exec("BEGIN");
  try {
    for (const f of facts) {
      if (!f.accountId || !f.factKey || !f.factValue) continue;
      const ttl = Math.min(Math.max(Number(f.ttlDays ?? 90), 1), 365);
      const expIso = new Date(now.getTime() + ttl * 24 * 60 * 60 * 1000).toISOString();
      const factId = crypto
        .createHash("sha1")
        .update(`${f.accountId}|${f.factKey}|${f.factValue}`)
        .digest("hex")
        .slice(0, 20);
      stmt.run(
        factId,
        f.accountId,
        f.factKey,
        f.factValue,
        Math.min(Math.max(Number(f.confidence) || 0, 0), 1),
        String(f.evidenceQuote || "").slice(0, 600),
        f.quoteVerified ? 1 : 0,
        f.sourceUrl ?? null,
        f.extractorVersion || "card-v1",
        nowIso,
        expIso,
      );
      written++;
    }
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
  return written;
}

export function getAccountFacts(accountId: string, includeExpired = false): StoredAccountFact[] {
  if (!accountId) return [];
  const db = getLeadsDb();
  const rows = includeExpired
    ? db.prepare("SELECT * FROM account_facts WHERE account_id = ? ORDER BY confidence DESC, observed_at DESC").all(accountId)
    : db.prepare("SELECT * FROM account_facts WHERE account_id = ? AND expires_at > ? ORDER BY confidence DESC, observed_at DESC").all(accountId, new Date().toISOString());
  return rows.map(mapAccountFactRow);
}

export function upsertIcpSpec(icpId: string, rawBrief: string, spec: any, compilerVersion = "icp-v1"): void {
  const db = getLeadsDb();
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO icp_specs (icp_id, raw_brief, spec_json, compiler_version, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(icp_id) DO UPDATE SET
      spec_json = excluded.spec_json,
      compiler_version = excluded.compiler_version,
      last_used_at = excluded.last_used_at
  `).run(icpId, rawBrief, JSON.stringify(spec), compilerVersion, nowIso, nowIso);
}

export function getIcpSpec(icpId: string): StoredIcpSpec | null {
  if (!icpId) return null;
  const db = getLeadsDb();
  const row = db.prepare("SELECT * FROM icp_specs WHERE icp_id = ?").get(icpId) as any;
  if (!row) return null;
  try {
    return {
      icpId: String(row.icp_id),
      rawBrief: String(row.raw_brief),
      spec: JSON.parse(row.spec_json),
      compilerVersion: String(row.compiler_version),
      createdAt: String(row.created_at),
      lastUsedAt: String(row.last_used_at),
    };
  } catch {
    return null;
  }
}

export function listIcpSpecs(limit = 50): Array<StoredIcpSpec & { matchCount: number }> {
  const db = getLeadsDb();
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = db.prepare(`
    SELECT s.*, COUNT(m.lead_id) as match_count
    FROM icp_specs s
    LEFT JOIN match_scores m ON m.icp_id = s.icp_id AND m.hard_pass = 1
    GROUP BY s.icp_id
    ORDER BY s.last_used_at DESC
    LIMIT ?
  `).all(lim) as any[];
  return rows.map((row) => ({
    icpId: String(row.icp_id),
    rawBrief: String(row.raw_brief),
    spec: (() => { try { return JSON.parse(row.spec_json); } catch { return null; } })(),
    compilerVersion: String(row.compiler_version),
    createdAt: String(row.created_at),
    lastUsedAt: String(row.last_used_at),
    matchCount: Number(row.match_count || 0),
  }));
}

export function upsertMatchScoresBatch(
  rows: Array<{
    leadId: string;
    icpId: string;
    accountId?: string | null;
    hardPass: -1 | 0 | 1;
    fitScore: number;
    intentScore: number;
    evidenceCoverage: number;
    verdictStatus: "qualified" | "qualified_partial" | "unknown" | "hard_fail";
    reasons?: any;
  }>,
): number {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const db = getLeadsDb();
  const nowIso = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO match_scores (
      lead_id, icp_id, account_id, hard_pass, fit_score, intent_score,
      evidence_coverage, verdict_status, reason_json, evaluated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(lead_id, icp_id) DO UPDATE SET
      account_id = COALESCE(excluded.account_id, match_scores.account_id),
      hard_pass = excluded.hard_pass,
      fit_score = excluded.fit_score,
      intent_score = excluded.intent_score,
      evidence_coverage = excluded.evidence_coverage,
      verdict_status = excluded.verdict_status,
      reason_json = excluded.reason_json,
      evaluated_at = excluded.evaluated_at
  `);
  let written = 0;
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      if (!r.leadId || !r.icpId) continue;
      stmt.run(
        r.leadId,
        r.icpId,
        r.accountId ?? null,
        r.hardPass,
        Math.min(Math.max(Number(r.fitScore) || 0, 0), 10),
        Math.min(Math.max(Number(r.intentScore) || 0, 0), 10),
        Math.min(Math.max(Number(r.evidenceCoverage) || 0, 0), 1),
        r.verdictStatus,
        r.reasons !== undefined ? JSON.stringify(r.reasons) : null,
        nowIso,
      );
      written++;
    }
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
  return written;
}

export function readMatchScoresByIcp(icpId: string, limit = 200): StoredMatchScore[] {
  if (!icpId) return [];
  const db = getLeadsDb();
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const rows = db.prepare(`
    SELECT * FROM match_scores
    WHERE icp_id = ?
    ORDER BY hard_pass DESC, fit_score DESC, intent_score DESC
    LIMIT ?
  `).all(icpId, lim) as any[];
  return rows.map((r) => ({
    leadId: String(r.lead_id),
    icpId: String(r.icp_id),
    accountId: r.account_id ? String(r.account_id) : null,
    hardPass: Number(r.hard_pass) as -1 | 0 | 1,
    fitScore: Number(r.fit_score) || 0,
    intentScore: Number(r.intent_score) || 0,
    evidenceCoverage: Number(r.evidence_coverage) || 0,
    verdictStatus: r.verdict_status as StoredMatchScore["verdictStatus"],
    reasons: (() => { try { return r.reason_json ? JSON.parse(r.reason_json) : null; } catch { return null; } })(),
    evaluatedAt: String(r.evaluated_at),
  }));
}

export function linkLeadAccountId(leadId: string, accountId: string): boolean {
  if (!leadId || !accountId) return false;
  const db = getLeadsDb();
  const res = db
    .prepare("UPDATE leads SET account_id = ? WHERE id = ? AND (account_id IS NULL OR account_id != ?)")
    .run(accountId, leadId, accountId);
  const changed = Number(res.changes || 0) > 0;
  if (changed) dbMutationCounter++;
  return changed;
}

export function readLeadsByAccountId(accountId: string, limit = 50): any[] {
  if (!accountId) return [];
  const db = getLeadsDb();
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = db
    .prepare("SELECT id, full_name, company, title, stage, review_status, score, email, account_id FROM leads WHERE account_id = ? ORDER BY updated_at DESC LIMIT ?")
    .all(accountId, lim);
  return rows;
}


