// ── Keystore unlock helper ────────────────────────────────────────────────────
// Started by the MCP server, which has no safeStorage of its own. Decrypts the
// key files it is given with safeStorage and writes the keys to stdout, a pipe
// only the server reads. Read-only, and it never logs or stores a key. Anyone
// who can start it already runs as this user and could ask DPAPI directly.
import { app, safeStorage } from 'electron';
import fs from 'fs';
import { formatUnlockReply } from '../services/key-unlock';

const profile = process.env.JARVIS_UNLOCK_PROFILE;
if (!profile) {
  app.exit(2);
} else {
  app.setPath('userData', profile);
  app.disableHardwareAcceleration();
  app.whenReady().then(() => {
    const files = JSON.parse(process.env.JARVIS_UNLOCK_FILES ?? '[]') as string[];
    const keys: Buffer[] = [];
    for (const file of files) {
      try {
        keys.push(Buffer.from(safeStorage.decryptString(fs.readFileSync(file)), 'hex'));
      } catch {
        // Protected by another OS key: skip it
      }
    }
    process.stdout.write(formatUnlockReply(keys), () => app.exit(0));
  }).catch(() => app.exit(1));
}
