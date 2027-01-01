// ── Local embedder ────────────────────────────────────────────────────────────
// The one place that decides which Ollama model embeds text for the file index,
// so indexing and every search entry point agree on it.

import type { Database as SqlJsDatabase } from 'sql.js';
import { logger } from './logger';
import { checkOllama, embedTexts, listEmbedModels } from './ollama';
import { chooseEmbedModel, type EmbedFn } from './semantic-search';

export interface Embedder {
  model: string;
  embed: EmbedFn;
}

/**
 * Resolve the embedder to use with this index, or null when Ollama is down or
 * has no embedding model — indexing then runs FTS-only and search falls back
 * to full-text.
 */
export async function resolveEmbedder(indexDb: SqlJsDatabase): Promise<Embedder | null> {
  try {
    const model = chooseEmbedModel(indexDb, listEmbedModels(await checkOllama()));
    if (!model) return null;
    return { model, embed: (texts) => embedTexts(model, texts) };
  } catch (err) {
    logger.warn('[Embedder] Ollama embed model unavailable:', err instanceof Error ? err.message : String(err));
    return null;
  }
}
