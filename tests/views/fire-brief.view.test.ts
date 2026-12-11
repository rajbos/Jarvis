/**
 * Fire brief card (issue #604): stays fresh while the dashboard is open, without
 * losing prose or letting a slow answer undo a newer one.
 */
import { describe, it, expect } from 'vitest';
import type { FireBrief } from '../../src/services/fire-brief';
import { useViewHarness } from './harness/view-harness';
import { createFixtures } from './harness/fixtures';

const harness = useViewHarness();
const NOW = Date.parse('2026-01-10T12:00:00Z');
const POLL_MS = 2 * 60 * 1000;

const initial = createFixtures(NOW).fireBrief;
const prose = initial.summary!;

/** A structured brief generated `seconds` after the first one, the way getFireBrief returns it: no prose. */
function later(seconds: number, changes: Partial<FireBrief> = {}): FireBrief {
  const next: FireBrief = { ...initial, generatedAt: new Date(NOW + seconds * 1000).toISOString(), ...changes };
  delete next.summary;
  return next;
}
const changed = (seconds: number) => later(seconds, { sections: initial.sections.slice(0, 2), totalItems: 2 });
const cleared = (seconds: number) => later(seconds, { sections: [], totalItems: 0, allClear: true });

/** Opens the dashboard, where each answer is what the next getFireBrief() call returns. */
async function openCard() {
  const view = await harness.open('index', { now: NOW, deterministic: true });
  const { page } = view;
  const card = page.locator('[data-testid="fire-brief"]');
  await expect.poll(() => card.innerText()).toContain('Needs attention (5)');
  return {
    ...view,
    card,
    /** Advance to the next poll, answered with `brief`. */
    async poll(brief: FireBrief) {
      const before = (await view.calls('getFireBrief')).length;
      await page.evaluate((b) => { window.__JARVIS_VIEW_OVERRIDES__!.getFireBrief = b; }, brief);
      await page.clock.fastForward(POLL_MS);
      await expect.poll(async () => (await view.calls('getFireBrief')).length).toBeGreaterThan(before);
    },
  };
}

describe('fire brief card', () => {
  it('polls for a new brief, and drops prose that no longer fits', async () => {
    const { card, poll, calls, errors } = await openCard();
    expect(await card.innerText()).toContain(prose);

    await poll(changed(120));
    await expect.poll(() => card.innerText()).toContain('Needs attention (2)');
    expect(await card.innerText()).not.toContain(prose);

    await poll(cleared(240));
    await expect.poll(() => card.innerText()).toContain('All clear');

    expect(await calls('refreshFireBrief')).toHaveLength(0); // would run Ollama
    expect(await calls('acknowledgeFireBrief')).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  it('keeps the prose when a poll finds nothing new', async () => {
    const { card, poll, page } = await openCard();
    await poll(later(120));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await card.innerText()).toContain(prose);
  });

  it('keeps the card when a poll fails', async () => {
    const { card, poll } = await openCard();
    await poll({ ok: false, error: 'fixture failure' } as unknown as FireBrief);
    expect(await card.innerText()).toContain('Needs attention (5)');
  });

  it.each(['acknowledge', 'push'] as const)('does not let a slow poll overwrite a newer %s', async (kind) => {
    const { card, page, emit } = await openCard();
    await page.evaluate(({ ack }) => {
      window.__JARVIS_VIEW_OVERRIDES__!.acknowledgeFireBrief = ack;
      window.jarvis.getFireBrief = () => new Promise((resolve) => {
        (window as unknown as { __resolvePoll: unknown }).__resolvePoll = resolve;
      });
    }, { ack: cleared(130) });
    await page.clock.fastForward(POLL_MS);
    await expect.poll(() => page.evaluate(() => '__resolvePoll' in window)).toBe(true);

    if (kind === 'acknowledge') await card.getByRole('button', { name: 'Mark as read' }).click();
    else await emit('onFireBrief', { brief: cleared(130), show: false });
    await expect.poll(() => card.innerText()).toContain('All clear');

    await page.evaluate((b) => {
      (window as unknown as { __resolvePoll(v: unknown): void }).__resolvePoll(b);
      return new Promise(requestAnimationFrame);
    }, changed(120));
    await page.waitForTimeout(100);
    expect(await card.innerText()).toContain('All clear');
  });
});
