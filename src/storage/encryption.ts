import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { logger } from '../services/logger';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;

// The key is loaded once per key file, so a running instance keeps working
// even if another process rewrites the file underneath it.
let currentKeyCache: { file: string; key: Buffer } | null = null;
// scrypt is slow on purpose (~80 ms, blocking), and every token read or write
// needs the key: derive it once per JARVIS_ENCRYPTION_KEY value.
let envKeyCache: { secret: string; key: Buffer } | null = null;
let retiredKeysCache: { dir: string; keys: Buffer[] } | null = null;

/**
 * Archived key files per key type that are kept unconditionally. Archives past
 * this count are only deleted when provably unusable (see {@link pruneArchives}).
 */
export const MAX_ARCHIVED_KEYS = 10;

/** Input is encrypted in pieces of this size, straight into the result buffer. */
const ENCRYPT_CHUNK_BYTES = 1024 * 1024;

/**
 * Encrypts raw bytes with AES-256-GCM.
 * Returns `prefix` + IV + ciphertext + auth tag (no encoding).
 *
 * Whole databases of 200 MB go through here on every save, so the result is the
 * only full-size buffer allocated: no intermediate ciphertext, no concat.
 */
export function encryptBytes(data: Buffer, key: Buffer, prefix: Buffer = Buffer.alloc(0)): Buffer {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  // GCM is a stream mode: the ciphertext is exactly as long as the input.
  const out = Buffer.allocUnsafe(prefix.length + IV_LENGTH + data.length + TAG_LENGTH);
  let offset = prefix.copy(out, 0);
  offset += iv.copy(out, offset);
  for (let start = 0; start < data.length; start += ENCRYPT_CHUNK_BYTES) {
    offset += cipher.update(data.subarray(start, start + ENCRYPT_CHUNK_BYTES)).copy(out, offset);
  }
  offset += cipher.final().copy(out, offset);
  cipher.getAuthTag().copy(out, offset);
  return out;
}

/**
 * Decrypts raw bytes produced by {@link encryptBytes} (IV + ciphertext + auth tag).
 * Throws when the key is wrong or the data was tampered with.
 */
export function decryptBytes(data: Buffer, key: Buffer): Buffer {
  const iv = data.subarray(0, IV_LENGTH);
  const tag = data.subarray(data.length - TAG_LENGTH);
  const ciphertext = data.subarray(IV_LENGTH, data.length - TAG_LENGTH);

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const plain = decipher.update(ciphertext);
  // Checks the tag (throws on a mismatch). GCM never has bytes left here, so
  // there is nothing to append and no second full-size copy to make.
  decipher.final();
  return plain;
}

/**
 * Encrypts a plaintext string using AES-256-GCM.
 * Returns a base64-encoded string containing IV + ciphertext + auth tag.
 */
export function encrypt(plaintext: string, key: Buffer): string {
  return encryptBytes(Buffer.from(plaintext, 'utf8'), key).toString('base64');
}

/**
 * Decrypts a base64-encoded AES-256-GCM encrypted string.
 */
export function decrypt(encryptedBase64: string, key: Buffer): string {
  return decryptBytes(Buffer.from(encryptedBase64, 'base64'), key).toString('utf8');
}

/**
 * Derives a 256-bit encryption key from a passphrase or generates a random one.
 */
export function deriveKey(secret: string): Buffer {
  return crypto.scryptSync(secret, 'jarvis-salt', 32);
}

/**
 * Generates a random 256-bit key.
 */
export function generateKey(): Buffer {
  return crypto.randomBytes(32);
}

/**
 * Resolves the Jarvis config directory, mirroring the same fallback chain
 * as getDefaultDbPath() in storage/database.ts.
 */
export function getConfigDirPath(): string {
  if (process.env.JARVIS_CONFIG_DIR) {
    return process.env.JARVIS_CONFIG_DIR;
  }
  const roamingDir =
    process.env.APPDATA ??
    (process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming')
      : '.');
  return path.join(roamingDir, 'Jarvis');
}

