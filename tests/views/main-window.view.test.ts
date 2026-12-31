/**
 * Main window (index.html) rendered in headless Chromium against the fake
 * window.jarvis API. Covers every top-level tab and the Setup tab's step panels.
 */
import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright';
import type { AgentSession, CopilotUsage, GitHubAccountInfo, GitHubAccountUsage } from '../../src/plugins/types';
import { useViewHarness, type OpenedView, type OpenViewOptions } from './harness/view-harness';
import {
  GROUP_ACME,
  RUDDR_UNLINKED_PROJECT,
  GROUP_GLOBEX,
  AOE_OFFLINE_SNAPSHOT,
  AOE_PR_SNAPSHOT,
  MERGED_AOE_SNAPSHOT,
  NO_SESSIONS_SNAPSHOT,
  ORG_ACME,
  ORG_GLOBEX,
  REPO_HAMMOCK,
  REPO_ROCKET,
} from './harness/fixtures';

const harness = useViewHarness();

function tab(page: Page, name: RegExp) {
  return page.locator('.tab-bar').getByRole('button', { name });
}

async function expectCleanRender(view: OpenedView): Promise<void> {
  expect(view.errors, 'page errors / console.error output').toEqual([]);
  expect(view.blockedRequests, 'requests that tried to leave the harness').toEqual([]);
}

describe('main window — tabs', () => {
  it('opens on the Repo Dashboard with the fixture repos and status bar', async () => {
    const view = await harness.open('index');
    const { page } = view;

    await expect.poll(() => page.locator('.dash-repo-name').allInnerTexts()).toEqual(
      expect.arrayContaining(['rocket-sled', 'anvil-api', 'hammock']),
    );
    await expect.poll(() => page.locator('body').innerText()).toContain('OAuth 4,321/5,000');
    expect(await view.calls('dashboardGetSummary')).toHaveLength(1);
    await expectCleanRender(view);
  });

  it('dismisses a repo from the attention list and restores it from the footer', async () => {
    const view = await harness.open('index');
    const { page } = view;

    // The fixture's already-dismissed repo is only in the collapsed footer.
    await expect.poll(() => page.locator('.dash-dismissed-toggle').innerText()).toContain('1 dismissed repo');
    expect(await page.locator('.dash-repo-name').allInnerTexts()).not.toContain('doodles');

    await page.locator('.dash-repo-summary', { hasText: 'anvil-api' }).click();
    await page.locator('.dash-action-btn-dismiss').click();
    expect((await view.calls('dashboardSetRepoDismissed')).map((c) => c.args)).toEqual([[expect.stringContaining('anvil-api'), true]]);
    await expect.poll(() => page.locator('.dash-repo-name').allInnerTexts()).not.toContain('anvil-api');
    await expect.poll(() => page.locator('.dash-dismissed-toggle').innerText()).toContain('2 dismissed repos');

    await page.locator('.dash-dismissed-toggle').click();
    await page.locator('.dash-dismissed-item', { hasText: 'doodles' }).getByRole('button', { name: 'Restore' }).click();
    expect((await view.calls('dashboardSetRepoDismissed')).at(-1)?.args).toEqual([expect.stringContaining('doodles'), false]);
    await expectCleanRender(view);
  });

  const tabs: Array<{ name: RegExp; expected: string[]; loadedBy: Parameters<OpenedView['calls']>[0] }> = [
    { name: /Groups Dashboard/, expected: [GROUP_ACME, GROUP_GLOBEX, 'My Ruddr hours', RUDDR_UNLINKED_PROJECT, 'in 4 wks'], loadedBy: 'groupsList' },
    { name: /Agent Sessions/, expected: ['Teach the rocket sled to brake'], loadedBy: 'getActiveSessions' },
    { name: /Browser/, expected: ['Browser Skills', 'Fixture weather check'], loadedBy: 'browserListSkills' },
    { name: /Setup/, expected: ['GitHub Account', 'Local Repositories', 'Groups', 'Ollama AI', 'Claude AI'], loadedBy: 'getGitHubOAuthStatus' },
    { name: /Dismissed/, expected: ['Auto-Dismissed Notifications', 'Bump fixture-lib from 0.9.0 to 1.0.0'], loadedBy: 'listAutoDismissLog' },
  ];

  for (const t of tabs) {
    it(`renders the ${t.name.source} tab`, async () => {
      const view = await harness.open('index');
      await tab(view.page, t.name).click();
      await expect.poll(() => view.page.locator('.tab-active').innerText()).toMatch(t.name);
      for (const text of t.expected) {
        await expect.poll(() => view.page.locator('.container').innerText(), { message: text }).toContain(text);
      }
      expect((await view.calls(t.loadedBy)).length).toBeGreaterThan(0);
      await expectCleanRender(view);
    });
  }

  it('expands a dashboard repo to show its notifications', async () => {
    const view = await harness.open('index');
    const { page } = view;
    await page.locator('.dash-repo-summary', { hasText: 'rocket-sled' }).click();
    await expect.poll(() => page.locator('.dash-notif-title').allInnerTexts()).toContain('Add turbo boost to the sled launcher');
    expect((await view.calls('listNotificationsForRepo')).map((c) => c.args[0])).toContain(REPO_ROCKET);
    await expectCleanRender(view);
  });

  it('opens the CI health panel to the right of the dashboard without hiding it', async () => {
    const view = await harness.open('index');
    const { page } = view;
    await page.getByRole('button', { name: /CI health/ }).click();
    await expect.poll(() => page.locator('.ci-health-panel').innerText()).toContain('Launch tests');
    expect(await page.locator('.ci-health-panel').innerText()).toContain('Getting slower');
    await expect(page.locator('.dash-repo-list').isVisible()).resolves.toBe(true);
    // Only 7 days of runs are cached, so the panel states that and offers no other window.
    expect(await page.locator('.ci-health-panel h3').innerText()).toContain('last 7 days');
    expect(await page.locator('.ci-health-panel').innerText()).not.toContain('30 days');
    await expectCleanRender(view);
  });

  it('filters the repo list to a workflow when a CI health row is clicked', async () => {
    const view = await harness.open('index');
    const { page } = view;
    await page.getByRole('button', { name: /CI health/ }).click();
    const row = page.locator('.ci-health-row', { hasText: 'Launch tests' }).first();
    await row.click();
    await expect.poll(() => page.locator('.dash-ci-focus').innerText()).toContain('Launch tests');
    await expect.poll(() => page.locator('.dash-repo-name').allInnerTexts()).toEqual(['rocket-sled']);
    // The repo is expanded and only the focused workflow's notifications show.
    await expect.poll(() => page.locator('.dash-notif-group-name').allInnerTexts()).toEqual([expect.stringContaining('Launch tests')]);
    expect(await page.locator('.dash-notif-list').innerText()).not.toContain('turbo boost');

    await row.click();
    await expect.poll(() => page.locator('.dash-ci-focus').count()).toBe(0);
    await expect.poll(() => page.locator('.dash-repo-name').allInnerTexts()).toEqual(
      expect.arrayContaining(['rocket-sled', 'anvil-api', 'hammock']),
    );
    await expectCleanRender(view);
  });
});

