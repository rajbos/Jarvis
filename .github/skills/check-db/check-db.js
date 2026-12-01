// Inspect the live Jarvis database without starting the app. Read-only: the
// database file is never modified. Handles both on-disk formats:
//  - whole-file AES-256-GCM encrypted ('JARVISDB' magic + version byte, see
//    src/storage/db-file.ts) — decrypted in memory with the key resolved the
//    same way src/storage/encryption.ts does it outside Electron
//  - legacy plaintext sqlite files (no magic header) — loaded as-is

const initSqlJs = require(require('path').resolve(__dirname, '../../../node_modules/sql.js'));
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAGIC = Buffer.from('JARVISDB', 'ascii');
const HEADER_LENGTH = MAGIC.length + 1; // magic + 1 format-version byte
const SUPPORTED_VERSION = 1;
const IV_LENGTH = 16;
const TAG_LENGTH = 16;

const dbPath = process.env.JARVIS_DB || path.join(process.env.APPDATA, 'jarvis', 'jarvis.db');

/**
 * Keys that may decrypt the file, in the same order getEncryptionKey() /
 * getRetiredKeys() try them in a plain Node.js process (no Electron
 * safeStorage here): JARVIS_ENCRYPTION_KEY, then keystore.fallback.bin, then
 * archived keystore.fallback.bin.*.bak files (newest first). keystore.bin is
 * protected by the OS credential store (DPAPI) and can only be unlocked
 * inside the Electron app.
 */
function candidateKeys() {
  const keys = [];
  if (process.env.JARVIS_ENCRYPTION_KEY) {
    keys.push(crypto.scryptSync(process.env.JARVIS_ENCRYPTION_KEY, 'jarvis-salt', 32));
  }
  const configDir = path.dirname(dbPath);
  const readRawKey = (file) => {
    try {
      const data = fs.readFileSync(file);
      if (data.length === 32) keys.push(data);
    } catch {
      // unreadable or wrong length — not a usable key, skip
    }
  };
  readRawKey(path.join(configDir, 'keystore.fallback.bin'));
  let archives = [];
  try {
    archives = fs
      .readdirSync(configDir)
      .filter((n) => /^keystore\.fallback\.bin\..+\.bak$/.test(n))
      .sort()
      .reverse();
  } catch {
    // no config dir yet — nothing archived
  }
  for (const name of archives) readRawKey(path.join(configDir, name));
  return keys;
}

function decryptDbFile(buf) {
  const version = buf[MAGIC.length];
  if (version !== SUPPORTED_VERSION) {
    throw new Error(`unsupported database file format version ${version} (this script understands version ${SUPPORTED_VERSION}); the file was left intact`);
  }
  const body = buf.subarray(HEADER_LENGTH); // IV (16) + ciphertext + auth tag (16)
  const iv = body.subarray(0, IV_LENGTH);
  const tag = body.subarray(body.length - TAG_LENGTH);
  const ciphertext = body.subarray(IV_LENGTH, body.length - TAG_LENGTH);
  let lastErr = null;
  for (const key of candidateKeys()) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `cannot decrypt ${dbPath}: no available key works (${lastErr ? lastErr.message : 'no key found'}). ` +
      'The file was left intact. Set JARVIS_ENCRYPTION_KEY, or make sure keystore.fallback.bin ' +
      '(or a keystore.fallback.bin.*.bak archive) sits next to the database file. ' +
      'keystore.bin is OS-protected and only readable inside the Electron app.',
  );
}

function readDatabaseBytes(file) {
  const buf = fs.readFileSync(file);
  if (buf.length >= HEADER_LENGTH && buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    return { bytes: decryptDbFile(buf), encrypted: true };
  }
  return { bytes: buf, encrypted: false }; // legacy plaintext sqlite file
}

initSqlJs()
  .then((SQL) => {
    const { bytes, encrypted } = readDatabaseBytes(dbPath);
    console.log('file:', dbPath);
    console.log('encrypted:', encrypted ? `yes (format v${SUPPORTED_VERSION})` : 'no (legacy plaintext)');
    const db = new SQL.Database(bytes);
    const ver = db.exec('PRAGMA user_version')[0].values[0][0];
    const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
    const tableNames = tables.length > 0 ? tables[0].values.map((r) => r[0]) : [];
    console.log('user_version:', ver);
    console.log('tables:', tableNames.join(', '));
    db.close();
  })
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
