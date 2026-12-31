import type { StepBadgeStatus } from '../plugins/shared/StatusBadge';

export type SetupSection = 'github' | 'local' | 'secrets' | 'groups' | 'ollama' | 'claude' | 'aoe';

export interface SetupMenuItem {
  id: SetupSection;
  label: string;
  status: StepBadgeStatus;
  /** Badge text of the item, shown as the tooltip and read out with the label. */
  statusLabel: string;
}

const ICONS: Record<StepBadgeStatus, string> = {
  completed: '✓',
  'in-progress': '…',
  pending: '○',
  error: '!',
};

/** Horizontal tab list of the Setup tab: one tab per item, with its state icon. */
export function SetupMenu({ items, active, onSelect }: {
  items: SetupMenuItem[];
  active: SetupSection;
  onSelect: (id: SetupSection) => void;
}) {
  return (
    <div class="setup-menu" role="tablist" aria-orientation="horizontal" aria-label="Setup">
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          id={`setup-tab-${item.id}`}
          class={`setup-menu-item${item.id === active ? ' setup-menu-active' : ''}`}
          aria-selected={item.id === active}
          title={item.statusLabel}
          onClick={() => onSelect(item.id)}
        >
          <span class={`setup-menu-icon setup-menu-icon-${item.status}`} aria-hidden="true">{ICONS[item.status]}</span>
          <span class="setup-menu-label">{item.label}</span>
          <span class="visually-hidden"> — {item.statusLabel}</span>
        </button>
      ))}
    </div>
  );
}
