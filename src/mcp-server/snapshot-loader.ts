// ── Shared snapshot loading for the MCP server's read-only databases ──────────
// Used by db.ts (jarvis.db) and index-db.ts (jarvis-index.db). Parses a file
// once per mtime/size, remembers a file that cannot be parsed the same way, and
// turns failures into errors that tell the MCP client what to do.
//
// There is deliberately no fallback to the previous snapshot or to the app's
// .bak files: stale data presented as live is worse than an error, and
// recovering the file is the desktop app's job.

import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import fs from 'fs';
import v8 from 'node:v8';
import vm from 'node:vm';
import { DbKeyError, decryptDbFileBytes, isEncryptedDbFile } from '../storage/db-file.js';
import { decryptBytes } from '../storage/encryption.js';
import { readPlainKeys, unlockKeystoreKeys } from './db-key.js';

type SqlJs = Awaited<ReturnType<typeof initSqlJs>>;

let SQL: SqlJs | null = null;

async function getSql(): Promise<SqlJs> {
  if (!SQL) SQL = await initSqlJs();
  return SQL;
}

/** The key that last decrypted a file; both databases share it. */
let knownKey: Buffer | null = null;
/** A running keystore unlock, shared so two tools at once start one helper. */
let unlocking: Promise<Buffer[]> | null = null;

function decryptWith(fileBytes: Buffer, keys: Buffer[]): Buffer {
  return decryptDbFileBytes(fileBytes, (payload) => {
    let failure: unknown = new Error('no key found');
    for (const key of keys) {
      try {
        const plain = decryptBytes(payload, key);
        knownKey = key;
        return plain;
      } catch (err) {
        failure = err;
      }
    }
    throw failure;
  });
}

/**
 * Read a database file, decrypting it in memory when it is encrypted; legacy
 * plaintext files load as-is. Never writes to the file or to any key file. The
 * keystore helper process only runs when no key readable here fits.
 */
async function readBytes(filePath: string): Promise<Buffer> {
  const bytes = fs.readFileSync(filePath);
  if (!isEncryptedDbFile(bytes)) return bytes;
  try {
    return decryptWith(bytes, [...(knownKey ? [knownKey] : []), ...readPlainKeys()]);
  } catch (err) {
    if (!(err instanceof DbKeyError)) throw err;
    knownKey = null;
    let keys: Buffer[];
    try {
      unlocking ??= unlockKeystoreKeys().finally(() => { unlocking = null; });
      keys = await unlocking;
    } catch (unlockErr) {
      throw new Error(`${err.message} (${(unlockErr as Error).message})`, { cause: unlockErr });
    }
    return decryptWith(bytes, keys);
  }
}

/**
 * Close a snapshot that no tool asked for in this long. Every AI client session
 * runs its own server, and a parsed database is hundreds of megabytes, so an idle
 * server must not hold on to it. The next call loads it again (about a second).
 * Longer than any tool call (Ollama embedding requests time out after 5 minutes),
 * because handlers keep using the handle after load().
 */
export const SNAPSHOT_IDLE_MS = 10 * 60 * 1000;

/**
 * Collect garbage now. An idle process allocates nothing, so V8 would otherwise
 * keep the closed database's buffers around indefinitely.
 */
function collectGarbage(): void {
  try {
    v8.setFlagsFromString('--expose-gc');
    (vm.runInNewContext('gc') as () => void)();
  } catch {
    // Not available in this runtime: the memory is freed at the next regular GC.
  }
}

export interface SnapshotLoader {
  /** Return the snapshot of the (existing) file; callers must NOT close it. */
  load(): Promise<SqlJsDatabase>;
  /** Forget the cached result, so the next load() re-reads the file. */
  reset(): void;
}

/**
 * @param filePath      database file to load
 * @param label         how errors name the file, e.g. "Jarvis database"
 * @param corruptAdvice what the user should do when the file cannot be parsed
 */
export function createSnapshotLoader(filePath: string, label: string, corruptAdvice: string): SnapshotLoader {
  let cached: { mtimeMs: number; size: number; db?: SqlJsDatabase; error?: string } | null = null;

  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  function reset(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    cached?.db?.close();
    cached = null;
  }

  // Concurrent tool calls share one load: a second one would close the
  // snapshot the first just handed out.
  let loading: Promise<SqlJsDatabase> | null = null;
  function load(): Promise<SqlJsDatabase> {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    loading ??= loadOnce().finally(() => {
      loading = null;
      if (cached?.db) releaseWhenIdle();
    });
    return loading;
  }

  function releaseWhenIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      reset();
      collectGarbage();
    }, SNAPSHOT_IDLE_MS);
    idleTimer.unref?.();
  }

  async function loadOnce(): Promise<SqlJsDatabase> {
    const sql = await getSql();
    const { mtimeMs, size } = fs.statSync(filePath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      if (cached.db) return cached.db;
      throw new Error(cached.error);
    }

    let bytes: Buffer;
    try {
      bytes = await readBytes(filePath);
    } catch (err) {
      // Not remembered: the encryption key (or access to a locked file) can come
      // back without the file changing.
      reset();
      throw new Error(
        `The ${label} at ${filePath} could not be read or decrypted: ${(err as Error).message}`,
        { cause: err },
      );
    }

    try {
      const db = parse(sql, bytes);
      reset();
      cached = { mtimeMs, size, db };
      return db;
    } catch (err) {
      reset();
      const error =
        `The ${label} at ${filePath} is damaged and could not be opened as a SQLite database ` +
        `(${(err as Error).message}). ${corruptAdvice}`;
      cached = { mtimeMs, size, error };
      throw new Error(error, { cause: err });
    }
  }

  return { load, reset };
}

function parse(sql: SqlJs, bytes: Buffer): SqlJsDatabase {
  // sql.js opens zero bytes as a valid, empty database.
  if (bytes.length === 0) throw new Error('the file is empty');
  const db = new sql.Database(bytes);
  try {
    // sql.js only notices a corrupt file on the first statement.
    db.exec('SELECT count(*) FROM sqlite_master');
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
