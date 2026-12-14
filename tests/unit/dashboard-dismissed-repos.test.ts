/// <reference path="../../src/types/sql.js.d.ts" />
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';
import {
  DISMISSED_REPOS_CONFIG_KEY,
  readDismissedRepos,
  repoDismissKey,
  setRepoDismissed,
  withoutDismissedWarnings,
} from '../../src/plugins/dashboard/dismissed-repos';
import { getConfigValue, setConfigValue } from '../../src/storage/database';

describe('dashboard dismissed repos', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });

  afterEach(() => db.close());

  it('keys a repo by its GitHub name when linked, else its local path, lowercased', () => {
    expect(repoDismissKey({ linkedGithubRepo: 'Example-Org/Rocket', localPath: 'C:\\src\\rocket' })).toBe('example-org/rocket');
    expect(repoDismissKey({ linkedGithubRepo: null, localPath: 'C:\\Src\\Doodles' })).toBe('c:\\src\\doodles');
  });

  it('starts empty and round-trips dismiss and restore through the config table', () => {
    expect(readDismissedRepos(db).size).toBe(0);

    setRepoDismissed(db, 'C:\\src\\doodles', true);
    setRepoDismissed(db, 'example-org/rocket', true);
    expect([...readDismissedRepos(db)].sort()).toEqual(['c:\\src\\doodles', 'example-org/rocket']);

    setRepoDismissed(db, 'example-org/rocket', false);
    expect([...readDismissedRepos(db)]).toEqual(['c:\\src\\doodles']);
    expect(JSON.parse(getConfigValue(db, DISMISSED_REPOS_CONFIG_KEY)!)).toEqual(['c:\\src\\doodles']);
  });

  it('treats a corrupt or non-array stored value as no dismissals', () => {
    setConfigValue(db, DISMISSED_REPOS_CONFIG_KEY, '{not json');
    expect(readDismissedRepos(db).size).toBe(0);
    setConfigValue(db, DISMISSED_REPOS_CONFIG_KEY, '{"a":1}');
    expect(readDismissedRepos(db).size).toBe(0);
  });

  it('mutes only the git warnings, never notifications or failed runs', () => {
    const kept = withoutDismissedWarnings([
      { kind: 'no-remote', message: 'x' },
      { kind: 'branch-no-upstream', message: 'x' },
      { kind: 'has-notifications', message: 'x' },
      { kind: 'failed-workflows', message: 'x' },
    ]);
    expect(kept.map((w) => w.kind)).toEqual(['has-notifications', 'failed-workflows']);
  });
});
