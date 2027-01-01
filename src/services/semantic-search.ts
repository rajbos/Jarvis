// ── Semantic search over the local file index ─────────────────────────────────
// The full-text index (local-file-index.ts) matches words; this module adds
// meaning-based retrieval on top of it: file contents are chunked and embedded
// with a local Ollama embedding model, the vectors are stored in the index DB
// (additive `file_embeddings` table — safe on old index files, see
// hasEmbeddingsTable), and a query is answered by embedding the query and
// ranking stored chunks by cosine similarity in pure TypeScript.
//
// The embedder is injected (`EmbedFn`) so tests can pass a fake and never touch
// the network; production wires it to Ollama's /api/embed (see ollama.ts).

import type { Database as SqlJsDatabase } from 'sql.js';
import path from 'node:path';
import { logger } from './logger';
import type { FileKind } from './local-file-index';

// ── Pluggable embedder ────────────────────────────────────────────────────────

/** Embed a batch of texts; returns one vector per input, in order. */
export type EmbedFn = (texts: string[]) => Promise<number[][]>;

// ── Vector math (pure) ────────────────────────────────────────────────────────

/** Cosine similarity between two vectors; 0 when either is zero-length. */
export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) normA += a[i] * a[i];
  for (let i = 0; i < b.length; i++) normB += b[i] * b[i];
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface RankedItem<T> {
  item: T;
  score: number;
}

/** Rank `items` by cosine similarity to `queryVector`, best first, top `k`. */
export function rankBySimilarity<T>(queryVector: number[], items: T[], vectorOf: (item: T) => number[], k: number): Array<RankedItem<T>> {
  const scored = items
    .map((item) => ({ item, score: cosineSimilarity(queryVector, vectorOf(item)) }))
    .filter((r) => Number.isFinite(r.score));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(k, 0));
}

// ── Chunking (pure) ───────────────────────────────────────────────────────────

export const EMBED_CHUNK_CHARS = 1200;
export const EMBED_CHUNK_OVERLAP = 150;
export const EMBED_MAX_CHUNKS_PER_FILE = 12;

/**
 * Split file text into overlapping chunks of at most ~`maxChars`, preferring
 * newline boundaries so chunks (and therefore snippets) stay readable.
 */
export function chunkText(
  text: string,
  maxChars = EMBED_CHUNK_CHARS,
  overlapChars = EMBED_CHUNK_OVERLAP,
  maxChunks = EMBED_MAX_CHUNKS_PER_FILE,
): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length && chunks.length < maxChunks) {
    let end = Math.min(start + maxChars, text.length);
    if (end < text.length) {
      // Prefer a newline in the last 40% of the chunk as the cut point.
      const nl = text.lastIndexOf('\n', end);
      if (nl > start + Math.floor(maxChars * 0.6)) end = nl + 1;
    }
    const chunk = text.slice(start, end).trim();
    if (chunk.length > 0) chunks.push(chunk);
    if (end >= text.length) break;
    start = Math.max(end - overlapChars, start + 1);
  }
  return chunks;
}

// ── Embeddings table (additive; safe on old index DBs) ────────────────────────

export const EMBEDDINGS_SCHEMA = `
    -- One row per embedded chunk of an indexed file. Additive (schema v2):
    -- created on open for new DBs and migrated in for v1 DBs, so old index
    -- files keep working; readers must still tolerate its absence.
    CREATE TABLE IF NOT EXISTS file_embeddings (
        file_id     INTEGER NOT NULL,
        model       TEXT NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        text        TEXT,
        vector      TEXT NOT NULL,
        embedded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (file_id, model, chunk_index)
    );
    CREATE INDEX IF NOT EXISTS idx_file_embeddings_model ON file_embeddings(model);
`;

