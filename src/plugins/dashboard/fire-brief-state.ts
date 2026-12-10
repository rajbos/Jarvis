import type { BriefItem, FireBrief } from '../../services/fire-brief';

/** The stall duration ticks up on every refresh; on its own it is not a change worth dropping prose for. */
function itemKey(item: BriefItem): string {
  const text = item.id.startsWith('session:') ? item.text.replace(/\(no update for [^)]*\)/, '') : item.text;
  return JSON.stringify([item.id, item.severity, text]);
}

/** True when two briefs list the same things, so prose written for one also fits the other. */
function sameContent(a: FireBrief, b: FireBrief): boolean {
  const key = (brief: FireBrief) =>
    JSON.stringify(brief.sections.map((s) => [s.id, s.total, s.items.map(itemKey).sort()]));
  return key(a) === key(b);
}

/**
 * Combine the brief on screen with one that just arrived (poll, push or
 * acknowledge). The most recently generated brief wins, whatever order the
 * answers arrive in: a slow poll, or prose that Ollama took 20 seconds to write
 * for an older brief, never undoes a newer result. Prose is kept only while it
 * still describes the listed items.
 */
export function mergeFireBrief(current: FireBrief | null, incoming: FireBrief): FireBrief {
  if (!current) return incoming;
  const incomingIsOlder = Date.parse(incoming.generatedAt) < Date.parse(current.generatedAt);
  const [newer, older] = incomingIsOlder ? [current, incoming] : [incoming, current];
  if (newer.summary || !older.summary || !sameContent(newer, older)) return newer;
  return { ...newer, summary: older.summary };
}
