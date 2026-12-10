/// <reference path="../../src/types/sql.js.d.ts" />
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';
import { writeFileAtomic, getDatabase, closeDatabase, saveDatabase, flushDatabase, SAVE_DEBOUNCE_MS, SAVE_MAX_WAIT_MS, getConfigValue, setConfigValue, initializeSchema, LATEST_SCHEMA_VERSION } from '../../src/storage/database';
import { DB_FILE_MAGIC, DB_FILE_FORMAT_VERSION, encryptDbFileBytes, decryptDbFileBytes, isEncryptedDbFile } from '../../src/storage/db-file';
import { resetEncryptionKeyCache } from '../../src/storage/encryption';

// No Electron in unit tests: loadSafeStorage() must fall back to the file-based
// keystore instead of touching the real electron binary. vi.mock() does not reach
// encryption.ts's CommonJS require('electron'), and on a runner without the binary
// that require starts a synchronous download that blew the 5 s timeout on Windows
// CI — so stub the module in Node's require cache for this whole file instead.
const nodeRequire = createRequire(import.meta.url);
const electronModuleId = nodeRequire.resolve('electron');
nodeRequire.cache[electronModuleId] = {
  id: electronModuleId,
  filename: electronModuleId,
  loaded: true,
  exports: {},
  children: [],
  paths: [],
  isPreloading: false,
  parent: undefined,
  path: path.dirname(electronModuleId),
  require: nodeRequire,
} as unknown as NodeJS.Module;

describe('Database Schema', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });

  afterEach(() => {
    db.close();
  });

  it('should create all required tables', () => {
    const result = db.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
    const tableNames = result[0].values.map((row: unknown[]) => row[0] as string);

    expect(tableNames).toContain('config');
    expect(tableNames).toContain('onboarding');
    expect(tableNames).toContain('github_auth');
    expect(tableNames).toContain('github_orgs');
    expect(tableNames).toContain('github_repos');
    expect(tableNames).toContain('local_repos');
    expect(tableNames).not.toContain('conversations');
    expect(tableNames).not.toContain('task_history');
  });

  it('should initialize onboarding steps as pending', () => {
    const result = db.exec('SELECT step, status FROM onboarding ORDER BY step');
    const rows = result[0].values.map((row: unknown[]) => ({ step: row[0], status: row[1] }));

    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual({ step: 'github_oauth', status: 'pending' });
    expect(rows).toContainEqual({ step: 'local_repos', status: 'pending' });
    expect(rows).toContainEqual({ step: 'ollama', status: 'pending' });
  });

  it('should allow inserting and reading config values', () => {
    db.run("INSERT INTO config (key, value) VALUES (?, ?)", ['test_key', 'test_value']);
    const stmt = db.prepare("SELECT value FROM config WHERE key = ?");
    stmt.bind(['test_key']);
    stmt.step();
    const row = stmt.getAsObject() as { value: string };
    stmt.free();
    expect(row.value).toBe('test_value');
  });

  it('should allow inserting github_auth with unique login constraint', () => {
    db.run(
      "INSERT INTO github_auth (login, access_token, scopes) VALUES (?, ?, ?)",
      ['testuser', 'encrypted_token', 'repo,read:org'],
    );

    const stmt = db.prepare('SELECT login, scopes FROM github_auth WHERE login = ?');
    stmt.bind(['testuser']);
    stmt.step();
    const row = stmt.getAsObject() as { login: string; scopes: string };
    stmt.free();
    expect(row.login).toBe('testuser');
    expect(row.scopes).toBe('repo,read:org');

    // Inserting same login should fail (unique constraint)
    expect(() => {
      db.run(
        "INSERT INTO github_auth (login, access_token, scopes) VALUES (?, ?, ?)",
        ['testuser', 'another_token', 'repo'],
      );
    }).toThrow();
  });

  it('should support foreign key from local_repos to github_repos', () => {
    db.run("PRAGMA foreign_keys = ON");
    // Insert a github_repo first
    db.run(
      "INSERT INTO github_repos (full_name, name) VALUES (?, ?)",
      ['org/repo', 'repo'],
    );

    const repoResult = db.exec("SELECT id FROM github_repos WHERE full_name = 'org/repo'");
    const repoId = repoResult[0].values[0][0] as number;

    // Insert local_repo referencing it
    db.run(
      "INSERT INTO local_repos (local_path, remote_url, github_repo_id) VALUES (?, ?, ?)",
      ['C:\\repos\\repo', 'https://github.com/org/repo.git', repoId],
    );

    const localResult = db.exec("SELECT github_repo_id FROM local_repos WHERE local_path = 'C:\\repos\\repo'");
    expect(localResult[0].values[0][0]).toBe(repoId);
  });

  it('getConfigValue returns null for non-existent key', () => {
    expect(getConfigValue(db, 'nonexistent')).toBeNull();
  });

  it('setConfigValue writes and getConfigValue reads back', () => {
    setConfigValue(db, 'force_oauth_discovery', '1');
    expect(getConfigValue(db, 'force_oauth_discovery')).toBe('1');

    setConfigValue(db, 'force_oauth_discovery', '0');
    expect(getConfigValue(db, 'force_oauth_discovery')).toBe('0');

    setConfigValue(db, 'force_pat_discovery', '1');
    expect(getConfigValue(db, 'force_pat_discovery')).toBe('1');
  });

  it('fresh schema gives agent_sessions provider/model/parent_session_id columns', () => {
    db.run(`INSERT INTO agent_definitions (name, system_prompt) VALUES ('a', 'p')`);
    db.run(`INSERT INTO agent_sessions (agent_id, scope_type, scope_value) VALUES (1, 'repo', 'org/repo')`);
    const row = db.exec('SELECT provider, model, parent_session_id FROM agent_sessions')[0].values[0];
    expect(row).toEqual(['ollama', null, null]);
  });
});

