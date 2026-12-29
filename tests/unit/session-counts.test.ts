import { describe, expect, it } from 'vitest';
import { countOpenSessions } from '../../src/plugins/active-sessions/session-counts';

describe('countOpenSessions', () => {
  it('leaves out merged and stale sessions', () => {
    expect(countOpenSessions([
      { verdict: 'ready' }, { verdict: 'waiting' }, { verdict: 'merged' }, { verdict: 'stale' }, { verdict: 'no_pr' },
    ])).toBe(3);
  });

  it('is zero without sessions', () => {
    expect(countOpenSessions([])).toBe(0);
  });
});