/** True when the index DB has the embeddings table (false on pre-v2 index files). */
export function hasEmbeddingsTable(db: SqlJsDatabase): boolean {
  try {
    const res = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_embeddings'");
    return res.length > 0 && res[0].values.length > 0;
  } catch {
    return false;
  }
}

export function storeEmbedding(
  db: SqlJsDatabase,
  fileId: number,
  model: string,
  chunkIndex: number,
  text: string,
  vector: number[],
): void {
  if (!hasEmbeddingsTable(db)) return;
  db.run(
    'INSERT OR REPLACE INTO file_embeddings (file_id, model, chunk_index, text, vector) VALUES (?, ?, ?, ?, ?)',
    [fileId, model, chunkIndex, text, JSON.stringify(vector)],
  );
}

/** Drop a file's embeddings; tolerated on DBs that predate the table. */
export function deleteEmbeddingsForFile(db: SqlJsDatabase, fileId: number): void {
  if (!hasEmbeddingsTable(db)) return;
  db.run('DELETE FROM file_embeddings WHERE file_id = ?', [fileId]);
}

export interface ModelEmbeddingStats {
  model: string;
  chunkCount: number;
  fileCount: number;
}

export interface EmbeddingStats {
  /** The active model, or the one with the most vectors before one is active. */
  model: string | null;
  chunkCount: number;
  fileCount: number;
  /** Models that also have vectors stored, e.g. while switching to another model. */
  otherModels: ModelEmbeddingStats[];
}

/** Counts per model, most embedded files first; ties are broken by name. */
function listModelStats(db: SqlJsDatabase): ModelEmbeddingStats[] {
  const res = db.exec(
    `SELECT model, COUNT(*) AS chunks, COUNT(DISTINCT file_id) AS files
     FROM file_embeddings GROUP BY model ORDER BY files DESC, chunks DESC, model`,
  );
  return (res[0]?.values ?? []).map((v) => ({
    model: v[0] as string,
    chunkCount: v[1] as number,
    fileCount: v[2] as number,
  }));
}

/** Chunk/file counts per model, or null when the table is absent (old index). */
export function getEmbeddingStats(db: SqlJsDatabase): EmbeddingStats | null {
  if (!hasEmbeddingsTable(db)) return null;
  const all = listModelStats(db);
  const active = getActiveEmbedModel(db);
  const main = all.find((m) => m.model === active) ?? all[0];
  if (!main) return { model: null, chunkCount: 0, fileCount: 0, otherModels: [] };
  return { ...main, otherModels: all.filter((m) => m !== main) };
}

// ── Active embedding model ────────────────────────────────────────────────────
// Vectors of different models cannot be compared, so one model is "active". It
// stays active while it is installed. Another model takes over, and the older
// vectors are dropped, only once it covers (nearly) all files.

/** index_meta key; absent on indexes built before the active model was stored. */
const ACTIVE_EMBED_MODEL_KEY = 'active_embed_model';

/**
 * Share of the files with text a model must have embedded before it is used.
 * Below 1 because a file whose embedding keeps failing must not block a switch.
 */
export const USABLE_EMBED_COVERAGE = 0.9;

export function getActiveEmbedModel(db: SqlJsDatabase): string | null {
  try {
    const value = db.exec('SELECT value FROM index_meta WHERE key = ?', [ACTIVE_EMBED_MODEL_KEY])[0]?.values[0]?.[0];
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null; // no index_meta table
  }
}

/**
 * Choose between the installed embedding models: the active one, else the one
 * with the most vectors (an unfinished switch, or an index from before the
 * active model was stored), else the first in `installed`.
 */
export function chooseEmbedModel(db: SqlJsDatabase, installed: string[]): string | null {
  const active = getActiveEmbedModel(db);
  if (active && installed.includes(active)) return active;
  const stored = hasEmbeddingsTable(db) ? listModelStats(db).find((m) => installed.includes(m.model)) : undefined;
  return stored?.model ?? installed[0] ?? null;
}

