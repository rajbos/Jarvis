import type { Database as SqlJsDatabase } from 'sql.js';
import { z } from 'zod';
import type { ActiveSessionEntry, ActiveSessionsSnapshot } from '../plugins/types';

export const ACTIVE_SESSION_SNAPSHOT_KEY = 'active_sessions_snapshot_v1';

const nullableText = z.string().nullable();
const count = z.number().int().nonnegative();
const timestamp = z.iso.datetime({ offset: true });

const checkSchema = z.object({
  id: nullableText,
  name: z.string(),
  kind: z.enum(['check_run', 'status']),
  status: z.string(),
  conclusion: nullableText,
  outcome: z.enum(['pending', 'passed', 'failed', 'unknown']),
  url: nullableText,
  workflowPath: nullableText,
  runId: count.nullable(),
  runAttempt: count.nullable(),
  runUrl: nullableText,
});

const sourceSchema = z.object({
  ok: z.boolean(),
  count,
  skipped: z.boolean().default(false),
});

const sessionSchema = z.object({
  key: z.string().min(1),
  provider: z.enum(['copilot', 'claude']),
  origin: z.enum(['local', 'cloud']),
  client: z.string(),
  sessionId: z.string().min(1),
  title: nullableText.transform((s) => s?.slice(0, 500) ?? null),
  cwd: nullableText,
  repoFullName: nullableText,
  branch: nullableText,
  activity: z.enum(['working', 'idle', 'waiting_for_user', 'queued', 'completed', 'failed', 'unknown']),
  startedAt: nullableText,
  updatedAt: nullableText,
  entrypoint: nullableText.default(null),
});

const entrySchema = z.object({
  session: sessionSchema,
  prLookupFailed: z.boolean(),
  pr: z.object({
    repoFullName: z.string(),
    prNumber: z.number().int().positive(),
    title: z.string().transform((s) => s.slice(0, 500)),
    url: z.string(),
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
    isDraft: z.boolean(),
    headSha: z.string().min(1),
    headRef: z.string().min(1),
    baseRef: nullableText.default(null),
    baseSha: nullableText.default(null),
    mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']).default('UNKNOWN'),
    ready: z.boolean(),
    checkedAt: timestamp,
    waitingOn: z.array(z.enum(['checks', 'copilot_review'])),
    checks: z.object({
      total: count,
      pending: count,
      failed: count,
      passed: count,
      blocking: z.boolean(),
      details: z.array(checkSchema).default([]),
      detailsComplete: z.boolean().default(false),
    }),
    copilotReview: z.object({
      status: z.enum(['not_requested', 'requested', 'in_progress', 'completed', 'errored', 'stale']),
    }),
  }).nullable(),
});

/** An Agent of Empires session. It runs on another machine, so its folder is never a `cwd`. */
const remoteEntrySchema = entrySchema.extend({
  session: sessionSchema.extend({
    origin: z.literal('aoe'),
    cwd: z.null(),
    remotePath: nullableText,
    /** The machine did not answer: this is the last known session. */
    offline: z.boolean(),
  }),
});

// Parsing strips fields not explicitly allowed here, on both write and read.
export const activeSessionSnapshotSchema = z.object({
  version: z.literal(1),
  refreshedAt: timestamp,
  sources: z.object({
    copilotLocal: sourceSchema,
    claudeLocal: sourceSchema,
    copilotCloud: sourceSchema,
    /** Missing in snapshots from before Agent of Empires sessions were included. */
    aoe: sourceSchema.extend({
      offline: z.boolean().default(false),
      /** Sessions left out: an agent the snapshot does not cover, or data that failed validation. */
      omitted: count.default(0),
    }).optional(),
  }),
  entries: z.array(entrySchema),
  // Not in `entries`: an MCP server that is still running an older version rejects the
  // whole snapshot on an unknown `origin` there, but ignores a key it does not know.
  remoteEntries: z.array(remoteEntrySchema).default([]),
});

type RemoteActiveSession = z.infer<typeof remoteEntrySchema>;
export type CachedActiveSession = z.infer<typeof entrySchema> | RemoteActiveSession;

/** Providers the snapshot schema (and the MCP tool that reads it) can represent. */
const SNAPSHOT_PROVIDERS: ReadonlySet<string> = new Set(['copilot', 'claude']);

/** Where validation failed, as `path: code` pairs. Values are left out: titles and paths are private. */
function describeIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; code?: string }>): string {
  const shown = issues.slice(0, 5).map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.code ?? 'invalid'}`);
  const rest = issues.length - shown.length;
  return rest > 0 ? `${shown.join('; ')}; +${rest} more` : shown.join('; ');
}

/** The Agent of Empires sessions that can be saved. Each is checked on its own, so one bad session only drops itself. */
function remoteEntriesOf(entries: ActiveSessionEntry[]): RemoteActiveSession[] {
  return entries.flatMap(({ session, pr, prError }) => {
    const parsed = remoteEntrySchema.safeParse({
      session: { ...session, cwd: null, remotePath: session.cwd, offline: !!session.offline },
      pr,
      prLookupFailed: !!prError,
    });
    return parsed.success ? [parsed.data] : [];
  });
}

export function recordActiveSessionSnapshot(db: SqlJsDatabase, snapshot: ActiveSessionsSnapshot): void {
  const aoeEntries = snapshot.entries.filter((entry) => entry.session.origin === 'aoe');
  const remoteEntries = remoteEntriesOf(aoeEntries);
  const parsed = activeSessionSnapshotSchema.safeParse({
    version: 1,
    refreshedAt: snapshot.refreshedAt,
    sources: {
      ...snapshot.sources,
      aoe: { ...snapshot.sources.aoe, omitted: aoeEntries.length - remoteEntries.length },
    },
    // Sessions from providers the snapshot does not cover yet (Mistral Vibe) are left
    // out, so one of them cannot stop the Copilot and Claude sessions from being saved.
    entries: snapshot.entries
      .filter((entry) => SNAPSHOT_PROVIDERS.has(entry.session.provider) && entry.session.origin !== 'aoe')
      .map((entry) => ({
        session: entry.session,
        pr: entry.pr,
        prLookupFailed: !!entry.prError,
      })),
    remoteEntries,
  });
  if (!parsed.success) {
    throw new Error(`Invalid active-session snapshot; not persisted. (${describeIssues(parsed.error.issues)})`);
  }
  db.run(
    'INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [ACTIVE_SESSION_SNAPSHOT_KEY, JSON.stringify(parsed.data)],
  );
}