describe('Migration v26 → v27 (agent_sessions escalation columns)', () => {
  it('adds provider, model, and parent_session_id to an existing v26 database', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    // Minimal v26-shape agent_sessions — no provider/model/parent_session_id yet.
    oldDb.run(`
      CREATE TABLE agent_definitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, description TEXT,
        system_prompt TEXT NOT NULL, tools_allowed TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE agent_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL REFERENCES agent_definitions(id),
        scope_type TEXT NOT NULL, scope_value TEXT, status TEXT DEFAULT 'pending',
        started_at DATETIME DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME, summary TEXT, raw_result TEXT
      );
    `);
    oldDb.run('PRAGMA user_version = 26');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(27);

    oldDb.run(`INSERT INTO agent_definitions (name, system_prompt) VALUES ('a', 'p')`);
    oldDb.run(`INSERT INTO agent_sessions (agent_id, scope_type, scope_value) VALUES (1, 'repo', 'org/repo')`);
    const row = oldDb.exec('SELECT provider, model, parent_session_id FROM agent_sessions')[0].values[0];
    expect(row).toEqual(['ollama', null, null]);

    oldDb.close();
  });

  it('is a no-op when called again on an already-migrated database (idempotent init)', async () => {
    const SQL = await initSqlJs();
    const freshDb = new SQL.Database();
    initializeSchema(freshDb);
    const latestVersion = freshDb.exec('PRAGMA user_version')[0].values[0][0];
    expect(() => initializeSchema(freshDb)).not.toThrow();
    expect(freshDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(latestVersion);
    freshDb.close();
  });
});

describe('Migration v28 -> v29', () => {
  it('creates the ruddr_budgets table and bumps user_version', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('PRAGMA user_version = 28');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(29);

    const tables = oldDb
      .exec("SELECT name FROM sqlite_master WHERE type='table'")[0]
      .values.map((row: unknown[]) => row[0] as string);
    expect(tables).toContain('ruddr_budgets');

    const columns = oldDb
      .exec('PRAGMA table_info(ruddr_budgets)')[0]
      .values.map((row: unknown[]) => row[1] as string);
    expect(columns).toContain('project_name');
    expect(columns).toContain('budget_left');
    expect(columns).toContain('fetched_at');

    oldDb.close();
  });
});