describe('main window — Setup tab panels', () => {
  async function openSetup(opts?: Parameters<typeof harness.open>[1]) {
    const view = await harness.open('index', opts);
    await tab(view.page, /Setup/).click();
    return view;
  }

  /** Picks an item in the Setup menu; its panel opens by itself. */
  const setupTab = (page: OpenedView['page'], name: RegExp) => page.locator('.setup-menu').getByRole('tab', { name });

  it('shows a state icon in every Setup menu tab and loads only the selected item', async () => {
    const view = await openSetup();
    const { page } = view;
    const menu = page.locator('.setup-menu');
    await expect.poll(() => menu.getByRole('tab').count()).toBe(7);
    await expect.poll(() => menu.locator('.setup-menu-icon-completed').count()).toBeGreaterThan(0);
    await expect.poll(() => page.locator('#github-step').count()).toBe(1);
    expect(await page.locator('#groups-step').count()).toBe(0);

    await setupTab(page, /^Groups/).click();
    await expect.poll(() => page.locator('#groups-step').count()).toBe(1);
    expect(await page.locator('#github-step').count()).toBe(0);
    expect(await setupTab(page, /^Groups/).getAttribute('aria-selected')).toBe('true');
    await expectCleanRender(view);
  });

  it('drills from Repository Discovery into an org and its repos', async () => {
    const view = await openSetup();
    const { page } = view;
    await page.getByText('Repository Discovery').click();
    await expect.poll(() => page.locator('.container').innerText()).toContain(ORG_GLOBEX);
    await page.getByText(ORG_ACME, { exact: true }).first().click();
    await expect.poll(() => page.locator('.container').innerText()).toContain('anvil-api');
    expect((await view.calls('listReposForOrg')).map((c) => c.args[0])).toEqual([ORG_ACME]);
    await expectCleanRender(view);
  });

  it('opens the local repositories browser for the configured folder', async () => {
    const view = await openSetup();
    await setupTab(view.page, /^Local Repositories/).click();
    await expect.poll(() => view.page.locator('.container').innerText()).toContain(ORG_GLOBEX);
    expect(await view.calls('localListReposForFolder')).toHaveLength(1);
    await expectCleanRender(view);
  });

  it('opens branch cleanup to the right of the repo list and requires confirmation before pruning', async () => {
    const view = await openSetup();
    const { page } = view;
    await setupTab(page, /^Local Repositories/).click();
    await page.getByText(ORG_ACME, { exact: true }).first().click();
    await page.getByText('Clean up branches…').first().click();
    await expect.poll(() => page.locator('#branch-prune-panel').innerText()).toContain('feature/turbo-boost');
    // The repo list stays visible next to the new panel.
    expect(await page.locator('.repo-panel').count()).toBe(3);
    expect(await view.calls('localPrune')).toHaveLength(0);

    await page.locator('#branch-prune-panel button', { hasText: 'Prune all' }).click();
    const confirm = page.locator('.prune-confirm');
    await expect.poll(() => confirm.innerText()).toContain('Delete 3 branches?');
    expect(await confirm.innerText()).toContain('rocket-sled-turbo');
    expect(await view.calls('localPrune')).toHaveLength(0);

    await confirm.getByRole('button', { name: 'Cancel' }).click();
    expect(await view.calls('localPrune')).toHaveLength(0);
    await expectCleanRender(view);
  });

  it('lists scanned secrets', async () => {
    const view = await openSetup();
    await setupTab(view.page, /^Secrets/).click();
    await expect.poll(() => view.page.locator('.container').innerText()).toContain('FIXTURE_DEPLOY_KEY');
    await expectCleanRender(view);
  });

  it('opens the groups panel', async () => {
    const view = await openSetup();
    await setupTab(view.page, /^Groups/).click();
    await expect.poll(() => view.page.locator('.groups-layout').innerText()).toContain(GROUP_GLOBEX);
    await expectCleanRender(view);
  });

  it('opens the Ollama panel with the available models', async () => {
    const view = await openSetup();
    await setupTab(view.page, /^Ollama AI/).click();
    await expect.poll(() => view.page.locator('.container').innerText()).toContain('tiny-fixture:1b');
    await expectCleanRender(view);
  });

  it('opens the Claude panel and refreshes its usage', async () => {
    const view = await openSetup();
    await setupTab(view.page, /^Claude AI/).click();
    await expect.poll(async () => (await view.calls('getClaudeRateLimit')).length).toBeGreaterThan(1);
    await expectCleanRender(view);
  });
});

