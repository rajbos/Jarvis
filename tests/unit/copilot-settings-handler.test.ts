import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Database as SqlJsDatabase } from 'sql.js';

const { accessForRepo, ghCliFallbacks, hostOfRepo, fetchCloudAgentConfig } = vi.hoisted(() => ({
  accessForRepo: vi.fn(),
  ghCliFallbacks: vi.fn(),
  hostOfRepo: vi.fn(() => 'github.com'),
  fetchCloudAgentConfig: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../src/services/github-repo-access', () => ({ accessForRepo, ghCliFallbacks, hostOfRepo }));
vi.mock('../../src/services/copilot-settings', () => ({ fetchCloudAgentConfig, readLocalMemorySettings: vi.fn() }));

import { getRepoSettings } from '../../src/plugins/copilot-settings/handler';

const db = {} as SqlJsDatabase;
const REPO = 'example-org/widgets';
const config = { hasMcpConfiguration: false, enabledTools: {} } as never;

describe('getRepoSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hostOfRepo.mockReturnValue('github.com');
  });

  it('fails when no account has a token', async () => {
    accessForRepo.mockResolvedValue(null);
    ghCliFallbacks.mockResolvedValue([]);
    expect(await getRepoSettings(db, REPO)).toEqual({ ok: false, error: expect.stringMatching(/No GitHub account/) });
    expect(fetchCloudAgentConfig).not.toHaveBeenCalled();
  });

  it('retries with GitHub CLI tokens when the repo account cannot see the settings', async () => {
    accessForRepo.mockResolvedValue({ token: 'a' });
    ghCliFallbacks.mockResolvedValue([{ token: 'b' }]);
    fetchCloudAgentConfig
      .mockResolvedValueOnce({ ok: true, repoFullName: REPO, host: 'github.com', cloudAgent: null, cloudAgentNote: 'no' })
      .mockResolvedValueOnce({ ok: true, repoFullName: REPO, host: 'github.com', cloudAgent: config });
    const res = await getRepoSettings(db, REPO);
    expect(res).toMatchObject({ ok: true, cloudAgent: config });
    expect(fetchCloudAgentConfig.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });

  it('does not look up GitHub CLI tokens when the repo account answers', async () => {
    accessForRepo.mockResolvedValue({ token: 'a' });
    fetchCloudAgentConfig.mockResolvedValue({ ok: true, repoFullName: REPO, host: 'github.com', cloudAgent: config });
    expect(await getRepoSettings(db, REPO)).toMatchObject({ ok: true, cloudAgent: config });
    expect(ghCliFallbacks).not.toHaveBeenCalled();
  });

  it('keeps the last note when no account can see the settings, and uses the given host', async () => {
    accessForRepo.mockResolvedValue({ token: 'a' });
    ghCliFallbacks.mockResolvedValue([]);
    fetchCloudAgentConfig.mockResolvedValue({ ok: true, repoFullName: REPO, host: 'acme.ghe.com', cloudAgent: null, cloudAgentNote: 'no' });
    expect(await getRepoSettings(db, REPO, 'ACME.ghe.com')).toMatchObject({ ok: true, cloudAgent: null, cloudAgentNote: 'no' });
    expect(accessForRepo).toHaveBeenCalledWith(db, REPO, 'acme.ghe.com');
    expect(hostOfRepo).not.toHaveBeenCalled();
  });

  it('stops at a hard failure', async () => {
    accessForRepo.mockResolvedValue({ token: 'a' });
    ghCliFallbacks.mockResolvedValue([{ token: 'b' }]);
    fetchCloudAgentConfig.mockResolvedValue({ ok: false, error: 'GitHub returned 500' });
    expect(await getRepoSettings(db, REPO)).toEqual({ ok: false, error: 'GitHub returned 500' });
    expect(fetchCloudAgentConfig).toHaveBeenCalledTimes(1);
  });
});