describe('Migration v29 -> v30', () => {
  it('creates the pr_readiness table and bumps user_version', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('PRAGMA user_version = 29');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(30);

    const columns = oldDb
      .exec('PRAGMA table_info(pr_readiness)')[0]
      .values.map((row: unknown[]) => row[1] as string);
    expect(columns).toEqual(expect.arrayContaining([
      'repo_full_name', 'pr_number', 'head_sha', 'ready', 'waiting_on', 'checked_at', 'ready_notified_sha',
    ]));

    oldDb.close();
  });
});

describe('Migration chain completeness (no orphaned user_version)', () => {
  it('LATEST_SCHEMA_VERSION matches the version a fresh database migrates to', async () => {
    // Guards the constant itself: adding a migration without bumping it fails here.
    const SQL = await initSqlJs();
    const freshDb = new SQL.Database();
    initializeSchema(freshDb);
    expect(freshDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(LATEST_SCHEMA_VERSION);
    freshDb.close();
  });

  // initializeSchema() reads `PRAGMA user_version` once and then runs every
  // `if (userVersion === N)` block whose condition matches that single value
  // (they are independent ifs, not an else-if chain, so more than one block
  // can fire in one call). For each block to be reachable, the tables/columns
  // it touches with ALTER TABLE / CREATE INDEX must already exist beforehand
  // (CREATE TABLE ... IF NOT EXISTS is safe even against an empty database).
  // This seeds just enough of the "previous" shape for each intermediate
  // version so every version 0..28 can be exercised without a false failure,
  // and asserts the chain always advances — this is exactly the regression
  // test for issue #310 (a version with no matching block, like the old v13
  // gap, would leave the version unchanged).
  const preSeedByVersion: Record<number, string> = {
    1: `CREATE TABLE github_orgs (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT)`,
    2: `CREATE TABLE github_auth (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT)`,
    3: `CREATE TABLE github_auth (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT, avatar_url TEXT)`,
    4: `CREATE TABLE github_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT)`,
    6: `CREATE TABLE local_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, local_path TEXT)`,
    7: `CREATE TABLE github_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT, starred INTEGER DEFAULT 0)`,
    15: `CREATE TABLE github_notifications (id TEXT PRIMARY KEY)`,
    16: `CREATE TABLE github_notifications (id TEXT PRIMARY KEY)`,
    17: `CREATE TABLE github_workflow_runs (id TEXT PRIMARY KEY)`,
    18: `CREATE TABLE groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)`,
    20: `CREATE TABLE ruddr_projects (path TEXT PRIMARY KEY, name TEXT)`,
    21: `CREATE TABLE ruddr_projects (path TEXT PRIMARY KEY, name TEXT, cloud_folder_url TEXT)`,
    24: `CREATE TABLE onedrive_onenote_cache (id INTEGER PRIMARY KEY AUTOINCREMENT, page_last_modified TEXT)`,
    25: `CREATE TABLE github_workflow_jobs (id TEXT PRIMARY KEY)`,
    26: `CREATE TABLE agent_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER, scope_type TEXT)`,
    27: `CREATE TABLE agent_definitions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, system_prompt TEXT, updated_at DATETIME)`,
    31: `CREATE TABLE github_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT); CREATE TABLE github_orgs (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT); CREATE TABLE github_notifications (id TEXT PRIMARY KEY)`,
    32: `CREATE TABLE github_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT); CREATE TABLE github_orgs (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT)`,
    37: `CREATE TABLE browser_skills (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)`,
    30: `CREATE TABLE agent_definitions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, system_prompt TEXT, updated_at DATETIME)`,
    34: `CREATE TABLE github_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT); CREATE TABLE github_orgs (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT); CREATE TABLE repo_secrets (id INTEGER PRIMARY KEY AUTOINCREMENT, github_repo_id INTEGER, secret_name TEXT, scanned_at DATETIME); CREATE TABLE secret_scan_favorites (id INTEGER PRIMARY KEY AUTOINCREMENT, target_type TEXT, target_name TEXT)`,
  };

  preSeedByVersion[41] = 'CREATE TABLE repo_secrets (id INTEGER PRIMARY KEY AUTOINCREMENT, github_repo_id INTEGER, secret_name TEXT, scanned_at DATETIME)';
  preSeedByVersion[42] = preSeedByVersion[26];

  it('advances the version from every intermediate user_version (0..28)', async () => {
    const SQL = await initSqlJs();
    const referenceDb = new SQL.Database();
    initializeSchema(referenceDb);
    const latest = referenceDb.exec('PRAGMA user_version')[0].values[0][0] as number;
    referenceDb.close();
    expect(latest).toBeGreaterThan(0);

    for (let v = 0; v < latest; v++) {
      const testDb = new SQL.Database();
      const seed = preSeedByVersion[v];
      if (seed) {
        testDb.run(seed);
      }
      testDb.run(`PRAGMA user_version = ${v}`);

      expect(() => initializeSchema(testDb), `migration starting at v${v} threw`).not.toThrow();

      const result = testDb.exec('PRAGMA user_version')[0].values[0][0] as number;
      expect(result, `migration starting at v${v} did not advance (stuck at ${result})`).toBeGreaterThan(v);

      testDb.close();
    }
  });
});

describe('Migration v25 -> v26', () => {
  it('adds failing_step_name and error_highlights to github_workflow_jobs and bumps user_version', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run(`
      CREATE TABLE github_workflow_jobs (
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
    oldDb.run('PRAGMA user_version = 25');

    initializeSchema(oldDb);

    const version = oldDb.exec('PRAGMA user_version');
    expect(version[0].values[0][0]).toBe(26);

    const columns = oldDb
      .exec('PRAGMA table_info(github_workflow_jobs)')[0]
      .values.map((row: unknown[]) => row[1] as string);
    expect(columns).toContain('failing_step_name');
    expect(columns).toContain('error_highlights');

    oldDb.close();
  });

  it('is a no-op when called again after reaching the latest version', async () => {
    const SQL = await initSqlJs();
    const referenceDb = new SQL.Database();
    initializeSchema(referenceDb);
    const latestVersion = referenceDb.exec('PRAGMA user_version')[0].values[0][0];
    referenceDb.close();

    const db2 = new SQL.Database();
    db2.run(getSchema());
    db2.run(`PRAGMA user_version = ${latestVersion}`);

    expect(() => initializeSchema(db2)).not.toThrow();
    const version = db2.exec('PRAGMA user_version');
    expect(version[0].values[0][0]).toBe(latestVersion);

    db2.close();
  });
});

describe('Migration v32 -> v33', () => {
  it('adds watcher, README cache and large-org columns and bumps user_version', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('CREATE TABLE github_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT)');
    oldDb.run('CREATE TABLE github_orgs (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT)');
    oldDb.run("INSERT INTO github_repos (full_name) VALUES ('a/b')");
    oldDb.run('PRAGMA user_version = 32');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(33);
    const repoCols = oldDb.exec('PRAGMA table_info(github_repos)')[0].values.map((r) => r[1]);
    expect(repoCols).toEqual(expect.arrayContaining(['watching', 'readme_excerpt', 'readme_etag', 'readme_status', 'readme_fetched_at']));
    const orgCols = oldDb.exec('PRAGMA table_info(github_orgs)')[0].values.map((r) => r[1]);
    expect(orgCols).toEqual(expect.arrayContaining(['large_org', 'large_org_approved']));
    expect(oldDb.exec('SELECT watching, readme_excerpt FROM github_repos')[0].values[0]).toEqual([0, null]);
  });
});

describe('writeFileAtomic', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-atomic-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes the content and leaves no temp files behind', () => {
    const target = path.join(dir, 'jarvis.db');
    writeFileAtomic(target, Buffer.from('hello'));
    expect(fs.readFileSync(target, 'utf-8')).toBe('hello');
    expect(fs.readdirSync(dir)).toEqual(['jarvis.db']);
  });

  it('replaces an existing file', () => {
    const target = path.join(dir, 'jarvis.db');
    fs.writeFileSync(target, 'old');
    writeFileAtomic(target, Buffer.from('new'));
    expect(fs.readFileSync(target, 'utf-8')).toBe('new');
  });

  it('keeps the original file and cleans up the temp file when the write fails', () => {
    const target = path.join(dir, 'jarvis.db');
    fs.writeFileSync(target, 'original');
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => writeFileAtomic(target, Buffer.from('new'))).toThrow('disk full');
    expect(fs.readFileSync(target, 'utf-8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['jarvis.db']);
  });

  it('retries the rename when the target is briefly locked (EPERM)', () => {
    const target = path.join(dir, 'jarvis.db');
    const realRename = fs.renameSync;
    let calls = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (++calls < 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      realRename(from, to);
    });
    writeFileAtomic(target, Buffer.from('data'));
    expect(calls).toBe(3);
    expect(fs.readFileSync(target, 'utf-8')).toBe('data');
  });

  it('does not retry non-lock errors', () => {
    const target = path.join(dir, 'jarvis.db');
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('nope'), { code: 'ENOENT' });
    });
    expect(() => writeFileAtomic(target, Buffer.from('x'))).toThrow('nope');
    expect(rename).toHaveBeenCalledTimes(1);
  });
});

describe('saveDatabase coalescing', () => {
  let dir: string;
  let dbFile: string;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-save-'));
    dbFile = path.join(dir, 'jarvis.db');
    await getDatabase(dbFile);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes once after a burst of requests', () => {
    const write = vi.spyOn(fs, 'renameSync');
    saveDatabase();
    saveDatabase();
    saveDatabase();
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('writes within the max wait even if requests keep arriving', () => {
    const write = vi.spyOn(fs, 'renameSync');
    for (let t = 0; t < SAVE_MAX_WAIT_MS; t += SAVE_DEBOUNCE_MS / 2) {
      saveDatabase();
      vi.advanceTimersByTime(SAVE_DEBOUNCE_MS / 2);
    }
    expect(write).toHaveBeenCalled();
  });

  it('flushDatabase writes immediately and only when something is pending', () => {
    const write = vi.spyOn(fs, 'renameSync');
    flushDatabase();
    expect(write).not.toHaveBeenCalled();
    saveDatabase();
    flushDatabase();
    expect(write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SAVE_MAX_WAIT_MS);
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('Migration v33 -> v34', () => {
  it('creates the task_failures table and bumps user_version', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('PRAGMA user_version = 33');
    initializeSchema(oldDb);
    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(34);
    const cols = oldDb.exec('PRAGMA table_info(task_failures)')[0].values.map((r) => r[1]);
    expect(cols).toEqual(['id', 'task_id', 'failed_at', 'error']);
  });
});

describe('Migration v34 -> v35', () => {
  it('adds secrets scan columns and turns org favorites into an explicit org setting', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run(`CREATE TABLE github_orgs (id INTEGER PRIMARY KEY, login TEXT NOT NULL UNIQUE)`);
    oldDb.run(`CREATE TABLE github_repos (id INTEGER PRIMARY KEY, full_name TEXT NOT NULL UNIQUE)`);
    oldDb.run(`CREATE TABLE repo_secrets (id INTEGER PRIMARY KEY, github_repo_id INTEGER, secret_name TEXT, scanned_at DATETIME)`);
    oldDb.run(`CREATE TABLE secret_scan_favorites (id INTEGER PRIMARY KEY, target_type TEXT, target_name TEXT UNIQUE)`);
    oldDb.run(`INSERT INTO github_orgs (id, login) VALUES (1, 'FavCorp'), (2, 'other')`);
    oldDb.run(`INSERT INTO github_repos (id, full_name) VALUES (1, 'alice/a'), (2, 'alice/b')`);
    oldDb.run(`INSERT INTO repo_secrets (github_repo_id, secret_name, scanned_at) VALUES (1, 'X', '2026-01-02 03:04:05')`);
    oldDb.run(`INSERT INTO secret_scan_favorites (target_type, target_name) VALUES ('org', 'favcorp'), ('repo', 'alice/b')`);
    oldDb.run('PRAGMA user_version = 34');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(35);
    expect(oldDb.exec('SELECT login, secret_scan_enabled FROM github_orgs ORDER BY id')[0].values).toEqual([['FavCorp', 1], ['other', null]]);
    expect(oldDb.exec('SELECT id, secrets_scanned_at, secrets_scan_status FROM github_repos ORDER BY id')[0].values).toEqual([
      [1, '2026-01-02 03:04:05', 'ok'],
      [2, null, null],
    ]);
    expect(oldDb.exec('SELECT target_type, target_name FROM secret_scan_favorites')[0].values).toEqual([['repo', 'alice/b']]);
  });
});

describe('Migration v36 -> v37', () => {
  it('rebuilds the Ruddr hours entries per Ruddr entry and queues every week for a re-fetch', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run(`CREATE TABLE ruddr_time_weeks (week_start TEXT PRIMARY KEY, status TEXT NOT NULL, total_minutes INTEGER, approved_minutes INTEGER, fetched_at DATETIME NOT NULL)`);
    oldDb.run(`CREATE TABLE ruddr_time_entries (entry_date TEXT NOT NULL, week_start TEXT NOT NULL, project_path TEXT NOT NULL, task_path TEXT NOT NULL DEFAULT '', client_name TEXT, project_name TEXT NOT NULL, task_name TEXT, minutes INTEGER NOT NULL, PRIMARY KEY (entry_date, project_path, task_path))`);
    oldDb.run(`INSERT INTO ruddr_time_weeks VALUES ('2026-10-05', 'ok', 60, 60, '2026-10-17 10:00:00')`);
    oldDb.run(`INSERT INTO ruddr_time_entries VALUES ('2026-10-05', '2026-10-05', '/p', '', NULL, 'P', NULL, 60)`);
    oldDb.run('PRAGMA user_version = 36');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(37);
    expect(oldDb.exec('SELECT COUNT(*) FROM ruddr_time_weeks')[0].values[0][0]).toBe(0);
    const cols = oldDb.exec('PRAGMA table_info(ruddr_time_entries)')[0].values.map((r) => r[1]);
    expect(cols).toEqual(expect.arrayContaining(['entry_id', 'notes', 'status_id', 'type_id', 'is_billable']));
    expect(oldDb.exec('SELECT COUNT(*) FROM ruddr_time_entries')[0].values[0][0]).toBe(0);
  });
});

describe('Migration v37 -> v38', () => {
  it('adds a nullable interval_minutes column to browser_skills and keeps existing skills unscheduled', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run(`CREATE TABLE browser_skills (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, start_url TEXT NOT NULL, instructions TEXT NOT NULL)`);
    oldDb.run(`INSERT INTO browser_skills (name, start_url, instructions) VALUES ('Fixture skill', 'https://example.invalid', 'wait 1')`);
    oldDb.run('PRAGMA user_version = 37');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(38);
    const cols = oldDb.exec('PRAGMA table_info(browser_skills)')[0].values.map((r) => r[1]);
    expect(cols).toContain('interval_minutes');
    expect(oldDb.exec('SELECT interval_minutes FROM browser_skills')[0].values[0][0]).toBeNull();
  });
});

describe('Migration v38 -> v39', () => {
  it('adds the usage_samples table', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('PRAGMA user_version = 38');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(39);
    const cols = oldDb.exec('PRAGMA table_info(usage_samples)')[0].values.map((r) => r[1]);
    expect(cols).toEqual(['metric', 'at', 'data']);
  });
});

describe('Migration v39 -> v40', () => {
  it('drops the unused conversations and task_history tables', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('CREATE TABLE conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL)');
    oldDb.run('CREATE TABLE task_history (id INTEGER PRIMARY KEY AUTOINCREMENT, task_type TEXT NOT NULL)');
    oldDb.run('PRAGMA user_version = 39');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(40);
    const names = oldDb.exec("SELECT name FROM sqlite_master WHERE type='table'")[0]?.values.map((r) => r[0]) ?? [];
    expect(names).not.toContain('conversations');
    expect(names).not.toContain('task_history');
  });

  it('succeeds when the tables are already absent', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('PRAGMA user_version = 39');
    expect(() => initializeSchema(oldDb)).not.toThrow();
    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(40);
  });
});

describe('Migration v40 -> v41', () => {
  it('creates the chat_messages table', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('PRAGMA user_version = 40');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(41);
    const names = oldDb.exec("SELECT name FROM sqlite_master WHERE type='table'")[0]?.values.map((r) => r[0]) ?? [];
    expect(names).toContain('chat_messages');
  });
});

describe('Migration v41 -> v42', () => {
  it('adds nullable created_at/updated_at to repo_secrets and keeps old rows', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run(`CREATE TABLE repo_secrets (
      id INTEGER PRIMARY KEY AUTOINCREMENT, github_repo_id INTEGER NOT NULL,
      secret_name TEXT NOT NULL, scanned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(github_repo_id, secret_name))`);
    oldDb.run(`INSERT INTO repo_secrets (github_repo_id, secret_name) VALUES (1, 'OLD_ROW')`);
    oldDb.run('PRAGMA user_version = 41');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(42);
    const cols = oldDb.exec('PRAGMA table_info(repo_secrets)')[0].values.map((r: unknown[]) => r[1] as string);
    expect(cols).toContain('created_at');
    expect(cols).toContain('updated_at');
    const row = oldDb.exec('SELECT secret_name, created_at, updated_at FROM repo_secrets')[0].values[0];
    expect(row).toEqual(['OLD_ROW', null, null]);
    oldDb.close();
  });
});

describe('Migration v42 -> v43', () => {
  it('adds a nullable cost_usd to agent_sessions and keeps old rows', async () => {
    const SQL = await initSqlJs();
    const oldDb = new SQL.Database();
    oldDb.run('CREATE TABLE agent_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL, scope_type TEXT NOT NULL, summary TEXT)');
    oldDb.run(`INSERT INTO agent_sessions (agent_id, scope_type, summary) VALUES (1, 'repo', 'old row')`);
    oldDb.run('PRAGMA user_version = 42');

    initializeSchema(oldDb);

    expect(oldDb.exec('PRAGMA user_version')[0].values[0][0]).toBe(43);
    expect(oldDb.exec('SELECT summary, cost_usd FROM agent_sessions')[0].values).toEqual([['old row', null]]);
    oldDb.close();
  });

  it('a fresh database has the cost_usd column', async () => {
    const freshDb = new (await initSqlJs()).Database();
    initializeSchema(freshDb);
    const cols = freshDb.exec('PRAGMA table_info(agent_sessions)')[0].values.map((r: unknown[]) => r[1] as string);
    expect(cols).toContain('cost_usd');
    freshDb.close();
  });
});

describe('Encrypted database file at rest', () => {
  let dir: string;
  let dbFile: string;
  let savedEnvKey: string | undefined;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-encrypted-db-'));
    dbFile = path.join(dir, 'jarvis.db');
    savedEnvKey = process.env.JARVIS_ENCRYPTION_KEY;
    savedConfigDir = process.env.JARVIS_CONFIG_DIR;
  });

  afterEach(() => {
    closeDatabase();
    if (savedEnvKey === undefined) delete process.env.JARVIS_ENCRYPTION_KEY;
    else process.env.JARVIS_ENCRYPTION_KEY = savedEnvKey;
    if (savedConfigDir === undefined) delete process.env.JARVIS_CONFIG_DIR;
    else process.env.JARVIS_CONFIG_DIR = savedConfigDir;
    resetEncryptionKeyCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes an encrypted file (magic header, no plaintext sqlite header) and round-trips save → close → reopen', async () => {
    const db1 = await getDatabase(dbFile);
    setConfigValue(db1, 'roundtrip_key', 'roundtrip_value');
    setConfigValue(db1, 'plaintext_marker', 'plaintext-marker-xyz');
    closeDatabase();

    const onDisk = fs.readFileSync(dbFile);
    expect(isEncryptedDbFile(onDisk)).toBe(true);
    expect(onDisk.subarray(0, DB_FILE_MAGIC.length).toString('ascii')).toBe('JARVISDB');
    expect(onDisk[DB_FILE_MAGIC.length]).toBe(DB_FILE_FORMAT_VERSION);
    expect(onDisk.includes(Buffer.from('SQLite format 3'))).toBe(false);
    expect(onDisk.includes(Buffer.from('plaintext-marker-xyz'))).toBe(false);

    const db2 = await getDatabase(dbFile);
    expect(getConfigValue(db2, 'roundtrip_key')).toBe('roundtrip_value');
    expect(getConfigValue(db2, 'plaintext_marker')).toBe('plaintext-marker-xyz');
    closeDatabase();
  });

  it('opens a legacy plaintext file and migrates it to encrypted on save', async () => {
    const SQL = await initSqlJs();
    const legacy = new SQL.Database();
    legacy.run("CREATE TABLE legacy_probe (v TEXT); INSERT INTO legacy_probe VALUES ('legacy-row')");
    fs.writeFileSync(dbFile, Buffer.from(legacy.export()));
    legacy.close();
    expect(fs.readFileSync(dbFile).includes(Buffer.from('SQLite format 3'))).toBe(true);

    // The initial save after schema init already migrates the file.
    const db = await getDatabase(dbFile);
    expect(db.exec('SELECT v FROM legacy_probe')[0].values[0][0]).toBe('legacy-row');
    closeDatabase();

    const onDisk = fs.readFileSync(dbFile);
    expect(isEncryptedDbFile(onDisk)).toBe(true);
    expect(onDisk.includes(Buffer.from('SQLite format 3'))).toBe(false);

    const reopened = await getDatabase(dbFile);
    expect(reopened.exec('SELECT v FROM legacy_probe')[0].values[0][0]).toBe('legacy-row');
    closeDatabase();
  });

  it('throws a clear error with the wrong key and leaves the file untouched on disk', async () => {
    const db1 = await getDatabase(dbFile);
    setConfigValue(db1, 'k', 'v');
    closeDatabase();
    const before = fs.readFileSync(dbFile);

    process.env.JARVIS_ENCRYPTION_KEY = 'a-completely-different-key';
    resetEncryptionKeyCache();
    await expect(getDatabase(dbFile)).rejects.toThrow(/encryption key is unavailable/i);
    expect(fs.readFileSync(dbFile).equals(before)).toBe(true);
  });

  it('throws a clear error when no key is available and leaves the file untouched on disk', async () => {
    const db1 = await getDatabase(dbFile);
    setConfigValue(db1, 'k', 'v');
    closeDatabase();
    const before = fs.readFileSync(dbFile);

    // No env key + empty config dir: a brand-new fallback key is generated,
    // which cannot decrypt the file written under the original key.
    delete process.env.JARVIS_ENCRYPTION_KEY;
    const emptyConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-empty-config-'));
    process.env.JARVIS_CONFIG_DIR = emptyConfig;
    resetEncryptionKeyCache();
    try {
      await expect(getDatabase(dbFile)).rejects.toThrow(/encryption key is unavailable/i);
      expect(fs.readFileSync(dbFile).equals(before)).toBe(true);
    } finally {
      fs.rmSync(emptyConfig, { recursive: true, force: true });
    }
  });
});

describe('db-file format helpers', () => {
  it('encryptDbFileBytes/decryptDbFileBytes round-trip and detect tampering', () => {
    const plain = Buffer.from('SQLite format 3\0fake-db-bytes');
    const enc = encryptDbFileBytes(plain);
    expect(isEncryptedDbFile(enc)).toBe(true);
    expect(isEncryptedDbFile(plain)).toBe(false);
    expect(decryptDbFileBytes(enc).equals(plain)).toBe(true);

    const tampered = Buffer.from(enc);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => decryptDbFileBytes(tampered)).toThrow(/encryption key is unavailable/i);
  });

  it('rejects an unknown format version without touching the payload', () => {
    const enc = encryptDbFileBytes(Buffer.from('x'));
    enc[DB_FILE_MAGIC.length] = 99;
    expect(() => decryptDbFileBytes(enc)).toThrow(/format version 99/);
  });
});
