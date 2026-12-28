// ── Agent of Empires sessions ─────────────────────────────────────────────────
// Agent of Empires (aoe) runs agents in containers, often on another machine.
// Jarvis reads them from a small HTTP API next to aoe, because aoe's own API
// reports neither the repository nor the branch:
//
//   GET  /sessions               { version: 1, sessions: [{ id, title, agent, status, path,
//                                  repository, branch, pullRequest, createdAt, updatedAt }] }
//   POST /sessions/<id>/message  { message } → { sent: true } or { error: <code> }
//
// Both need the bearer token. The machine may be off to save money, so the last
// known list is kept: the PRs of those sessions are still worth checking.

import { z } from 'zod';
import type { ActiveAgentSession, ActiveSessionSourceStatus, AgentActivity, AgentProvider } from '../plugins/types';
import { logger } from './logger';

export interface AoeConfig {
  url: string;
  token: string;
}

/** Where the last known list is kept between sweeps and restarts. */
export interface AoeSessionStore {
  read: () => string | null;
  write: (value: string) => void;
}

export interface AoeDiscovery {
  sessions: ActiveAgentSession[];
  status: ActiveSessionSourceStatus;
}

export type AoeMessageResult = { ok: true } | { ok: false; error: string };

/** Unreachable is normal (machine off, VPN down), so a sweep must not wait long for it. */
const LIST_TIMEOUT_MS = 5_000;
/** aoe waits for the agent's input box before it accepts a message. */
const MESSAGE_TIMEOUT_MS = 30_000;
const MAX_MESSAGE_CHARS = 8_000;
const SESSION_ID = /^[0-9a-f]{8,64}$/;

const text = z.string().nullish().transform((v) => v || null);

const sessionSchema = z.object({
  id: z.string().regex(SESSION_ID),
  title: text,
  agent: text,
  status: z.string(),
  path: text,
  repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/).nullish().catch(null),
  branch: text,
  pullRequest: z.object({ repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/), number: z.number().int().positive() }).nullish().catch(null),
  createdAt: text,
  updatedAt: text,
});

const listSchema = z.object({ version: z.literal(1), sessions: z.array(sessionSchema) });

type AoeSession = z.infer<typeof sessionSchema>;

function activityOf(status: string): AgentActivity {
  switch (status) {
    case 'running':
    case 'starting':
    case 'creating': return 'working';
    case 'waiting': return 'waiting_for_user';
    // A stopped agent starts again when it gets a message, so it is as available as an idle one.
    case 'idle':
    case 'stopped': return 'idle';
    case 'error': return 'failed';
    default: return 'unknown';
  }
}

function providerOf(agent: string | null): AgentProvider {
  if (agent === 'claude' || agent === 'copilot') return agent;
  return agent === 'vibe' ? 'mistral-vibe' : 'other';
}

function toSession(row: AoeSession, offline: boolean): ActiveAgentSession {
  const activity = offline ? 'unknown' : activityOf(row.status);
  return {
    key: `aoe:${row.id}`,
    provider: providerOf(row.agent),
    origin: 'aoe',
    client: row.agent ? `Agent of Empires · ${row.agent}` : 'Agent of Empires',
    sessionId: row.id,
    title: row.title,
    cwd: row.path,
    repoFullName: row.repository ?? null,
    branch: row.branch,
    activity,
    startedAt: row.createdAt,
    updatedAt: row.updatedAt,
    linkedPr: row.pullRequest ? { repoFullName: row.pullRequest.repository, number: row.pullRequest.number } : null,
    steerable: activity === 'idle',
    ...(offline ? { offline: true } : {}),
  };
}

function parseList(value: string): AoeSession[] | null {
  try {
    const parsed = listSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data.sessions.filter((s) => s.status !== 'deleting') : null;
  } catch {
    return null;
  }
}

async function request(config: AoeConfig, path: string, timeoutMs: number, body?: unknown): Promise<Response> {
  return fetch(`${config.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${config.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    // A redirect would send the token somewhere else.
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** The current sessions, or the last known ones (marked `offline`) when the machine does not answer. Never rejects. */
export async function discoverAoeSessions(config: AoeConfig, store: AoeSessionStore): Promise<AoeDiscovery> {
  const lastKnown = (status: Omit<ActiveSessionSourceStatus, 'count'>): AoeDiscovery => {
    const sessions = (parseList(store.read() ?? '') ?? []).map((row) => toSession(row, true));
    return { sessions, status: { ...status, count: sessions.length } };
  };

  let body: string;
  try {
    const response = await request(config, '/sessions', LIST_TIMEOUT_MS);
    if (!response.ok) {
      const error = response.status === 401 ? 'The Agent of Empires API did not accept the token' : `The Agent of Empires API answered HTTP ${response.status}`;
      return lastKnown({ ok: false, error });
    }
    body = await response.text();
  } catch (err) {
    logger.debug(`[AoeSessions] not reachable: ${err instanceof Error ? err.name : 'unknown error'}`);
    return lastKnown({ ok: true, offline: true });
  }

  const rows = parseList(body);
  if (!rows) return lastKnown({ ok: false, error: 'The Agent of Empires API sent a list Jarvis cannot read' });
  store.write(JSON.stringify({ version: 1, sessions: rows }));
  const sessions = rows.map((row) => toSession(row, false));
  return { sessions, status: { ok: true, count: sessions.length } };
}

const REFUSALS: Record<string, string> = {
  busy: 'The agent is working — try again when it is idle.',
  needs_answer: 'The agent is waiting for an answer — reply to it in Agent of Empires first.',
  not_found: 'This session no longer exists.',
  unauthorized: 'The Agent of Empires API did not accept the token.',
  delivery_unknown: 'No confirmation from Agent of Empires — check the session before you send it again.',
  aoe_unavailable: 'Agent of Empires is not running on that machine.',
};

/** Deliver `content` as a prompt to an aoe session. Never rejects and never includes the token in an error. */
export async function sendAoeMessage(config: AoeConfig, sessionId: string, content: string): Promise<AoeMessageResult> {
  const message = content.trim().slice(0, MAX_MESSAGE_CHARS);
  if (!message || !SESSION_ID.test(sessionId)) return { ok: false, error: 'Nothing to send.' };
  let response: Response;
  try {
    response = await request(config, `/sessions/${sessionId}/message`, MESSAGE_TIMEOUT_MS, { message });
  } catch (err) {
    // After a timeout the message may have arrived; a refused or failed connection never delivered it.
    const error = err instanceof Error && err.name === 'TimeoutError'
      ? REFUSALS.delivery_unknown
      : 'Agent of Empires is not reachable — is the machine on and the VPN connected?';
    return { ok: false, error };
  }
  if (response.ok) return { ok: true };
  const reply = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const code = typeof reply?.error === 'string' ? reply.error : '';
  return { ok: false, error: REFUSALS[code] ?? `Agent of Empires refused the message (HTTP ${response.status})` };
}
