// What the VM badge in the status bar says.

export interface PowerLabel {
  label: string;
  detail: string;
  /** Suffix of the `bg-status-claude-state--…` colour. */
  tone: 'available' | 'warning' | 'unknown';
}

const LABELS: Record<string, PowerLabel> = {
  running: { label: 'VM running', detail: 'Running', tone: 'available' },
  starting: { label: 'VM starting', detail: 'Starting', tone: 'warning' },
  stopping: { label: 'VM stopping', detail: 'Stopping', tone: 'warning' },
  deallocating: { label: 'VM stopping', detail: 'Deallocating', tone: 'warning' },
  deallocated: { label: 'VM off', detail: 'Deallocated', tone: 'unknown' },
  // Azure keeps charging for the VM in this state.
  stopped: { label: 'VM stopped', detail: 'Stopped, but not deallocated: Azure still charges for it', tone: 'warning' },
};

/** `power` is the state as Azure names it, or null when it could not be read. */
export function powerLabel(power: string | null): PowerLabel {
  if (power !== null && Object.hasOwn(LABELS, power)) return LABELS[power];
  return { label: 'VM –', detail: power === null ? 'Power state not available' : 'Power state unknown', tone: 'unknown' };
}

/** Whether the state will change by itself soon. */
export function isChanging(power: string | null): boolean {
  return power === 'starting' || power === 'stopping' || power === 'deallocating';
}

const AMOUNT = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** An amount without its currency. A dash means that Azure reported nothing, which is not the same as zero. */
export function formatCost(cost: number | null): string {
  if (cost === null) return '–';
  if (cost > 0 && cost < 0.005) return `<${AMOUNT.format(0.01)}`;
  return AMOUNT.format(cost);
}
