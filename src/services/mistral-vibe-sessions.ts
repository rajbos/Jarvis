// ── Mistral Vibe Desktop session discovery ────────────────────────────────────
// Reads the unified session store the Vibe Desktop app keeps on disk (the same
// layout the ai-engineering-fluency `mistral-vibe` adapter documents):
//
//   <VIBE_HOME or ~/.vibe>/logs/session/
//     active/<uuid>.lock.json      { process_id, session_id, acquired_at }
//                                  one lease per session open in the app; every
//                                  lease of one app run shares its process id
//     unified/<uuid>/meta.json     title, start/end time, working directory,
//                                  archived_at, artifacts[] (pull requests),
//                                  spawned_by_session_id (the orchestrator
//                                  session that started this one, if any)
//     unified/<uuid>/journal/<n>.jsonl  append-only action journal; the newest
//                                  file's mtime is the last time the agent did anything
//
// Active  = has a lease whose owning process is alive (the session is open in the app).
// Complete = no lease, not archived, finished recently.
// Old CLI sessions (`session_*` folders) have no lease and are not read here.

import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import type { ActiveAgentSession, AgentActivity } from '../plugins/types';
import {
  absentOrThrow,
  isPidAlive,
  lockOwnerVerifier,
  mapLimit,
  mtimeOf,
  readFileText,
  toIso,
  type LocalSessionDiscoveryOptions,
} from './local-agent-sessions';

/** A leased session whose journal was written this recently is working. */
const VIBE_IDLE_AFTER_MS = 2 * 60 * 1000;
/** Sessions without a lease are listed as complete while they finished this recently. */
const DEFAULT_COMPLETED_WINDOW_MS = 24 * 60 * 60 * 1000;
const SCAN_CONCURRENCY = 16;
/** Session ids are directory names — only accept the app's uuid shape so a stray file name can't escape the store. */
const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PR_KEY = /^(?:https?:\/\/)?github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i;

export interface MistralVibeDiscoveryOptions extends LocalSessionDiscoveryOptions {
  /** Overrides `<home>/.vibe`; the app's own VIBE_HOME takes the same role. */
  vibeHome?: string;
  /** Sessions without a lease are listed as completed while they ended within this window. */
  completedWindowMs?: number;
}

function vibeHomeFor(options: MistralVibeDiscoveryOptions): string {
  return options.vibeHome ?? process.env.VIBE_HOME ?? path.join(options.homeDir ?? os.homedir(), '.vibe');
}

interface Lease {
  sessionId: string;
  pid: number;
  writtenAtMs: number | null;
}

async function readLeases(activeDir: string, strict: boolean | undefined): Promise<Lease[]> {
  let files: string[];
  try {
    files = (await fsp.readdir(activeDir)).filter((f) => f.endsWith('.lock.json'));
  } catch (err) {
    absentOrThrow(err, strict);
    return [];
  }
  const leases: Lease[] = [];
  for (const file of files) {
    const filePath = path.join(activeDir, file);
    const raw = await readFileText(filePath, strict);
    if (!raw) continue;
    try {
      const lock = JSON.parse(raw) as { process_id?: unknown; session_id?: unknown };
      const sessionId = typeof lock.session_id === 'string' ? lock.session_id : '';
      if (!SESSION_ID.test(sessionId) || typeof lock.process_id !== 'number') continue;
      leases.push({ sessionId, pid: lock.process_id, writtenAtMs: await mtimeOf(filePath) });
    } catch {
      // Caught mid-write; the next sweep sees it.
    }
  }
  return leases;
}

/** mtime of the newest journal file — the last time the session did anything. */
async function lastJournalWriteMs(sessionDir: string): Promise<number | null> {
  try {
    const names = (await fsp.readdir(path.join(sessionDir, 'journal'))).filter((n) => n.endsWith('.jsonl'));
    if (names.length === 0) return null;
    // Zero-padded sequence numbers: the lexicographic max is the newest file.
    names.sort();
    return await mtimeOf(path.join(sessionDir, 'journal', names[names.length - 1]));
  } catch {
    return null;
  }
}

export function deriveVibeActivity(leased: boolean, lastWriteMs: number | null, now: number): AgentActivity {
  if (!leased) return 'completed';
  if (lastWriteMs === null) return 'unknown';
  return now - lastWriteMs > VIBE_IDLE_AFTER_MS ? 'idle' : 'working';
}

function linkedPrOf(meta: Record<string, unknown>): ActiveAgentSession['linkedPr'] {
  const artifacts = Array.isArray(meta.artifacts) ? meta.artifacts : [];
  for (let i = artifacts.length - 1; i >= 0; i--) {
    const a = artifacts[i] as Record<string, unknown> | null;
    if (!a || a.kind !== 'pull_request') continue;
    const key = typeof a.external_key === 'string' ? a.external_key : typeof a.external_url === 'string' ? a.external_url : '';
    const m = PR_KEY.exec(key);
    if (m) return { repoFullName: m[1], number: Number(m[2]) };
  }
  return null;
}