/**
 * Returns the path to the persisted key file in the Jarvis config directory.
 */
function getKeyFilePath(): string {
  return path.join(getConfigDirPath(), 'keystore.bin');
}

/**
 * Moves an unreadable key file aside as `<name>.<timestamp>-<random>.bak` instead of
 * overwriting it, so the secrets it protects can still be recovered once
 * whatever broke it (e.g. another instance with a different OS key) is gone.
 * Afterwards {@link pruneArchives} caps growth: the newest {@link MAX_ARCHIVED_KEYS}
 * per key type are always kept; older ones are removed only if provably unusable.
 */
function archiveKeyFile(keyFile: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Random suffix: two archives in the same millisecond must not collide, and
  // on POSIX renameSync would silently replace the earlier archive.
  const target = `${keyFile}.${stamp}-${crypto.randomBytes(4).toString('hex')}.bak`;
  try {
    fs.renameSync(keyFile, target);
    logger.warn(`[Encryption] Moved unreadable ${path.basename(keyFile)} to ${path.basename(target)}`);
  } catch (err) {
    logger.error(`[Encryption] Failed to archive ${path.basename(keyFile)}:`, err);
  }
  retiredKeysCache = null;
  pruneArchives(keyFile, target);
}

/** True when the archive still holds a usable 32-byte key, or when that cannot be ruled out. */
function archiveMayBeUsable(file: string, isFallback: boolean): boolean {
  try {
    const data = fs.readFileSync(file);
    if (isFallback) return data.length === 32;
    const safeStorage = loadSafeStorage();
    // Without safeStorage we cannot tell whether the OS could unlock it, so keep it.
    if (!safeStorage) return true;
    return Buffer.from(safeStorage.decryptString(data), 'hex').length === 32;
  } catch (err) {
    // A read error is not proof of a dead key; only a failed decrypt is.
    if ((err as NodeJS.ErrnoException)?.code) return true;
    return false;
  }
}

/**
 * Bounds archive growth for one key type (`keystore.bin` or `keystore.fallback.bin`).
 * The newest {@link MAX_ARCHIVED_KEYS} archives are always kept. Older ones are
 * deleted only when proven unusable (wrong length, or safeStorage cannot decrypt
 * them), because a usable archive may be the only way to recover stored tokens.
 * Only `<keyFile>.*.bak` files are ever considered, never the live key file, and
 * the archive just created (`justArchived`) is never touched. Failures are logged
 * and never thrown.
 */
function pruneArchives(keyFile: string, justArchived: string): void {
  try {
    const dir = path.dirname(keyFile);
    const base = path.basename(keyFile);
    const isFallback = base === 'keystore.fallback.bin';
    const prefix = `${base}.`;
    const names = fs.readdirSync(dir)
      .filter((n) => n.startsWith(prefix) && n.endsWith('.bak') && n.length > prefix.length + 4)
      .sort()
      .reverse();
    let pruned = 0;
    for (const name of names.slice(MAX_ARCHIVED_KEYS)) {
      const full = path.join(dir, name);
      if (full === justArchived || archiveMayBeUsable(full, isFallback)) continue;
      try {
        fs.unlinkSync(full);
        pruned++;
        logger.warn(`[Encryption] Removed unusable archived keystore ${name}`);
      } catch (err) {
        logger.error(`[Encryption] Failed to remove archived keystore ${name}:`, err);
      }
    }
    if (pruned > 0) retiredKeysCache = null;
    const remaining = names.length - pruned;
    if (remaining > MAX_ARCHIVED_KEYS) {
      logger.warn(`[Encryption] ${remaining} archived ${base} files present (cap ${MAX_ARCHIVED_KEYS}); the extra ones may still decrypt secrets and were kept`);
    }
  } catch (err) {
    logger.error('[Encryption] Failed to prune archived keystores:', err);
  }
}

