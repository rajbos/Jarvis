import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendCommand = vi.fn();
const getBridgeStatus = vi.fn();

vi.mock('../../src/plugins/browser-companion/server', () => ({
  sendCommand: (...args: unknown[]) => sendCommand(...args),
  getBridgeStatus: () => getBridgeStatus(),
}));

import { ruddrApiGet, projectKeysFromPath, projectPath } from '../../src/plugins/groups/ruddr-api';

type Session = Parameters<typeof ruddrApiGet>[0];
const newSession = (): Session => ({ createdByUs: false });

beforeEach(() => {
  sendCommand.mockReset();
  getBridgeStatus.mockReset();
  getBridgeStatus.mockReturnValue({ running: true, connectedClients: 1 });
});

describe('ruddrApiGet failure branches', () => {
  it('reports not_connected without sending any command', async () => {
    getBridgeStatus.mockReturnValue({ running: true, connectedClients: 0 });
    const r = await ruddrApiGet(newSession(), 'acme', ['x']);
    expect(r).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it('reports navigation_failed with the underlying error when navigate fails', async () => {
    sendCommand.mockResolvedValueOnce({ id: 'x', ok: false, error: 'timeout' });
    const r = await ruddrApiGet(newSession(), 'acme', ['x']);
    expect(r).toEqual({ ok: false, reason: 'navigation_failed', error: 'Navigation failed: timeout' });
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });

  it('uses "unknown" when navigate fails without an error message', async () => {
    sendCommand.mockResolvedValueOnce({ id: 'x', ok: false });
    const r = await ruddrApiGet(newSession(), 'acme', ['x']);
    expect(r).toEqual({ ok: false, reason: 'navigation_failed', error: 'Navigation failed: unknown' });
  });

  it('reports login_required when navigate lands on the login page', async () => {
    sendCommand.mockResolvedValueOnce({ id: 'x', ok: true, data: { url: 'https://www.ruddr.io/login?next=/app', tabId: 5 } });
    const r = await ruddrApiGet(newSession(), 'acme', ['x']);
    expect(r).toEqual({ ok: false, reason: 'login_required', error: 'login_required' });
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });

  it('reports extension_outdated when ruddr-api-get is an unknown command', async () => {
    sendCommand
      .mockResolvedValueOnce({ id: 'x', ok: true, data: { url: 'https://www.ruddr.io/app/acme/time/week', tabId: 5 } })
      .mockResolvedValueOnce({ id: 'y', ok: false, error: 'Unknown command type: ruddr-api-get' });
    const r = await ruddrApiGet(newSession(), 'acme', ['x']);
    expect(r).toMatchObject({ ok: false, reason: 'extension_outdated' });
    expect((r as { error: string }).error).toContain('needs reloading');
  });

  it('reports failed for other command errors', async () => {
    sendCommand
      .mockResolvedValueOnce({ id: 'x', ok: true, data: { url: 'https://www.ruddr.io/app/acme/time/week' } })
      .mockResolvedValueOnce({ id: 'y', ok: false, error: 'boom' });
    const r = await ruddrApiGet(newSession(), 'acme', ['x']);
    expect(r).toEqual({ ok: false, reason: 'failed', error: 'boom' });
  });

  it('reuses an already-open tab and skips navigation', async () => {
    sendCommand.mockResolvedValueOnce({ id: 'y', ok: true, data: { ok: true, responses: [{ status: 200, body: {} }] } });
    const r = await ruddrApiGet({ tabId: 9, createdByUs: false }, 'acme', ['x']);
    expect(r).toMatchObject({ ok: true });
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls[0][0].type).toBe('ruddr-api-get');
  });
});

describe('projectKeysFromPath / projectPath', () => {
  it('parses plain, edit-prefixed, suffixed and query paths', () => {
    const keys = { clientKey: 'globex', projectKey: 'portal' };
    expect(projectKeysFromPath('/app/acme/portfolio/projects/globex/portal')).toEqual(keys);
    expect(projectKeysFromPath('/app/acme/portfolio/projects/edit/globex/portal')).toEqual(keys);
    expect(projectKeysFromPath('/app/acme/portfolio/projects/globex/portal/overview')).toEqual(keys);
    expect(projectKeysFromPath('/app/acme/portfolio/projects/globex/portal?tab=1#x')).toEqual(keys);
  });

  it('returns null for non-matching input', () => {
    expect(projectKeysFromPath('/app/acme/time/week')).toBeNull();
    expect(projectKeysFromPath('')).toBeNull();
  });

  it('round-trips through projectPath', () => {
    const p = projectPath('acme', 'globex', 'portal');
    expect(p).toBe('/app/acme/portfolio/projects/globex/portal');
    expect(projectKeysFromPath(p)).toEqual({ clientKey: 'globex', projectKey: 'portal' });
  });
});