/** The session that started this one (an orchestrator fanning out work), if meta.json names one. */
export function orchestratorIdOf(meta: Record<string, unknown>): string | null {
  for (const key of ['spawned_by_session_id', 'started_by_session_id']) {
    const id = meta[key];
    if (typeof id === 'string' && SESSION_ID.test(id) && id !== meta.session_id) return id;
  }
  return null;
}

/**
 * Look up an orchestrator's title; null when its session is gone or archived
 * (nothing left to paste a prompt into). Cached per sweep: several sessions
 * usually share one orchestrator.
 */
function orchestratorResolver(unifiedDir: string, strict: boolean | undefined) {
  const cache = new Map<string, Promise<ActiveAgentSession['orchestrator']>>();
  return (id: string): Promise<ActiveAgentSession['orchestrator']> => {
    let found = cache.get(id);
    if (!found) {
      found = (async () => {
        const raw = await readFileText(path.join(unifiedDir, id, 'meta.json'), strict);
        if (!raw) return null;
        try {
          const meta = JSON.parse(raw) as Record<string, unknown>;
          if (meta.archived_at) return null;
          return { sessionId: id, title: typeof meta.title === 'string' && meta.title ? meta.title : null };
        } catch {
          return null;
        }
      })();
      cache.set(id, found);
    }
    return found;
  };
}

export async function discoverMistralVibeLocalSessions(options: MistralVibeDiscoveryOptions = {}): Promise<ActiveAgentSession[]> {
  const now = options.now?.() ?? Date.now();
  const alive = options.isPidAlive ?? isPidAlive;
  const strict = options.strict;
  const completedWindowMs = options.completedWindowMs ?? DEFAULT_COMPLETED_WINDOW_MS;
  const root = path.join(vibeHomeFor(options), 'logs', 'session');
  const unifiedDir = path.join(root, 'unified');

  const leases = await readLeases(path.join(root, 'active'), strict);
  const candidates = leases.filter((l) => alive(l.pid));
  const ownsLock = await lockOwnerVerifier(candidates.map((l) => ({ pid: l.pid, writtenAtMs: l.writtenAtMs })), options);
  const leased = new Set(candidates.filter((l) => ownsLock({ pid: l.pid, writtenAtMs: l.writtenAtMs })).map((l) => l.sessionId));

  let ids: string[];
  try {
    ids = (await fsp.readdir(unifiedDir)).filter((n) => SESSION_ID.test(n));
  } catch (err) {
    absentOrThrow(err, strict);
    return [];
  }

  const resolveOrchestrator = orchestratorResolver(unifiedDir, strict);
  const found = await mapLimit(ids, SCAN_CONCURRENCY, async (sessionId): Promise<ActiveAgentSession | null> => {
    const dir = path.join(unifiedDir, sessionId);
    const metaPath = path.join(dir, 'meta.json');
    const isLeased = leased.has(sessionId);
    // meta.json carries the tool catalogue and is large: skip finished sessions outside the window unread.
    const metaMtime = await mtimeOf(metaPath);
    if (metaMtime === null) return null;
    if (!isLeased && now - metaMtime > completedWindowMs) return null;

    const raw = await readFileText(metaPath, strict);
    if (!raw) return null;
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
    // Archived sessions were dismissed by the user; sub-sessions belong to a parent that is listed.
    if (meta.archived_at || meta.parent_session_id) return null;

    const journalMs = await lastJournalWriteMs(dir);
    const endMs = Date.parse(String(meta.end_time ?? ''));
    const lastActiveMs = Math.max(journalMs ?? 0, Number.isFinite(endMs) ? endMs : 0, metaMtime);
    if (!isLeased && now - lastActiveMs > completedWindowMs) return null;

    const env = (meta.environment ?? {}) as Record<string, unknown>;
    const cwd = typeof env.working_directory === 'string' ? env.working_directory : null;
    const orchestratorId = orchestratorIdOf(meta);
    const orchestrator = orchestratorId ? await resolveOrchestrator(orchestratorId) : null;
    return {
      key: `local:mistral-vibe:${sessionId}`,
      provider: 'mistral-vibe',
      origin: 'local',
      client: 'Mistral Vibe',
      sessionId,
      title: typeof meta.title === 'string' && meta.title ? meta.title : null,
      cwd,
      repoFullName: null,
      branch: null,
      activity: deriveVibeActivity(isLeased, journalMs, now),
      startedAt: toIso(meta.start_time as string | undefined),
      updatedAt: new Date(lastActiveMs).toISOString(),
      cloudTaskId: null,
      pid: null,
      linkedPr: linkedPrOf(meta),
      sessionFile: null,
      entrypoint: 'vibe-desktop',
      orchestrator,
    };
  });
  return found.filter((s): s is ActiveAgentSession => s !== null);
}
