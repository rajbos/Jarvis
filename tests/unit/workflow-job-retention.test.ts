/// <reference path="../../src/types/sql.js.d.ts" />
/** Workflow job retention: orphans go on refresh and at startup, jobs of stored runs stay. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

vi.mock('../../src/storage/database', () => ({ saveDatabase: vi.fn() }));
vi.mock('../../src/services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { saveDatabase } from '../../src/storage/database';
import { logger } from '../../src/services/logger';
import { getWorkflowSummaryForRepo, storeWorkflowRuns } from '../../src/services/github-workflows';
import { cleanUpOrphanedJobs } from '../../src/services/workflow-job-retention';

const REPO = 'example-org/rocket';
const OTHER = 'example-org/other';

let db: SqlJsDatabase;

const makeRun = (id: number) => ({
  id, name: 'CI', path: '.github/workflows/ci.yml', workflow_id: 1, head_branch: 'main', head_sha: 'abc',
  event: 'push', status: 'completed', conclusion: 'failure', run_number: id,
  run_started_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', html_url: 'https://example.invalid',
});

function addJob(id: string, runId: number, repo = REPO, log = 'boom'): void {
  db.run(
    'INSERT INTO github_workflow_jobs (id, run_id, repo_full_name, name, log_excerpt) VALUES (?, ?, ?, ?, ?)',
    [id, String(runId), repo, id, log],
  );
}

const jobIds = (): unknown[] =>
  (db.exec('SELECT id FROM github_workflow_jobs ORDER BY id')[0]?.values ?? []).map((r) => r[0]);
const pages = (): number => db.exec('PRAGMA page_count')[0].values[0][0] as number;

beforeEach(async () => {
  vi.clearAllMocks();
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(getSchema());
});

afterEach(() => db.close());

describe('storeWorkflowRuns', () => {
  it('removes jobs of runs that are gone and keeps jobs of runs that are stored again', () => {
    storeWorkflowRuns(db, REPO, [makeRun(1), makeRun(2)]);
    addJob('gone', 1);
    addJob('kept', 2);

    storeWorkflowRuns(db, REPO, [makeRun(2), makeRun(3)]);

    expect(jobIds()).toEqual(['kept']);
    expect(getWorkflowSummaryForRepo(db, REPO).jobs_by_run['2'][0].log_excerpt).toBe('boom');
  });

  it('removes all jobs of a repo that has no runs left, and none of another repo', () => {
    storeWorkflowRuns(db, OTHER, [makeRun(9)]);
    storeWorkflowRuns(db, REPO, [makeRun(1)]);
    addJob('mine', 1);
    addJob('theirs', 9, OTHER);

    storeWorkflowRuns(db, REPO, []);

    expect(jobIds()).toEqual(['theirs']);
  });
});

describe('cleanUpOrphanedJobs', () => {
  it('removes orphans of every repo, keeps the rest, saves and shrinks the database', () => {
    storeWorkflowRuns(db, REPO, [makeRun(1)]);
    addJob('kept', 1);
    for (let i = 0; i < 300; i++) addJob(`orphan${i}`, 1000 + i, i % 2 ? REPO : OTHER, 'x'.repeat(10_000));
    const before = pages();

    cleanUpOrphanedJobs(db);

    expect(jobIds()).toEqual(['kept']);
    expect(saveDatabase).toHaveBeenCalledOnce();
    expect(pages()).toBeLessThan(before / 2);
  });

  it('leaves small free space alone', () => {
    addJob('orphan', 1);
    const before = pages();
    cleanUpOrphanedJobs(db);
    expect(jobIds()).toEqual([]);
    expect(saveDatabase).toHaveBeenCalledOnce();
    expect(pages()).toBe(before);
  });

  it('does not save when there are no orphans', () => {
    storeWorkflowRuns(db, REPO, [makeRun(1)]);
    addJob('kept', 1);
    cleanUpOrphanedJobs(db);
    expect(saveDatabase).not.toHaveBeenCalled();
  });

  it('logs a failure instead of throwing', () => {
    db.run('DROP TABLE github_workflow_jobs');
    expect(() => cleanUpOrphanedJobs(db)).not.toThrow();
    expect(logger.warn).toHaveBeenCalled();
  });
});
