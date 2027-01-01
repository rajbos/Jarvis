/**
 * Settings (settings.html) and About (about.html) windows rendered in headless
 * Chromium against the fake window.jarvis API.
 */
import { describe, it, expect } from 'vitest';
import { useViewHarness, type OpenedView } from './harness/view-harness';
import { FIXTURE_USER } from './harness/fixtures';
import type { LocalIndexStatus } from '../../src/plugins/types';

const harness = useViewHarness();

async function expectCleanRender(view: OpenedView): Promise<void> {
  expect(view.errors, 'page errors / console.error output').toEqual([]);
  expect(view.blockedRequests, 'requests that tried to leave the harness').toEqual([]);
}

describe('settings window', () => {
  it('renders every settings section from the fake API', async () => {
    const view = await harness.open('settings');
    const body = view.page.locator('body');
    for (const text of [
      'Windows Startup',
      `@${FIXTURE_USER}`,
      'GitHub Accounts',
      '@test-user-work',
      '4,200 AI credits used this month of 5,000 budget',
      'GitHub Copilot AI Credits',
      'C:\\fixtures\\OneDrive - Acme Labs',
      'ruddr.io/app/fixture-workspace/',
      'MCP Server',
      'Repo Dashboard',
      'Notification Triage',
    ]) {
      await expect.poll(() => body.innerText(), { message: text }).toMatch(new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    }
    await expectCleanRender(view);
  });

  it('saves the startup settings the user picked', async () => {
    const view = await harness.open('settings');
    const { page } = view;
    await page.getByLabel('Start Jarvis when I sign in to Windows').check();
    await page.getByRole('button', { name: 'Save Startup Settings' }).click();
    await expect.poll(async () => (await view.calls('setStartupSettings')).map((c) => c.args[0])).toEqual([
      { openAtLogin: true, startMinimized: false },
    ]);
    await expectCleanRender(view);
  });
});

describe('settings window — file index', () => {
  const openWith = async (embeddings: NonNullable<LocalIndexStatus['status']>['embeddings']) => {
    const view = await harness.open('settings', {
      responses: {
        localGetIndexStatus: {
          running: false, progress: null, error: null, indexPath: 'C:\\fixtures\\index.sqlite',
          status: { schemaVersion: 2, repoCount: 3, fileCount: 120, contentCount: 100, lastRunAt: null, embeddings, repos: [] },
        },
      },
    });
    return { view, line: view.page.locator('#mcp-index-embeddings') };
  };

  it('shows the embedding model, its coverage and other stored models', async () => {
    const { view, line } = await openWith({
      model: 'fixture-embed-a', chunkCount: 96, fileCount: 95,
      otherModels: [{ model: 'fixture-embed-b', chunkCount: 12, fileCount: 10 }],
    });
    await expect.poll(() => line.innerText()).toBe(
      'Semantic search: 95 of 100 files with text embedded with fixture-embed-a. Also stored: fixture-embed-b (10 files).',
    );
    await expectCleanRender(view);
  });

  it('says what is needed when nothing is embedded', async () => {
    const { view, line } = await openWith({ model: null, chunkCount: 0, fileCount: 0, otherModels: [] });
    await expect.poll(() => line.innerText()).toContain('no files embedded yet');
    await expectCleanRender(view);
  });
});

describe('settings window — personal access token', () => {
  const validPat = { hasPat: true, expired: false, login: FIXTURE_USER, name: 'Test User' } as const;

  it('replaces a valid PAT in place without removing it first', async () => {
    const view = await harness.open('settings', { responses: { getPatStatus: validPat } });
    const patSection = view.page.locator('.section', { has: view.page.getByRole('heading', { name: 'GitHub Access — Personal Access Token' }) });
    await patSection.getByRole('button', { name: 'Update token' }).click();
    await patSection.getByLabel('Enter the new token to replace your current PAT').fill('fixture-new-pat-not-real');
    await patSection.getByRole('button', { name: 'Update', exact: true }).click();
    await expect.poll(async () => (await view.calls('savePat')).map((c) => c.args[0])).toEqual([
      'fixture-new-pat-not-real',
    ]);
    expect(await view.calls('deletePat')).toEqual([]);
    await expectCleanRender(view);
  });

  it('cancels an update without saving', async () => {
    const view = await harness.open('settings', { responses: { getPatStatus: validPat } });
    const patSection = view.page.locator('.section', { has: view.page.getByRole('heading', { name: 'GitHub Access — Personal Access Token' }) });
    await patSection.getByRole('button', { name: 'Update token' }).click();
    await patSection.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => patSection.getByRole('button', { name: 'Update token' }).isEnabled()).toBe(true);
    expect(await patSection.getByLabel('Enter the new token to replace your current PAT').count()).toBe(0);
    expect(await view.calls('savePat')).toEqual([]);
    await expectCleanRender(view);
  });
});

