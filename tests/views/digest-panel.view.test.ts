/**
 * Digest panel + SearchBar "Files" mode, rendered in headless Chromium against
 * the synthetic fixtures.
 */
import { describe, it, expect } from 'vitest';
import { useViewHarness, type OpenedView } from './harness/view-harness';
import { ORG_ACME, REPO_ROCKET, REPO_HAMMOCK } from './harness/fixtures';

const harness = useViewHarness();

async function expectCleanRender(view: OpenedView): Promise<void> {
  expect(view.errors, 'page errors / console.error output').toEqual([]);
  expect(view.blockedRequests, 'requests that tried to leave the harness').toEqual([]);
}

describe('notification digest panel', () => {
  it('opens from an org notifications panel, grouped per repo with PR traffic lights, and follows push updates', async () => {
    const view = await harness.open('index');
    const { page } = view;

    // Setup tab → organizations → acme-labs notification dive → Digest button
    await page.locator('.tab-bar').getByRole('button', { name: /Setup/ }).click();
    await page.locator('.discovery-toggle').click();
    await page.locator('.org-item', { hasText: ORG_ACME }).locator('.notif-badge-clickable').first().click();
    await expect.poll(() => page.locator('.repo-panel-title').allInnerTexts()).toEqual([expect.stringContaining(ORG_ACME)]);

    await page.getByRole('button', { name: /Digest/ }).click();

    const panel = page.locator('.digest-panel');
    await expect.poll(() => panel.innerText()).toContain('Digest');
    // grouped per repo, newest group first (rocket-sled has 3 notifications)
    await expect.poll(() => panel.locator('.digest-repo-header .org-label').allInnerTexts()).toEqual([REPO_ROCKET, REPO_HAMMOCK]);
    // PR rows with traffic lights + check labels
    await expect.poll(() => panel.innerText()).toContain('#9001 Add turbo boost to the sled launcher');
    await expect.poll(() => panel.innerText()).toContain('#9002 Bump fixture-lib from 1.0.0 to 1.1.0');
    expect(await panel.locator('.digest-light--green').count()).toBe(1);
    expect(await panel.locator('.digest-light--red').count()).toBe(1);
    await expect.poll(() => panel.innerText()).toContain('Passed');
    await expect.poll(() => panel.innerText()).toContain('1 failed');
    // non-PR notification listed under its repo
    await expect.poll(() => panel.innerText()).toContain('Launch tests workflow run failed for main branch');
    // the digest was fetched through the new channel
    expect(await view.calls('getNotificationDigest')).toHaveLength(1);

    // a main-process push replaces the digest in place
    await view.emit('onNotificationDigestUpdated', {
      generatedAt: '2030-01-16T15:00:00.000Z',
      total: 1,
      repoCount: 1,
      prCount: 0,
      rateLimited: true,
      sources: { cache: 0, api: 0, none: 1 },
      repos: [{
        repoFullName: REPO_HAMMOCK, host: 'github.com', total: 1,
        byType: { Issue: 1 }, byReason: { mention: 1 }, actors: [{ login: 'fixture-contributor', count: 1 }],
        prs: [],
        others: [{ id: '9003', subjectType: 'Issue', title: 'Hammock swings too far to the left', subjectUrl: `https://api.github.com/repos/${REPO_HAMMOCK}/issues/9003`, actor: 'fixture-contributor', reason: 'mention', updatedAt: '2030-01-16T10:00:00.000Z' }],
      }],
    });
    await expect.poll(() => panel.locator('.notif-badge-large').innerText()).toBe('1');
    await expect.poll(() => panel.innerText()).toContain('rate limit');
    expect(await panel.locator('.digest-repo-header').count()).toBe(1);

    await expectCleanRender(view);
  });
});

describe('SearchBar files mode', () => {
  it('switches to semantic file search and shows score + mode', async () => {
    const view = await harness.open('index');
    const { page } = view;

    await page.locator('.search-mode-btn', { hasText: 'Files' }).click();
    await page.locator('.search-wrap input').fill('pipeline minutes');
    await expect.poll(() => page.locator('.search-result-file').count()).toBe(2);
    const first = page.locator('.search-result-file').first();
    await expect.poll(() => first.innerText()).toContain('Launch-Sled.ps1');
    await expect.poll(() => first.innerText()).toContain('87%');
    await expect.poll(() => page.locator('.search-mode-note').innerText()).toContain('semantic');
    await expect.poll(() => page.locator('.search-mode-note').innerText()).toContain('fixture-embed-model');
    expect(await view.calls('localSemanticSearch')).toHaveLength(1);

    // clicking a file result opens its folder through the local-repos channel
    await first.click();
    const folderCalls = await view.calls('localOpenFolder');
    expect(folderCalls.length).toBe(1);
    expect(JSON.stringify(folderCalls[0].args)).toContain('rocket-sled');

    // back to repos mode
    await page.locator('.search-mode-btn', { hasText: 'Repos' }).click();
    await page.locator('.search-wrap input').fill('rocket');
    await expect.poll(() => page.locator('.search-result-item .sri-name').allInnerTexts()).toContain('rocket-sled');
    expect(await view.calls('searchRepos')).toHaveLength(1);

    await expectCleanRender(view);
  });
});
