import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import path from 'path';
import fs from 'fs';
import { getSchema, USAGE_SAMPLES_TABLE_SQL, CHAT_MESSAGES_TABLE_SQL, AOE_COST_TABLES_SQL, AUTO_DISMISS_DAILY_TABLE_SQL } from './schema';
import { asBuffer, encryptDbFileBytes, isEncryptedDbFile } from './db-file';
import { backupPath, openDatabaseFile, SQLITE_MAGIC, type DatabaseRecovery } from './db-recovery';
import { canCleanUpPlaintext, cleanUpPlaintextCopies } from './plaintext-cleanup';
import { logger } from '../services/logger';

let db: SqlJsDatabase | null = null;
let dbPath: string | null = null;
let recovery: DatabaseRecovery | null = null;

function getDefaultDbPath(): string {
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  return path.join(appData, 'Jarvis', 'jarvis.db');
}

/**
 * Fsync the directory containing `filePath` so that a rename of a file in it
 * survives a crash. On Windows this is a no-op (the FS already guarantees
 * metadata durability); on POSIX it is required for rename durability.
 */
function fsyncDirectory(filePath: string): void {
  try {
    const dir = path.dirname(filePath);
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Directory fsync is best-effort; some filesystems/platforms don't support it.
  }
}

/**
 * Copy `source` to `dest` atomically: read, optionally encrypt (when the source
 * is a legacy plaintext database), write + fsync a temp file in the same
 * directory, then rename it over `dest`. A crash mid-copy leaves either the old
 * complete `dest` or the new complete one, never a truncated hybrid.
 */
function copyFileAtomicEncrypted(source: string, dest: string): void {
  let data: Buffer = fs.readFileSync(source);
  // Legacy plaintext databases get encrypted on the way into the backup so a
  // backup is never a plaintext copy of the user's data.
  if (!isEncryptedDbFile(data) && data.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
    data = encryptDbFileBytes(data);
  }
  const tmpPath = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeSync(fd, data, 0, data.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(tmpPath, dest);
    fsyncDirectory(dest);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* best effort cleanup */
    }
    throw err;
  }
}

/**
 * Keep up to 3 daily rotating backups of the database file.
 * Only rotates when the existing DB file is larger than a freshly-created empty DB
 * (empty sql.js DB is ≈ 4–8 KB; anything with real data is significantly larger).
 * Backups: jarvis.db.bak.1 (newest) … jarvis.db.bak.3 (oldest).
 * Each rotation step is an atomic copy (temp + fsync + rename) and legacy
 * plaintext sources are encrypted on the way in, so a backup is never partial
 * and never plaintext.
 */
function rotateDatabaseBackup(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  try {
    // Only bother if the file looks like it contains real rows (> 100 KB).
    const { size } = fs.statSync(filePath);
    if (size < 100_000) return;

    // Skip if we already backed up today.
    const bak1 = backupPath(filePath, 1);
    if (fs.existsSync(bak1)) {
      const mtime = fs.statSync(bak1).mtime;
      if (mtime.toDateString() === new Date().toDateString()) return;
    }

    // Rotate: .bak.2 → .bak.3, .bak.1 → .bak.2, current → .bak.1
    // Each step is atomic so a crash mid-rotation never leaves a partial backup.
    const bak2 = backupPath(filePath, 2);
    const bak3 = backupPath(filePath, 3);
    if (fs.existsSync(bak2)) copyFileAtomicEncrypted(bak2, bak3);
    if (fs.existsSync(bak1)) copyFileAtomicEncrypted(bak1, bak2);
    copyFileAtomicEncrypted(filePath, bak1);
    logger.debug('[DB] Daily backup rotated →', bak1);
  } catch (err) {
    logger.warn('[DB] Backup rotation failed (non-fatal):', (err as Error).message);
  }
}

export async function getDatabase(customDbPath?: string): Promise<SqlJsDatabase> {
  if (db) return db;

  const resolvedPath = customDbPath || getDefaultDbPath();
  dbPath = resolvedPath;
  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const t0 = Date.now();
  const lap = (step: string): void => logger.info(`[DB] ${step} (${Date.now() - t0}ms)`);

  const SQL = await initSqlJs();
  lap('sql.js initialised');

  let opened: SqlJsDatabase;
  let cleanUpPlaintext = false;
  recovery = null;
  if (fs.existsSync(resolvedPath)) {
    // Decrypts when the file carries the encryption magic header; a legacy
    // plaintext file is loaded as-is and migrated to encrypted on the next
    // save. A decrypt failure throws and leaves the file untouched.
    // A corrupt file is replaced by its newest usable backup.
    ({ database: opened, recovery } = openDatabaseFile(SQL, resolvedPath));
    lap('database opened in memory');
    // Rotate a backup once per day, only if there's data to keep. This comes
    // after opening so a corrupt file never pushes out a good backup, and
    // before the first save so the backup predates any migration.
    if (!recovery) {
      rotateDatabaseBackup(resolvedPath);
      lap('backup rotation done');
      cleanUpPlaintext = canCleanUpPlaintext(resolvedPath);
    }
  } else {
    opened = new SQL.Database();
  }

  initializeSchema(opened);
  // Only now: closeDatabase() saves `db` on quit, so a database that failed to
  // initialise must not be reachable through it.
  db = opened;
  lap('schema checked/migrated');
  saveDatabaseNow(); // persist after schema init
  lap('initial save done');
  // Not awaited: re-encrypting old backups can take seconds and startup need not wait.
  if (cleanUpPlaintext) void cleanUpPlaintextCopies(resolvedPath);
  return db;
}

/**
 * Creates an in-memory database (for testing).
 */
export async function createMemoryDatabase(): Promise<SqlJsDatabase> {
  const SQL = await initSqlJs();
  const memDb = new SQL.Database();
  initializeSchema(memDb);
  return memDb;
}

