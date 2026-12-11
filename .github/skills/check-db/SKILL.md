---
name: check-db
description: Inspect the live Jarvis SQLite database (encrypted or legacy plaintext) to check the schema migration version and list all tables. Use this when verifying a migration ran correctly, checking what tables exist before writing a new migration, confirming the user_version matches the expected schema, or debugging "table not found" errors at runtime.
argument-hint: "[optional: describe what to verify]"
---

# Check Jarvis Database

Run `check-db.js` after `npm run build` to inspect `%APPDATA%\jarvis\jarvis.db` without starting the app. Set `JARVIS_DB` to inspect a different database file (the same override the MCP server uses).

## How to run

```shell
npm run build
node .github/skills/check-db/check-db.js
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

The database file is whole-file AES-256-GCM encrypted at rest (see section 8 of `docs/ARCHITECTURE.md`), so the script sniffs the `'JARVISDB'` magic header and decrypts in memory. It is read-only: neither the database nor any key file is modified. Keys are tried in this order:

1. `JARVIS_ENCRYPTION_KEY` environment variable (scrypt-derived, same as the app)
2. `keystore.fallback.bin` and its archives next to the database file, newest first
3. `keystore.bin` in the Jarvis config directory, the app's normal key. Only Electron can unlock it (DPAPI on Windows), so the script uses the MCP server's helper (`dist/mcp-server/db-key.js`); this needs a build and the Electron binary (`node scripts/ensure-electron.mjs`) and takes a few seconds

The key is never printed or stored. If no key works, the script prints a clear error and exits non-zero. Set `JARVIS_CONFIG_DIR` when Jarvis runs with a custom config directory.

## When to use this skill

| Situation | What to look for |
|-----------|-----------------|
| After changing `src/storage/schema.ts` | `user_version` incremented; new table/column exists |
| Before adding a migration | Confirm current `user_version` so the next one is `N+1` |
| "Table not found" error at runtime | Check whether the table is actually present |
| Suspecting a corrupt or stale DB | See all tables at a glance |

## Script source

The full script is at [check-db.js](./check-db.js) in this skill folder.
