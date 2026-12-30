// ── Starting an Agent of Empires session ──────────────────────────────────────
// Two calls of the same small API as `aoe-sessions.ts`:
//
//   GET  /repositories   { repositories: [{ repository: "owner/name" }] }
//   POST /sessions       { repository, prompt, title? } → 201 { id, url } or { error: <code> }
//
// Only called after the user confirmed in the start dialog. The prompt and the token are never logged.

import { z } from 'zod';
import type { AoeStartSessionInput, AoeStartSessionResult } from '../plugins/types';
import { aoeRequest, httpUrl, LIST_TIMEOUT_MS, SESSION_ID, type AoeConfig } from './aoe-sessions';
import { logger } from './logger';

/** The API gives aoe 90 seconds for the worktree and the container, and first asks it a few other things. */
export const START_TIMEOUT_MS = 120_000;

const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const repositoriesSchema = z.object({ repositories: z.array(z.object({ repository: z.string().regex(REPOSITORY) })) });
const startedSchema = z.object({ id: z.string().regex(SESSION_ID), url: httpUrl.nullish().catch(null) });

export type AoeRepositoryList =
  | { state: 'ok'; repositories: string[] }
  | { state: 'offline' | 'outdated' }
  | { state: 'error'; error: string };

/** The repositories a session can start in. Never rejects. */
export async function fetchAoeRepositories(config: AoeConfig): Promise<AoeRepositoryList> {
  let body: unknown;
  try {
    const response = await aoeRequest(config, '/repositories', LIST_TIMEOUT_MS);
    if (response.status === 401) return { state: 'error', error: REFUSALS.unauthorized };
    // An API from before this call.
    if (response.status === 404) return { state: 'outdated' };
    if (!response.ok) return { state: 'error', error: `The Agent of Empires API answered HTTP ${response.status}` };
    body = await response.json();
  } catch (err) {
    if (err instanceof SyntaxError) return { state: 'error', error: 'The Agent of Empires API sent a list Jarvis cannot read' };
    logger.debug(`[AoeSessions] repositories not reachable: ${err instanceof Error ? err.name : 'unknown error'}`);
    return { state: 'offline' };
  }
  const parsed = repositoriesSchema.safeParse(body);
  if (!parsed.success) return { state: 'error', error: 'The Agent of Empires API sent a list Jarvis cannot read' };
  return { state: 'ok', repositories: parsed.data.repositories.map((r) => r.repository) };
}

const REFUSALS: Record<string, string> = {
  unknown_repository: 'The VM does not have this repository.',
  prompt_empty: 'Enter a prompt.',
  prompt_too_long: 'The prompt is too long.',
  too_many_sessions: 'Agent of Empires already runs its maximum number of sessions. Stop one first.',
  aoe_unavailable: 'Agent of Empires is not running on that machine.',
  start_failed: 'Agent of Empires could not start the session. One possible cause: the repository has hooks that nobody approved yet in the Agent of Empires dashboard.',
  unauthorized: 'The Agent of Empires API did not accept the token.',
  invalid_json: 'The Agent of Empires API could not read the request.',
  not_found: 'The API on the VM is too old to start sessions. Update the VM first.',
};

const UNCERTAIN: AoeStartSessionResult = {
  ok: false,
  uncertain: true,
  error: 'No confirmation from Agent of Empires. The session may have started, so check Agent of Empires first.',
};

/** Whether the connection was never made, so that nothing can have started. */
function neverConnected(err: unknown): boolean {
  const cause = (err as { cause?: { code?: unknown; syscall?: unknown } } | null)?.cause;
  return cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || cause?.code === 'ECONNREFUSED' || cause?.syscall === 'connect' || cause?.syscall === 'getaddrinfo';
}

/** Start a session. Never rejects, and never includes the token or the prompt in an error. */
export async function startAoeSession(config: AoeConfig, { repository, prompt, title, attemptId }: AoeStartSessionInput): Promise<AoeStartSessionResult> {
  let response: Response;
  let reply: unknown;
  try {
    response = await aoeRequest(config, '/sessions', START_TIMEOUT_MS, { repository, prompt, ...(title ? { title } : {}) }, { 'Idempotency-Key': attemptId });
    reply = await response.json().catch(() => null);
  } catch (err) {
    return neverConnected(err)
      ? { ok: false, error: 'Agent of Empires is not reachable. Is the machine on and the VPN connected?' }
      : UNCERTAIN;
  }
  if (response.ok) {
    const started = startedSchema.safeParse(reply);
    return started.success ? { ok: true, id: started.data.id, url: started.data.url ?? null } : UNCERTAIN;
  }
  const code = (reply as { error?: unknown } | null)?.error;
  if (typeof code === 'string' && Object.hasOwn(REFUSALS, code)) return { ok: false, error: REFUSALS[code] };
  // `delivery_unknown`, `internal` and anything else from a server that failed halfway.
  if (response.status >= 500) return UNCERTAIN;
  return { ok: false, error: `Agent of Empires refused to start the session (HTTP ${response.status})` };
}
