// Inspect the live Jarvis database without starting the app. Read-only: the
// database file is never modified. Handles both on-disk formats:
//  - whole-file AES-256-GCM encrypted ('JARVISDB' magic + version byte, see
//    src/storage/db-file.ts) — decrypted in memory. The app's own key
//    (keystore.bin) is unlocked by the built MCP server's Electron helper, so
//    run `npm run build` first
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
/** The built key reader of the MCP server: reads key files, never writes them. */
const DB_KEY_MODULE = path.resolve(__dirname, '../../../dist/mcp-server/db-key.js');

/**
 * Keys that may decrypt the file, in the same order getEncryptionKey() /
 * getRetiredKeys() try them in a plain Node.js process (no Electron
 * safeStorage here): JARVIS_ENCRYPTION_KEY, then keystore.fallback.bin, then
 * archived keystore.fallback.bin.*.bak files (newest first). keystore.bin
 * needs Electron, see unlockAppKeys().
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

/** Keys from keystore.bin, which only Electron can unlock. Throws when that is not possible. */
async function unlockAppKeys() {
  if (!fs.existsSync(DB_KEY_MODULE)) {
    throw new Error('run `npm run build` first, so the key in keystore.bin can be unlocked');
  }
  return require(DB_KEY_MODULE).unlockKeystoreKeys();
}

function tryKeys(body, keys) {
  const iv = body.subarray(0, IV_LENGTH);
  const tag = body.subarray(body.length - TAG_LENGTH);
  const ciphertext = body.subarray(IV_LENGTH, body.length - TAG_LENGTH);
  for (const key of keys) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      // Wrong key (or damaged file): try the next one
    }
  }
  return null;
}

async function decryptDbFile(buf, file, unlock) {
  const version = buf[MAGIC.length];
  if (version !== SUPPORTED_VERSION) {
    throw new Error(`unsupported database file format version ${version} (this script understands version ${SUPPORTED_VERSION}); the file was left intact`);
  }
  const body = buf.subarray(HEADER_LENGTH); // IV (16) + ciphertext + auth tag (16)
  const plain = tryKeys(body, candidateKeys());
  if (plain) return plain;
  let reason = 'no available key works';
  try {
    const unlocked = tryKeys(body, await unlock());
    if (unlocked) return unlocked;
  } catch (err) {
    reason = err.message;
  }
  throw new Error(`cannot decrypt ${file}: ${reason}. The file was left intact.`);
}

async function readDatabaseBytes(file, unlock = unlockAppKeys) {
  const buf = fs.readFileSync(file);
  if (buf.length >= HEADER_LENGTH && buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    return { bytes: await decryptDbFile(buf, file, unlock), encrypted: true };
  }
  return { bytes: buf, encrypted: false }; // legacy plaintext sqlite file
}

async function main() {
  const SQL = await initSqlJs();
  const { bytes, encrypted } = await readDatabaseBytes(dbPath);
  console.log('file:', dbPath);
  console.log('encrypted:', encrypted ? `yes (format v${SUPPORTED_VERSION})` : 'no (legacy plaintext)');
  const db = new SQL.Database(bytes);
  const ver = db.exec('PRAGMA user_version')[0].values[0][0];
  const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
  const tableNames = tables.length > 0 ? tables[0].values.map((r) => r[0]) : [];
  console.log('user_version:', ver);
  console.log('tables:', tableNames.join(', '));
  db.close();
}

module.exports = { readDatabaseBytes };

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
