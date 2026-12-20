/// <reference path="../../src/types/sql.js.d.ts" />
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';
import {
  listGroups,
  getGroup,
  createGroup,
  renameGroup,
  deleteGroup,
  addLocalRepoToGroup,
  removeLocalRepoFromGroup,
  addGithubRepoToGroup,
  removeGithubRepoFromGroup,
  parseRuddrNames,
  loadRuddrProjectsFromDb,
  saveRuddrProjectsToDb,
  updateRuddrProjectNote,
  updateRuddrProjectCloudFolderUrl,
  lookupRuddrProject,
  loadRuddrBudgetsFromDb,
  saveRuddrBudgetToDb,
  parseSqliteUtc,
} from '../../src/services/groups';

// ── helpers ───────────────────────────────────────────────────────────────────

/** Insert a bare local_repo row and return its id. */
function insertLocalRepo(db: SqlJsDatabase, localPath: string): number {
  db.run("INSERT INTO local_repos (local_path, name) VALUES (?, ?)", [localPath, localPath.split('/').pop() ?? localPath]);
  const stmt = db.prepare('SELECT last_insert_rowid() AS id');
  stmt.step();
  const { id } = stmt.getAsObject() as { id: number };
  stmt.free();
  return id as number;
}

/** Insert a bare github_repos row and return its id. */
function insertGithubRepo(db: SqlJsDatabase, fullName: string): number {
  db.run("INSERT INTO github_repos (full_name, name) VALUES (?, ?)", [fullName, fullName.split('/')[1] ?? fullName]);
  const stmt = db.prepare('SELECT last_insert_rowid() AS id');
  stmt.step();
  const { id } = stmt.getAsObject() as { id: number };
  stmt.free();
  return id as number;
}

// ── setup ─────────────────────────────────────────────────────────────────────