/**
 * Loads or creates the encryption key using Electron's safeStorage API.
 * safeStorage encrypts the key material with OS-level credential protection
 * (DPAPI on Windows, Keychain on macOS, libsecret on Linux).
 *
 * On first call (no keystore.bin): generates a random 32-byte key, encrypts it
 * with safeStorage, and persists the encrypted blob to keystore.bin.
 *
 * On subsequent calls: reads keystore.bin, decrypts with safeStorage, and
 * returns the key. If the file is unreadable or corrupted, it is archived (see
 * {@link archiveKeyFile}) and a new key is generated.
 */
function getOrCreateKeyWithSafeStorage(
  safeStorage: Electron.SafeStorage,
): Buffer {
  const keyFile = getKeyFilePath();

  if (fs.existsSync(keyFile)) {
    try {
      const encrypted = fs.readFileSync(keyFile);
      const hexKey = safeStorage.decryptString(encrypted);
      const key = Buffer.from(hexKey, 'hex');
      if (key.length === 32) return key;
      logger.warn('[Encryption] keystore.bin has unexpected length — regenerating key');
    } catch {
      logger.warn('[Encryption] Failed to decrypt keystore.bin — regenerating key');
    }
    archiveKeyFile(keyFile);
  }

  // Generate and persist a new key
  const key = crypto.randomBytes(32);
  try {
    const encrypted = safeStorage.encryptString(key.toString('hex'));
    const dir = path.dirname(keyFile);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(keyFile, encrypted, { mode: 0o600 });
    logger.debug('[Encryption] New key generated and persisted to keystore.bin');
  } catch (err) {
    logger.error('[Encryption] Failed to persist keystore.bin:', err);
    // Return the in-memory key anyway — it will be regenerated next session
  }
  return key;
}

/** Returns the path to the fallback key file (persisted random key). */
function getFallbackKeyFilePath(): string {
  return path.join(getConfigDirPath(), 'keystore.fallback.bin');
}

/**
 * Generates or loads a persistent random key stored in keystore.fallback.bin.
 * This is strictly more secure than the previous COMPUTERNAME-derived key
 * because the key material is a CSPRNG-generated 32-byte value that requires
 * file-system access to read (file permissions 0o600).
 *
 * If the file doesn't exist, a new key is generated and persisted.
 * If the file is unreadable/corrupted, it is archived and a new key is
 * generated; secrets under the old key stay recoverable via {@link decryptSecret}.
 */
function getOrCreateFallbackKey(): Buffer {
  const keyFile = getFallbackKeyFilePath();

  if (fs.existsSync(keyFile)) {
    try {
      const data = fs.readFileSync(keyFile);
      if (data.length === 32) return data;
      logger.warn('[Encryption] keystore.fallback.bin has unexpected length — regenerating');
    } catch {
      logger.warn('[Encryption] Failed to read keystore.fallback.bin — regenerating');
    }
    archiveKeyFile(keyFile);
  }

  const key = crypto.randomBytes(32);
  try {
    const dir = path.dirname(keyFile);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
    logger.debug('[Encryption] New fallback key generated and persisted to keystore.fallback.bin');
  } catch (err) {
    logger.error('[Encryption] Failed to persist keystore.fallback.bin:', err);
  }
  return key;
}

/** Electron's safeStorage when it can encrypt here, otherwise null. */
function loadSafeStorage(): Electron.SafeStorage | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { safeStorage } = require('electron') as typeof import('electron');
    if (safeStorage.isEncryptionAvailable()) return safeStorage;
    logger.warn(
      '[Encryption] Electron safeStorage is available but isEncryptionAvailable() ' +
      'returned false. Falling back to file-based key store. ' +
      'Set JARVIS_ENCRYPTION_KEY to avoid this weaker fallback.',
    );
  } catch {
    // Not in an Electron context (e.g. unit tests running in plain Node.js)
  }
  return null;
}

