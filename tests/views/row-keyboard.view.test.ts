/**
 * Keyboard-only use of the main window: from the Setup tab through the org, folder and
 * notification rows into a repo card, and the dashboard's summary cards and repo rows.
 * Nothing in this file uses the mouse.
 */
import { describe, it, expect } from 'vitest';
import type { Locator, Page } from 'playwright';
import { useViewHarness, type OpenedView } from './harness/view-harness';
import { LOCAL_ROOT, ORG_ACME, REPO_ANVIL, REPO_HAMMOCK, REPO_ROCKET } from './harness/fixtures';

const harness = useViewHarness();

/** Tabs to `target`, checks that its focus ring shows, and presses `key` on it. */
async function activate(page: Page, target: Locator, key: 'Enter' | 'Space' = 'Enter'): Promise<void> {
  await target.waitFor();
  const isFocused = () => target.evaluate((el) => el === document.activeElement);
  for (let i = 0; i < 120 && !(await isFocused()); i++) await page.keyboard.press('Tab');
  expect(await isFocused(), `Tab reaches ${target}`).toBe(true);
  expect(await target.evaluate((el) => getComputedStyle(el).outlineStyle), `focus ring on ${target}`).not.toBe('none');
  await page.keyboard.press(key);
}

const button = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole('button', typeof name === 'string' ? { name, exact: true } : { name });

/** A tab of the Setup menu; picking it opens the panel of that item. */
const setupTab = (page: Page, name: string) => page.locator('.setup-menu').getByRole('tab', { name: new RegExp(`^${name}`) });

async function openSetup(): Promise<OpenedView> {
  const view = await harness.open('index');
  await activate(view.page, button(view.page.locator('.tab-bar'), /Setup/));
  return view;
}

function expectCleanRender(view: OpenedView): void {
  expect(view.errors, 'page errors / console.error output').toEqual([]);
  expect(view.blockedRequests, 'requests that tried to leave the harness').toEqual([]);
}

const openedUrls = async (view: OpenedView) => (await view.calls('openUrl')).map((c) => c.args[0]);

describe('Setup tab by keyboard only', () => {
  for (const key of ['Enter', 'Space'] as const) {
    it(`drills from Repository Discovery through an org row into a repo card with ${key}`, async () => {
      const view = await openSetup();
      const { page } = view;
      await activate(page, button(page, 'Repository Discovery'), key);
      await activate(page, button(page.locator('.org-item'), ORG_ACME), key);
      await activate(page, button(page.locator('.repo-card'), 'anvil-api'), key);
      await expect.poll(() => openedUrls(view)).toEqual([`https://github.com/${REPO_ANVIL}`]);
      expect((await view.calls('listReposForOrg')).map((c) => c.args)).toEqual([[ORG_ACME]]);
      expectCleanRender(view);
    });

    it(`drills from the Local Repositories tab through a folder row into a repo card with ${key}`, async () => {
      const view = await openSetup();
      const { page } = view;
      const tile = button(page, 'Local Repositories');
      await activate(page, setupTab(page, 'Local Repositories'), key);
      await expect.poll(() => tile.getAttribute('aria-expanded')).toBe('true');
      await activate(page, button(page.locator('.org-item'), ORG_ACME), key);
      await activate(page, button(page.locator('.repo-card'), 'anvil-api'), key);
      await expect.poll(async () => (await view.calls('localOpenFolder')).map((c) => c.args))
        .toEqual([[`${LOCAL_ROOT}\\${ORG_ACME}\\anvil-api`]]);
      expectCleanRender(view);
    });
  }

  it('opens an org\'s notifications from its badge without opening the org row, then a notification', async () => {
    const view = await openSetup();
    const { page } = view;
    await activate(page, button(page, 'Repository Discovery'));
    await activate(page, button(page.locator('.org-item', { hasText: ORG_ACME }), /unread/));
    const row = button(page.locator('.repo-panel'), 'Add turbo boost to the sled launcher');
    await activate(page, row);
    await expect.poll(() => openedUrls(view)).toEqual([`https://github.com/${REPO_ROCKET}/pull/9001`]);
    expect(await view.calls('listReposForOrg')).toEqual([]);

    // On to the digest and one of its PR rows.
    await activate(page, button(page.locator('.repo-panel'), /Digest/));
    await activate(page, button(page.locator('.digest-panel'), '#9002 Bump fixture-lib from 1.0.0 to 1.1.0'));
    await expect.poll(() => openedUrls(view)).toHaveLength(2);
    expect((await openedUrls(view))[1]).toBe(`https://github.com/${REPO_ROCKET}/pull/9002`);
    expectCleanRender(view);
  });

  it('opens a repo\'s notifications from its card and toggles the favorite star without opening the card', async () => {
    const view = await openSetup();
    const { page } = view;
    await activate(page, button(page, 'Repository Discovery'));
    await activate(page, button(page.locator('.org-item'), ORG_ACME));
    const card = page.locator('.repo-card', { hasText: 'rocket-sled' });
    await activate(page, button(card, /secrets scan favorites/));
    expect(await view.calls('listNotificationsForRepo')).toEqual([]);
    await activate(page, button(card, 'rocket-sled'));
    await activate(page, button(page.locator('.repo-panel'), 'Add turbo boost to the sled launcher'));
    await expect.poll(() => openedUrls(view)).toEqual([`https://github.com/${REPO_ROCKET}/pull/9001`]);
    expectCleanRender(view);
  });

  it('changes an org\'s secrets scan and refreshes notifications without opening the org', async () => {
    const view = await openSetup();
    const { page } = view;
    await activate(page, button(page, 'Repository Discovery'));
    const row = page.locator('.org-item', { hasText: ORG_ACME });
    await activate(page, button(row, /Secrets scan/));
    await activate(page, button(page.locator('.org-panel'), /Refresh notifications/));
    expect(await view.calls('listReposForOrg')).toEqual([]);
    expectCleanRender(view);
  });

  for (const name of ['Secrets', 'Groups', 'Ollama AI', 'Claude AI']) {
    it(`toggles the ${name} tile and reports its state`, async () => {
      const view = await openSetup();
      const tile = button(view.page, name);
      await activate(view.page, setupTab(view.page, name));
      await expect.poll(() => tile.getAttribute('aria-expanded')).toBe('true');
      await activate(view.page, tile, 'Space');
      await expect.poll(() => tile.getAttribute('aria-expanded')).toBe('false');
      expectCleanRender(view);
    });
  }

  it('opens a group', async () => {
    const view = await openSetup();
    await activate(view.page, setupTab(view.page, 'Groups'));
    await activate(view.page, button(view.page.locator('.groups-layout li'), 'Acme Retainer'));
    await expect.poll(async () => (await view.calls('groupsGet')).length).toBe(1);
    expectCleanRender(view);
  });
});