/** True when `model` has vectors for (nearly) all files with text, optionally within one repo. */
export function hasUsableCoverage(db: SqlJsDatabase, model: string, repoPath?: string): boolean {
  if (!hasEmbeddingsTable(db)) return false;
  const repoFilter = repoPath ? ' AND f.repo_path = ?' : '';
  const repoParams = repoPath ? [repoPath] : [];
  const count = (sql: string, params: string[]): number => (db.exec(sql, params)[0]?.values[0]?.[0] as number | undefined) ?? 0;
  const embedded = count(
    `SELECT COUNT(DISTINCT e.file_id) FROM file_embeddings e JOIN indexed_files f ON f.id = e.file_id
     WHERE e.model = ? AND f.has_content = 1${repoFilter}`,
    [model, ...repoParams],
  );
  if (embedded === 0) return false;
  const total = count(`SELECT COUNT(*) FROM indexed_files f WHERE f.has_content = 1${repoFilter}`, repoParams);
  return embedded >= total * USABLE_EMBED_COVERAGE;
}

/**
 * Make `model` the active model and drop the vectors of all others, but only
 * when it has usable coverage; otherwise nothing changes. Returns the number of
 * chunks removed.
 */
export function activateEmbedModel(db: SqlJsDatabase, model: string): number {
  if (!hasUsableCoverage(db, model)) return 0;
  db.run('INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
    ACTIVE_EMBED_MODEL_KEY,
    model,
  ]);
  const stale = listModelStats(db).filter((m) => m.model !== model);
  if (stale.length === 0) return 0;
  db.run('DELETE FROM file_embeddings WHERE model != ?', [model]);
  try {
    // Deleting only frees pages inside the file; VACUUM makes the file smaller.
    db.run('VACUUM');
  } catch (err) {
    logger.warn('[SemanticSearch] Could not compact the index:', err instanceof Error ? err.message : String(err));
  }
  return stale.reduce((sum, m) => sum + m.chunkCount, 0);
}

// ── Embedding pending files ───────────────────────────────────────────────────

export interface EmbedPendingOptions {
  model: string;
  /** Restrict to one repo (absolute local path). */
  repoPath?: string;
  batchSize?: number;
  onProgress?: (done: number, total: number) => void;
  shouldStop?: () => boolean;
}

interface PendingFileRow {
  id: number;
  repo_path: string;
  relative_path: string;
  content: string | null;
}

/**
 * Embed every indexed file that has stored content but no embeddings for
 * `model` yet. Texts are sent to the embedder in batches; progress is reported
 * per file via `onProgress` (wired to the local:index-progress channel by the
 * runner). Returns counts of files embedded and chunks stored.
 */
