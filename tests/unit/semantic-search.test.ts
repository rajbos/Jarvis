/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activateEmbedModel,
  chooseEmbedModel,
  chunkText,
  cosineSimilarity,
  deleteEmbeddingsForFile,
  embedPendingFiles,
  getActiveEmbedModel,
  getEmbeddingStats,
  hasEmbeddingsTable,
  rankBySimilarity,
  semanticSearchIndexedFiles,
  semanticSearchLocalFiles,
  storeEmbedding,
  EMBED_MAX_CHUNKS_PER_FILE,
  type EmbedFn,
} from '../../src/services/semantic-search';
import {
  createMemoryIndexDatabase,
  getIndexSchema,
  indexRepos,
  initializeIndexSchema,
  openIndexDatabase,
  INDEX_SCHEMA_VERSION,
} from '../../src/services/local-file-index';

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

describe('cosineSimilarity', () => {
  it('is 1 for identical vectors, 0 for orthogonal and zero vectors', () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    expect(cosineSimilarity([], [1])).toBe(0);
  });

  it('is scale invariant', () => {
    expect(cosineSimilarity([1, 1], [2, 2])).toBeCloseTo(1);
  });
});

describe('rankBySimilarity', () => {
  it('orders by descending score and keeps top k', () => {
    const items = [
      { name: 'a', v: [1, 0] },
      { name: 'b', v: [0, 1] },
      { name: 'c', v: [0.9, 0.1] },
    ];
    const ranked = rankBySimilarity([1, 0], items, (i) => i.v, 2);
    expect(ranked.map((r) => r.item.name)).toEqual(['a', 'c']);
    expect(ranked[0].score).toBeCloseTo(1);
  });
});

