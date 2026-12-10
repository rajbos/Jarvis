/**
 * Panel-level crash containment (issue #620): a panel that throws inside the real
 * App must leave the tab bar, the search bar and the other tabs usable.
 */
import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright';
import type { AutoDismissLogEntry } from '../../src/plugins/types';
import { useViewHarness, type OpenViewOptions } from './harness/view-harness';
import { GROUP_ACME } from './harness/fixtures';

const harness = useViewHarness();

type Responses = NonNullable<OpenViewOptions['responses']>;

// A null list entry makes the panel throw while it renders the list.
const brokenHistory = [null as unknown as AutoDismissLogEntry];
const brokenChat = [null] as unknown as Responses['loadChatHistory'];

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
