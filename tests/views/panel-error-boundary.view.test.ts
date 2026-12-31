/**
 * Panel-level crash containment (issue #620): a panel that throws inside the real
 * App must leave the tab bar, the search bar and the other tabs usable.
 */
import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright';
import type { AutoDismissLogEntry } from '../../src/plugins/types';
import { useViewHarness, type OpenViewOptions } from './harness/view-harness';
import { GROUP_ACME, ORG_ACME, ORG_GLOBEX } from './harness/fixtures';

const harness = useViewHarness();

type Responses = NonNullable<OpenViewOptions['responses']>;

// A null list entry makes the panel throw while it renders the list.
const brokenHistory = [null as unknown as AutoDismissLogEntry];
const brokenChat = [null] as unknown as Responses['loadChatHistory'];

const brokenRepos = [null] as unknown as Responses['listReposForOrg'];
const brokenOrgs = { orgs: [null], directRepoCount: 0, starredRepoCount: 0 } as unknown as Responses['listOrgs'];
const brokenAgents = [null] as unknown as Responses['agentsList'];

function tab(page: Page, name: RegExp) {
  return page.locator('.tab-bar').getByRole('button', { name });
}

describe('main window — panel crash containment', () => {
  it('keeps the tab bar and the other tabs working when a tab panel throws', async () => {
    const { page, errors } = await harness.open('index', { responses: { listAutoDismissLog: brokenHistory } });

    await tab(page, /Dismissed/).click();
    const alert = page.getByRole('alert');
    await expect.poll(() => alert.allInnerTexts()).toEqual([expect.stringContaining('Something went wrong in Dismissed.')]);
    expect(errors.some((e) => e.includes('[ErrorBoundary:Dismissed]'))).toBe(true);
    expect(await page.locator('.tab-bar').isVisible()).toBe(true);
    expect(await page.locator('.search-row').isVisible()).toBe(true);

    // Every other tab renders its own content, without the error of the crashed one.
    const others: [RegExp, string][] = [
      [/Repo Dashboard/, 'rocket-sled'],
      [/Groups Dashboard/, GROUP_ACME],
      [/Agent Sessions/, 'Teach the rocket sled to brake'],
      [/Browser/, 'Browser Skills'],
      [/Setup/, 'GitHub Account'],
    ];
    for (const [name, text] of others) {
      await tab(page, /Dismissed/).click();
      await expect.poll(() => alert.count()).toBe(1);
      await tab(page, name).click();
      await expect.poll(() => page.locator('.container').innerText()).toContain(text);
      expect(await alert.count()).toBe(0);
    }
  });

  it('keeps the tabs working when the chat panel throws', async () => {
    const { page, errors } = await harness.open('index', { responses: { loadChatHistory: brokenChat } });

    const alert = page.getByRole('alert');
    await expect.poll(() => alert.allInnerTexts()).toEqual([expect.stringContaining('Something went wrong in Chat.')]);
    expect(errors.some((e) => e.includes('[ErrorBoundary:Chat]'))).toBe(true);

    // The fallback is a narrow column next to the tabs.
    expect((await alert.boundingBox())!.width).toBeLessThan(300);
    await tab(page, /Groups Dashboard/).click();
    await expect.poll(() => page.locator('.container').innerText()).toContain(GROUP_ACME);
  });
});

describe('main window — Setup panel crash containment', () => {
  it('lets a crashed panel be closed, and shows no stale error in the next panel', async () => {
    const { page, errors } = await harness.open('index', { responses: { listReposForOrg: brokenRepos } });
    const alert = page.getByRole('alert');
    const org = (name: string) => page.locator('.org-item', { hasText: name });

    await tab(page, /Setup/).click();
    await page.locator('.discovery-toggle').click();
    await org(ORG_ACME).click();
    await expect.poll(() => alert.allInnerTexts()).toEqual([expect.stringContaining('Something went wrong in Repositories.')]);
    expect(errors.some((e) => e.includes('[ErrorBoundary:Repositories]'))).toBe(true);

    // The fallback takes the panel's place in the row; the tile, the menu and the parent panel stay.
    const layout = page.locator('.github-layout');
    expect(await layout.locator(':scope > *').count()).toBe(3);
    const parent = (await layout.locator(':scope > .org-panel').boundingBox())!;
    const box = (await alert.boundingBox())!;
    expect(box.width).toBe(400);
    expect(box.x).toBe(parent.x + parent.width + 16);
    expect(await page.locator('#github-step').isVisible()).toBe(true);
    expect(await page.locator('.setup-menu').getByRole('tab').count()).toBe(7);

    await alert.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => alert.count()).toBe(0);
    expect(await org(ORG_ACME).isVisible()).toBe(true);

    // Another step.
    await org(ORG_ACME).click();
    await expect.poll(() => alert.count()).toBe(1);
    await page.locator('.setup-menu').getByRole('tab', { name: /^Secrets/ }).click();
    await expect.poll(() => page.locator('.secrets-layout').innerText()).toContain('FIXTURE_DEPLOY_KEY');
    expect(await alert.count()).toBe(0);

    // The same kind of panel showing something else. Picking GitHub opens its organizations again.
    await page.locator('.setup-menu').getByRole('tab', { name: /^GitHub Account/ }).click();
    await org(ORG_ACME).click();
    await expect.poll(() => alert.count()).toBe(1);
    await page.evaluate(() => { window.jarvis.listReposForOrg = () => Promise.resolve([]); });
    await org(ORG_GLOBEX).click();
    await expect.poll(() => page.locator('.repo-panel').allInnerTexts()).toEqual([expect.stringContaining('No repositories found')]);
    expect(await alert.count()).toBe(0);
  });

  it('keeps the step tiles working when a panel crashes every time it opens', async () => {
    const { page } = await harness.open('index', { responses: { listOrgs: brokenOrgs } });
    const alert = page.getByRole('alert');

    await tab(page, /Setup/).click();
    for (let i = 0; i < 2; i++) {
      await page.locator('.discovery-toggle').click();
      await expect.poll(() => alert.allInnerTexts()).toEqual([expect.stringContaining('Something went wrong in Organizations.')]);
      await page.locator('.discovery-toggle').click();
      await expect.poll(() => alert.count()).toBe(0);
    }
  });
});

describe('settings window — section crash containment', () => {
  it('keeps the other sections working when one throws', async () => {
    const view = await harness.open('settings', { responses: { agentsList: brokenAgents } });
    const { page } = view;
    const alert = page.getByRole('alert');

    await expect.poll(() => alert.allInnerTexts()).toEqual([expect.stringContaining('Something went wrong in Agent Prompts.')]);
    const headings = await page.getByRole('heading').allTextContents();
    expect(headings).toEqual(expect.arrayContaining(['Windows Startup', 'GitHub Accounts', 'MCP server', 'Repo Dashboard']));
    expect(headings).not.toContain('Agent Prompts');

    await page.getByLabel('Start Jarvis when I sign in to Windows').check();
    await page.getByRole('button', { name: 'Save Startup Settings' }).click();
    await expect.poll(async () => (await view.calls('setStartupSettings')).length).toBe(1);
  });
});
