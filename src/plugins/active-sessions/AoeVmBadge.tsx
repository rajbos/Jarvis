import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { isIpcError, type AoeVmCosts, type AoeVmStatus } from '../types';
import { startPolling } from '../shared/polling';
import { formatCost, isChanging, powerLabel } from './aoe-vm-format';

const POLL_MS = 5 * 60_000;
const POLL_CHANGING_MS = 15_000;

/**
 * Power state of the Agent of Empires VM, or null when none is set up. `trigger` is anything
 * that can mean another state or another VM; `starting` is true while Jarvis starts the VM.
 */
export function useAoeVmStatus(trigger: unknown, starting: boolean): AoeVmStatus | null {
  const [status, setStatus] = useState<AoeVmStatus | null>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const current = ++request.current;
    const result = await window.jarvis.getAoeVmStatus().catch(() => null);
    if (current !== request.current) return;
    if (!isIpcError(result)) setStatus(result);
  }, []);

  useEffect(() => { void load(); }, [load, trigger, starting]);
  useEffect(() => () => { request.current++; }, []);

  const changing = starting || isChanging(status?.power ?? null);
  useEffect(() => startPolling(load, changing ? POLL_CHANGING_MS : POLL_MS), [load, changing]);

  return status;
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** Azure counts in UTC days. */
const dayLabel = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', timeZone: 'UTC' });

function Costs({ costs }: { costs: AoeVmCosts }) {
  return (
    <>
      {costs.tables.map((table) => (
        <table class="bg-aoe-vm-costs" key={table.currency}>
          <thead>
            <tr>
              <th scope="col">Cost per day ({table.currency})</th>
              {costs.days.map((d) => <th scope="col" key={d.date}>{dayLabel(d.date)}{d.incomplete ? '*' : ''}</th>)}
            </tr>
          </thead>
          <tbody>
            {table.resources.map((r, i) => (
              <tr key={i}>
                <th scope="row" title={r.name}><span>{r.kind}</span> {r.name}</th>
                {r.costs.map((c, day) => <td key={costs.days[day].date}>{formatCost(c)}</td>)}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              {table.totals.map((c, day) => <td key={costs.days[day].date}>{formatCost(c)}</td>)}
            </tr>
          </tfoot>
        </table>
      ))}
      {costs.tables.length > 0 && costs.days.some((d) => d.incomplete) && (
        <div class="bg-aoe-vm-note">* Can still go up: Azure reports costs up to 72 hours late.</div>
      )}
      {costs.error && (
        <div class="bg-status-claude-error">
          Costs: {costs.error}{costs.retryAt ? ` Jarvis can ask again after ${clock(costs.retryAt)}.` : ''}
        </div>
      )}
      {!costs.error && costs.tables.length === 0 && (
        <div class="bg-aoe-vm-note">Azure has no costs for the last {costs.days.length} days yet.</div>
      )}
    </>
  );
}

/** Status-bar power state of the Agent of Empires VM; hovering it shows what its resource group costs per day. */
export function AoeVmBadge({ status }: { status: AoeVmStatus }) {
  const [costs, setCosts] = useState<AoeVmCosts | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const flyout = useRef<HTMLDivElement>(null);
  const { label, detail, tone } = powerLabel(status.power);

  // The cost table is wide and hangs to the left of the badge: in a narrow window, move it back into view.
  const keepInView = () => {
    const el = flyout.current;
    if (!el) return;
    el.style.right = '0px';
    const { left, width } = el.getBoundingClientRect();
    if (width > 0 && left < 8) el.style.right = `${left - 8}px`;
  };
  useLayoutEffect(keepInView, [costs, failure, status]);

  // Not a query per hover: the main process keeps the costs for hours.
  const loadCosts = async () => {
    try {
      const result = await window.jarvis.getAoeVmCosts();
      if (isIpcError(result)) setFailure(result.error);
      else {
        setCosts(result);
        setFailure(null);
      }
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    }
  };

  const open = () => {
    keepInView();
    void loadCosts();
  };

  return (
    <span class="bg-status-claude bg-status-aoe-vm" tabIndex={0} onMouseEnter={open} onFocus={open}>
      <span class={`bg-status-rate-limit bg-status-claude-state--${tone}`}>🖥 {label}</span>
      <div class="bg-status-claude-pop" role="tooltip" ref={flyout}>
        <div class="bg-aoe-vm-head">
          <strong>{status.name}</strong> <span class={`bg-status-claude-state--${tone}`}>{detail}</span>
        </div>
        {status.error && <div class="bg-status-claude-error">{status.error}</div>}
        {failure && <div class="bg-status-claude-error">Costs: {failure}</div>}
        {costs ? <Costs costs={costs} /> : !failure && <div class="bg-aoe-vm-note">Asking Azure for the costs…</div>}
        <div class="bg-status-claude-checked">
          Power state checked {clock(status.checkedAt)}
          {costs?.fetchedAt ? ` · costs of the whole resource group, from ${new Date(costs.fetchedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}, days in UTC` : ''}
        </div>
      </div>
    </span>
  );
}
