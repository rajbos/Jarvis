// ── Packaged entry point ("main" in package.json) ─────────────────────────────
// Normally starts the app. When the MCP server starts this executable to unlock
// keystore.bin, only the small helper is loaded: no window, tray, database,
// single-instance lock or log file.
import { UNLOCK_FLAG } from '../services/key-unlock';

/* eslint-disable @typescript-eslint/no-require-imports -- only one of the two may load */
if (process.argv.includes(UNLOCK_FLAG)) {
  require('./unlock-helper');
} else {
  require('./index');
}