describe('main window — Agent of Empires setup', () => {
  const URL = 'http://10.0.0.4:8090';
  const NOT_SET_UP = { state: 'not_configured', url: null, hasToken: false } as const;
  const paste = (page: Page, label: string, text: string) => page.getByLabel(label).evaluate((input, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text', value);
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);

  it('leads from the hint in Agent Sessions to the card, where a pasted snippet fills both fields', async () => {
    const view = await harness.open('index', {
      responses: {
        getActiveSessions: NO_SESSIONS_SNAPSHOT, getAoeStatus: NOT_SET_UP,
        saveAoeSettings: { state: 'offline', url: URL, hasToken: true },
      },
    });
    const { page } = view;
    await tab(page, /Agent Sessions/).click();
    await page.getByRole('button', { name: /Set it up/ }).click();
    await expect.poll(() => page.locator('#aoe-step').innerText()).toContain('Not set up');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    expect(await save.isDisabled()).toBe(true);
    expect(await page.getByRole('button', { name: 'Disconnect' }).count()).toBe(0);

    await paste(page, 'Address', `"agentOfEmpires": {\n  "url": "${URL}",\n  "token": "fixture-token"\n}`);
    await expect.poll(() => page.getByLabel('Address').inputValue()).toBe(URL);
    expect(await page.getByLabel('Token').inputValue()).toBe('fixture-token');
    expect(await view.calls('saveAoeSettings')).toEqual([]);

    await save.click();
    await expect.poll(() => page.locator('.aoe-message').innerText()).toContain('Saved.');
    expect((await view.calls('saveAoeSettings')).map((c) => c.args)).toEqual([[URL, 'fixture-token', '', '']]);
    expect(await page.locator('#aoe-step').innerText()).toContain('Not reachable');
    expect(await page.getByLabel('Token').inputValue()).toBe('');

    // The last sweep was before the save, but the hint must not ask for a setup that is done.
    await tab(page, /Agent Sessions/).click();
    await expect.poll(() => page.locator('.as-pills').count()).toBe(1);
    expect(await page.locator('.as-hint').count()).toBe(0);
    await expectCleanRender(view);
  });

  it('dims AoE sessions while the VM is down, except ready ones, and remembers the filters', async () => {
    const view = await harness.open('index', { responses: { getActiveSessions: AOE_OFFLINE_SNAPSHOT } });
    const { page } = view;
    await tab(page, /Agent Sessions/).click();
    await expect.poll(() => page.locator('.as-row').count()).toBe(2);
    expect(await page.locator('.as-row--dimmed').count()).toBe(1);
    expect(await page.locator('.as-row--ready.as-row--dimmed').count()).toBe(0);

    await page.getByRole('button', { name: /^No PR yet/ }).click();
    await expect.poll(() => page.locator('.as-row').count()).toBe(1);
    expect(await page.locator('.as-row').innerText()).toContain('Polish the rocket nozzle');
    await expect.poll(async () => JSON.parse(await page.evaluate(() => localStorage.getItem('active-sessions-filters') ?? '{}')).stateFilter).toBe('no_pr');
    await expectCleanRender(view);
  });

  it('shows the values of the GitHub rate-limit chart on hover, with the lowest value marked', async () => {
    const view = await harness.open('index');
    const { page } = view;
    await page.locator('.bg-status-ratelimit .bg-status-rate-limit').first().click();
    const plot = page.locator('.bg-apiu-token .bg-sparkline-plot').first();
    await expect.poll(() => plot.count()).toBe(1);
    expect(await plot.locator('.bg-sparkline-low').count()).toBeGreaterThan(0);
    expect(await plot.locator('.bg-sparkline-lowlabel').innerText()).toMatch(/^↓ [\d,.]+$/);
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + box.width - 10, box.y + box.height / 2);
    await expect.poll(() => plot.locator('.bg-sparkline-tip').innerText()).toContain('Lowest');
    await page.mouse.move(box.x + box.width / 2, box.y - 40);
    await expect.poll(() => plot.locator('.bg-sparkline-tip').count()).toBe(0);
    await expectCleanRender(view);
  });

  it('says on the card how many of the sessions are merged, also when that is known later', async () => {
    const connected = { state: 'connected', url: URL, hasToken: true, sessionCount: 4 } as const;
    const view = await harness.open('index', {
      responses: { getActiveSessions: NO_SESSIONS_SNAPSHOT, getAoeStatus: connected, saveAoeSettings: connected },
    });
    const { page } = view;
    await tab(page, /Setup/).click();
    await page.locator('.setup-menu').getByRole('tab', { name: /^Agent of Empires/ }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => page.locator('.aoe-message').innerText()).toBe('Connected: 4 sessions. Saved.');

    await view.emit('onActiveSessionsUpdated', MERGED_AOE_SNAPSHOT);
    await expect.poll(() => page.locator('.aoe-message').innerText()).toBe('Connected: 4 sessions, 1 merged. Saved.');
    expect(await page.locator('#aoe-step').innerText()).toContain(`4 sessions, 1 merged on ${URL}`);
    await expectCleanRender(view);
  });

  it('marks a PR with new review comments, and opens the oldest', async () => {
    const view = await harness.open('index');
    await tab(view.page, /Agent Sessions/).click();
    await view.page.getByRole('button', { name: '2 new comments' }).click();
    await expect.poll(async () => (await view.calls('openUrl')).map((c) => c.args[0])).toEqual([expect.stringMatching(/\/pull\/77#discussion_r1$/)]);
    expect(await view.page.locator('.as-chip--comments').count()).toBe(1);
    await expectCleanRender(view);
  });

  it('shows what an Agent of Empires session cost, as an estimate', async () => {
    const view = await harness.open('index');
    await tab(view.page, /Agent Sessions/).click();
    await view.page.getByRole('button', { name: /^AoE/ }).click();
    const chip = view.page.locator('.as-chip--model');
    await expect.poll(() => chip.allInnerTexts()).toEqual(['claude-sonnet-5.5 +1 · ~$4.10']);
    const title = await chip.getAttribute('title');
    expect(title).toContain('Estimated at API list prices from 3.2M tokens — not a bill');
    expect(title).toContain('Sub-agents included. Calculated ');
    await expectCleanRender(view);
  });

  it('shows what the pull request of an Agent of Empires session cost, with the days on hover', async () => {
    const view = await harness.open('index', { responses: { getActiveSessions: AOE_PR_SNAPSHOT } });
    await tab(view.page, /Agent Sessions/).click();
    const chip = view.page.locator('.as-chip--pr-cost');
    await expect.poll(() => chip.allInnerTexts()).toEqual(['PR ~$4.10 + EUR 1.23* VM']);
    const title = await chip.getAttribute('title');
    expect(title).toContain('2 sessions, deleted ones included');
    expect(title).toContain('~$1.50 · VM EUR 0.40*');
    expect(title).toContain('~$1.50 · VM not known');
    await expectCleanRender(view);

    // Without stored costs there is nothing to show.
    await view.emit('onActiveSessionsUpdated', { ...AOE_PR_SNAPSHOT, entries: [{ ...AOE_PR_SNAPSHOT.entries[0], prCost: null }] });
    await expect.poll(() => chip.count()).toBe(0);
  });

  it('counts only open sessions in Agent Sessions', async () => {
    const view = await harness.open('index', { responses: { getActiveSessions: MERGED_AOE_SNAPSHOT } });
    await tab(view.page, /Agent Sessions/).click();
    const pill = view.page.getByRole('button', { name: /^AoE/ });
    await expect.poll(async () => (await pill.innerText()).replace(/\s+/g, ' ')).toBe('AoE 0');
    await expectCleanRender(view);
  });

  it('keeps the hint away once dismissed, and never shows it when set up', async () => {
    const view = await harness.open('index', { responses: { getActiveSessions: NO_SESSIONS_SNAPSHOT } });
    await tab(view.page, /Agent Sessions/).click();
    await view.page.getByRole('button', { name: /Dismiss the Agent of Empires hint/ }).click();
    await expect.poll(() => view.page.locator('.as-hint').count()).toBe(0);
    await tab(view.page, /Setup/).click();
    await tab(view.page, /Agent Sessions/).click();
    await expect.poll(() => view.page.locator('.as-pills').count()).toBe(1);
    expect(await view.page.locator('.as-hint').count()).toBe(0);

    const configured = await harness.open('index');
    await tab(configured.page, /Agent Sessions/).click();
    await expect.poll(() => configured.page.locator('.as-pills').count()).toBe(1);
    expect(await configured.page.locator('.as-hint').count()).toBe(0);
  });

  it('shows why a save failed and keeps what was typed', async () => {
    const view = await harness.open('index', { responses: { saveAoeSettings: { ok: false, error: 'Enter the token again: fixture' } } });
    const { page } = view;
    await tab(page, /Setup/).click();
    await page.locator('.setup-menu').getByRole('tab', { name: /^Agent of Empires/ }).click();
    const save = page.getByRole('button', { name: 'Save', exact: true });
    expect(await save.isEnabled()).toBe(true);
    // The stored token belongs to the old address.
    await page.getByLabel('Address').fill('http://10.0.0.5:8090');
    await expect.poll(() => save.isDisabled()).toBe(true);
    expect(await page.getByLabel('Token').getAttribute('placeholder')).toContain('again');
    await page.getByLabel('Token').fill('fixture-token');
    await save.click();
    await expect.poll(() => page.locator('.aoe-message--error').innerText()).toBe('Enter the token again: fixture');
    expect(await page.getByLabel('Address').inputValue()).toBe('http://10.0.0.5:8090');
    expect(await page.locator('#aoe-step').innerText()).toContain('Connected');
    await expectCleanRender(view);
  });

  it('starts the machine from Agent Sessions and shows what it is doing or what went wrong', async () => {
    const sources = { ...NO_SESSIONS_SNAPSHOT.sources, aoe: { ok: true, count: 0, offline: true, startable: 'vm' as const } };
    const view = await harness.open('index', {
      responses: { getActiveSessions: { ...NO_SESSIONS_SNAPSHOT, sources }, startAoe: { ok: false, error: 'Fixture: no capacity' } },
    });
    const { page } = view;
    await tab(page, /Agent Sessions/).click();
    expect(await view.calls('startAoe')).toEqual([]);
    await page.getByRole('button', { name: 'Start VM' }).click();
    await expect.poll(() => page.locator('.as-start').innerText()).toContain('Fixture: no capacity');
    expect(await view.calls('startAoe')).toHaveLength(1);
    await expectCleanRender(view);
  });

  it('starts the VPN from the card and then shows the connection', async () => {
    const offline = { state: 'offline', url: URL, hasToken: true, vpn: 'work-vpn' } as const;
    const view = await harness.open('index', { responses: { getAoeStatus: offline, startAoe: { ...offline, state: 'connected', sessionCount: 3 } } });
    const { page } = view;
    await tab(page, /Setup/).click();
    await page.locator('.setup-menu').getByRole('tab', { name: /^Agent of Empires/ }).click();
    expect(await page.getByLabel('VPN connection').inputValue()).toBe('work-vpn');
    await page.getByRole('button', { name: 'Connect VPN' }).click();
    await expect.poll(() => page.locator('#aoe-step').innerText()).toContain('3 sessions');
    expect(await page.getByRole('button', { name: 'Connect VPN' }).count()).toBe(0);
    await expectCleanRender(view);
  });

  it('disconnects', async () => {
    const view = await harness.open('index');
    const { page } = view;
    await tab(page, /Setup/).click();
    await page.locator('.setup-menu').getByRole('tab', { name: /^Agent of Empires/ }).click();
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await expect.poll(() => page.locator('#aoe-step').innerText()).toContain('Not set up');
    expect(await page.getByLabel('Address').inputValue()).toBe('');
    await expectCleanRender(view);
  });
});

describe('main window — Agent of Empires VM badge', () => {
  const badge = (page: Page) => page.locator('.bg-status-aoe-vm');

  it('shows the power state, and asks for the costs only on hover', async () => {
    const view = await harness.open('index');
    await expect.poll(() => badge(view.page).locator('.bg-status-rate-limit').innerText()).toContain('VM running');
    const costCalls = async () => (await view.calls('getAoeVmCosts')).length;
    expect(await costCalls()).toBe(0);
    await badge(view.page).hover();
    await expect.poll(() => badge(view.page).locator('tfoot').innerText()).toContain('21.10');
    expect(await badge(view.page).locator('tbody tr').count()).toBe(3);
    expect(await badge(view.page).locator('.bg-status-claude-pop').innerText()).toContain('72 hours');
    expect(await costCalls()).toBe(1);
    await expectCleanRender(view);
  });

  it('keeps the flyout inside a narrow window', async () => {
    const view = await harness.open('index', { viewport: { width: 1000, height: 700 } });
    await badge(view.page).hover();
    await expect.poll(() => badge(view.page).locator('tfoot').innerText()).toContain('21.10');
    const box = await badge(view.page).locator('.bg-status-claude-pop').boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(1000);
  });

  it('is not there without a VM', async () => {
    const view = await harness.open('index', { responses: { getAoeVmStatus: null } });
    await expect.poll(() => view.page.locator('.bg-status-copilot').count()).toBe(1);
    await expect.poll(async () => (await view.calls('getAoeVmStatus')).length).toBeGreaterThan(0);
    expect(await badge(view.page).count()).toBe(0);
  });

  it('keeps the power state when the costs cannot be read', async () => {
    const view = await harness.open('index', { responses: { getAoeVmCosts: { ok: false, error: 'fixture failure' } } });
    await badge(view.page).hover();
    await expect.poll(() => badge(view.page).locator('.bg-status-claude-pop').innerText()).toContain('Costs: fixture failure');
    expect(await badge(view.page).locator('.bg-status-rate-limit').innerText()).toContain('VM running');
  });

  it('says so when there are no costs yet, and when the power state cannot be read', async () => {
    const view = await harness.open('index', {
      responses: {
        getAoeVmStatus: { name: 'vm-example', power: null, error: 'Run "az login"', checkedAt: '2030-01-16T12:00:00.000Z' },
        getAoeVmCosts: { days: [{ date: '2030-01-16', incomplete: true }], tables: [], fetchedAt: '2030-01-16T12:00:00.000Z' },
      },
    });
    await badge(view.page).hover();
    const flyout = badge(view.page).locator('.bg-status-claude-pop');
    await expect.poll(() => flyout.innerText()).toContain('no costs for the last');
    expect(await flyout.innerText()).toContain('Run "az login"');
  });
});

describe('main window — Copilot flyout', () => {
  it('stacks the other accounts below the primary one', async () => {
    const view = await harness.open('index');
    const flyout = view.page.locator('.bg-status-copilot .bg-status-claude-pop');
    await expect.poll(() => flyout.textContent()).toContain('@test-user-work');

    const text = (await flyout.textContent()) ?? '';
    // Primary first, then the other accounts with their own usage and budget.
    expect(text.indexOf('@test-user')).toBeLessThan(text.indexOf('@test-user-work'));
    expect(text).toContain('4,200 / 5,000 AIC');
    expect(text).toContain('@fixture-bob');
    expect(text).toContain('fixture.ghe.com');
    // The badge says how many more accounts it covers.
    expect(await view.page.locator('.bg-status-copilot .bg-status-rate-limit').innerText()).toContain('+2');
    await expectCleanRender(view);
  });

  it('keeps the single-account flyout unchanged when there are no other accounts', async () => {
    const view = await harness.open('index', { responses: { getGitHubAccountsUsage: { ok: true, usage: [] } } });
    const flyout = view.page.locator('.bg-status-copilot .bg-status-claude-pop');
    await expect.poll(() => flyout.textContent()).toContain('AIC');
    expect(await flyout.textContent()).not.toContain('@');
    expect(await view.page.locator('.bg-status-copilot .bg-status-rate-limit').innerText()).not.toContain('+');
    await expectCleanRender(view);
  });
});

/** A tracked account plus a usage result for it, shaped like `getGitHubAccountsUsage` entries. */
function accountUsage(
  login: string,
  usage: Partial<CopilotUsage>,
  account: Partial<GitHubAccountInfo> = {},
): GitHubAccountUsage {
  const d = new Date();
  return {
    account: {
      id: login, host: 'github.com', login, avatarUrl: null, isPrimary: false, sources: ['gh-cli'], ghActive: false, ...account,
    },
    usage: {
      configured: true, source: 'gh-cli', login, plan: 'business', entitlementCredits: 1000,
      year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, resetsAt: Math.floor(Date.now() / 1000) + 86_400 * 10,
      creditsUsed: 100, includedCreditsUsed: 100, billedCredits: 0, billedAmountUsd: 0, byModel: [],
      budgetCredits: null, projectedCredits: null, fetchedAt: d.toISOString(),
      ...usage,
    },
  };
}

describe('main window — Copilot flyout content', () => {
  async function openFlyout(others: GitHubAccountUsage[]) {
    const view = await harness.open('index', { responses: { getGitHubAccountsUsage: { ok: true, usage: others } } });
    const flyout = view.page.locator('.bg-status-copilot .bg-status-claude-pop');
    const badge = view.page.locator('.bg-status-copilot .bg-status-rate-limit');
    return { view, flyout, badge };
  }
  const headers = (flyout: ReturnType<Page['locator']>) => flyout.locator('.bg-status-claude-account-head').allInnerTexts();

  it('lists every account once, primary first', async () => {
    const { view, flyout } = await openFlyout([
      accountUsage('work-account', {}),
      accountUsage('guest-account', {}),
    ]);
    await expect.poll(async () => (await headers(flyout)).length).toBe(3);
    expect((await headers(flyout)).map((h) => h.trim())).toEqual(['@test-user', '@work-account', '@guest-account']);
    await expectCleanRender(view);
  });

  it('does not repeat the account the main block already shows', async () => {
    // Same login, different case and as a "other" entry: must not be stacked a second time.
    const { view, flyout, badge } = await openFlyout([
      accountUsage('Test-User', {}),
      accountUsage('work-account', {}),
    ]);
    await expect.poll(async () => (await headers(flyout)).length).toBe(2);
    expect((await headers(flyout)).map((h) => h.trim())).toEqual(['@test-user', '@work-account']);
    expect(await badge.innerText()).toContain('+1');
    await expectCleanRender(view);
  });

  it('leaves out accounts without credentials', async () => {
    const { flyout, badge } = await openFlyout([
      accountUsage('no-credentials', { configured: false }),
      accountUsage('work-account', {}),
    ]);
    await expect.poll(() => flyout.textContent()).toContain('@work-account');
    expect(await flyout.textContent()).not.toContain('no-credentials');
    expect(await badge.innerText()).toContain('+1');
  });

  it('shows each account its own numbers: usage, budget left, plan and projection', async () => {
    const { flyout } = await openFlyout([
      accountUsage('work-account', {
        plan: 'enterprise', entitlementCredits: 175_000, creditsUsed: 4_200, includedCreditsUsed: 4_200,
        budgetCredits: 5_000, projectedCredits: 6_300,
      }),
    ]);
    const block = flyout.locator('.bg-status-claude-account').first();
    await expect.poll(() => block.textContent()).toContain('@work-account');
    const text = (await block.textContent()) ?? '';
    expect(text).toContain('4,200 / 5,000 AIC'); // the budget is the ceiling
    expect(text).toContain('84%');
    expect(text).toContain('800 AICof your budget'); // 5,000 - 4,200
    expect(text).not.toContain('Billed'); // the plan covers it all, so no Included / Billed split
    expect(text).toContain('6,300 AIC'); // projection
    expect(text).toContain('126% of budget');
    // The primary's numbers must not leak into this block.
    expect(text).not.toContain('120');
  });

  it('colours each account by its own level and the badge by the worst one', async () => {
    const { flyout, badge } = await openFlyout([
      accountUsage('over-budget', { creditsUsed: 1_200, includedCreditsUsed: 1_000, billedCredits: 200, budgetCredits: 1_000 }),
      accountUsage('fine', { creditsUsed: 10 }),
    ]);
    const over = flyout.locator('.bg-status-claude-account', { hasText: '@over-budget' });
    const fine = flyout.locator('.bg-status-claude-account', { hasText: '@fine' });
    await expect.poll(() => over.locator('.bg-status-claude-state--limited').count()).toBe(1);
    expect(await fine.locator('.bg-status-claude-state--available').count()).toBe(1);
    // Red: the worst account decides, although the primary itself is healthy.
    expect(await badge.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(244, 67, 54)');
  });

  it('shows a failing account as such without hiding the others', async () => {
    const { flyout } = await openFlyout([
      accountUsage('broken', { error: 'HTTP 403: nope', creditsUsed: 0 }),
      accountUsage('work-account', { creditsUsed: 55 }),
    ]);
    const broken = flyout.locator('.bg-status-claude-account', { hasText: '@broken' });
    await expect.poll(() => broken.textContent()).toContain('Check failed: HTTP 403: nope');
    expect(await broken.textContent()).toContain('No data');
    expect(await flyout.locator('.bg-status-claude-account', { hasText: '@work-account' }).textContent()).toContain('55 / 1,000 AIC');
  });

  it('opens the raw JSON of every account from the footer', async () => {
    const { view } = await openFlyout([
      accountUsage('work-account', {
        rawResponses: [{ endpoint: '/copilot_internal/user', status: 200, body: { copilot_plan: 'business', new_field: 'surprise' } }],
      }),
    ]);
    const button = view.page.locator('.bg-status-copilot').getByRole('button', { name: 'Raw JSON' });
    await view.page.locator('.bg-status-copilot').hover();
    await button.click();
    const dialog = view.page.getByRole('dialog', { name: 'Copilot usage raw responses' });
    await dialog.getByRole('tab', { name: '@work-account' }).click();
    await expect.poll(() => dialog.textContent()).toContain('GET /copilot_internal/user');
    expect(await dialog.textContent()).toContain('"new_field": "surprise"');
    await dialog.getByRole('tab', { name: '@test-user' }).click();
    await expect.poll(() => dialog.textContent()).toContain('fetched');
    expect(await dialog.textContent()).not.toContain('"new_field": "surprise"');
    await view.page.keyboard.press('Escape');
    await expect.poll(() => dialog.count()).toBe(0);
    await expectCleanRender(view);
  });

  it('runs the user report from the try-endpoints tab as the chosen account', async () => {
    const { view } = await openFlyout([accountUsage('work-account', {})]);
    await view.page.locator('.bg-status-copilot').hover();
    await view.page.locator('.bg-status-copilot').getByRole('button', { name: 'Raw JSON' }).click();
    const dialog = view.page.getByRole('dialog', { name: 'Copilot usage raw responses' });
    await dialog.getByRole('tab', { name: 'Try endpoints' }).click();
    await dialog.getByRole('button', { name: '@work-account' }).click();
    expect(await dialog.getByLabel('Endpoint', { exact: true }).inputValue()).toContain('/users/work-account/settings/billing/ai_credit/usage');
    await dialog.getByRole('button', { name: 'Run', exact: true }).click();
    await expect.poll(() => dialog.textContent()).toContain('Σ usageItems grossQuantity: 150.5 AIC');
    const calls = await view.calls('probeCopilotEndpoint');
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toBe('work-account');
    await expectCleanRender(view);
  });

  it('names the host of accounts that are not on github.com', async () => {
    const { flyout } = await openFlyout([
      accountUsage('bob', {}, { id: 'bob@corp.ghe.com', host: 'corp.ghe.com', sources: ['pat'] }),
      accountUsage('work-account', {}),
    ]);
    const ghe = flyout.locator('.bg-status-claude-account', { hasText: '@bob' });
    await expect.poll(() => ghe.textContent()).toContain('corp.ghe.com');
    expect(await flyout.locator('.bg-status-claude-account', { hasText: '@work-account' }).textContent()).not.toContain('.ghe.com');
  });
});

describe('main window — driving the fake API', () => {
  it('shows the sign-in flow when GitHub is not connected', async () => {
    const view = await harness.open('index', {
      responses: {
        getGitHubOAuthStatus: { authenticated: false },
        startGitHubOAuth: { userCode: 'FAKE-CODE', verificationUri: 'https://example.invalid/device' },
      },
    });
    const { page } = view;
    await tab(page, /Setup/).click();
    await page.getByRole('button', { name: 'Sign in with GitHub' }).click();
    await expect.poll(() => page.locator('.user-code').innerText()).toBe('FAKE-CODE');
    expect(await view.calls('startGitHubOAuth')).toHaveLength(1);
    await expectCleanRender(view);
  });

  it('shows an error banner with retry when an IPC call fails', async () => {
    const view = await harness.open('index', {
      responses: { listOrgs: { ok: false, error: 'fixture failure' } },
    });
    const { page } = view;
    await tab(page, /Setup/).click();
    await page.getByText('Repository Discovery').click();
    await expect.poll(() => page.locator('.container').innerText()).toContain('fixture failure');
    // The failure is logged on purpose by the view; only that line is expected.
    expect(view.errors.every((e) => e.includes('fixture failure'))).toBe(true);
  });

  it('filters Agent Sessions by source pill', async () => {
    const view = await harness.open('index');
    const { page } = view;
    await tab(page, /Agent Sessions/).click();
    const pills = page.locator('.as-pills');
    const row = page.getByText('Teach the rocket sled to brake');
    await expect.poll(() => row.count()).toBe(1);

    await pills.getByRole('button', { name: /Claude local/ }).click();
    await expect.poll(() => row.count()).toBe(0);
    await expect.poll(() => page.locator('.as-row').count()).toBe(2);
    expect(await page.locator('.as-list').innerText()).toContain('Add a retry queue to the anvil webhook worker');

    await pills.getByRole('button', { name: /Copilot cloud/ }).click();
    await expect.poll(() => row.count()).toBe(1);
    expect(await pills.getByRole('button', { name: /Copilot cloud/ }).getAttribute('aria-pressed')).toBe('true');

    // Clicking the active pill again clears the filter.
    await pills.getByRole('button', { name: /Copilot cloud/ }).click();
    expect(await pills.getByRole('button', { name: /^All/ }).getAttribute('aria-pressed')).toBe('true');
    await expectCleanRender(view);
  });

  it('shows tokens instead of a $0.00 cost when a session model has no known price', async () => {
    const view = await harness.open('index');
    const { page } = view;
    await tab(page, /Agent Sessions/).click();
    const list = page.locator('.as-list');
    await expect.poll(() => list.innerText()).toContain('claude-fixture-next · 2.4M tokens');
    expect(await list.innerText()).toContain('~$3.47');
    expect(await list.innerText()).not.toContain('$0.00');
    await expectCleanRender(view);
  });

  it('shows the active sessions in the status bar and the update time there and beside the filters', async () => {
    const view = await harness.open('index', { responses: { getActiveSessions: MERGED_AOE_SNAPSHOT } });
    const { page } = view;
    const badge = page.locator('.bg-status-sessions');
    await expect.poll(() => badge.locator('.bg-status-rate-limit').innerText()).toBe('🤖 0 active · 0 ready');
    expect(await page.locator('.bg-status-right > *').nth(1).getAttribute('class')).toContain('bg-status-sessions');

    const updated = await page.evaluate((at) => `Updated ${new Date(at).toLocaleString()}`, MERGED_AOE_SNAPSHOT.refreshedAt);
    const hover = badge.getByRole('tooltip');
    expect(await hover.isVisible()).toBe(false);
    await badge.hover();
    await expect.poll(() => hover.innerText()).toContain(updated);

    await tab(page, /Agent Sessions/).click();
    await expect.poll(() => page.locator('.as-updated').innerText()).toContain(updated);
    // At the right edge of the view, not next to the last filter.
    const edge = await page.locator('.as-toolbar').evaluate((el) =>
      el.getBoundingClientRect().right - el.querySelector('.as-updated')!.getBoundingClientRect().right);
    expect(edge).toBeLessThan(24);

    await page.getByRole('button', { name: 'Refresh agent sessions' }).click();
    await expect.poll(async () => (await view.calls('refreshActiveSessions')).length).toBe(1);
    await expectCleanRender(view);
  });

  it('reacts to push events from the main process', async () => {
    const view = await harness.open('index');
    const { page } = view;
    await expect.poll(() => tab(page, /Agent Sessions/).locator('.tab-badge').innerText()).toBe('1');

    const snapshot = await page.evaluate(() => window.jarvis.getActiveSessions());
    const delivered = await view.emit('onActiveSessionsUpdated', { ...snapshot, readyCount: 4 });
    expect(delivered).toBeGreaterThan(0);
    await expect.poll(() => tab(page, /Agent Sessions/).locator('.tab-badge').innerText()).toBe('4');
    expect(await page.locator('.bg-status-sessions-ready').innerText()).toBe('4 ready');

    await view.emit('onBackgroundStatus', 'Fixture background job finished');
    await expect.poll(() => page.locator('body').innerText()).toContain('Fixture background job finished');
    await expectCleanRender(view);
  });
});

describe('main window — Browser tab pairing token', () => {
  async function openBrowserTab(view: OpenedView) {
    await tab(view.page, /Browser/).click();
    const locator = view.page.getByRole('button', { name: '📋 Copy' });
    await expect.poll(() => locator.isEnabled()).toBe(true);
    // Hold on to the element itself: its label changes once clicked.
    const button = await locator.elementHandle();
    if (!button) throw new Error('pairing token Copy button not found');
    return button;
  }

  it('copies the token through the main-process clipboard', async () => {
    const view = await harness.open('index');
    const button = await openBrowserTab(view);
    await button.click();
    await expect.poll(() => button.innerText()).toContain('Copied');
    const calls = await view.calls('clipboardWriteText');
    expect(calls.map((c) => c.args)).toEqual([['fixture-token-not-a-secret']]);
    await expectCleanRender(view);
  });

  it('shows a failure state when the copy fails', async () => {
    const view = await harness.open('index', { responses: { clipboardWriteText: { ok: false, error: 'clipboard busy' } } });
    const button = await openBrowserTab(view);
    await button.click();
    await expect.poll(() => button.innerText()).toContain('Copy failed');
    await expectCleanRender(view);
  });
});

describe('main window — agent session cost', () => {
  const SESSION: AgentSession = {
    id: 43, agent_id: 1, agent_name: 'Workflow Failure Analyst', scope_type: 'repo', scope_value: 'acme/rocket-sled',
    status: 'completed', started_at: '2026-01-01T10:00:00Z', completed_at: '2026-01-01T10:05:00Z', summary: 'ok',
    findings: [{
      id: 1, session_id: 43, finding_type: 'investigate', subject: 'ci.yml', reason: 'Flaky step', pattern: null,
      action_type: 'none', action_data: null, approved: null, approved_at: null, executed_at: null, execution_error: null,
    }],
    provider: 'claude-agent-sdk', model: 'fixture-model', parent_session_id: 42, cost_usd: 0.4267,
  };

  async function openSession(session: AgentSession) {
    const view = await harness.open('index', {
      responses: { getSelectedOllamaModel: 'fixture-model:3b', agentsGetSession: session },
    });
    await view.emit('onOpenChat');
    await expect.poll(async () => {
      await view.emit('onAgentSessionComplete', { sessionId: 43 });
      return view.page.locator('.agent-approval-panel').count();
    }).toBe(1);
    return view;
  }

  it('shows what a Claude session cost next to its findings', async () => {
    const view = await openSession(SESSION);
    expect(await view.page.locator('.agent-session-cost').innerText()).toBe('Cost: $0.43');
    await expectCleanRender(view);
  });

  it('shows the cost when the session produced no findings, with sub-cent precision', async () => {
    const view = await openSession({ ...SESSION, findings: [], cost_usd: 0.0034 });
    expect(await view.page.locator('.agent-session-cost').innerText()).toBe('Cost: $0.0034');
  });

  it('shows no cost when none was reported', async () => {
    const view = await openSession({ ...SESSION, cost_usd: null });
    expect(await view.page.locator('.agent-session-cost').count()).toBe(0);
  });
});

describe('main window — agent analysis cancellation', () => {
  const STARTING = {
    sessionId: 42, agentName: 'Notification Triage', scopeType: 'repo', scopeValue: 'acme/rocket-sled',
    workflowRunCount: 3, workflowFilter: null, provider: 'ollama',
  };

  it('shows a stop control while an analysis streams and cancels the running session', async () => {
    const view = await harness.open('index', { responses: { getSelectedOllamaModel: 'fixture-model:3b' } });
    const { page } = view;

    await view.emit('onOpenChat');
    await expect.poll(async () => {
      await view.emit('onAgentSessionStarting', STARTING);
      return page.locator('.ec-agent-stop').count();
    }).toBe(1);

    await page.locator('.ec-agent-stop').click();
    await expect.poll(async () => (await view.calls('agentsCancel')).map((c) => c.args)).toEqual([[42]]);

    await view.emit('onAgentSessionCancelled', { sessionId: 42 });
    await expect.poll(() => page.locator('.ec-agent-stop').count()).toBe(0);
    await expectCleanRender(view);
  });
});

describe('main window — starting an Agent of Empires session', () => {
  const dialog = (page: Page) => page.getByRole('dialog', { name: 'Start an Agent of Empires session' });
  const prompt = (page: Page) => dialog(page).getByLabel('Prompt');
  const confirm = (page: Page) => dialog(page).getByRole('button', { name: /^(Start session|Try again)$/ });
  const START = /Start in aoe/;
  const offline = { state: 'offline' as const, repositories: [REPO_ROCKET, REPO_HAMMOCK], startable: 'vm' as const };

  async function openIssue(responses: OpenViewOptions['responses'] = {}) {
    const view = await harness.open('index', { responses });
    const row = view.page.locator('.dash-repo-row', { hasText: 'hammock' });
    await row.locator('.dash-repo-summary').click();
    await view.page.locator('.dash-notif-item', { hasText: 'Hammock swings' }).getByRole('button', { name: START }).click();
    return view;
  }
  async function openFree(responses: OpenViewOptions['responses'] = {}) {
    const view = await harness.open('index', { responses });
    await view.page.getByRole('button', { name: /Agent Sessions/ }).click();
    await view.page.getByRole('button', { name: /New aoe session/ }).click();
    return view;
  }

  it('starts from an issue only after the confirmation, with the prompt as the user left it', async () => {
    const view = await openIssue();
    const { page } = view;
    const text = await prompt(page).inputValue();
    expect(text).toContain(`https://github.com/${REPO_HAMMOCK}/issues/9003`);
    expect(text).toContain('"Hammock swings too far to the left"');
    expect(await dialog(page).innerText()).toContain(REPO_HAMMOCK);
    expect(await view.calls('startAoeSession')).toEqual([]);

    await prompt(page).fill('Shorten the ropes');
    await confirm(page).click();
    await expect.poll(() => dialog(page).innerText()).toContain(`Started in ${REPO_HAMMOCK}`);
    const calls = await view.calls('startAoeSession');
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toEqual({
      repository: REPO_HAMMOCK, title: '#9003 Hammock swings too far to the left', prompt: 'Shorten the ropes', attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    await dialog(page).getByRole('button', { name: /Open in aoe/ }).click();
    expect((await view.calls('openUrl')).at(-1)!.args).toEqual(['http://localhost:18080/session/abcdef0123456789']);
    expect(view.errors).toEqual([]);
  });

  it('starts from a failed workflow run, without its logs', async () => {
    const at = '2030-01-01T00:00:00.000Z';
    const run = {
      id: '7002', repo_full_name: REPO_ROCKET, workflow_name: 'Launch tests', workflow_id: '72', workflow_path: null, head_branch: 'main', head_sha: 'abc1234',
      event: 'push', status: 'completed', conclusion: 'failure', run_number: 43, run_started_at: at, updated_at: at, html_url: '', fetched_at: at,
    };
    const job = { id: '1', run_id: '7002', repo_full_name: REPO_ROCKET, name: 'unit', status: 'completed', conclusion: 'failure', log_excerpt: 'error: fixture log line' };
    const { page } = await harness.open('index', {
      responses: { githubGetWorkflowSummary: { repo_full_name: REPO_ROCKET, total_runs: 1, recent_runs: [run], jobs_by_run: { 7002: [job] } } as never },
    });
    await page.locator('.dash-repo-row', { hasText: 'rocket-sled' }).locator('.dash-repo-summary').click();
    await page.locator('.dash-notif-group-header', { hasText: 'Launch tests' }).getByRole('button', { name: START }).click();
    const text = await prompt(page).inputValue();
    expect(text).toContain(`https://github.com/${REPO_ROCKET}/actions/runs/7002`);
    expect(text).toContain('"Launch tests"');
    expect(text).not.toContain('fixture log line');
  });

  it('starts from a free prompt in a repository of the VM', async () => {
    const view = await openFree();
    const { page } = view;
    expect(await confirm(page).isDisabled()).toBe(true);
    expect(await dialog(page).getByLabel('Repository').locator('option').allInnerTexts()).toEqual(['Choose a repository on the VM', REPO_HAMMOCK, REPO_ROCKET]);
    await dialog(page).getByLabel('Repository').selectOption(REPO_ROCKET);
    await prompt(page).fill('x'.repeat(8001));
    expect(await confirm(page).isDisabled()).toBe(true);
    await prompt(page).fill('Paint it red');
    await confirm(page).click();
    await expect.poll(() => view.calls('startAoeSession')).toHaveLength(1);
    expect((await view.calls('startAoeSession'))[0].args[0]).toMatchObject({ repository: REPO_ROCKET, prompt: 'Paint it red', title: '' });
  });

  it('is not offered for a repository that the VM does not have', async () => {
    const view = await harness.open('index', { responses: { getAoeRepositories: { state: 'ok', repositories: [REPO_ROCKET] } } });
    await view.page.locator('.dash-repo-row', { hasText: 'hammock' }).locator('.dash-repo-summary').click();
    await view.page.locator('.dash-notif-item', { hasText: 'Hammock swings' }).waitFor();
    expect(await view.page.getByRole('button', { name: START }).count()).toBe(0);
  });

  it('is not offered at all without Agent of Empires', async () => {
    const { page } = await harness.open('index', { responses: { getAoeRepositories: { state: 'not_configured', repositories: [] } } });
    await page.getByRole('button', { name: /Agent Sessions/ }).click();
    await page.getByText('Teach the rocket sled to brake').first().waitFor();
    expect(await page.getByRole('button', { name: /New aoe session/ }).count()).toBe(0);
  });

  it('says that an older API needs an update', async () => {
    const { page } = await openFree({ getAoeRepositories: { state: 'outdated', repositories: [] } });
    await expect.poll(() => dialog(page).innerText()).toContain('Update the VM first');
    expect(await confirm(page).isDisabled()).toBe(true);
  });

  it('offers to start the VM first, and never does that by itself', async () => {
    const view = await openIssue({ getAoeRepositories: offline });
    const { page } = view;
    await expect.poll(() => dialog(page).innerText()).toContain('not reachable');
    expect(await confirm(page).isDisabled()).toBe(true);
    expect(await view.calls('startAoe')).toEqual([]);
    const asked = (await view.calls('getAoeRepositories')).length;
    await dialog(page).getByRole('button', { name: 'Start VM' }).click();
    await expect.poll(async () => (await view.calls('getAoeRepositories')).length).toBeGreaterThan(asked);
    expect(await view.calls('startAoe')).toHaveLength(1);
    expect(await view.calls('startAoeSession')).toEqual([]);
    // The text is still there for when the VM is on.
    expect(await prompt(page).inputValue()).toContain('issues/9003');
  });

  it('warns when the session may have started, and retries with the same key until the text changes', async () => {
    const view = await openIssue({ startAoeSession: { ok: false, uncertain: true, error: 'Fixture: it may have started, check first.' } });
    const { page } = view;
    const keys = async () => (await view.calls('startAoeSession')).map((c) => (c.args[0] as { attemptId: string }).attemptId);
    await confirm(page).click();
    await expect.poll(() => dialog(page).getByRole('alert').innerText()).toContain('may have started, check first');
    await confirm(page).click();
    await expect.poll(keys).toHaveLength(2);
    await expect.poll(() => confirm(page).isEnabled()).toBe(true);
    await prompt(page).fill('Something else');
    await confirm(page).click();
    await expect.poll(keys).toHaveLength(3);
    const [first, retry, other] = await keys();
    expect(retry).toBe(first);
    expect(other).not.toBe(first);
  });
});