export async function embedPendingFiles(
  db: SqlJsDatabase,
  embed: EmbedFn,
  opts: EmbedPendingOptions,
): Promise<{ filesEmbedded: number; chunksStored: number; filesSkipped: number }> {
  if (!hasEmbeddingsTable(db)) return { filesEmbedded: 0, chunksStored: 0, filesSkipped: 0 };
  const batchSize = Math.max(1, opts.batchSize ?? 16);

  const stmt = db.prepare(
    `SELECT f.id, f.repo_path, f.relative_path,
            (SELECT content FROM indexed_files_fts WHERE docid = f.id) AS content
     FROM indexed_files f
     WHERE f.has_content = 1
       AND NOT EXISTS (SELECT 1 FROM file_embeddings e WHERE e.file_id = f.id AND e.model = ?)
       ${opts.repoPath ? 'AND f.repo_path = ?' : ''}
     ORDER BY f.repo_path, f.relative_path`,
  );
  try {
    stmt.bind(opts.repoPath ? [opts.model, opts.repoPath] : [opts.model]);
    const pending: PendingFileRow[] = [];
    while (stmt.step()) pending.push(stmt.getAsObject() as unknown as PendingFileRow);
    const total = pending.length;
    let done = 0;
    let filesEmbedded = 0;
    let chunksStored = 0;
    let filesSkipped = 0;

    // Flush queue: pending chunk texts + where to store them.
    let queue: Array<{ fileId: number; chunkIndex: number; text: string }> = [];
    const flush = async (): Promise<void> => {
      if (queue.length === 0) return;
      const batch = queue;
      queue = [];
      try {
        const vectors = await embed(batch.map((q) => q.text));
        for (let i = 0; i < batch.length; i++) {
          const v = vectors[i];
          if (!v || v.length === 0) continue;
          storeEmbedding(db, batch[i].fileId, opts.model, batch[i].chunkIndex, batch[i].text, v);
          chunksStored++;
        }
      } catch (err) {
        // A failed batch: skip these files (they stay pending for the next run).
        logger.warn('[SemanticSearch] Embed batch failed, skipping', batch.length, 'chunk(s):', err instanceof Error ? err.message : String(err));
        filesSkipped += new Set(batch.map((b) => b.fileId)).size;
      }
    };

    for (const row of pending) {
      if (opts.shouldStop?.()) break;
      const chunks = chunkText(row.content ?? '');
      if (chunks.length === 0) {
        done++;
        opts.onProgress?.(done, total);
        continue;
      }
      chunks.forEach((text, chunkIndex) => queue.push({ fileId: row.id, chunkIndex, text }));
      if (queue.length >= batchSize) await flush();
      filesEmbedded++;
      done++;
      opts.onProgress?.(done, total);
    }
    await flush();
    return { filesEmbedded, chunksStored, filesSkipped };
  } finally {
    stmt.free();
  }
}

// ── Semantic search ───────────────────────────────────────────────────────────

export interface SemanticHit {
  repoPath: string;
  repoName: string | null;
  relativePath: string;
  absolutePath: string;
  kind: FileKind;
  extension: string | null;
  size: number | null;
  /** Cosine similarity of the best chunk; null for full-text fallback hits. */
  score: number | null;
  snippet: string;
}

export interface SemanticSearchOptions {
  repoPath?: string;
  /** Model that embeds the query; only its vectors are searched. Defaults to the active model. */
  model?: string | null;
  limit?: number;
  /** Minimum cosine similarity to include (default 0 — ranking decides). */
  minScore?: number;
}

interface EmbeddingRow {
  file_id: number;
  model: string;
  chunk_index: number;
  text: string | null;
  vector: string;
  repo_path: string;
  relative_path: string;
  kind: FileKind;
  extension: string | null;
  size: number | null;
  repo_name: string | null;
}

/**
 * Rank stored embedding chunks against `queryVector` and return the top files.
 * A file's score is its best chunk's score; the snippet is that chunk. Pure
 * TypeScript (no DB writes, no network) — unit-testable with fake vectors.
 */
