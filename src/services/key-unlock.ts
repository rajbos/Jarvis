// ── Keystore unlock protocol ──────────────────────────────────────────────────
// Shared by the MCP server (src/mcp-server/db-key.ts) and the Electron helper it
// starts (src/main/unlock-helper.ts). Free of Electron imports.

export const UNLOCK_FLAG = '--jarvis-unlock-keystore';

/** Marks the reply line, so anything else Electron prints is ignored. */
const REPLY_PREFIX = 'JARVIS-KEYS:';

export function formatUnlockReply(keys: Buffer[]): string {
  return `\n${REPLY_PREFIX}${JSON.stringify(keys.map((k) => k.toString('hex')))}\n`;
}

export function parseUnlockReply(stdout: string): Buffer[] {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith(REPLY_PREFIX));
  if (!line) throw new Error('the keystore unlock helper gave no answer');
  let hexKeys: string[];
  try {
    hexKeys = JSON.parse(line.slice(REPLY_PREFIX.length)) as string[];
  } catch {
    // JSON.parse errors quote their input, which is key material here.
    throw new Error('the keystore unlock helper gave an unreadable answer');
  }
  return hexKeys.map((h) => Buffer.from(h, 'hex')).filter((k) => k.length === 32);
}
