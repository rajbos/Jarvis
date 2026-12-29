import type { ActiveSessionEntry } from '../types';

/** Sessions still in play: the ones Agent Sessions lists by default, so without merged and stale ones. */
export function countOpenSessions(entries: ReadonlyArray<Pick<ActiveSessionEntry, 'verdict'>>): number {
  return entries.filter((e) => e.verdict !== 'merged' && e.verdict !== 'stale').length;
}