export function semanticSearchIndexedFiles(
  db: SqlJsDatabase,
  queryVector: number[],
  opts: SemanticSearchOptions = {},
): SemanticHit[] {
  if (!hasEmbeddingsTable(db) || queryVector.length === 0) return [];
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);
  const minScore = opts.minScore ?? 0;

  let model = opts.model ?? null;
  if (!model) {
    const stats = getEmbeddingStats(db);
    model = stats?.model ?? null;
  }
  if (!model) return [];

  const stmt = db.prepare(
    `SELECT e.file_id, e.model, e.chunk_index, e.text, e.vector,
            f.repo_path, f.relative_path, f.kind, f.extension, f.size,
            r.name AS repo_name
     FROM file_embeddings e
     JOIN indexed_files f ON f.id = e.file_id
     LEFT JOIN indexed_repos r ON r.local_path = f.repo_path
     WHERE e.model = ?${opts.repoPath ? ' AND f.repo_path = ?' : ''}`,
  );
  try {
    stmt.bind(opts.repoPath ? [model, opts.repoPath] : [model]);
    const rows: EmbeddingRow[] = [];
    while (stmt.step()) rows.push(stmt.getAsObject() as unknown as EmbeddingRow);

    interface Parsed { row: EmbeddingRow; vector: number[] }
    const parsed: Parsed[] = [];
    for (const row of rows) {
      try {
        const vector = JSON.parse(row.vector) as number[];
        if (Array.isArray(vector) && vector.length > 0) parsed.push({ row, vector });
      } catch {
        // skip corrupt vector
      }
    }

    const ranked = rankBySimilarity(
      queryVector,
      parsed,
      (p) => p.vector,
      parsed.length,
    ).filter((r) => r.score >= minScore);

    // Aggregate per file: best chunk wins.
    const bestByFile = new Map<number, { row: EmbeddingRow; score: number }>();
    for (const r of ranked) {
      const prev = bestByFile.get(r.item.row.file_id);
      if (!prev || r.score > prev.score) bestByFile.set(r.item.row.file_id, { row: r.item.row, score: r.score });
    }
    const hits: SemanticHit[] = [...bestByFile.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ row, score }) => ({
        repoPath: row.repo_path,
        repoName: row.repo_name,
        relativePath: row.relative_path,
        absolutePath: path.join(row.repo_path, row.relative_path),
        kind: row.kind,
        extension: row.extension,
        size: row.size,
        score,
        snippet: (row.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 240),
      }));
    return hits;
  } finally {
    stmt.free();
  }
}

export interface SemanticSearchResult {
  query: string;
  indexAvailable: boolean;
  embeddingsAvailable: boolean;
  /** 'semantic' when vectors ranked the results, 'full-text' on the FTS fallback. */
  mode: 'semantic' | 'full-text';
  model: string | null;
  hits: SemanticHit[];
}

/**
 * Semantic search with full-text fallback: when the model has no usable
 * coverage of the searched files (still being embedded, e.g. after a model
 * switch), or no embedder is available (Ollama down), the query falls back to
 * the FTS index and `mode` says so.
 */
export async function semanticSearchLocalFiles(
  db: SqlJsDatabase | null,
  query: string,
  opts: SemanticSearchOptions & { embed?: EmbedFn } = {},
): Promise<SemanticSearchResult> {
  if (!db) {
    return { query, indexAvailable: false, embeddingsAvailable: false, mode: 'full-text', model: null, hits: [] };
  }
  const model = opts.model ?? getEmbeddingStats(db)?.model ?? null;
  const embeddingsAvailable = !!model && hasUsableCoverage(db, model, opts.repoPath);

  if (opts.embed && model && embeddingsAvailable) {
    try {
      const vectors = await opts.embed([query]);
      const queryVector = vectors[0];
      if (queryVector && queryVector.length > 0) {
        const hits = semanticSearchIndexedFiles(db, queryVector, { ...opts, model });
        return { query, indexAvailable: true, embeddingsAvailable: true, mode: 'semantic', model, hits };
      }
    } catch (err) {
      logger.warn('[SemanticSearch] Query embedding failed, falling back to full-text:', err instanceof Error ? err.message : String(err));
    }
  }

  // Fallback: full-text search over the same index.
  const { searchIndexedFiles } = await import('./local-file-index');
  const ftsHits = searchIndexedFiles(db, query, { repoPath: opts.repoPath, limit: opts.limit });
  return {
    query,
    indexAvailable: true,
    embeddingsAvailable,
    mode: 'full-text',
    model,
    hits: ftsHits.map((h) => ({
      repoPath: h.repoPath,
      repoName: h.repoName,
      relativePath: h.relativePath,
      absolutePath: h.absolutePath,
      kind: h.kind,
      extension: h.extension,
      size: h.size,
      score: null,
      snippet: h.snippet.replace(/\s+/g, ' ').trim().slice(0, 240),
    })),
  };
}
