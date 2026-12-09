/// <reference path="../../src/types/sql.js.d.ts" />
/**
 * IPC tests for the semantic-search and notification-digest channels:
 *   - notifications:digest   (grouped digest, PR check lights from the cache)
 *   - local:search-files     (FTS over the index file)
 *   - local:semantic-search  (semantic when an embed model is available, FTS fallback)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSchema } from '../../src/storage/schema';

// ── Captured handlers ─────────────────────────────────────────────────────────
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  app: { isPackaged: false },
  Notification: vi.fn().mockImplementation(() => ({ show: vi.fn() })),
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
}));

// Mutable main-database path so resolveIndexPath() points at a temp index.
const dbState = vi.hoisted(() => ({ dbPath: null as string | null }));
vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn(), getDatabasePath: () => dbState.dbPath };
});

// Never shell out to the real `gh` CLI: digest's PR-check fallback resolves the primary account
// through it, and spawning gh on the Windows runner can exceed the 5 s test timeout.
vi.mock('../../src/services/github-accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/github-accounts')>();
  return { ...actual, listGhCliAccounts: vi.fn(async () => []), listGhCliAccountsCached: vi.fn(async () => []) };
});

// No network in these tests.
const githubRequestMock = vi.hoisted(() => vi.fn(async () => { throw new Error('network disabled in tests'); }));
vi.mock('../../src/services/github-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/github-api')>();
  return {
    ...actual,
    githubRequest: (...args: unknown[]) => (githubRequestMock as unknown as (...a: unknown[]) => unknown)(...args),
  };
});

// Mutable Ollama state: down by default (FTS fallback), up with a fake embedder on demand.
const ollamaState = vi.hoisted(() => ({
  available: false,
  model: null as string | null,
  embedFn: null as null | ((texts: string[]) => Promise<number[][]>),
}));
vi.mock('../../src/services/ollama', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/ollama')>();
  return {
    ...actual,
    checkOllama: vi.fn(async () => ({
      available: ollamaState.available,
      baseUrl: 'http://127.0.0.1:11434',
      models: ollamaState.model
        ? [{ name: ollamaState.model, model: ollamaState.model, size: 0, digest: 'x', modified_at: '' }]
        : [],
      error: ollamaState.available ? undefined : 'offline',
    })),
    pickEmbedModel: vi.fn(() => ollamaState.model),
    embedTexts: vi.fn((_model: string, texts: string[]) =>
      ollamaState.embedFn ? ollamaState.embedFn(texts) : Promise.reject(new Error('no embedder'))),
  };
});

import { registerHandlers as registerNotificationsHandlers, _resetNotificationDigestStateForTests } from '../../src/plugins/notifications/handler';
import { registerHandlers as registerLocalReposHandlers } from '../../src/plugins/local-repos/handler';
import {
  getIndexDbPath,
  indexRepos,
  openIndexDatabase,
  saveIndexDatabase,
} from '../../src/services/local-file-index';

function callHandler(channel: string, ...args: unknown[]): unknown {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for channel "${channel}"`);
  const fakeEvent = { sender: { id: 1, send: vi.fn(), isDestroyed: () => false } };
  return handler(fakeEvent, ...args);
}

/** Deterministic fake embedder: bag-of-words hashing into an 8-dim vector. */
function fakeEmbed(texts: string[]): Promise<number[][]> {
  return Promise.resolve(
    texts.map((t) => {
      const v = new Array(8).fill(0);
      for (const w of t.toLowerCase().split(/[^a-z0-9]+/)) {
        if (!w) continue;
        let h = 0;
        for (let i = 0; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) >>> 0;
        v[h % 8] += 1;
      }
      return v;
    }),
  );
}

function seedNotification(db: SqlJsDatabase, over: Record<string, unknown>): void {
  db.run(
    `INSERT INTO github_notifications (id, repo_full_name, repo_owner, subject_type, subject_title, subject_url, subject_actor_login, reason, unread, updated_at, host)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'github.com')`,
    [
      over.id ?? 'n1',
      over.repo_full_name ?? 'example-org/alpha',
      over.repo_owner ?? 'example-org',
      over.subject_type ?? 'PullRequest',
      over.subject_title ?? 'Fix the launcher',
      over.subject_url ?? 'https://api.github.com/repos/example-org/alpha/pulls/7',
      over.subject_actor_login ?? 'contributor-one',
      over.reason ?? 'review_requested',
      over.updated_at ?? '2030-01-16T10:00:00Z',
    ],
  );
}