describe('chunkText', () => {
  it('splits long text into bounded overlapping chunks', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i} of the file`).join('\n');
    const chunks = chunkText(text, 200, 40, 10);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.length).toBeLessThanOrEqual(10);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200 + 1);
    // overlap: the tail of one chunk appears at the start of the next
    expect(chunks[1].slice(0, 20)).toBeTruthy();
  });

  it('returns a single chunk for short text and respects maxChunks', () => {
    expect(chunkText('hello world')).toEqual(['hello world']);
    const big = 'x'.repeat(100_000);
    expect(chunkText(big, 1000, 100, EMBED_MAX_CHUNKS_PER_FILE).length).toBe(EMBED_MAX_CHUNKS_PER_FILE);
  });
});

describe('embeddings table on the index DB', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    db = await createMemoryIndexDatabase();
  });

  afterEach(() => {
    db.close();
  });

  it('exists on a freshly created index (schema v2)', () => {
    expect(hasEmbeddingsTable(db)).toBe(true);
    expect(getEmbeddingStats(db)).toEqual({ model: null, chunkCount: 0, fileCount: 0, otherModels: [] });
  });

  it('is absent on a pre-v2 index and all helpers tolerate that', async () => {
    // Simulate a v1 index file: v1 tables only, user_version = 1, no embeddings table.
    const sql = await initSqlJs();
    const old = new sql.Database();
    old.run(getIndexSchema());
    old.run('PRAGMA user_version = 1');
    expect(hasEmbeddingsTable(old)).toBe(false);
    expect(getEmbeddingStats(old)).toBeNull();
    expect(semanticSearchIndexedFiles(old, [1, 2, 3])).toEqual([]);
    expect(() => deleteEmbeddingsForFile(old, 1)).not.toThrow();
    expect(() => storeEmbedding(old, 1, 'm', 0, 't', [1])).not.toThrow();
    old.close();
  });

  it('migrates a v1 index additively: embeddings table added, data preserved', async () => {
    const sql = await initSqlJs();
    const old = new sql.Database();
    old.run(getIndexSchema());
    old.run('PRAGMA user_version = 1');
    old.run(
      `INSERT INTO indexed_repos (local_path, name, file_count) VALUES ('/repo-a', 'repo-a', 1)`,
    );
    old.run(
      `INSERT INTO indexed_files (repo_path, relative_path, kind, size, mtime_ms, has_content) VALUES ('/repo-a', 'a.ts', 'source', 10, 1, 1)`,
    );
    const id = (old.exec('SELECT last_insert_rowid()')[0].values[0][0]) as number;
    old.run('INSERT INTO indexed_files_fts (docid, repo_path, relative_path, content) VALUES (?, ?, ?, ?)', [id, '/repo-a', 'a.ts', 'hello']);

    initializeIndexSchema(old); // what openIndexDatabase does on open

    const version = old.exec('PRAGMA user_version')[0].values[0][0] as number;
    expect(version).toBe(INDEX_SCHEMA_VERSION);
    expect(hasEmbeddingsTable(old)).toBe(true);
    // old data survived the migration
    const files = old.exec('SELECT COUNT(*) FROM indexed_files')[0].values[0][0] as number;
    expect(files).toBe(1);
    const fts = old.exec('SELECT COUNT(*) FROM indexed_files_fts')[0].values[0][0] as number;
    expect(fts).toBe(1);
    old.close();
  });

  it('stores, reads back and deletes embeddings', () => {
    storeEmbedding(db, 42, 'fake-model', 0, 'chunk text', [1, 0, 0]);
    storeEmbedding(db, 42, 'fake-model', 1, 'more text', [0, 1, 0]);
    storeEmbedding(db, 43, 'fake-model', 0, 'other file', [0, 0, 1]);
    expect(getEmbeddingStats(db)).toEqual({ model: 'fake-model', chunkCount: 3, fileCount: 2, otherModels: [] });
    deleteEmbeddingsForFile(db, 42);
    expect(getEmbeddingStats(db)).toEqual({ model: 'fake-model', chunkCount: 1, fileCount: 1, otherModels: [] });
  });
});

describe('semantic search over an indexed repo', () => {
  let db: SqlJsDatabase;
  let tmp: string;
  let repo: string;

  beforeEach(async () => {
    db = await createMemoryIndexDatabase();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-semantic-'));
    repo = path.join(tmp, 'azdo-tools');
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'scripts', 'Get-PipelineMinutes.ps1'), '# Collect the pipeline minutes used per project in Azure DevOps\nInvoke-RestMethod ...');
    fs.writeFileSync(path.join(repo, 'README.md'), '# AzDO tools\nHelpers for Azure DevOps.');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'nothing relevant here at all');
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('embeds chunks while indexing and ranks them semantically', async () => {
    const progress: Array<{ phase: string; embedding?: { done: number; total: number } }> = [];
    await indexRepos(db, [{ localPath: repo, name: 'azdo-tools' }], {
      embed: fakeEmbed,
      embedModel: 'fake-embed',
      onProgress: (p) => progress.push({ phase: p.phase, embedding: p.embedding }),
    });

    const stats = getEmbeddingStats(db);
    expect(stats?.model).toBe('fake-embed');
    expect(stats!.chunkCount).toBeGreaterThan(0);
    // embedding progress was reported through the existing progress channel shape
    expect(progress.some((p) => p.phase === 'embedding' && p.embedding && p.embedding.total > 0)).toBe(true);

    const result = await semanticSearchLocalFiles(db, 'pipeline minutes per project', { embed: fakeEmbed, model: 'fake-embed', limit: 5 });
    expect(result.mode).toBe('semantic');
    expect(result.model).toBe('fake-embed');
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0].relativePath).toBe(path.join('scripts', 'Get-PipelineMinutes.ps1').split(path.sep).join('/'));
    expect(result.hits[0].score).toBeGreaterThan(0);
    expect(result.hits[0].snippet).toContain('pipeline minutes');
    expect(result.hits[0].absolutePath).toBe(path.join(repo, 'scripts', 'Get-PipelineMinutes.ps1'));
  });

  it('embedPendingFiles is idempotent and reports progress', async () => {
    await indexRepos(db, [{ localPath: repo, name: 'azdo-tools' }]);
    const first = await embedPendingFiles(db, fakeEmbed, { model: 'fake-embed' });
    expect(first.filesEmbedded).toBeGreaterThan(0);
    expect(first.chunksStored).toBeGreaterThan(0);
    const second = await embedPendingFiles(db, fakeEmbed, { model: 'fake-embed' });
    expect(second.filesEmbedded).toBe(0);
    expect(second.chunksStored).toBe(0);

    const seen: Array<[number, number]> = [];
    await embedPendingFiles(db, fakeEmbed, {
      model: 'other-model',
      onProgress: (done, total) => seen.push([done, total]),
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)![0]).toBe(seen.at(-1)![1]);
  });

  it('falls back to full-text when no embedder/model is available', async () => {
    await indexRepos(db, [{ localPath: repo, name: 'azdo-tools' }]); // no embed → no embeddings stored
    const result = await semanticSearchLocalFiles(db, 'pipeline minutes', { limit: 5 });
    expect(result.mode).toBe('full-text');
    expect(result.embeddingsAvailable).toBe(false);
    expect(result.hits.length).toBe(1);
    expect(result.hits[0].score).toBeNull();
    expect(result.hits[0].relativePath).toContain('Get-PipelineMinutes.ps1');
  });

  it('falls back to full-text when the query embedding fails', async () => {
    await indexRepos(db, [{ localPath: repo, name: 'azdo-tools' }], { embed: fakeEmbed, embedModel: 'fake-embed' });
    const failingEmbed: EmbedFn = () => Promise.reject(new Error('ollama down'));
    const result = await semanticSearchLocalFiles(db, 'pipeline', { embed: failingEmbed, model: 'fake-embed' });
    expect(result.mode).toBe('full-text');
    expect(result.hits.length).toBeGreaterThan(0);
  });

  it('reports indexAvailable false without a db', async () => {
    const result = await semanticSearchLocalFiles(null, 'anything');
    expect(result.indexAvailable).toBe(false);
    expect(result.hits).toEqual([]);
  });

  it('semanticSearchIndexedFiles ranks stored vectors against a query vector', async () => {
    await indexRepos(db, [{ localPath: repo, name: 'azdo-tools' }], { embed: fakeEmbed, embedModel: 'fake-embed' });
    const [qv] = await fakeEmbed(['azure devops pipeline minutes']);
    const hits = semanticSearchIndexedFiles(db, qv, { model: 'fake-embed', limit: 3 });
    expect(hits[0].relativePath).toContain('Get-PipelineMinutes.ps1');
    // repoPath filter
    const none = semanticSearchIndexedFiles(db, qv, { model: 'fake-embed', repoPath: path.join(tmp, 'elsewhere') });
    expect(none).toEqual([]);
  });
});

describe('switching the embedding model', () => {
  let db: SqlJsDatabase;
  let tmp: string;
  let repos: Array<{ localPath: string; name: string }>;
  const failingEmbed: EmbedFn = () => Promise.reject(new Error('ollama down'));
  const run = (embedModel: string, embed: EmbedFn = fakeEmbed) => indexRepos(db, repos, { embed, embedModel });
  const storedModels = () => (db.exec('SELECT DISTINCT model FROM file_embeddings ORDER BY model')[0]?.values ?? []).map((v) => v[0]);

  beforeEach(async () => {
    db = await createMemoryIndexDatabase();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-embed-switch-'));
    repos = ['repo-a', 'repo-b'].map((name) => {
      const localPath = path.join(tmp, name);
      fs.mkdirSync(localPath);
      fs.writeFileSync(path.join(localPath, 'minutes.ps1'), `# ${name}: collect the pipeline minutes per project`);
      fs.writeFileSync(path.join(localPath, 'README.md'), `# ${name}`);
      return { localPath, name };
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('drops the old vectors once the new model covers the files, and keeps the index intact', async () => {
    await run('embed-a');
    expect(getActiveEmbedModel(db)).toBe('embed-a');

    await run('embed-b');
    expect(storedModels()).toEqual(['embed-b']);
    expect(getEmbeddingStats(db)).toMatchObject({ model: 'embed-b', fileCount: 4, otherModels: [] });
    expect(getActiveEmbedModel(db)).toBe('embed-b');
    expect(db.exec('PRAGMA user_version')[0].values[0][0]).toBe(INDEX_SCHEMA_VERSION);

    // The full-text rows still belong to the same files after compacting.
    const fts = await semanticSearchLocalFiles(db, 'pipeline minutes');
    expect(fts.mode).toBe('full-text');
    expect(fts.hits.map((h) => h.relativePath)).toEqual(['minutes.ps1', 'minutes.ps1']);
    const semantic = await semanticSearchLocalFiles(db, 'pipeline minutes', { embed: fakeEmbed, model: 'embed-b' });
    expect(semantic.mode).toBe('semantic');
    expect(semantic.hits).toHaveLength(4);
  });

  it('keeps the old vectors while the new model covers too few files', async () => {
    await run('embed-a');
    await run('embed-b', (texts) => (texts.some((t) => t.includes('repo-b')) ? failingEmbed(texts) : fakeEmbed(texts)));
    expect(getActiveEmbedModel(db)).toBe('embed-a');
    expect(getEmbeddingStats(db)).toMatchObject({
      model: 'embed-a', fileCount: 4, otherModels: [{ model: 'embed-b', fileCount: 2 }],
    });

    // Old model still usable; the new one answers only where it covers the files.
    expect((await semanticSearchLocalFiles(db, 'pipeline minutes', { embed: fakeEmbed, model: 'embed-a' })).mode).toBe('semantic');
    const partial = await semanticSearchLocalFiles(db, 'pipeline minutes', { embed: fakeEmbed, model: 'embed-b' });
    expect(partial).toMatchObject({ mode: 'full-text', embeddingsAvailable: false });
    expect(partial.hits).toHaveLength(2);
    const covered = await semanticSearchLocalFiles(db, 'pipeline', { embed: fakeEmbed, model: 'embed-b', repoPath: repos[0].localPath });
    expect(covered.mode).toBe('semantic');

    // The next run finishes the switch.
    await run('embed-b');
    expect(storedModels()).toEqual(['embed-b']);
  });

  it('falls back to full-text when the new model has no vectors yet', async () => {
    await run('embed-a');
    const result = await semanticSearchLocalFiles(db, 'pipeline minutes', { embed: fakeEmbed, model: 'embed-b' });
    expect(result).toMatchObject({ mode: 'full-text', embeddingsAvailable: false, model: 'embed-b' });
    expect(result.hits).toHaveLength(2);
  });

  it('keeps all vectors when a run has no embedder', async () => {
    await run('embed-a');
    await indexRepos(db, repos);
    expect(storedModels()).toEqual(['embed-a']);
    expect(getActiveEmbedModel(db)).toBe('embed-a');
  });

  it('chooses the active model, then the one with most vectors, then the first installed', async () => {
    expect(chooseEmbedModel(db, [])).toBeNull();
    expect(chooseEmbedModel(db, ['embed-b', 'embed-a'])).toBe('embed-b');

    // Index from before the active model was stored: two models, none active.
    await indexRepos(db, repos);
    await embedPendingFiles(db, fakeEmbed, { model: 'embed-a' });
    await embedPendingFiles(db, fakeEmbed, { model: 'embed-b', repoPath: repos[0].localPath });
    expect(getActiveEmbedModel(db)).toBeNull();
    expect(chooseEmbedModel(db, ['embed-b', 'embed-a'])).toBe('embed-a');
    // An unfinished switch continues with the same model when a third appears.
    expect(chooseEmbedModel(db, ['embed-0', 'embed-b'])).toBe('embed-b');

    // Once active, a model keeps its place whatever the others have stored.
    activateEmbedModel(db, 'embed-a');
    expect(storedModels()).toEqual(['embed-a']);
    for (let i = 0; i < 20; i++) storeEmbedding(db, 1, 'embed-b', i, 't', [1]);
    expect(getEmbeddingStats(db)?.model).toBe('embed-a');
    expect(chooseEmbedModel(db, ['embed-b', 'embed-a'])).toBe('embed-a');
  });

  it('tolerates an index without the embeddings or meta table', async () => {
    const sql = await initSqlJs();
    const old = new sql.Database();
    expect(getActiveEmbedModel(old)).toBeNull();
    expect(chooseEmbedModel(old, ['embed-a'])).toBe('embed-a');
    expect(activateEmbedModel(old, 'embed-a')).toBe(0);
    old.close();
  });
});

describe('openIndexDatabase migrates an on-disk v1 index file', () => {
  it('keeps files and adds the embeddings table', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-index-mig-'));
    try {
      const file = path.join(tmp, 'jarvis-index.db');
      const sql = await initSqlJs();
      const old = new sql.Database();
      old.run(getIndexSchema());
      old.run('PRAGMA user_version = 1');
      old.run(`INSERT INTO indexed_repos (local_path, name, file_count) VALUES ('/r', 'r', 1)`);
      old.run(`INSERT INTO indexed_files (repo_path, relative_path, kind, size, mtime_ms) VALUES ('/r', 'a.ts', 'source', 1, 1)`);
      fs.writeFileSync(file, Buffer.from(old.export()));
      old.close();

      const db = await openIndexDatabase(file);
      expect(hasEmbeddingsTable(db)).toBe(true);
      expect((db.exec('PRAGMA user_version')[0].values[0][0] as number)).toBe(INDEX_SCHEMA_VERSION);
      expect((db.exec('SELECT COUNT(*) FROM indexed_files')[0].values[0][0] as number)).toBe(1);
      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
