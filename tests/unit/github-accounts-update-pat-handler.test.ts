/// <reference path="../../src/types/sql.js.d.ts" />
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
}));

vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn() };
});

vi.mock('../../src/services/github-accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/github-accounts')>();
  return { ...actual, listGhCliAccounts: vi.fn(async () => []) };
});

import { registerHandlers } from '../../src/plugins/github-accounts/handler';
import { saveHostAccountPat, loadHostAccountPat, listHostAccounts } from '../../src/services/github-accounts';

type Result = { ok: boolean; error?: string; account?: string; login?: string };

let db: SqlJsDatabase;
const realFetch = globalThis.fetch;
const update = (id: unknown, pat: unknown) => handlers.get('github-accounts:update-host-pat')!({}, id, pat) as Promise<Result>;

/** Fake the GHE.com `GET /user` answer for whichever token is sent. */
function fakeUserLookup(loginByToken: Record<string, string>) {
  globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const token = String((init?.headers as Record<string, string>)?.Authorization ?? '').replace('Bearer ', '');
    const login = loginByToken[token];
    return login
      ? new Response(JSON.stringify({ login, avatar_url: `https://avatars.example.invalid/${login}` }), { status: 200 })
      : new Response('{}', { status: 401 });
  }) as unknown as typeof fetch;
}

describe('github-accounts:update-host-pat', () => {
  beforeEach(async () => {
    handlers.clear();
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
    registerHandlers(db);
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    db.close();
  });

  it('replaces the stored PAT of the same user in place', async () => {
    const id = saveHostAccountPat(db, 'acme.ghe.com', 'carol', 'old-token', null);
    fakeUserLookup({ 'new-token': 'carol' });

    const res = await update(id, ' new-token ');

    expect(res).toMatchObject({ ok: true, account: id, login: 'carol' });
    expect(loadHostAccountPat(db, id)).toBe('new-token');
    expect(listHostAccounts(db)).toHaveLength(1);
  });

  it('refuses a token that belongs to a different user and keeps the old one', async () => {
    const id = saveHostAccountPat(db, 'acme.ghe.com', 'carol', 'old-token', null);
    fakeUserLookup({ 'dave-token': 'dave' });

    const res = await update(id, 'dave-token');

    expect(res.ok).toBe(false);
    expect(res.error).toContain('dave');
    expect(res.error).toContain('carol');
    expect(loadHostAccountPat(db, id)).toBe('old-token');
    expect(listHostAccounts(db)).toHaveLength(1);
  });

  it('keeps the old PAT when the host rejects the new token', async () => {
    const id = saveHostAccountPat(db, 'acme.ghe.com', 'carol', 'old-token', null);
    fakeUserLookup({});

    const res = await update(id, 'bad-token');

    expect(res.ok).toBe(false);
    expect(res.error).toContain('401');
    expect(loadHostAccountPat(db, id)).toBe('old-token');
  });

  it('matches the account id case-insensitively', async () => {
    const id = saveHostAccountPat(db, 'acme.ghe.com', 'Carol', 'old-token', null);
    fakeUserLookup({ 'new-token': 'carol' });
    expect((await update(id.toUpperCase(), 'new-token')).ok).toBe(true);
    expect(loadHostAccountPat(db, id)).toBe('new-token');
  });

  it('rejects unknown accounts and missing input without calling the host', async () => {
    fakeUserLookup({ t: 'carol' });
    expect((await update('ghost@acme.ghe.com', 't')).ok).toBe(false);
    expect((await update('', 't')).ok).toBe(false);
    expect((await update('carol@acme.ghe.com', '  ')).ok).toBe(false);
    expect((await update(42, 't')).ok).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