describe('settings window — GitHub accounts', () => {
  it('shows each account with its usage and the owner → account mapping', async () => {
    const view = await harness.open('settings');
    const { page } = view;
    await expect.poll(() => page.locator('body').innerText()).toContain('acme-labs');
    await expect.poll(() => page.getByLabel('Account for acme-labs').inputValue()).toBe('test-user-work');
    await expectCleanRender(view);
  });

  it('lists a GHE.com account with its host and adds one with a PAT', async () => {
    const view = await harness.open('settings');
    const { page } = view;
    await expect.poll(() => page.locator('body').innerText()).toContain('fixture.ghe.com');
    await expect.poll(() => page.locator('body').innerText()).toContain('@fixture-bob');

    await page.getByLabel('GHE.com host').fill('new.ghe.com');
    await page.getByLabel('GHE.com personal access token').fill('fixture-token-not-real');
    await page.getByRole('button', { name: 'Add GHE.com account' }).click();
    await expect.poll(async () => (await view.calls('addGitHubHostAccount')).map((c) => c.args)).toEqual([
      ['new.ghe.com', 'fixture-token-not-real'],
    ]);
    await expectCleanRender(view);
  });

  it('replaces the token of a GHE.com account in place and keeps the account', async () => {
    const view = await harness.open('settings');
    const { page } = view;
    await expect.poll(() => page.locator('body').innerText()).toContain('@fixture-bob');
    // Only the GHE.com account has a PAT of its own to update.
    await expect.poll(() => page.getByRole('button', { name: 'Update token' }).count()).toBe(1);
    await page.getByRole('button', { name: 'Update token' }).click();
    await page.getByLabel('New personal access token for fixture-bob@fixture.ghe.com').fill('fixture-new-ghe-token-not-real');
    await page.getByRole('button', { name: 'Update', exact: true }).click();
    await expect.poll(async () => (await view.calls('updateGitHubHostAccountPat')).map((c) => c.args)).toEqual([
      ['fixture-bob@fixture.ghe.com', 'fixture-new-ghe-token-not-real'],
    ]);
    expect(await view.calls('removeGitHubAccount')).toEqual([]);
    expect(await view.calls('addGitHubHostAccount')).toEqual([]);
    await expectCleanRender(view);
  });

  it('shows why a GHE.com token update was refused and keeps the form open', async () => {
    const view = await harness.open('settings', {
      responses: { updateGitHubHostAccountPat: { ok: false, error: 'This token belongs to someone-else, but this account is fixture-bob' } },
    });
    const { page } = view;
    await expect.poll(() => page.getByRole('button', { name: 'Update token' }).count()).toBe(1);
    await page.getByRole('button', { name: 'Update token' }).click();
    await page.getByLabel('New personal access token for fixture-bob@fixture.ghe.com').fill('fixture-wrong-user-token');
    await page.getByRole('button', { name: 'Update', exact: true }).click();
    await expect.poll(() => page.locator('body').innerText()).toContain('This token belongs to someone-else');
    expect(await page.getByLabel('New personal access token for fixture-bob@fixture.ghe.com').count()).toBe(1);
    await expectCleanRender(view);
  });

  it('cancels a GHE.com token update without saving', async () => {
    const view = await harness.open('settings');
    const { page } = view;
    await expect.poll(() => page.getByRole('button', { name: 'Update token' }).count()).toBe(1);
    await page.getByRole('button', { name: 'Update token' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    expect(await page.getByLabel('New personal access token for fixture-bob@fixture.ghe.com').count()).toBe(0);
    expect(await view.calls('updateGitHubHostAccountPat')).toEqual([]);
    await expectCleanRender(view);
  });

  it('adds another account through the device flow without replacing the primary', async () => {
    const view = await harness.open('settings');
    await view.page.getByRole('button', { name: 'Add GitHub account' }).click();
    await expect.poll(async () => (await view.calls('startGitHubOAuth')).map((c) => c.args[0])).toEqual([
      { additional: true },
    ]);
    await expectCleanRender(view);
  });

  it('saves a per-account Copilot budget', async () => {
    const view = await harness.open('settings');
    const input = view.page.getByLabel('Monthly Copilot budget for test-user-work');
    await input.fill('7500');
    await input.locator('xpath=following-sibling::button').click();
    await expect.poll(async () => (await view.calls('setGitHubAccountBudget')).map((c) => c.args)).toEqual([
      ['test-user-work', 7500],
    ]);
    await expectCleanRender(view);
  });
});

describe('about window', () => {
  it('shows the version and opens the repository link through the shell', async () => {
    const view = await harness.open('about');
    const { page } = view;
    await expect.poll(() => page.locator('body').innerText()).toContain('9.9.9-fixture');
    await page.getByText('Open the GitHub repository').click();
    await expect.poll(async () => (await view.calls('shellOpenUrl')).map((c) => c.args[0])).toEqual([
      'https://example.invalid/jarvis',
    ]);
    await expectCleanRender(view);
  });
});