describe('Groups service', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });

  afterEach(() => {
    db.close();
  });

  // ── Schema ──────────────────────────────────────────────────────────────────

  it('creates groups tables in schema', () => {
    const result = db.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
    const tableNames = result[0].values.map((row: unknown[]) => row[0] as string);
    expect(tableNames).toContain('groups');
    expect(tableNames).toContain('group_local_repos');
    expect(tableNames).toContain('group_github_repos');
  });

  // ── Ruddr project cache helpers ─────────────────────────────────────────────

  it('parseRuddrNames handles null, JSON array, and legacy plain strings', () => {
    expect(parseRuddrNames(null)).toEqual([]);
    expect(parseRuddrNames('["A", 123, "B"]')).toEqual(['A', 'B']);
    expect(parseRuddrNames('Legacy Project')).toEqual(['Legacy Project']);
  });

  it('save/load/lookup Ruddr projects and preserve note/cloud values on update', () => {
    saveRuddrProjectsToDb(db, [
      { name: 'Project A', path: '/projects/a', note: 'first note', cloud_folder_url: 'https://example.com/a' },
      { name: 'Project B', path: '/projects/b', note: null, cloud_folder_url: null },
    ]);

    const loaded = loadRuddrProjectsFromDb(db);
    expect(loaded).toHaveLength(2);
    expect(loaded.map((p) => p.path).sort()).toEqual(['/projects/a', '/projects/b']);

    const found = lookupRuddrProject(db, 'project a');
    expect(found).not.toBeNull();
    expect(found!.path).toBe('/projects/a');

    saveRuddrProjectsToDb(db, [
      { name: 'Project A Renamed', path: '/projects/a', note: null, cloud_folder_url: null },
      { name: 'Project B', path: '/projects/b', note: null, cloud_folder_url: null },
    ]);

    const updated = lookupRuddrProject(db, 'project a renamed');
    expect(updated).not.toBeNull();
    expect(updated!.note).toBe('first note');
    expect(updated!.cloud_folder_url).toBe('https://example.com/a');
  });

  it('saveRuddrProjectsToDb removes stale projects only when a non-empty list is provided', () => {
    saveRuddrProjectsToDb(db, [{ name: 'Keep Me', path: '/projects/keep' }]);
    saveRuddrProjectsToDb(db, []);
    expect(loadRuddrProjectsFromDb(db)).toHaveLength(1);

    saveRuddrProjectsToDb(db, [{ name: 'Replace Me', path: '/projects/replace' }]);
    const loaded = loadRuddrProjectsFromDb(db);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].path).toBe('/projects/replace');
  });

  it('can update Ruddr note and cloud folder URL independently', () => {
    saveRuddrProjectsToDb(db, [{ name: 'Project C', path: '/projects/c' }]);

    updateRuddrProjectNote(db, '/projects/c', 'updated note');
    updateRuddrProjectCloudFolderUrl(db, '/projects/c', 'https://example.com/c');

    const updated = lookupRuddrProject(db, 'Project C');
    expect(updated).not.toBeNull();
    expect(updated!.note).toBe('updated note');
    expect(updated!.cloud_folder_url).toBe('https://example.com/c');
  });

  it('lookupRuddrProject returns null when no project matches', () => {
    expect(lookupRuddrProject(db, 'missing')).toBeNull();
  });

  // ── Ruddr budget cache helpers ──────────────────────────────────────────────

  it('creates the ruddr_budgets table in schema', () => {
    const result = db.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
    const tableNames = result[0].values.map((row: unknown[]) => row[0] as string);
    expect(tableNames).toContain('ruddr_budgets');
  });

  it('saves and loads a Ruddr budget with a fetched_at stamp', () => {
    saveRuddrBudgetToDb(db, {
      projectName: 'Project A',
      actualBillableHours: '10',
      actualNonBillableHours: '2',
      actualTotalHours: '12',
      budget: '40',
      budgetLeft: '28',
      projectUrl: 'https://www.ruddr.io/projects/a/overview',
      note: 'a note',
      cloudFolderUrl: 'https://example.com/a',
    });

    const loaded = loadRuddrBudgetsFromDb(db);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      projectName: 'Project A',
      actualBillableHours: '10',
      budget: '40',
      budgetLeft: '28',
      note: 'a note',
      cloudFolderUrl: 'https://example.com/a',
    });
    expect(parseSqliteUtc(loaded[0].fetchedAt)).toBeGreaterThan(0);
  });

  it('saveRuddrBudgetToDb upserts figures and keeps a previous note when the new one is null', () => {
    saveRuddrBudgetToDb(db, {
      projectName: 'Project B', actualBillableHours: '1', actualNonBillableHours: null,
      actualTotalHours: '1', budget: '10', budgetLeft: '9',
      projectUrl: '/b', note: 'keep me', cloudFolderUrl: 'https://example.com/b',
    });
    saveRuddrBudgetToDb(db, {
      projectName: 'Project B', actualBillableHours: '5', actualNonBillableHours: null,
      actualTotalHours: '5', budget: '10', budgetLeft: '5',
      projectUrl: '/b', note: null, cloudFolderUrl: null,
    });

    const loaded = loadRuddrBudgetsFromDb(db);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].actualBillableHours).toBe('5');
    expect(loaded[0].budgetLeft).toBe('5');
    expect(loaded[0].note).toBe('keep me');
    expect(loaded[0].cloudFolderUrl).toBe('https://example.com/b');
  });

  it('parseSqliteUtc reads SQLite UTC timestamps and rejects unusable values', () => {
    expect(parseSqliteUtc('2026-01-02 03:04:05')).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(parseSqliteUtc('2026-01-02T03:04:05Z')).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(parseSqliteUtc(null)).toBe(0);
    expect(parseSqliteUtc('not a date')).toBe(0);
  });

  // ── CRUD ────────────────────────────────────────────────────────────────────

  it('createGroup returns a numeric id', () => {
    const id = createGroup(db, 'My Project');
    expect(typeof id).toBe('number');
    expect(id).toBeGreaterThan(0);
  });

  it('listGroups returns created groups', () => {
    createGroup(db, 'Alpha');
    createGroup(db, 'Beta');
    const groups = listGroups(db);
    expect(groups).toHaveLength(2);
    const names = groups.map((g) => g.name);
    expect(names).toContain('Alpha');
    expect(names).toContain('Beta');
  });

  it('listGroups returns groups sorted case-insensitively by name', () => {
    createGroup(db, 'zebra');
    createGroup(db, 'Apple');
    createGroup(db, 'mango');
    const groups = listGroups(db);
    const names = groups.map((g) => g.name);
    expect(names).toEqual(['Apple', 'mango', 'zebra']);
  });

  it('listGroups initial counts are zero', () => {
    createGroup(db, 'Empty');
    const [g] = listGroups(db);
    expect(g.localRepoCount).toBe(0);
    expect(g.githubRepoCount).toBe(0);
    expect(g.fileCount).toBe(0);
    expect(g.ruddrProjectNames).toEqual([]);
  });

  it('getGroup returns null for unknown id', () => {
    expect(getGroup(db, 9999)).toBeNull();
  });

  it('getGroup returns group with empty member lists', () => {
    const id = createGroup(db, 'Solo');
    const detail = getGroup(db, id);
    expect(detail).not.toBeNull();
    expect(detail!.name).toBe('Solo');
    expect(detail!.localRepos).toHaveLength(0);
    expect(detail!.githubRepos).toHaveLength(0);
  });

  it('renameGroup changes the name', () => {
    const id = createGroup(db, 'Old Name');
    renameGroup(db, id, 'New Name');
    const detail = getGroup(db, id);
    expect(detail!.name).toBe('New Name');
  });

  it('deleteGroup removes the group', () => {
    const id = createGroup(db, 'Temp');
    deleteGroup(db, id);
    expect(getGroup(db, id)).toBeNull();
    expect(listGroups(db)).toHaveLength(0);
  });

  it('createGroup rejects duplicate names', () => {
    createGroup(db, 'Unique');
    expect(() => createGroup(db, 'Unique')).toThrow();
  });

  // ── Local repo membership ──────────────────────────────────────────────────

  it('addLocalRepoToGroup links a local repo', () => {
    const gid = createGroup(db, 'G1');
    const rid = insertLocalRepo(db, '/home/user/proj');
    addLocalRepoToGroup(db, gid, rid);

    const detail = getGroup(db, gid);
    expect(detail!.localRepos).toHaveLength(1);
    expect(detail!.localRepos[0].id).toBe(rid);
    expect(detail!.localRepos[0].localPath).toBe('/home/user/proj');
  });

  it('getGroup falls back to localPath when local repo name is null', () => {
    const gid = createGroup(db, 'FallbackName');
    db.run("INSERT INTO local_repos (local_path, name) VALUES (?, NULL)", ['/home/user/no-name']);
    const stmt = db.prepare('SELECT last_insert_rowid() AS id');
    stmt.step();
    const { id } = stmt.getAsObject() as { id: number };
    stmt.free();
    addLocalRepoToGroup(db, gid, id);

    const detail = getGroup(db, gid);
    expect(detail!.localRepos).toHaveLength(1);
    expect(detail!.localRepos[0].name).toBe('/home/user/no-name');
  });

  it('listGroups reflects localRepoCount after add', () => {
    const gid = createGroup(db, 'G2');
    const rid = insertLocalRepo(db, '/home/user/a');
    addLocalRepoToGroup(db, gid, rid);

    const [g] = listGroups(db);
    expect(g.localRepoCount).toBe(1);
  });

  it('addLocalRepoToGroup is idempotent', () => {
    const gid = createGroup(db, 'G3');
    const rid = insertLocalRepo(db, '/home/user/b');
    addLocalRepoToGroup(db, gid, rid);
    addLocalRepoToGroup(db, gid, rid); // second call should not throw or duplicate

    const detail = getGroup(db, gid);
    expect(detail!.localRepos).toHaveLength(1);
  });

  it('removeLocalRepoFromGroup unlinks a local repo', () => {
    const gid = createGroup(db, 'G4');
    const rid = insertLocalRepo(db, '/home/user/c');
    addLocalRepoToGroup(db, gid, rid);
    removeLocalRepoFromGroup(db, gid, rid);

    const detail = getGroup(db, gid);
    expect(detail!.localRepos).toHaveLength(0);
  });

  it('deleteGroup cascades to group_local_repos', () => {
    const gid = createGroup(db, 'Cascade');
    const rid = insertLocalRepo(db, '/tmp/cascade');
    addLocalRepoToGroup(db, gid, rid);
    deleteGroup(db, gid);

    const count = db.exec('SELECT COUNT(*) FROM group_local_repos')[0].values[0][0] as number;
    expect(count).toBe(0);
  });

  // ── GitHub repo membership ─────────────────────────────────────────────────

  it('addGithubRepoToGroup links a github repo', () => {
    const gid = createGroup(db, 'GH1');
    const rid = insertGithubRepo(db, 'org/my-repo');
    addGithubRepoToGroup(db, gid, rid);

    const detail = getGroup(db, gid);
    expect(detail!.githubRepos).toHaveLength(1);
    expect(detail!.githubRepos[0].fullName).toBe('org/my-repo');
  });

  it('listGroups reflects githubRepoCount after add', () => {
    const gid = createGroup(db, 'GH2');
    const rid = insertGithubRepo(db, 'org/repo2');
    addGithubRepoToGroup(db, gid, rid);

    const [g] = listGroups(db);
    expect(g.githubRepoCount).toBe(1);
  });

  it('removeGithubRepoFromGroup unlinks a github repo', () => {
    const gid = createGroup(db, 'GH3');
    const rid = insertGithubRepo(db, 'org/repo3');
    addGithubRepoToGroup(db, gid, rid);
    removeGithubRepoFromGroup(db, gid, rid);

    const detail = getGroup(db, gid);
    expect(detail!.githubRepos).toHaveLength(0);
  });

  it('deleteGroup cascades to group_github_repos', () => {
    const gid = createGroup(db, 'CascadeGH');
    const rid = insertGithubRepo(db, 'org/cascade');
    addGithubRepoToGroup(db, gid, rid);
    deleteGroup(db, gid);

    const count = db.exec('SELECT COUNT(*) FROM group_github_repos')[0].values[0][0] as number;
    expect(count).toBe(0);
  });

  it('deleteGroup cascades to OneDrive customer folders, files and OneNote cache', () => {
    db.run("INSERT INTO onedrive_roots (path, label) VALUES ('C:/OD/Acme', 'Acme')");
    const rootId = db.exec('SELECT id FROM onedrive_roots')[0].values[0][0] as number;
    const doomed = createGroup(db, 'Acme Corp');
    const kept = createGroup(db, 'Northwind');

    const addFolderWithData = (groupId: number, name: string): number => {
      db.run(
        `INSERT INTO onedrive_customer_folders (group_id, root_id, folder_path, status)
         VALUES (?, ?, ?, 'found')`,
        [groupId, rootId, `C:/OD/Acme/${name}`],
      );
      const folderId = db.exec('SELECT last_insert_rowid()')[0].values[0][0] as number;
      db.run(
        "INSERT INTO onedrive_files (folder_id, name, relative_path) VALUES (?, 'notes.one', 'notes.one')",
        [folderId],
      );
      db.run(
        `INSERT INTO onedrive_onenote_cache (folder_id, relative_path, page_index, page_title, page_content)
         VALUES (?, 'notes.one', 0, 'Kickoff', 'synthetic page text')`,
        [folderId],
      );
      return folderId;
    };
    const doomedFolder = addFolderWithData(doomed, 'Acme Corp');
    const keptFolder = addFolderWithData(kept, 'Northwind');

    deleteGroup(db, doomed);

    const count = (sql: string, id: number): number =>
      db.exec(sql, [id])[0].values[0][0] as number;
    expect(count('SELECT COUNT(*) FROM onedrive_customer_folders WHERE group_id = ?', doomed)).toBe(0);
    expect(count('SELECT COUNT(*) FROM onedrive_files WHERE folder_id = ?', doomedFolder)).toBe(0);
    expect(count('SELECT COUNT(*) FROM onedrive_onenote_cache WHERE folder_id = ?', doomedFolder)).toBe(0);

    // Another group's OneDrive data and the shared root are untouched.
    expect(count('SELECT COUNT(*) FROM onedrive_customer_folders WHERE group_id = ?', kept)).toBe(1);
    expect(count('SELECT COUNT(*) FROM onedrive_files WHERE folder_id = ?', keptFolder)).toBe(1);
    expect(count('SELECT COUNT(*) FROM onedrive_onenote_cache WHERE folder_id = ?', keptFolder)).toBe(1);
    expect(count('SELECT COUNT(*) FROM onedrive_roots WHERE id = ?', rootId)).toBe(1);
  });

  // ── Mixed membership ───────────────────────────────────────────────────────

  it('a group can hold both local and github repos', () => {
    const gid = createGroup(db, 'Mixed');
    const lrid = insertLocalRepo(db, '/home/user/mixed');
    const ghrid = insertGithubRepo(db, 'org/mixed');
    addLocalRepoToGroup(db, gid, lrid);
    addGithubRepoToGroup(db, gid, ghrid);

    const detail = getGroup(db, gid);
    expect(detail!.localRepos).toHaveLength(1);
    expect(detail!.githubRepos).toHaveLength(1);

    const [g] = listGroups(db);
    expect(g.localRepoCount).toBe(1);
    expect(g.githubRepoCount).toBe(1);
  });

  it('the same repo can belong to multiple groups', () => {
    const g1 = createGroup(db, 'G-A');
    const g2 = createGroup(db, 'G-B');
    const rid = insertLocalRepo(db, '/shared/repo');
    addLocalRepoToGroup(db, g1, rid);
    addLocalRepoToGroup(db, g2, rid);

    const d1 = getGroup(db, g1);
    const d2 = getGroup(db, g2);
    expect(d1!.localRepos).toHaveLength(1);
    expect(d2!.localRepos).toHaveLength(1);
  });
});
