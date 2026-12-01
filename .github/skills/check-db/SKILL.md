---
name: check-db
description: Inspect the live Jarvis SQLite database (encrypted or legacy plaintext) to check the schema migration version and list all tables. Use this when verifying a migration ran correctly, checking what tables exist before writing a new migration, confirming the user_version matches the expected schema, or debugging "table not found" errors at runtime.
argument-hint: "[optional: describe what to verify]"
---

# Check Jarvis Database

Run `check-db.js` from the repo root to inspect `%APPDATA%\jarvis\jarvis.db` without starting the app. Set `JARVIS_DB` to inspect a different database file (the same override the MCP server uses).

## How to run

```shell
node check-db.js
```

## What it outputs

- `file` — the database path that was read
- `encrypted` — whether the file is whole-file encrypted (`yes (format v1)`) or a legacy plaintext sqlite file (`no (legacy plaintext)`)
- `user_version` — the current schema migration number (set by `PRAGMA user_version` in `src/storage/schema.ts`)
- `tables` — comma-separated list of all tables in `sqlite_master`

## Example output

```
file: C:\Users\me\AppData\Roaming\jarvis\jarvis.db
encrypted: yes (format v1)
user_version: 42
tables: agent_definitions, chat_messages, config, github_repos, ...
```

## Encrypted database files

The database file is whole-file AES-256-GCM encrypted at rest (see section 8 of `docs/ARCHITECTURE.md`), so the script sniffs the `'JARVISDB'` magic header and decrypts in memory. It is read-only: the file is never modified. The decryption key is resolved the way `getEncryptionKey()` in `src/storage/encryption.ts` does it outside Electron (this script runs in plain Node.js, no safeStorage):

1. `JARVIS_ENCRYPTION_KEY` environment variable (scrypt-derived, same as the app)
2. `keystore.fallback.bin` next to the database file
3. archived `keystore.fallback.bin.*.bak` files next to the database file, newest first

`keystore.bin` is protected by the OS credential store (DPAPI on Windows) and can only be unlocked inside the Electron app, so a database encrypted under that key cannot be read by this script. If no key works, the script prints a clear error and exits non-zero, leaving the file untouched.

## When to use this skill

| Situation | What to look for |
|-----------|-----------------|
| After changing `src/storage/schema.ts` | `user_version` incremented; new table/column exists |
| Before adding a migration | Confirm current `user_version` so the next one is `N+1` |
| "Table not found" error at runtime | Check whether the table is actually present |
| Suspecting a corrupt or stale DB | See all tables at a glance |

## Script source

The full script is at [check-db.js](./check-db.js) in this skill folder. It reads the file, sniffs the 9-byte header (`'JARVISDB'` + format version), and decrypts AES-256-GCM (IV + ciphertext + auth tag) with the first key that authenticates:

```js
const MAGIC = Buffer.from('JARVISDB', 'ascii');
const HEADER_LENGTH = MAGIC.length + 1; // magic + 1 format-version byte

const dbPath = process.env.JARVIS_DB || path.join(process.env.APPDATA, 'jarvis', 'jarvis.db');

// candidateKeys() mirrors getEncryptionKey()/getRetiredKeys() in
// src/storage/encryption.ts for plain Node.js: JARVIS_ENCRYPTION_KEY
// (scrypt, salt 'jarvis-salt'), then keystore.fallback.bin, then archived
// keystore.fallback.bin.*.bak files, all 32-byte raw keys.

function readDatabaseBytes(file) {
  const buf = fs.readFileSync(file);
  if (buf.length >= HEADER_LENGTH && buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    return { bytes: decryptDbFile(buf), encrypted: true }; // AES-256-GCM, in memory only
  }
  return { bytes: buf, encrypted: false }; // legacy plaintext sqlite file
}

const { bytes, encrypted } = readDatabaseBytes(dbPath);
console.log('encrypted:', encrypted ? 'yes (format v1)' : 'no (legacy plaintext)');
const db = new SQL.Database(bytes);
```
