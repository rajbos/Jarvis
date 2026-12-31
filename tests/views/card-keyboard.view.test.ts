/**
 * Keyboard operation of the clickable cards on the Setup tab: GitHub repo cards,
 * local repo cards and the Repository Discovery header.
 */
import { describe, it, expect } from 'vitest';
import type { Locator, Page } from 'playwright';
import { useViewHarness, type OpenedView, type OpenViewOptions } from './harness/view-harness';
import { LOCAL_ROOT, ORG_ACME, REPO_ANVIL } from './harness/fixtures';

const harness = useViewHarness();

const isFocused = (target: Locator) => target.evaluate((el) => el === document.activeElement);

/** Presses Tab until `target` has focus; fails when it is not in the Tab order. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  await target.waitFor();
  for (let i = 0; i < 80; i++) {
    if (await isFocused(target)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('Tab never reached the target');
}

const outlineStyle = (target: Locator) => target.evaluate((el) => getComputedStyle(el).outlineStyle);

/** Total scroll offset of the page and every scroll container in it. */
const scrollTotal = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll('*')].reduce((sum, el) => sum + el.scrollTop, 0));

async function openSetup(options?: OpenViewOptions): Promise<OpenedView> {
  const view = await harness.open('index', options);
  await view.page.locator('.tab-bar').getByRole('button', { name: /Setup/ }).click();
  return view;
}

function expectCleanRender(view: OpenedView): void {
  expect(view.errors, 'page errors / console.error output').toEqual([]);
  expect(view.blockedRequests, 'requests that tried to leave the harness').toEqual([]);
}

describe('Repository Discovery header', () => {
  for (const key of ['Enter', 'Space']) {
    it(`toggles the organizations panel with ${key} and reports its state`, async () => {
      const view = await openSetup();
      const { page } = view;
      const toggle = page.getByRole('button', { name: 'Repository Discovery', exact: true });
      await tabTo(page, toggle);
      expect(await outlineStyle(toggle)).toBe('solid');
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');

      await page.keyboard.press(key);
      await expect.poll(() => page.locator('.org-panel').count()).toBe(1);
      expect(await toggle.getAttribute('aria-expanded')).toBe('true');

      await page.keyboard.press(key);
      await expect.poll(() => page.locator('.org-panel').count()).toBe(0);
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');
      expectCleanRender(view);
    });
  }
});

describe('GitHub repo card', () => {
  async function openAcmeRepos(): Promise<OpenedView> {
    const view = await openSetup({ viewport: { width: 1400, height: 300 } });
    await view.page.locator('.discovery-toggle').click();
    await view.page.locator('.org-item', { hasText: ORG_ACME }).click();
    return view;
  }

  // anvil-api has no unread notifications, so its card opens the repo on GitHub.
  for (const key of ['Enter', 'Space']) {
    it(`opens once with ${key}, without scrolling`, async () => {
      const view = await openAcmeRepos();
      const { page } = view;
      const title = page.locator('.repo-card').getByRole('button', { name: 'anvil-api', exact: true });
      await tabTo(page, title);
      expect(await outlineStyle(title)).toBe('solid');
      const before = await scrollTotal(page);

      await page.keyboard.press(key);
      await expect.poll(async () => (await view.calls('openUrl')).map((c) => c.args)).toEqual([[`https://github.com/${REPO_ANVIL}`]]);
      expect(await scrollTotal(page)).toBe(before);
      expectCleanRender(view);
    });
  }

  it('still opens once from a mouse click on the title or elsewhere on the card', async () => {
    const view = await openAcmeRepos();
    const card = view.page.locator('.repo-card', { hasText: 'anvil-api' });
    await card.getByRole('button', { name: 'anvil-api' }).click();
    await expect.poll(async () => (await view.calls('openUrl')).length).toBe(1);
    await card.locator('.repo-card-desc').click();
    await expect.poll(async () => (await view.calls('openUrl')).length).toBe(2);
    expectCleanRender(view);
  });
});

describe('local repo card', () => {
  async function openAcmeLocalRepos(): Promise<{ view: OpenedView; card: Locator }> {
    const view = await openSetup();
    await view.page.locator('.setup-menu').getByRole('tab', { name: /^Local Repositories/ }).click();
    await view.page.getByText(ORG_ACME, { exact: true }).first().click();
    return { view, card: view.page.locator('.repo-card', { hasText: 'anvil-api' }) };
  }

  for (const key of ['Enter', 'Space']) {
    it(`opens the folder once with ${key}`, async () => {
      const { view, card } = await openAcmeLocalRepos();
      const title = card.getByRole('button', { name: 'anvil-api', exact: true });
      await tabTo(view.page, title);
      expect(await outlineStyle(title)).toBe('solid');

      await view.page.keyboard.press(key);
      await expect.poll(async () => (await view.calls('localOpenFolder')).map((c) => c.args)).toEqual([[`${LOCAL_ROOT}\\${ORG_ACME}\\anvil-api`]]);
      expectCleanRender(view);
    });

    it(`${key} on the nested clean-up button does not open the card`, async () => {
      const { view, card } = await openAcmeLocalRepos();
      await tabTo(view.page, card.getByRole('button', { name: /Clean up branches/ }));
      await view.page.keyboard.press(key);
      await expect.poll(() => view.page.getByText('Branch cleanup').count()).toBeGreaterThan(0);
      expect(await view.calls('localOpenFolder')).toEqual([]);
      expectCleanRender(view);
    });
  }
});
