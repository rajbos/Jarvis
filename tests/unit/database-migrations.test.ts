/// <reference path="../../src/types/sql.js.d.ts" />
import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';
import { initializeSchema, runMigrationStep, LATEST_SCHEMA_VERSION } from '../../src/storage/database';

// The schema of the very first commit (user_version 1), where the chain starts.
const V1_SCHEMA = `
  CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE onboarding (step TEXT PRIMARY KEY, status TEXT DEFAULT 'pending', completed_at DATETIME);
  CREATE TABLE github_auth (
    id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT NOT NULL UNIQUE, access_token TEXT NOT NULL,
    refresh_token TEXT, scopes TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, expires_at DATETIME
  );
  CREATE TABLE github_orgs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT NOT NULL UNIQUE, name TEXT, indexed_at DATETIME, metadata TEXT
  );
  CREATE TABLE github_repos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, org_id INTEGER REFERENCES github_orgs(id), full_name TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, description TEXT, default_branch TEXT, language TEXT, archived INTEGER DEFAULT 0,
    fork INTEGER DEFAULT 0, parent_full_name TEXT, private INTEGER DEFAULT 0, last_pushed_at DATETIME,
    last_updated_at DATETIME, indexed_at DATETIME, metadata TEXT
  );
  CREATE TABLE local_repos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, local_path TEXT NOT NULL UNIQUE, remote_url TEXT,
    github_repo_id INTEGER REFERENCES github_repos(id), discovered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_scanned DATETIME
  );
  CREATE INDEX idx_local_repos_github_repo_id ON local_repos(github_repo_id);
  CREATE TABLE conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    role TEXT NOT NULL, content TEXT NOT NULL, tool_calls TEXT
  );
  CREATE TABLE task_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    task_type TEXT NOT NULL, description TEXT, status TEXT DEFAULT 'pending', result TEXT
  );
  INSERT INTO github_orgs (login) VALUES ('example-org');
  INSERT INTO github_repos (org_id, full_name, name) VALUES (1, 'example-org/repo', 'repo');
`;

// v14 was only reached by a pre-merge build; it takes the same step as v13.
const OLD_VERSIONS = Array.from({ length: LATEST_SCHEMA_VERSION - 1 }, (_, i) => i + 1);

let SQL: Awaited<ReturnType<typeof initSqlJs>>;
let latest: Record<string, unknown>;

function versionOf(db: SqlJsDatabase): number {
  return db.exec('PRAGMA user_version')[0].values[0][0] as number;
}

/** Tables with their columns and foreign keys, plus the indexes; column order is ignored. */
function describeSchema(db: SqlJsDatabase): Record<string, unknown> {
  const schema: Record<string, unknown> = {};
  const objects = db.exec("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")[0].values;
  for (const [type, name, sql] of objects as [string, string, string][]) {
    if (type !== 'table') {
      schema[`${type} ${name}`] = sql.replace(/\s+/g, '').replace('IFNOTEXISTS', '');
      continue;
    }
    const columns = db.exec(`PRAGMA table_info(${name})`)[0].values
      .map(([, column, colType, notNull, dflt, pk]) => [column, colType, notNull, dflt === 'NULL' ? null : dflt, pk].join('|'))
      // ALTER TABLE can't add a column with a CURRENT_TIMESTAMP default, so migrated databases have none here.
      .map((c) => c.replace('discovered_at|DATETIME|0|CURRENT_TIMESTAMP|0', 'discovered_at|DATETIME|0||0'));
    const foreignKeys = (db.exec(`PRAGMA foreign_key_list(${name})`)[0]?.values ?? [])
      .map(([, , table, from, to, , onDelete]) => `${from}->${table}.${to} ${onDelete}`);
    const unique = (db.exec(`PRAGMA index_list(${name})`)[0]?.values ?? [])
      .filter(([, , isUnique]) => isUnique)
      .map(([, index]) => db.exec(`PRAGMA index_info(${index})`)[0].values.map((r: unknown[]) => r[2]).join(','));
    schema[`table ${name}`] = { columns: columns.sort(), foreignKeys: foreignKeys.sort(), unique: unique.sort() };
  }
  return schema;
}

/** A database as the chain leaves it at `version` (or the first version past it), with the rest still to run. */
function databaseAt(version: number): SqlJsDatabase {
  const db = new SQL.Database();
  db.run(V1_SCHEMA);
  db.run('PRAGMA user_version = 1');
  for (let v = 1; v < version; v = versionOf(db)) runMigrationStep(db, v);
  return db;
}

beforeAll(async () => {
  SQL = await initSqlJs();
  const fresh = new SQL.Database();
  initializeSchema(fresh);
  latest = describeSchema(fresh);
  fresh.close();
});

describe('migrating to the latest schema in one call', () => {
  it.each(OLD_VERSIONS)('from v%i', (version) => {
    const db = databaseAt(version);
    db.run(`PRAGMA user_version = ${version}`);

    initializeSchema(db);

    expect(versionOf(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(describeSchema(db)).toEqual(latest);
    expect(db.exec('SELECT full_name FROM github_repos')[0].values).toEqual([['example-org/repo']]);
    expect(db.exec('SELECT COUNT(*) FROM agent_definitions')[0].values[0][0]).toBeGreaterThan(0);
    db.close();
  });

  // The June 2026 builds created every missing table in its then-current shape
  // on each launch, so a database can have columns ahead of its version.
  it.each(OLD_VERSIONS)('from v%i when later tables and columns already exist', (version) => {
    const db = new SQL.Database();
    db.run(getSchema());
    db.run(`PRAGMA user_version = ${version}`);

    initializeSchema(db);

    expect(versionOf(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(describeSchema(db)).toEqual(latest);
    db.close();
  });

  // Some March 2026 builds used v9..v11 for the secrets tables only.
  it.each([9, 10, 11, 12, 13, 15, 16, 17])('from v%i without the workflow and agent tables', (version) => {
    const db = databaseAt(version);
    for (const table of ['agent_findings', 'agent_sessions', 'agent_definitions', 'github_workflow_jobs', 'github_workflow_runs']) {
      db.run(`DROP TABLE ${table}`);
    }

    initializeSchema(db);

    expect(versionOf(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(describeSchema(db)).toEqual(latest);
    expect(db.exec('SELECT COUNT(*) FROM agent_definitions')[0].values[0][0]).toBeGreaterThan(0);
    db.close();
  });

  it('stops at the step that fails and does not mark it as done', () => {
    const db = databaseAt(26);
    db.run('DROP TABLE browser_skills'); // needed by v37 -> v38
    expect(() => initializeSchema(db)).toThrow(/browser_skills/);
    expect(versionOf(db)).toBe(37);
    db.close();
  });

  it('throws instead of looping forever on a version no step handles', () => {
    const db = new SQL.Database();
    db.run('PRAGMA user_version = -1');
    expect(() => initializeSchema(db)).toThrow(/stuck at schema version -1/);
    db.close();
  });

  it('leaves a database from a newer app version alone', () => {
    const db = new SQL.Database();
    db.run('CREATE TABLE from_the_future (id INTEGER)');
    db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
    const before = describeSchema(db);
    initializeSchema(db);
    expect(versionOf(db)).toBe(LATEST_SCHEMA_VERSION + 1);
    expect(describeSchema(db)).toEqual(before);
    db.close();
  });
});