describe('dashboard by keyboard only', () => {
  for (const key of ['Enter', 'Space'] as const) {
    it(`expands and collapses a repo row with ${key}`, async () => {
      const view = await harness.open('index');
      const { page } = view;
      const row = button(page.locator('.dash-repo-summary'), 'rocket-sled');
      await activate(page, row, key);
      await expect.poll(() => row.getAttribute('aria-expanded')).toBe('true');
      await expect.poll(() => page.locator('.dash-notif-title').allInnerTexts()).toContain('Add turbo boost to the sled launcher');

      await page.keyboard.press(key);
      await expect.poll(() => row.getAttribute('aria-expanded')).toBe('false');
      expect(await page.locator('.dash-repo-detail').count()).toBe(0);
      expectCleanRender(view);
    });
  }

  it('Enter on a button inside the expanded row does not collapse it', async () => {
    const view = await harness.open('index');
    const { page } = view;
    const row = button(page.locator('.dash-repo-summary'), 'rocket-sled');
    await activate(page, row);
    await activate(page, button(page.locator('.dash-repo-detail'), /Open folder/));
    await expect.poll(async () => (await view.calls('localOpenFolder')).length).toBe(1);
    expect(await row.getAttribute('aria-expanded')).toBe('true');
    expectCleanRender(view);
  });

  it('filters the repo list from a summary card', async () => {
    const view = await harness.open('index');
    const { page } = view;
    const card = button(page.locator('.dashboard-summary-cards'), /All Good/);
    await activate(page, card);
    await expect.poll(() => card.getAttribute('aria-pressed')).toBe('true');
    await expect.poll(() => page.locator('.dashboard-panel').innerText()).toContain('Healthy Repos');
    expectCleanRender(view);
  });
});

it('opens a search result by keyboard only', async () => {
  const view = await harness.open('index');
  const { page } = view;
  await page.locator('.search-wrap input').focus();
  await page.keyboard.type('hammock');
  await activate(page, button(page.locator('.search-results'), 'hammock'));
  await expect.poll(() => openedUrls(view)).toEqual([`https://github.com/${REPO_HAMMOCK}`]);
  expectCleanRender(view);
});

it('expands a browser skill by keyboard only', async () => {
  const view = await harness.open('index');
  const { page } = view;
  await activate(page, button(page.locator('.tab-bar'), /Browser/));
  const skill = button(page, 'Fixture weather check');
  await activate(page, skill);
  await expect.poll(() => skill.getAttribute('aria-expanded')).toBe('true');
  expectCleanRender(view);
});
