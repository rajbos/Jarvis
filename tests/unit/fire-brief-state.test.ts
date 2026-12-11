import { describe, it, expect } from 'vitest';
import { mergeFireBrief } from '../../src/plugins/dashboard/fire-brief-state';
import type { BriefItem, FireBrief } from '../../src/services/fire-brief';

const at = (seconds: number) => new Date(Date.parse('2026-01-10T12:00:00Z') + seconds * 1000).toISOString();

const item = (id: string, text = id): BriefItem => ({ id, severity: 'attention', text, url: null });

function brief(seconds: number, items: BriefItem[], summary?: string): FireBrief {
  return {
    generatedAt: at(seconds),
    since: at(-3600),
    sections: items.length ? [{ id: 'sessions', title: 'Agent sessions', total: items.length, items }] : [],
    totalItems: items.length,
    allClear: items.length === 0,
    ...(summary ? { summary } : {}),
  };
}

describe('mergeFireBrief', () => {
  it('shows the first brief as it is', () => {
    const b = brief(0, [item('a')]);
    expect(mergeFireBrief(null, b)).toBe(b);
  });

  it('keeps prose when a newer brief lists the same items', () => {
    const merged = mergeFireBrief(brief(0, [item('a'), item('b')], 'prose'), brief(120, [item('b'), item('a')]));
    expect(merged.summary).toBe('prose');
    expect(merged.generatedAt).toBe(at(120));
  });

  it('keeps prose when only the stall duration moved on, and shows the new duration', () => {
    const stalled = (elapsed: string) => item('session:1', `Copilot CLI looks stalled (no update for ${elapsed}): Fix it`);
    const merged = mergeFireBrief(brief(0, [stalled('31 min')], 'prose'), brief(120, [stalled('33 min')]));
    expect(merged.summary).toBe('prose');
    expect(merged.sections[0].items[0].text).toContain('33 min');
  });

  it.each([
    ['an item was added', [item('a'), item('b')]],
    ['an item was replaced', [item('b')]],
    ['an item changed state', [item('a', 'is ready for review')]],
    ['everything cleared', []],
  ])('drops prose when %s', (_label, items) => {
    expect(mergeFireBrief(brief(0, [item('a')], 'prose'), brief(120, items)).summary).toBeUndefined();
  });

  it('drops prose when only the number of items beyond the cap changed', () => {
    const next = brief(120, [item('a')]);
    next.sections[0].total = 12;
    expect(mergeFireBrief(brief(0, [item('a')], 'prose'), next).summary).toBeUndefined();
  });

  it('prefers the prose of the newer brief', () => {
    expect(mergeFireBrief(brief(0, [item('a')], 'old'), brief(120, [item('a')], 'new')).summary).toBe('new');
    expect(mergeFireBrief(brief(120, [item('a')], 'new'), brief(0, [item('a')], 'old')).summary).toBe('new');
  });

  it('ignores a brief generated before the one on screen', () => {
    const current = brief(120, []);
    expect(mergeFireBrief(current, brief(0, [item('a')], 'late prose'))).toBe(current);
  });

  it('adopts late prose when it still fits the newer brief on screen', () => {
    const merged = mergeFireBrief(brief(120, [item('a')]), brief(100, [item('a')], 'late prose'));
    expect(merged.generatedAt).toBe(at(120));
    expect(merged.summary).toBe('late prose');
  });
});