describe('feature IPC channels', () => {
  let db: SqlJsDatabase;
  let tmp: string;

  beforeEach(async () => {
    process.env.JARVIS_ENCRYPTION_KEY = 'test-encryption-key-feature-ipc';
    vi.clearAllMocks();
    handlers.clear();
    dbState.dbPath = null;
    ollamaState.available = false;
    ollamaState.model = null;
    ollamaState.embedFn = null;
    _resetNotificationDigestStateForTests();

    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-feature-ipc-'));

    registerNotificationsHandlers(db, () => null);
    registerLocalReposHandlers(db, () => null);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // ── notifications:digest ────────────────────────────────────────────────────

  describe('notifications:digest', () => {
    it('is registered and returns a digest with cache-sourced PR check lights', async () => {
      expect(handlers.has('notifications:digest')).toBe(true);

      seedNotification(db, { id: 'n1', subject_title: 'Fix the launcher', subject_url: 'https://api.github.com/repos/example-org/alpha/pulls/7' });
      seedNotification(db, { id: 'n2', subject_type: 'Issue', subject_title: 'A bug', subject_url: 'https://api.github.com/repos/example-org/alpha/issues/3', reason: 'mention' });
      db.run('INSERT INTO pr_readiness (repo_full_name, pr_number, head_sha, ready, checked_at) VALUES (?, 7, ?, 1, ?)', ['example-org/alpha', 'sha7', '2030-01-16T10:00:00Z']);
      db.run(
        `INSERT INTO github_workflow_runs (id, repo_full_name, workflow_name, head_branch, head_sha, status, conclusion, run_started_at)
         VALUES ('r1', 'example-org/alpha', 'CI', 'main', 'sha7', 'completed', 'success', '2030-01-16T10:30:00Z')`,
      );

      const result = (await callHandler('notifications:digest')) as {
        total: number; repoCount: number; prCount: number; repos: Array<{
          repoFullName: string; prs: Array<{ prNumber: number; checks: { light: string; source: string } }>;
        }>;
      };
      expect(result.total).toBe(2);
      expect(result.repoCount).toBe(1);
      expect(result.prCount).toBe(1);
      const pr = result.repos[0].prs[0];
      expect(pr.prNumber).toBe(7);
      expect(pr.checks.light).toBe('green');
      expect(pr.checks.source).toBe('cache');
      // cache hit → no GitHub calls
      expect(githubRequestMock).not.toHaveBeenCalled();
    });

    it('returns an empty digest when there are no unread notifications', async () => {
      const result = (await callHandler('notifications:digest')) as { total: number; repos: unknown[] };
      expect(result.total).toBe(0);
      expect(result.repos).toEqual([]);
    });

    it('shares one in-flight run between concurrent calls', async () => {
      seedNotification(db, { id: 'n1' });
      const [a, b] = await Promise.all([callHandler('notifications:digest'), callHandler('notifications:digest')]);
      expect(a).toEqual(b);
    });
  });

  // ── local:search-files / local:semantic-search ─────────────────────────────

  describe('local file search channels', () => {
    let repo: string;

    beforeEach(async () => {
      repo = path.join(tmp, 'azdo-tools');
      fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'scripts', 'Get-PipelineMinutes.ps1'), '# Collect the pipeline minutes used per project in Azure DevOps');
      fs.writeFileSync(path.join(repo, 'README.md'), '# AzDO tools');

      dbState.dbPath = path.join(tmp, 'jarvis.db');
      const indexPath = getIndexDbPath(dbState.dbPath);
      const idx = await openIndexDatabase(indexPath);
      try {
        await indexRepos(idx, [{ localPath: repo, name: 'azdo-tools' }], { embed: fakeEmbed, embedModel: 'fake-embed' });
        saveIndexDatabase(idx, indexPath);
      } finally {
        idx.close();
      }
    });

    it('local:search-files returns full-text hits', async () => {
      const result = (await callHandler('local:search-files', 'pipeline minutes')) as { ok: boolean; hits: Array<{ relativePath: string }> };
      expect(result.ok).toBe(true);
      expect(result.hits.length).toBe(1);
      expect(result.hits[0].relativePath).toContain('Get-PipelineMinutes.ps1');
    });

    it('local:search-files rejects an empty query', async () => {
      const result = (await callHandler('local:search-files', '   ')) as { ok: boolean; error: string };
      expect(result.ok).toBe(false);
      expect(result.error).toBe('Invalid query');
    });

    it('local:semantic-search falls back to full-text when Ollama is down', async () => {
      ollamaState.available = false;
      ollamaState.model = null;
      const result = (await callHandler('local:semantic-search', 'pipeline minutes per project')) as {
        ok: boolean; mode: string; embeddingsAvailable: boolean; hits: Array<{ relativePath: string; score: number | null }>;
      };
      expect(result.ok).toBe(true);
      expect(result.mode).toBe('full-text');
      expect(result.embeddingsAvailable).toBe(true); // embeddings exist in the index…
      expect(result.hits.length).toBe(1);
      expect(result.hits[0].score).toBeNull(); // …but without a live embedder the FTS fallback answers
    });

    it('local:semantic-search ranks by embeddings when an embed model is available', async () => {
      ollamaState.available = true;
      ollamaState.model = 'fake-embed';
      ollamaState.embedFn = fakeEmbed;
      const result = (await callHandler('local:semantic-search', 'pipeline minutes per project')) as {
        ok: boolean; mode: string; model: string; hits: Array<{ relativePath: string; score: number | null }>;
      };
      expect(result.ok).toBe(true);
      expect(result.mode).toBe('semantic');
      expect(result.model).toBe('fake-embed');
      expect(result.hits[0].relativePath).toContain('Get-PipelineMinutes.ps1');
      expect(result.hits[0].score).toBeGreaterThan(0);
    });

    it('errors when no index has been built yet', async () => {
      dbState.dbPath = path.join(tmp, 'no-such-dir', 'jarvis.db');
      const result = (await callHandler('local:semantic-search', 'anything')) as { ok: boolean; error: string };
      expect(result.ok).toBe(false);
      expect(result.error).toBe('File index not built yet');
    });
  });
});
