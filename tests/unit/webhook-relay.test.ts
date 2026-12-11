import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs from 'sql.js';
import type { Database as SqlJsDatabase } from 'sql.js';

vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn() };
});

import { getConfigValue, saveDatabase, setConfigValue } from '../../src/storage/database';
import { getSchema } from '../../src/storage/schema';
import {
  fetchRelayEvents,
  listedPrsChanged,
  markPrChanged,
  pollWebhookRelay,
  RELAY_CURSOR_KEY,
  resetWebhookRelayState,
  summarizeWebhookEvent,
  takeChangedPrs,
  type RelayEnvelope,
} from '../../src/services/webhook-relay';

let db: SqlJsDatabase;

beforeEach(async () => {
  resetWebhookRelayState();
  vi.mocked(saveDatabase).mockClear();
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(getSchema());
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

const repository = { full_name: 'acme/rocket' };

function envelope(event: string, payload: Record<string, unknown>, id = 'e1'): RelayEnvelope {
  return { id, event, receivedAt: '2026-03-01T00:00:00Z', payload: { repository, ...payload } };
}

describe('summarizeWebhookEvent', () => {
  it('maps pull_request and review events to the PR and head sha', () => {
    const pr = envelope('pull_request', { action: 'synchronize', pull_request: { number: 7, head: { sha: 'abc' } } });
    expect(summarizeWebhookEvent(pr)).toMatchObject({ repoFullName: 'acme/rocket', prNumbers: [7], headSha: 'abc', summary: 'pull_request synchronize' });
    const review = envelope('pull_request_review', { action: 'submitted', pull_request: { number: 7 } });
    expect(summarizeWebhookEvent(review)).toMatchObject({ prNumbers: [7], headSha: null });
  });

  it('maps check and workflow events through their pull_requests list', () => {
    const run = envelope('check_run', { action: 'completed', check_run: { name: 'build', head_sha: 'abc', conclusion: 'failure', pull_requests: [{ number: 7 }, { number: 9 }] } });
    expect(summarizeWebhookEvent(run)).toMatchObject({ prNumbers: [7, 9], headSha: 'abc', summary: 'check_run build failure' });
    const wf = envelope('workflow_run', { workflow_run: { name: 'CI', head_sha: 'def', status: 'in_progress', pull_requests: [] } });
    expect(summarizeWebhookEvent(wf)).toMatchObject({ prNumbers: [], headSha: 'def', summary: 'workflow CI in_progress' });
  });

  it('keeps PR comments, drops issue comments and unrelated events', () => {
    expect(summarizeWebhookEvent(envelope('issue_comment', { action: 'created', issue: { number: 3, pull_request: {} } }))).toMatchObject({ prNumbers: [3] });
    expect(summarizeWebhookEvent(envelope('issue_comment', { action: 'created', issue: { number: 3 } }))).toBeNull();
    expect(summarizeWebhookEvent(envelope('push', { ref: 'refs/heads/main' }))).toBeNull();
    expect(summarizeWebhookEvent({ id: 'x', event: 'pull_request', receivedAt: '', payload: {} })).toBeNull();
  });
});

describe('fetchRelayEvents / pollWebhookRelay', () => {
  it('asks the relay for events after the cursor with the bearer token', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ events: [], cursor: null }), { status: 200 }));
    const result = await fetchRelayEvents({ url: 'https://relay.example/api', token: 'secret' }, '41', fetchMock as unknown as typeof fetch);
    expect(result).toEqual({ ok: true, events: [], cursor: '41' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(url).toBe('https://relay.example/api/events?after=41&limit=200');
    expect(init.headers.Authorization).toBe('Bearer secret');
  });

  it('reports HTTP and network failures without throwing', async () => {
    const bad = vi.fn(async () => new Response('nope', { status: 401 }));
    expect(await fetchRelayEvents({ url: 'https://relay.example', token: 't' }, null, bad as unknown as typeof fetch)).toMatchObject({ ok: false, status: 401 });
    const down = vi.fn(async () => { throw new Error('offline'); });
    expect(await fetchRelayEvents({ url: 'https://relay.example', token: 't' }, null, down as unknown as typeof fetch)).toMatchObject({ ok: false, status: 0, error: 'offline' });
  });

  it('marks the PRs that changed and advances the cursor', async () => {
    const events: RelayEnvelope[] = [
      envelope('pull_request', { action: 'opened', pull_request: { number: 7, head: { sha: 'a' } } }, '1'),
      envelope('push', {}, '2'),
      envelope('check_suite', { check_suite: { head_sha: 'a', conclusion: 'success', pull_requests: [{ number: 7 }] } }, '3'),
    ];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ events }), { status: 200 }));
    const result = await pollWebhookRelay(db, { url: 'https://relay.example', token: 't' }, fetchMock as unknown as typeof fetch);
    expect(result).toEqual({ fetched: 3, relevant: 2, cursor: '3' });
    const changed = takeChangedPrs();
    expect([...changed.keys()]).toEqual(['acme/rocket#7']);
    expect(changed.get('acme/rocket#7')?.summary).toBe('check_suite success');
    expect(takeChangedPrs().size).toBe(0);

    await pollWebhookRelay(db, { url: 'https://relay.example', token: 't' }, fetchMock as unknown as typeof fetch);
    expect((fetchMock.mock.calls[1] as unknown as [string])[0]).toContain('after=3');
  });
});

