import type { ActiveSessionsSnapshot } from '../types';
import { countOpenSessions } from './session-counts';

/** Status-bar count of the open agent sessions and the PRs ready for review; hovering it shows when they were last checked. */
export function ActiveSessionsBadge({ snapshot }: { snapshot: ActiveSessionsSnapshot }) {
  return (
    <span class="bg-status-claude bg-status-sessions" tabIndex={0}>
      <span class="bg-status-rate-limit">🤖 {countOpenSessions(snapshot.entries)} active · <span class={snapshot.readyCount > 0 ? 'bg-status-sessions-ready' : undefined}>{snapshot.readyCount} ready</span></span>
      <div class="bg-status-claude-pop bg-status-sessions-pop" role="tooltip">
        <div class="bg-status-sessions-updated">Updated {new Date(snapshot.refreshedAt).toLocaleString()}</div>
      </div>
    </span>
  );
}