/** Forget cached keys (tests switch JARVIS_CONFIG_DIR between cases). */
export function resetEncryptionKeyCache(): void {
  currentKeyCache = null;
  envKeyCache = null;
  retiredKeysCache = null;
}

/**
 * Gets the encryption key used to protect sensitive data at rest.
 *
 * Priority:
 * 1. JARVIS_ENCRYPTION_KEY env var — used in tests and CI to provide a
 *    deterministic key without touching the OS credential store.
 * 2. Electron safeStorage — generates/loads a random key protected by the OS
 *    credential store (DPAPI on Windows, Keychain on macOS). Uses keystore.bin.
 * 3. File-based fallback — a CSPRNG 32-byte key persisted to keystore.fallback.bin
 *    with 0o600 permissions. Used outside Electron (e.g. dev, CI).
 */
export function getEncryptionKey(): Buffer {
  const envKey = process.env.JARVIS_ENCRYPTION_KEY;
  if (envKey) {
    if (envKeyCache?.secret !== envKey) envKeyCache = { secret: envKey, key: deriveKey(envKey) };
    return envKeyCache.key;
  }

  const safeStorage = loadSafeStorage();
  const file = safeStorage ? getKeyFilePath() : getFallbackKeyFilePath();
  if (currentKeyCache?.file === file) return currentKeyCache.key;
  const key = safeStorage ? getOrCreateKeyWithSafeStorage(safeStorage) : getOrCreateFallbackKey();
  currentKeyCache = { file, key };
  return key;
}

/**
 * Keys from archived key files (see {@link archiveKeyFile}) that can still be
 * unlocked here, newest first.
 */
function getRetiredKeys(): Buffer[] {
  if (process.env.JARVIS_ENCRYPTION_KEY) return [];
  const dir = getConfigDirPath();
  if (retiredKeysCache?.dir === dir) return retiredKeysCache.keys;

  const keys: Buffer[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^keystore(\.fallback)?\.bin\..+\.bak$/.test(n)).sort().reverse();
  } catch {
    // No config dir yet — nothing archived
  }
  const safeStorage = names.some((n) => n.startsWith('keystore.bin.')) ? loadSafeStorage() : null;
  for (const name of names) {
    try {
      const data = fs.readFileSync(path.join(dir, name));
      const key = name.startsWith('keystore.fallback.bin.')
        ? data
        : safeStorage
          ? Buffer.from(safeStorage.decryptString(data), 'hex')
          : null;
      if (key?.length === 32) keys.push(key);
    } catch {
      // Protected by an OS key this process can't use — skip it
    }
  }
  retiredKeysCache = { dir, keys };
  return keys;
}

/**
 * Decrypts raw bytes (IV + ciphertext + auth tag) with the current key, falling
 * back to archived keys — the bytes twin of {@link decryptSecret}, used for
 * whole-file encryption where base64 would waste a third of the size.
 * `stale` is true when an archived key was needed: the caller should re-encrypt
 * with `encryptBytes(value, getEncryptionKey())` so the data moves to the current key.
 * Throws when no available key can decrypt it.
 */
export function decryptSecretBytes(data: Buffer): { value: Buffer; stale: boolean } {
  try {
    return { value: decryptBytes(data, getEncryptionKey()), stale: false };
  } catch (err) {
    for (const key of getRetiredKeys()) {
      try {
        return { value: decryptBytes(data, key), stale: true };
      } catch {
        // Try the next archived key
      }
    }
    throw err;
  }
}

/**
 * Decrypts a secret with the current key, falling back to archived keys.
 * `stale` is true when an archived key was needed: the caller should store
 * `encrypt(value, getEncryptionKey())` so the secret moves to the current key.
 * Throws when no available key can decrypt it.
 */
export function decryptSecret(encryptedBase64: string): { value: string; stale: boolean } {
  const { value, stale } = decryptSecretBytes(Buffer.from(encryptedBase64, 'base64'));
  return { value: value.toString('utf8'), stale };
}
