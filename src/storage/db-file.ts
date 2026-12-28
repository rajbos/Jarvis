// ── Encrypted database file format ────────────────────────────────────────────
// The sql.js database is persisted as a single file (jarvis.db,
// jarvis-index.db, jarvis-readmes.db).
// Whole-file encryption: on save the exported bytes are encrypted with
// AES-256-GCM under getEncryptionKey() and prefixed with a self-describing
// header so readers can tell encrypted files from legacy plaintext ones:
//
//   'JARVISDB' (8 bytes) | format version (1 byte) | IV (16) | ciphertext | tag (16)
//
// A legacy plaintext file starts with 'SQLite format 3\0' and never collides
// with the magic, so open paths can sniff the header and load old files as-is;
// the next save migrates them to the encrypted format.

import fs from 'fs';
import path from 'path';
import { encryptBytes, decryptBytes, decryptSecretBytes, getEncryptionKey } from './encryption';

/** Magic prefix marking an encrypted Jarvis database file. */
export const DB_FILE_MAGIC = Buffer.from('JARVISDB', 'ascii');
/** Current on-disk format version; bump when the layout below changes. */
export const DB_FILE_FORMAT_VERSION = 1;

const HEADER_LENGTH = DB_FILE_MAGIC.length + 1;
/** IV (16) + auth tag (16): anything shorter was truncated, whatever the key. */
const MIN_PAYLOAD_LENGTH = 32;

/** The README store sits next to the main database so the app and the MCP server both find it. */
export function getReadmeDbPath(mainDbPath: string): string {
  return path.join(path.dirname(mainDbPath), 'jarvis-readmes.db');
}

/** The file was written in a format version this build does not understand. */
export class DbFormatVersionError extends Error {}
/** No available key decrypts the file: the key is wrong, or the file is damaged. */
export class DbKeyError extends Error {}

/** True when `buf` starts with the encrypted-database magic header. */
export function isEncryptedDbFile(buf: Buffer): boolean {
  return buf.length >= HEADER_LENGTH && buf.subarray(0, DB_FILE_MAGIC.length).equals(DB_FILE_MAGIC);
}

/**
 * Encrypts exported database bytes for writing to disk.
 * Synchronous: the save path is a debounced synchronous write.
 */
export function encryptDbFileBytes(plaintext: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_LENGTH);
  DB_FILE_MAGIC.copy(header, 0);
  header[DB_FILE_MAGIC.length] = DB_FILE_FORMAT_VERSION;
  return encryptBytes(plaintext, getEncryptionKey(), header);
}

/** View exported sql.js bytes as a Buffer without copying them. */
export function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Decrypts a file produced by {@link encryptDbFileBytes}.
 * Uses the current key plus the archived-retired-key fallback. Throws a clear
 * error when no available key can decrypt — callers must leave the file intact.
 * `decryptPayload` lets the MCP server supply keys it read without touching the key files.
 */
export function decryptDbFileBytes(
  fileBytes: Buffer,
  decryptPayload: (payload: Buffer) => Buffer = (payload) => decryptSecretBytes(payload).value,
): Buffer {
  const version = fileBytes[DB_FILE_MAGIC.length];
  if (version !== DB_FILE_FORMAT_VERSION) {
    throw new DbFormatVersionError(
      `Unsupported Jarvis database file format version ${version} (this build understands ${DB_FILE_FORMAT_VERSION}). ` +
        'The file was left intact on disk.',
    );
  }
  if (fileBytes.length < HEADER_LENGTH + MIN_PAYLOAD_LENGTH) {
    throw new Error('The Jarvis database file is truncated. The file was left intact on disk.');
  }
  try {
    return decryptPayload(fileBytes.subarray(HEADER_LENGTH));
  } catch (err) {
    throw new DbKeyError(
      `Cannot decrypt the Jarvis database file: the encryption key is unavailable or wrong (${(err as Error).message}). ` +
        'The file was left intact on disk. Restore access to the key (JARVIS_ENCRYPTION_KEY, or keystore.bin / ' +
        'keystore.fallback.bin in the Jarvis config directory) and try again.',
      { cause: err },
    );
  }
}

/** True when `fileBytes` is an encrypted database that the current (not an archived) key unlocks. */
export function isDecryptableWithCurrentKey(fileBytes: Buffer): boolean {
  if (!isEncryptedDbFile(fileBytes) || fileBytes.length < HEADER_LENGTH + MIN_PAYLOAD_LENGTH) return false;
  try {
    decryptBytes(fileBytes.subarray(HEADER_LENGTH), getEncryptionKey());
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads a database file from disk, decrypting it in memory when it carries the
 * magic header. Legacy plaintext files (no magic) are returned as-is.
 * Throws the decryptDbFileBytes error when an encrypted file cannot be unlocked.
 */
export function readDbFileBytes(filePath: string): Buffer {
  const buf = fs.readFileSync(filePath);
  return isEncryptedDbFile(buf) ? decryptDbFileBytes(buf) : buf;
}