describe('listedPrsChanged', () => {
  const pr7 = { repoFullName: 'Acme/Rocket', prNumber: 7, headSha: 'abc' };
  const pr9 = { repoFullName: 'Acme/Rocket', prNumber: 9, headSha: 'def' };
  const listed = [pr7, pr9];

  function changedBy(...events: RelayEnvelope[]): ReturnType<typeof takeChangedPrs> {
    for (const e of events) markPrChanged(summarizeWebhookEvent(e)!);
    return takeChangedPrs();
  }
  const status = (sha: string) => envelope('status', { sha, context: 'ci', state: 'success' });

  it('matches events that carry only a head sha, ignoring case', () => {
    expect(listedPrsChanged(changedBy(status('ABC')), listed)).toEqual(['acme/rocket#7']);
    const run = envelope('check_run', { check_run: { name: 'build', head_sha: 'def', pull_requests: [] } });
    expect(listedPrsChanged(changedBy(run), listed)).toEqual(['acme/rocket#9']);
    const wf = envelope('workflow_run', { workflow_run: { name: 'CI', head_sha: 'abc', pull_requests: [] } });
    expect(listedPrsChanged(changedBy(wf), listed)).toEqual(['acme/rocket#7']);
  });

  it('still matches by PR number when the listed sha is behind a push', () => {
    const push = envelope('pull_request', { action: 'synchronize', pull_request: { number: 7, head: { sha: 'new' } } });
    expect(listedPrsChanged(changedBy(push, status('new')), listed)).toEqual(['acme/rocket#7']);
  });

  it('reports a PR once when several events or entries are about it', () => {
    const comment = envelope('issue_comment', { action: 'created', issue: { number: 7, pull_request: {} } });
    expect(listedPrsChanged(changedBy(comment, status('abc')), [pr7, pr7])).toEqual(['acme/rocket#7']);
  });

  it('ignores commits that are not a listed PR head, and the same sha in another repo', () => {
    const otherRepo = envelope('status', { sha: 'abc', repository: { full_name: 'acme/lander' } });
    expect(listedPrsChanged(changedBy(status('unlisted'), otherRepo), listed)).toEqual([]);
  });
});

describe('relay cursor persistence', () => {
  const relay = { url: 'https://relay.example', token: 't' };

  function respond(ids: string[], cursor?: string): typeof fetch & { urls: string[] } {
    const urls: string[] = [];
    const fn = async (url: string): Promise<Response> => {
      urls.push(url);
      return new Response(JSON.stringify({ events: ids.map((id) => envelope('push', {}, id)), cursor }), { status: 200 });
    };
    return Object.assign(fn as unknown as typeof fetch, { urls });
  }

  it('resumes from the stored cursor after a restart', async () => {
    await pollWebhookRelay(db, relay, respond(['41', '42']));
    resetWebhookRelayState();
    const next = respond([]);
    const result = await pollWebhookRelay(db, relay, next);
    expect(next.urls[0]).toContain('after=42');
    expect(result.cursor).toBe('42');
  });

  it('does not reuse a cursor for another relay URL, with or without a restart', async () => {
    await pollWebhookRelay(db, relay, respond(['42']));
    const other = respond(['7']);
    await pollWebhookRelay(db, { ...relay, url: 'https://other.example' }, other);
    expect(other.urls[0]).not.toContain('after=');

    resetWebhookRelayState();
    const back = respond([]);
    await pollWebhookRelay(db, relay, back);
    expect(back.urls[0]).not.toContain('after=');
  });

  it('keeps the stored cursor when a poll fails', async () => {
    await pollWebhookRelay(db, relay, respond(['42']));
    resetWebhookRelayState();
    const down = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
    expect(await pollWebhookRelay(db, relay, down)).toMatchObject({ error: expect.any(String), cursor: '42' });
    expect(saveDatabase).toHaveBeenCalledTimes(1);

    resetWebhookRelayState();
    const next = respond([]);
    await pollWebhookRelay(db, relay, next);
    expect(next.urls[0]).toContain('after=42');
  });

  it('stores nothing when the first poll fails or the relay is empty', async () => {
    const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    await pollWebhookRelay(db, relay, down);
    await pollWebhookRelay(db, relay, respond([]));
    expect(getConfigValue(db, RELAY_CURSOR_KEY)).toBeNull();
    expect(saveDatabase).not.toHaveBeenCalled();
  });

  it('saves only when the cursor changes', async () => {
    await pollWebhookRelay(db, relay, respond(['42']));
    await pollWebhookRelay(db, relay, respond([], '42'));
    await pollWebhookRelay(db, relay, respond([]));
    expect(saveDatabase).toHaveBeenCalledTimes(1);
    await pollWebhookRelay(db, relay, respond(['43']));
    expect(saveDatabase).toHaveBeenCalledTimes(2);
  });

  it('ignores a stored cursor older than the relay keeps events', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await pollWebhookRelay(db, relay, respond(['42']));
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    resetWebhookRelayState();
    const next = respond([]);
    await pollWebhookRelay(db, relay, next);
    expect(next.urls[0]).not.toContain('after=');
  });

  it('ignores a corrupt stored cursor', async () => {
    for (const raw of ['not json', 'null', '{}', '42']) {
      setConfigValue(db, RELAY_CURSOR_KEY, raw);
      resetWebhookRelayState();
      const next = respond([]);
      await pollWebhookRelay(db, relay, next);
      expect(next.urls[0]).not.toContain('after=');
    }
  });
});
