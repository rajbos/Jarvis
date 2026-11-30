// ── Encrypted database file format ────────────────────────────────────────────
// The sql.js database is persisted as a single file (jarvis.db, jarvis-index.db).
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
import { encryptBytes, decryptSecretBytes, getEncryptionKey } from './encryption';

/** Magic prefix marking an encrypted Jarvis database file. */
export const DB_FILE_MAGIC = Buffer.from('JARVISDB', 'ascii');
/** Current on-disk format version; bump when the layout below changes. */
export const DB_FILE_FORMAT_VERSION = 1;

const HEADER_LENGTH = DB_FILE_MAGIC.length + 1;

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
  return Buffer.concat([header, encryptBytes(plaintext, getEncryptionKey())]);
}

/**
 * Decrypts a file produced by {@link encryptDbFileBytes}.
 * Uses the current key plus the archived-retired-key fallback. Throws a clear
 * error when no available key can decrypt — callers must leave the file intact.
 */
export function decryptDbFileBytes(fileBytes: Buffer): Buffer {
  const version = fileBytes[DB_FILE_MAGIC.length];
  if (version !== DB_FILE_FORMAT_VERSION) {
    throw new Error(
      `Unsupported Jarvis database file format version ${version} (this build understands ${DB_FILE_FORMAT_VERSION}). ` +
        'The file was left intact on disk.',
    );
  }
  try {
    return decryptSecretBytes(fileBytes.subarray(HEADER_LENGTH)).value;
  } catch (err) {
    throw new Error(
      `Cannot decrypt the Jarvis database file: the encryption key is unavailable or wrong (${(err as Error).message}). ` +
        'The file was left intact on disk. Restore access to the key (JARVIS_ENCRYPTION_KEY, or keystore.bin / ' +
        'keystore.fallback.bin in the Jarvis config directory) and try again.',
      { cause: err },
    );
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