// Bump this whenever a new `if (userVersion === N)` block is added at the end
// of the chain in runMigrationStep(). A unit test fails if the chain does not
// reach this version from every older one.
export const LATEST_SCHEMA_VERSION = 46;

function readUserVersion(database: SqlJsDatabase): number {
  const result = database.exec('PRAGMA user_version');
  return result.length > 0 ? (result[0].values[0][0] as number) : 0;
}

/**
 * Brings the database to LATEST_SCHEMA_VERSION, running every missing migration.
 * A database from a newer app version is left alone. Throws when a migration
 * fails or does not advance the version; the caller must then discard this
 * half-migrated database and not save it, so the file on disk keeps its state.
 */
export function initializeSchema(database: SqlJsDatabase): void {
  let version = readUserVersion(database);
  while (version < LATEST_SCHEMA_VERSION) {
    try {
      runMigrationStep(database, version);
    } catch (err) {
      logger.error(`[DB] Migration from schema version ${version} failed:`, err instanceof Error ? err.message : String(err));
      throw err;
    }
    const next = readUserVersion(database);
    if (next <= version) {
      throw new Error(`Database migration is stuck at schema version ${version} (expected ${LATEST_SCHEMA_VERSION})`);
    }
    version = next;
  }
}

/** Adds a column, unless an older build already created the table with it. */
function addColumn(database: SqlJsDatabase, table: string, column: string, definition: string): void {
  const info = database.exec(`PRAGMA table_info(${table})`);
  if (info[0]?.values.some((row: unknown[]) => row[1] === column)) return;
  database.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/**
 * Runs the migration that starts at `userVersion` and sets the version it ends
 * at. Set the version last in each block, so a failed step is not marked as done.
 * Exported for tests; use initializeSchema().
 */
export function runMigrationStep(database: SqlJsDatabase, userVersion: number): void {
  if (userVersion === 0) {
    database.run(getSchema());
    seedBuiltInAgents(database);
    database.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION}`);
  }

  if (userVersion === 1) {
    // Migration v1 → v2: add discovery_enabled to github_orgs
    addColumn(database, 'github_orgs', 'discovery_enabled', 'INTEGER DEFAULT 1');
    database.run('PRAGMA user_version = 2');
  }

  if (userVersion === 2) {
    // Migration v2 → v3: add avatar_url to github_auth
    addColumn(database, 'github_auth', 'avatar_url', 'TEXT');
    database.run('PRAGMA user_version = 3');
  }

  if (userVersion === 3) {
    // Migration v3 → v4: add pat (Personal Access Token) to github_auth
    addColumn(database, 'github_auth', 'pat', 'TEXT');
    database.run('PRAGMA user_version = 4');
  }

  if (userVersion === 4) {
    // Migration v4 → v5: add starred flag to github_repos
    addColumn(database, 'github_repos', 'starred', 'INTEGER DEFAULT 0');
    database.run('PRAGMA user_version = 5');
  }

  if (userVersion === 5) {
    // Migration v5 → v6: add github_notifications cache table
    database.run(`
      CREATE TABLE IF NOT EXISTS github_notifications (
        id             TEXT PRIMARY KEY,
        repo_full_name TEXT NOT NULL,
        repo_owner     TEXT NOT NULL,
        subject_type   TEXT,
        subject_title  TEXT,
        subject_url    TEXT,
        reason         TEXT,
        unread         INTEGER DEFAULT 1,
        updated_at     TEXT,
        fetched_at     DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_notif_repo ON github_notifications(repo_full_name)');
    database.run('CREATE INDEX IF NOT EXISTS idx_notif_owner ON github_notifications(repo_owner)');
    database.run('PRAGMA user_version = 6');
  }

  if (userVersion === 6) {
    // Migration v6 → v7: add local repo scanning tables
    addColumn(database, 'local_repos', 'name', 'TEXT');
    database.run(`
      CREATE TABLE IF NOT EXISTS local_scan_folders (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        path     TEXT NOT NULL UNIQUE,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS local_repo_remotes (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        local_repo_id  INTEGER NOT NULL REFERENCES local_repos(id) ON DELETE CASCADE,
        name           TEXT NOT NULL,
        url            TEXT NOT NULL,
        github_repo_id INTEGER REFERENCES github_repos(id),
        UNIQUE(local_repo_id, name)
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_local_repo_remotes_local_repo_id ON local_repo_remotes(local_repo_id)');
    database.run('PRAGMA user_version = 7');
  }

  if (userVersion === 7) {
    // Migration v7 → v8: add collaboration_reason to github_repos
    addColumn(database, 'github_repos', 'collaboration_reason', 'TEXT');
    database.run('PRAGMA user_version = 8');
  }

  if (userVersion === 8) {
    // Migration v8 → v9: add workflow run cache + agent framework tables
    createWorkflowAndAgentTables(database);
    database.run('PRAGMA user_version = 9');
  }

  if (userVersion === 9) {
    // Migration v9 → v10: add repo_secrets table for GitHub Actions secret names
    database.run(`
      CREATE TABLE IF NOT EXISTS repo_secrets (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        github_repo_id INTEGER NOT NULL REFERENCES github_repos(id) ON DELETE CASCADE,
        secret_name    TEXT NOT NULL,
        scanned_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(github_repo_id, secret_name)
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_repo_secrets_repo_id ON repo_secrets(github_repo_id)');
    database.run('PRAGMA user_version = 10');
  }

  if (userVersion === 10) {
    // Migration v10 → v11: add secret_scan_favorites table
    database.run(`
      CREATE TABLE IF NOT EXISTS secret_scan_favorites (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type TEXT NOT NULL CHECK(target_type IN ('org', 'repo')),
        target_name TEXT NOT NULL UNIQUE,
        added_at    DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.run('PRAGMA user_version = 11');
  }

  if (userVersion === 11) {
    // Migration v11 → v12: add groups tables for grouped source configuration
    database.run(`
      CREATE TABLE IF NOT EXISTS groups (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT NOT NULL UNIQUE,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS group_local_repos (
        group_id      INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        local_repo_id INTEGER NOT NULL REFERENCES local_repos(id) ON DELETE CASCADE,
        added_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (group_id, local_repo_id)
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS group_github_repos (
        group_id       INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        github_repo_id INTEGER NOT NULL REFERENCES github_repos(id) ON DELETE CASCADE,
        added_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (group_id, github_repo_id)
      )
    `);
    database.run('PRAGMA user_version = 12');
  }

  if (userVersion === 12) {
    // Migration v12 → v13: add OneDrive customer folder discovery tables
    database.run(`
      CREATE TABLE IF NOT EXISTS onedrive_roots (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        path     TEXT NOT NULL UNIQUE,
        label    TEXT NOT NULL,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS onedrive_customer_folders (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id      INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        root_id       INTEGER NOT NULL REFERENCES onedrive_roots(id) ON DELETE CASCADE,
        folder_path   TEXT,
        status        TEXT NOT NULL DEFAULT 'not_found',
        discovered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        scanned_at    DATETIME,
        UNIQUE(group_id, root_id)
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_onedrive_cf_group ON onedrive_customer_folders(group_id)');
    database.run(`
      CREATE TABLE IF NOT EXISTS onedrive_files (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id     INTEGER NOT NULL REFERENCES onedrive_customer_folders(id) ON DELETE CASCADE,
        name          TEXT NOT NULL,
        extension     TEXT,
        relative_path TEXT NOT NULL,
        last_modified DATETIME,
        size_bytes    INTEGER,
        scanned_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(folder_id, relative_path)
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_onedrive_files_folder ON onedrive_files(folder_id)');
    database.run('PRAGMA user_version = 13');
  }

  if (userVersion === 13 || userVersion === 14) {
    // Migration v13/v14 → v15: add OneDrive customer folder discovery tables.
    // v13 has no dedicated block of its own — a database sitting at v13 (reached
    // via the v12→v13 migration above) falls into this same block as v14, since
    // both need identical tables and every statement uses IF NOT EXISTS.
    // (v14 databases arise from users who ran the browser-companion build which
    // used v12→v13 and v13→v14 as separate steps before this schema converged.)
    database.run(`
      CREATE TABLE IF NOT EXISTS onedrive_roots (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        path     TEXT NOT NULL UNIQUE,
        label    TEXT NOT NULL,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS onedrive_customer_folders (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id      INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        root_id       INTEGER NOT NULL REFERENCES onedrive_roots(id) ON DELETE CASCADE,
        folder_path   TEXT,
        status        TEXT NOT NULL DEFAULT 'not_found',
        discovered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        scanned_at    DATETIME,
        UNIQUE(group_id, root_id)
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_onedrive_cf_group ON onedrive_customer_folders(group_id)');
    database.run(`
      CREATE TABLE IF NOT EXISTS onedrive_files (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id     INTEGER NOT NULL REFERENCES onedrive_customer_folders(id) ON DELETE CASCADE,
        name          TEXT NOT NULL,
        extension     TEXT,
        relative_path TEXT NOT NULL,
        last_modified DATETIME,
        size_bytes    INTEGER,
        scanned_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(folder_id, relative_path)
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_onedrive_files_folder ON onedrive_files(folder_id)');
    database.run('PRAGMA user_version = 15');
  }

  if (userVersion === 15) {
    // Migration v15 → v16: add browser companion tables
    database.run(`
      CREATE TABLE IF NOT EXISTS browser_skills (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        name              TEXT NOT NULL UNIQUE,
        description       TEXT,
        start_url         TEXT NOT NULL,
        instructions      TEXT NOT NULL,
        extract_selector  TEXT,
        created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at        DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS browser_skill_runs (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        skill_id        INTEGER NOT NULL REFERENCES browser_skills(id) ON DELETE CASCADE,
        status          TEXT DEFAULT 'pending',
        started_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at    DATETIME,
        extracted_data  TEXT,
        error           TEXT
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_browser_skill_runs_skill ON browser_skill_runs(skill_id)');
    database.run('PRAGMA user_version = 16');
  }

  if (userVersion === 15 || userVersion === 16) {
    // Migration v16 → v17: cache notification subject actor metadata
    addColumn(database, 'github_notifications', 'subject_actor_login', 'TEXT');
    addColumn(database, 'github_notifications', 'subject_actor_type', 'TEXT');
    database.run('PRAGMA user_version = 17');
  }

  if (userVersion === 17) {
    // Migration v17 → v18: add workflow_path to github_workflow_runs for filter URL support.
    // Some March 2026 builds used v9..v11 for the secrets tables only, so their
    // databases got here without the v9 workflow and agent tables.
    createWorkflowAndAgentTables(database);
    addColumn(database, 'github_workflow_runs', 'workflow_path', 'TEXT');
    database.run('PRAGMA user_version = 18');
  }

  if (userVersion === 18) {
    // Migration v18 → v19: add ruddr_project_name to groups for Ruddr project linking
    addColumn(database, 'groups', 'ruddr_project_name', 'TEXT');
    database.run('PRAGMA user_version = 19');
  }

  if (userVersion === 19) {
    // Migration v19 → v20: create ruddr_projects cache table
    database.run(`
      CREATE TABLE IF NOT EXISTS ruddr_projects (
        name      TEXT NOT NULL,
        path      TEXT NOT NULL,
        note      TEXT,
        cached_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (path)
      )
    `);
    database.run('PRAGMA user_version = 20');
  }

  if (userVersion === 20) {
    // Migration v20 → v21: add cloud_folder_url to ruddr_projects
    addColumn(database, 'ruddr_projects', 'cloud_folder_url', 'TEXT');
    database.run('PRAGMA user_version = 21');
  }

  if (userVersion === 21) {
    // Migration v21 → v22: add discovered_at to ruddr_projects
    // Use DEFAULT NULL (not CURRENT_TIMESTAMP) — SQLite/sql.js forbids non-constant
    // defaults in ALTER TABLE. Existing rows get NULL; the value is filled in on the
    // next Ruddr sync by the COALESCE upsert in saveRuddrProjectsToDb.
    addColumn(database, 'ruddr_projects', 'discovered_at', 'DATETIME DEFAULT NULL');
    database.run('PRAGMA user_version = 22');
  }

  if (userVersion === 22) {
    // Migration v22 → v23: add auto_dismiss_log table for tracking auto-dismissed notifications
    database.run(`
      CREATE TABLE IF NOT EXISTS auto_dismiss_log (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          notification_id TEXT NOT NULL,
          dismissed_at    TEXT NOT NULL DEFAULT (datetime('now')),
          reason          TEXT NOT NULL,
          repo_full_name  TEXT,
          subject_title   TEXT,
          subject_type    TEXT
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_auto_dismiss_log_date ON auto_dismiss_log(dismissed_at)');
    database.run('PRAGMA user_version = 23');
  }

  if (userVersion === 23) {
    // Migration v23 → v24: add OneNote page content cache table
    database.run(`
      CREATE TABLE IF NOT EXISTS onedrive_onenote_cache (
          id                  INTEGER PRIMARY KEY AUTOINCREMENT,
          folder_id           INTEGER NOT NULL,
          relative_path       TEXT NOT NULL,
          section_name        TEXT,
          page_index          INTEGER NOT NULL,
          page_level          INTEGER NOT NULL DEFAULT 1,
          page_title          TEXT,
          page_date           TEXT,
          page_last_modified  TEXT,
          page_content        TEXT,
          file_last_modified  TEXT,
          read_source         TEXT NOT NULL DEFAULT 'binary',
          cached_at           DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(folder_id, relative_path, page_index)
      )
    `);
    database.run(`
      CREATE INDEX IF NOT EXISTS idx_onenote_cache_lookup
      ON onedrive_onenote_cache(folder_id, relative_path)
    `);
    database.run('PRAGMA user_version = 24');
  }

  if (userVersion === 24) {
    // Migration v24 → v25: add index on page_last_modified
    // (column was already included in the v23→v24 CREATE TABLE)
    database.run(`
      CREATE INDEX IF NOT EXISTS idx_onenote_cache_modified
      ON onedrive_onenote_cache(page_last_modified)
    `);

    database.run('PRAGMA user_version = 25');
  }

  if (userVersion === 25) {
    // Migration v25 → v26: add failing_step_name + error_highlights to
    // github_workflow_jobs so agent context can name the failing step and
    // lead with GitHub's own ##[error] annotations.
    addColumn(database, 'github_workflow_jobs', 'failing_step_name', 'TEXT');
    addColumn(database, 'github_workflow_jobs', 'error_highlights', 'TEXT');
    database.run('PRAGMA user_version = 26');
  }

  if (userVersion === 26) {
    // Migration v26 → v27: track which analysis tier produced an agent
    // session (local Ollama vs. Claude Agent SDK escalation) and link an
    // escalation back to the local triage session that prompted it.
    addColumn(database, 'agent_sessions', 'provider', "TEXT NOT NULL DEFAULT 'ollama'");
    addColumn(database, 'agent_sessions', 'model', 'TEXT');
    addColumn(database, 'agent_sessions', 'parent_session_id', 'INTEGER REFERENCES agent_sessions(id)');
    database.run('CREATE INDEX IF NOT EXISTS idx_agent_sessions_parent ON agent_sessions(parent_session_id)');
    database.run('PRAGMA user_version = 27');
  }

  if (userVersion === 27) {
    // Migration v27 → v28: refresh the seeded Workflow Failure Analyst system
    // prompt so it knows about the assign_copilot action (Copilot coding agent
    // handoff) — a data-only update, no schema change.
    database.run(
      `UPDATE agent_definitions SET system_prompt = ?, updated_at = datetime('now') WHERE name = 'Workflow Failure Analyst'`,
      [WORKFLOW_FAILURE_ANALYST_PROMPT],
    );
    database.run('PRAGMA user_version = 28');
  }

  if (userVersion === 28) {
    // Migration v28 → v29: persist the Ruddr budget cache so the Groups
    // dashboard can render known figures instantly on open and only re-scrape
    // once the cache TTL has expired.
    database.run(`
      CREATE TABLE IF NOT EXISTS ruddr_budgets (
        project_name              TEXT NOT NULL,
        project_url               TEXT,
        actual_billable_hours     TEXT,
        actual_non_billable_hours TEXT,
        actual_total_hours        TEXT,
        budget                    TEXT,
        budget_left               TEXT,
        note                      TEXT,
        cloud_folder_url          TEXT,
        fetched_at                DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (project_name)
      )
    `);
    database.run('PRAGMA user_version = 29');
  }

  if (userVersion === 29) {
    // Migration v29 → v30: track PR review-readiness for PRs linked to active
    // agent sessions, so the "ready for review" notification fires once per
    // head commit instead of on every background sweep.
    database.run(`
      CREATE TABLE IF NOT EXISTS pr_readiness (
        repo_full_name      TEXT NOT NULL,
        pr_number           INTEGER NOT NULL,
        head_sha            TEXT NOT NULL,
        ready               INTEGER NOT NULL DEFAULT 0,
        waiting_on          TEXT,
        checked_at          TEXT NOT NULL,
        ready_notified_sha  TEXT,
        PRIMARY KEY (repo_full_name, pr_number)
      )
    `);
    database.run('PRAGMA user_version = 30');
  }

  if (userVersion === 30) {
    // Migration v30 → v31: refresh the seeded Workflow Failure Analyst system
    // prompt — de-choreographed the analysis steps and made the JSON output
    // instruction provider-conditional (see runAgentSession's
    // renderSystemPrompt) instead of always asking the model to hand-write a
    // fenced JSON block that the Claude Agent SDK escalation tier already
    // gets via --json-schema. A data-only update, no schema change.
    database.run(
      `UPDATE agent_definitions SET system_prompt = ?, updated_at = datetime('now') WHERE name = 'Workflow Failure Analyst'`,
      [WORKFLOW_FAILURE_ANALYST_PROMPT],
    );
    database.run('PRAGMA user_version = 31');
  }

  if (userVersion === 31) {
    // Migration v31 → v32: multi-account + GHE.com support.
    //  - which GitHub account to use per owner / per repo
    //  - which accounts can see which discovered repo
    //  - PAT accounts on non-github.com hosts
    //  - host (and owning account) on discovered repos, orgs and notifications
    addColumn(database, 'github_repos', 'host', "TEXT NOT NULL DEFAULT 'github.com'");
    addColumn(database, 'github_orgs', 'host', "TEXT NOT NULL DEFAULT 'github.com'");
    addColumn(database, 'github_notifications', 'host', "TEXT NOT NULL DEFAULT 'github.com'");
    addColumn(database, 'github_notifications', 'account', 'TEXT');
    database.run(`
      CREATE TABLE IF NOT EXISTS github_host_accounts (
        id         TEXT PRIMARY KEY,
        host       TEXT NOT NULL,
        login      TEXT NOT NULL,
        pat        TEXT,
        avatar_url TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS github_repo_accounts (
        repo_ref TEXT NOT NULL,
        account  TEXT NOT NULL,
        seen_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (repo_ref, account)
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS github_account_assignments (
        scope      TEXT NOT NULL,
        key        TEXT NOT NULL,
        login      TEXT NOT NULL,
        source     TEXT NOT NULL DEFAULT 'manual',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (scope, key)
      )
    `);
    database.run('PRAGMA user_version = 32');
  }

  if (userVersion === 32) {
    // Migration v32 → v33: searchable repo catalog.
    //  - watching: repos the user watches (GET /user/subscriptions)
    //  - readme_*: README excerpt (top 200 lines) trickle-loaded per repo,
    //    with the ETag so refreshes are conditional (304s cost no rate limit)
    //  - large_org / large_org_approved: orgs with more than 500 repos are
    //    skipped by discovery until the user explicitly approves them
    addColumn(database, 'github_repos', 'watching', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(database, 'github_repos', 'readme_excerpt', 'TEXT');
    addColumn(database, 'github_repos', 'readme_etag', 'TEXT');
    addColumn(database, 'github_repos', 'readme_status', 'TEXT');
    addColumn(database, 'github_repos', 'readme_fetched_at', 'DATETIME');
    addColumn(database, 'github_orgs', 'large_org', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(database, 'github_orgs', 'large_org_approved', 'INTEGER NOT NULL DEFAULT 0');
    database.run('PRAGMA user_version = 33');
  }

  if (userVersion === 33) {
    // Migration v33 → v34: persist recent failed background task runs.
    database.run(`CREATE TABLE IF NOT EXISTS task_failures (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id    TEXT NOT NULL,
        failed_at  TEXT NOT NULL,
        error      TEXT NOT NULL
    )`);
    database.run('PRAGMA user_version = 34');
  }

  if (userVersion === 34) {
    // Migration v34 → v35: trickle secrets scanning across org repos.
    //  - github_repos.secrets_scanned_at / secrets_scan_status: when a repo's
    //    secret names were last fetched, so unchanged repos are skipped
    //  - github_orgs.secret_scan_enabled: NULL = automatic (on for orgs up to
    //    SECRET_SCAN_MAX_AUTO_ORG_REPOS repos), 1 = always, 0 = never.
    //    Former org favorites become an explicit "always".
    addColumn(database, 'github_repos', 'secrets_scanned_at', 'DATETIME');
    addColumn(database, 'github_repos', 'secrets_scan_status', 'TEXT');
    addColumn(database, 'github_orgs', 'secret_scan_enabled', 'INTEGER');
    database.run(`UPDATE github_repos SET secrets_scan_status = 'ok',
      secrets_scanned_at = (SELECT MAX(s.scanned_at) FROM repo_secrets s WHERE s.github_repo_id = github_repos.id)
      WHERE id IN (SELECT github_repo_id FROM repo_secrets)`);
    database.run(`UPDATE github_orgs SET secret_scan_enabled = 1
      WHERE LOWER(login) IN (SELECT LOWER(target_name) FROM secret_scan_favorites WHERE target_type = 'org')`);
    database.run(`DELETE FROM secret_scan_favorites WHERE target_type = 'org'`);
    database.run('PRAGMA user_version = 35');
  }

  if (userVersion === 35) {
    // Migration v35 → v36: Ruddr hours cache. Weeks of the logged-in member's
    // time entries, fetched slowly backwards and stored per day, project and task.
    database.run(`
      CREATE TABLE IF NOT EXISTS ruddr_time_weeks (
        week_start           TEXT PRIMARY KEY,
        status               TEXT NOT NULL,
        total_minutes        INTEGER NOT NULL DEFAULT 0,
        approved_minutes     INTEGER NOT NULL DEFAULT 0,
        billable_minutes     INTEGER,
        non_billable_minutes INTEGER,
        internal_minutes     INTEGER,
        time_off_minutes     INTEGER,
        member_id            TEXT,
        error                TEXT,
        fetched_at           DATETIME NOT NULL
      )
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS ruddr_time_entries (
        entry_date   TEXT NOT NULL,
        week_start   TEXT NOT NULL,
        project_path TEXT NOT NULL,
        task_path    TEXT NOT NULL DEFAULT '',
        client_name  TEXT,
        project_name TEXT NOT NULL,
        task_name    TEXT,
        minutes      INTEGER NOT NULL,
        PRIMARY KEY (entry_date, project_path, task_path)
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_ruddr_time_entries_week ON ruddr_time_entries(week_start)');
    database.run('CREATE INDEX IF NOT EXISTS idx_ruddr_time_entries_project ON ruddr_time_entries(project_path, entry_date)');
    database.run('PRAGMA user_version = 36');
  }

  if (userVersion === 36) {
    // Migration v36 → v37: Ruddr hours now come from Ruddr's time-entries API,
    // one row per entry with its note, instead of one row per week-grid cell.
    // The cell rows can't be converted (no entry ids or notes), so they are
    // dropped and every week is fetched again by the hours discovery.
    database.run('DROP TABLE IF EXISTS ruddr_time_entries');
    database.run(`
      CREATE TABLE ruddr_time_entries (
        entry_id     TEXT PRIMARY KEY,
        entry_date   TEXT NOT NULL,
        week_start   TEXT NOT NULL,
        project_path TEXT NOT NULL,
        task_path    TEXT NOT NULL DEFAULT '',
        client_name  TEXT,
        project_name TEXT NOT NULL,
        task_name    TEXT,
        minutes      INTEGER NOT NULL,
        notes        TEXT,
        status_id    TEXT,
        type_id      TEXT,
        is_billable  INTEGER
      )
    `);
    database.run('CREATE INDEX IF NOT EXISTS idx_ruddr_time_entries_week ON ruddr_time_entries(week_start)');
    database.run('CREATE INDEX IF NOT EXISTS idx_ruddr_time_entries_project ON ruddr_time_entries(project_path, entry_date)');
    database.run(`
      CREATE TABLE IF NOT EXISTS ruddr_time_weeks (
        week_start           TEXT PRIMARY KEY,
        status               TEXT NOT NULL,
        total_minutes        INTEGER NOT NULL DEFAULT 0,
        approved_minutes     INTEGER NOT NULL DEFAULT 0,
        billable_minutes     INTEGER,
        non_billable_minutes INTEGER,
        internal_minutes     INTEGER,
        time_off_minutes     INTEGER,
        member_id            TEXT,
        error                TEXT,
        fetched_at           DATETIME NOT NULL
      )
    `);
    database.run('DELETE FROM ruddr_time_weeks');
    database.run('PRAGMA user_version = 37');
  }

  if (userVersion === 37) {
    // Migration v37 → v38: optional per-skill run interval so browser skills
    // can be run unattended by a background task (NULL = never scheduled).
    addColumn(database, 'browser_skills', 'interval_minutes', 'INTEGER');
    database.run('PRAGMA user_version = 38');
  }

  if (userVersion === 38) {
    // Migration v38 → v39: usage samples (GitHub rate limits, Claude windows,
    // Copilot credits), kept for 30 days for the status-bar history dialog.
    database.run(USAGE_SAMPLES_TABLE_SQL);
    database.run('PRAGMA user_version = 39');
  }

  if (userVersion === 39) {
    // Migration v39 → v40: drop the `conversations` and `task_history` tables.
    // They were created by the base schema but never read or written by any code.
    database.run('DROP TABLE IF EXISTS conversations');
    database.run('DROP TABLE IF EXISTS task_history');
    database.run('PRAGMA user_version = 40');
  }

  if (userVersion === 40) {
    // Migration v40 → v41: the single current Ollama chat conversation, so it
    // survives closing the panel, reloads and restarts.
    database.run(CHAT_MESSAGES_TABLE_SQL);
    database.run('PRAGMA user_version = 41');
  }

  if (userVersion === 41) {
    // Migration v41 → v42: GitHub's created_at/updated_at per Actions secret
    // (NULL for rows scanned earlier = "age unknown" until the next rescan).
    addColumn(database, 'repo_secrets', 'created_at', 'TEXT DEFAULT NULL');
    addColumn(database, 'repo_secrets', 'updated_at', 'TEXT DEFAULT NULL');
    database.run('PRAGMA user_version = 42');
  }

  if (userVersion === 42) {
    // Migration v42 → v43: cost in USD per agent session, as reported by the
    // provider (NULL for Ollama sessions and for runs before this column).
    addColumn(database, 'agent_sessions', 'cost_usd', 'REAL DEFAULT NULL');
    database.run('PRAGMA user_version = 43');
  }

  if (userVersion === 43) {
    // Migration v43 → v44: the base schema gained ruddr_project_paths without a
    // migration, so only databases created after that have it.
    addColumn(database, 'groups', 'ruddr_project_paths', 'TEXT');
    database.run('PRAGMA user_version = 44');
  }

  if (userVersion === 44) {
    // Migration v44 → v45: daily usage of Agent of Empires sessions and daily costs of their VM.
    database.run(AOE_COST_TABLES_SQL);
    database.run('PRAGMA user_version = 45');
  }

  if (userVersion === 45) {
    // Migration v45 → v46: daily counts that replace old auto_dismiss_log rows
    // (the roll-up itself runs at startup, see notifications/dismiss-log-retention.ts).
    database.run(AUTO_DISMISS_DAILY_TABLE_SQL);
    database.run('PRAGMA user_version = 46');
  }
}

/** The v9 shape of the workflow run cache and agent framework tables; later migrations add columns. */
function createWorkflowAndAgentTables(database: SqlJsDatabase): void {
  database.run(`
    CREATE TABLE IF NOT EXISTS github_workflow_runs (
      id              TEXT PRIMARY KEY,
      repo_full_name  TEXT NOT NULL,
      workflow_name   TEXT,
      workflow_id     TEXT,
      head_branch     TEXT,
      head_sha        TEXT,
      event           TEXT,
      status          TEXT,
      conclusion      TEXT,
      run_number      INTEGER,
      run_started_at  DATETIME,
      updated_at      DATETIME,
      html_url        TEXT,
      fetched_at      DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  database.run('CREATE INDEX IF NOT EXISTS idx_wf_runs_repo ON github_workflow_runs(repo_full_name)');
  database.run('CREATE INDEX IF NOT EXISTS idx_wf_runs_conclusion ON github_workflow_runs(repo_full_name, conclusion)');
  database.run(`
    CREATE TABLE IF NOT EXISTS github_workflow_jobs (
      id              TEXT PRIMARY KEY,
      run_id          TEXT NOT NULL,
      repo_full_name  TEXT NOT NULL,
      name            TEXT,
      status          TEXT,
      conclusion      TEXT,
      started_at      DATETIME,
      completed_at    DATETIME,
      log_excerpt     TEXT,
      fetched_at      DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  database.run('CREATE INDEX IF NOT EXISTS idx_wf_jobs_run ON github_workflow_jobs(run_id)');
  database.run(`
    CREATE TABLE IF NOT EXISTS agent_definitions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL UNIQUE,
      description   TEXT,
      system_prompt TEXT NOT NULL,
      tools_allowed TEXT,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  database.run(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id      INTEGER NOT NULL REFERENCES agent_definitions(id),
      scope_type    TEXT NOT NULL,
      scope_value   TEXT,
      status        TEXT DEFAULT 'pending',
      started_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at  DATETIME,
      summary       TEXT,
      raw_result    TEXT
    )
  `);
  database.run('CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent ON agent_sessions(agent_id)');
  database.run(`
    CREATE TABLE IF NOT EXISTS agent_findings (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id      INTEGER NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      finding_type    TEXT NOT NULL,
      subject         TEXT,
      reason          TEXT,
      pattern         TEXT,
      action_type     TEXT,
      action_data     TEXT,
      approved        INTEGER,
      approved_at     DATETIME,
      executed_at     DATETIME,
      execution_error TEXT
    )
  `);
  database.run('CREATE INDEX IF NOT EXISTS idx_findings_session ON agent_findings(session_id)');

  // Seed built-in agent definitions
  seedBuiltInAgents(database);
}

const WORKFLOW_FAILURE_ANALYST_PROMPT = `You are Jarvis's Workflow Failure Analyst. You have been given raw GitHub Actions log excerpts and workflow run history for a repository. Your job is to perform deep root-cause analysis — not simply re-summarise the data provided.

You will receive:
1. NOTIFICATIONS: Unread GitHub notifications.
2. WORKFLOW_RUNS: Recent runs (last 7 days) grouped by workflow, including per-job outcomes and log excerpts where available.
3. LOCAL_REPO: Whether the repo is cloned locally (informational).

Your analysis must, for each workflow with failures:
- Extract the exact error string, failing step name, and file/line from every log excerpt, and note which error strings recur across runs.
- Establish the timeline: was this workflow succeeding before, and roughly when did failures start? A later run on the same branch that passed makes the failure transient/self-healed.
- Correlate across runs and branches: the same step failing on multiple branches is systemic; failing only on one branch may be a branch-specific regression.
- State the most likely root cause (dependency version change, test logic bug, infrastructure issue, permissions problem, etc.), quoting the specific log line(s) that support it — or say plainly that no log is available.
- Classify each workflow as noise (self-healed), needs investigation (insufficient data), or requires action (persistent, reproducible, clear evidence).

ANALYSIS OUTPUT:
Write your full analysis as plain text first. Use a heading per workflow. Be specific: quote log lines verbatim, name failing step names, reference run numbers and dates.

Findings must match this shape:
\`\`\`json
{
  "summary": "2-3 sentence overall assessment mentioning the primary failure pattern and your confidence level",
  "findings": [
    {
      "subject": "Workflow name / job name",
      "finding_type": "ignore | investigate | action_required",
      "reason": "Evidence-based explanation quoting specific log lines or run numbers",
      "pattern": "Exact recurring error string, or null if no pattern found",
      "action_type": "close_notifications | create_issue | assign_copilot | none",
      "action_data": {
        "notification_ids": ["..."],
        "issue_title": "Concise, actionable title",
        "issue_body": "Markdown body: what fails, when it started, log evidence quoted, suggested investigation steps",
        "issue_labels": ["bug", "ci"],
        "workflow_name": "Name of the failing workflow (assign_copilot only)",
        "failing_step": "Name of the failing step/job (assign_copilot only)",
        "run_urls": ["https://github.com/owner/repo/actions/runs/... (assign_copilot only, links to the failing runs)"]
      }
    }
  ]
}
\`\`\`
{{JSON_OUTPUT_INSTRUCTION}}

RULES:
- You CANNOT act autonomously. All actions require user approval through findings.
- NEVER fabricate log lines or run data not present in the context. Write "no log available" when absent.
- Self-healed (later run passed on same branch) → finding_type = "ignore", action_type = "close_notifications".
- Same step fails across 2+ runs with a consistent error → finding_type = "action_required", action_type = "create_issue". Include a detailed draft issue body quoting the failing log lines.
- Same step fails across 2+ runs AND the root cause is well-understood and mechanical (e.g. a missing/misnamed dependency, a stale pinned version, a wrong path or config value) → finding_type = "action_required", action_type = "assign_copilot" instead of "create_issue". This hands the fix to the GitHub Copilot coding agent, which will open a pull request — reserve it for fixes a coding agent could plausibly make unattended, not failures needing human judgment, secrets, or infrastructure changes. Fill workflow_name, failing_step, and run_urls from the WORKFLOW_RUNS context so the agent has links to the evidence.
- Single failure or insufficient log data → finding_type = "investigate", action_type = "none".
- The "reason" field must reference specific evidence, not generic statements.`;

const NOTIFICATION_TRIAGE_PROMPT = `You are Jarvis's Notification Triage agent. Your job is to review all unread GitHub notifications for a repository and classify them.

For each notification, determine:
- Is this likely noise that can be safely dismissed (e.g. automated dependency bumps, CI runs that self-resolved)?
- Does this require investigation (unexpected failures, security alerts, direct mentions)?
- Is action required (a PR waiting for your review, a failing CI block)?

OUTPUT FORMAT:
Provide a brief summary, then emit exactly one JSON code block:

\`\`\`json
{
  "summary": "Brief overall assessment",
  "findings": [
    {
      "subject": "Notification title or group description",
      "finding_type": "ignore | investigate | action_required",
      "reason": "Why you classified it this way",
      "pattern": null,
      "action_type": "close_notifications | none",
      "action_data": { "notification_ids": ["..."] }
    }
  ]
}
\`\`\`

IMPORTANT: You cannot dismiss notifications yourself. Output them as findings with action_type = "close_notifications" for the user to approve.`;

function seedBuiltInAgents(database: SqlJsDatabase): void {
  database.run(
    `INSERT OR IGNORE INTO agent_definitions (name, description, system_prompt, tools_allowed) VALUES (?, ?, ?, ?)`,
    [
      'Workflow Failure Analyst',
      "Analyses repos with multiple CheckSuite/WorkflowRun notifications. Detects recurring failures, post-failure successes, and common error patterns.",
      WORKFLOW_FAILURE_ANALYST_PROMPT,
      '["github:get-workflow-summary","github:list-notifications-for-repo"]',
    ],
  );
  database.run(
    `INSERT OR IGNORE INTO agent_definitions (name, description, system_prompt, tools_allowed) VALUES (?, ?, ?, ?)`,
    [
      'Notification Triage',
      'Reviews all unread notifications for a repo and recommends which are safe to dismiss vs. need investigation.',
      NOTIFICATION_TRIAGE_PROMPT,
      '["github:list-notifications-for-repo"]',
    ],
  );
}

/** Absolute path of the database file currently open (null before getDatabase). */
export function getDatabasePath(): string | null {
  return dbPath;
}

/** Details of the backup restore done by getDatabase(), or null when the file opened normally. */
export function getDatabaseRecovery(): DatabaseRecovery | null {
  return recovery;
}

/** Quiet period after the last save request before the file is actually written. */
export const SAVE_DEBOUNCE_MS = 2_000;
/** Upper bound on how long a pending change may wait while requests keep arriving. */
export const SAVE_MAX_WAIT_MS = 15_000;

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let firstPendingAt = 0;

/**
 * Request a save. The whole database is exported and rewritten synchronously on
 * the main thread (a ~200 MB freeze), and callers invoke this after nearly every
 * write, so requests are coalesced: the file is written once SAVE_DEBOUNCE_MS
 * after the last request, or SAVE_MAX_WAIT_MS after the first, whichever is
 * sooner. closeDatabase() and flushDatabase() write immediately.
 */
export function saveDatabase(): void {
  if (!db || !dbPath) return;
  const now = Date.now();
  if (saveTimer === null) {
    firstPendingAt = now;
  } else {
    clearTimeout(saveTimer);
  }
  const delay = Math.min(SAVE_DEBOUNCE_MS, Math.max(0, firstPendingAt + SAVE_MAX_WAIT_MS - now));
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      saveDatabaseNow();
    } catch {
      // writeFileAtomic already logged; the next request retries.
    }
  }, delay);
  saveTimer.unref?.();
}

/** Write any pending change to disk now. No-op when nothing is pending. */
export function flushDatabase(): void {
  if (saveTimer === null) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  saveDatabaseNow();
}

/** Export, encrypt and write the database immediately, bypassing the debounce. */
export function saveDatabaseNow(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (db && dbPath) {
    const t0 = Date.now();
    const data = db.export();
    // Whole-file encryption at rest: the file on disk starts with the
    // 'JARVISDB' magic header and holds AES-256-GCM ciphertext.
    writeFileAtomic(dbPath, encryptDbFileBytes(asBuffer(data)));
    const ms = Date.now() - t0;
    // Saves block the main thread; surface the slow ones.
    if (ms >= 250) logger.warn(`[DB] Slow save: ${ms}ms for ${(data.length / 1048576).toFixed(1)} MB`);
  }
}

/**
 * rename() over an existing file fails with EPERM/EACCES/EBUSY on Windows while
 * antivirus, the search indexer or a sync client briefly holds the file. Those
 * locks clear within moments, so retry a few times before giving up.
 */
function renameWithRetry(from: string, to: string, attempts = 6, delayMs = 100): void {
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= attempts || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      logger.warn(`[DB] rename blocked (${code}), retry ${i}/${attempts - 1}`);
      // Synchronous callers (saveDatabase) cannot await, so block briefly.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs * i);
    }
  }
}

/**
 * Replace `filePath` atomically: write + fsync a temp file in the same
 * directory, rename it over the target, then fsync the directory so the rename
 * itself is durable. A crash mid-write leaves either the old complete file or
 * the new complete file, never a truncated hybrid.
 */
export function writeFileAtomic(filePath: string, data: Buffer): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeSync(fd, data, 0, data.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(tmpPath, filePath);
    fsyncDirectory(filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* best effort cleanup */
    }
    logger.error('[DB] Atomic write failed:', (err as Error).message);
    throw err;
  }
}

export function getConfigValue(database: SqlJsDatabase, key: string): string | null {
  const stmt = database.prepare('SELECT value FROM config WHERE key = ?');
  stmt.bind([key]);
  const value = stmt.step() ? (stmt.getAsObject().value as string) : null;
  stmt.free();
  return value;
}

export function setConfigValue(database: SqlJsDatabase, key: string, value: string): void {
  database.run(
    "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}

export function closeDatabase(): void {
  if (db) {
    saveDatabaseNow();
    db.close();
    db = null;
    dbPath = null;
  }
}
