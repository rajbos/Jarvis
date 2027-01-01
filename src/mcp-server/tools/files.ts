// ── Local file index tools for the Jarvis MCP server ──────────────────────────
// Thin wrappers over the shared index service so the server can search inside
// local repo files. Read-only; the Electron app owns index building.
import type { Database as SqlJsDatabase } from 'sql.js';
import {
  getIndexStatus,
  searchIndexedFiles,
  type FileKind,
  type FileSearchHit,
  type IndexStatus,
} from '../../services/local-file-index.js';
import {
  semanticSearchLocalFiles,
  type EmbedFn,
  type SemanticSearchResult,
} from '../../services/semantic-search.js';

export type { FileKind, FileSearchHit, IndexStatus, SemanticSearchResult };

export interface FileSearchResult {
  query: string;
  indexAvailable: boolean;
  lastIndexedAt: string | null;
  hits: FileSearchHit[];
}

/** Search file paths and contents across all indexed local repos. */
export function searchLocalFiles(
  indexDb: SqlJsDatabase | null,
  query: string,
  opts: { repoPath?: string; kind?: FileKind; limit?: number } = {},
): FileSearchResult {
  if (!indexDb) return { query, indexAvailable: false, lastIndexedAt: null, hits: [] };
  const status = getIndexStatus(indexDb);
  return {
    query,
    indexAvailable: true,
    lastIndexedAt: status.lastRunAt,
    hits: searchIndexedFiles(indexDb, query, opts),
  };
}

/**
 * Semantic (embedding-based) search over the indexed local files, answered by
 * the local Ollama instance. The server itself stays read-only and holds no
 * credentials — embedding runs against 127.0.0.1:11434, exactly like the app.
 * Falls back to full-text when Ollama has no embedding model or too few files are embedded.
 */
export async function semanticSearchFiles(
  indexDb: SqlJsDatabase | null,
  query: string,
  opts: { repoPath?: string; limit?: number; model?: string | null; embed?: EmbedFn } = {},
): Promise<SemanticSearchResult & { lastIndexedAt: string | null }> {
  const result = await semanticSearchLocalFiles(indexDb, query, opts);
  const status = indexDb ? getIndexStatus(indexDb) : null;
  return { ...result, lastIndexedAt: status?.lastRunAt ?? null };
}

/** Summary of what the index currently covers. */
export function describeIndex(indexDb: SqlJsDatabase | null): IndexStatus | null {
  return indexDb ? getIndexStatus(indexDb) : null;
}
