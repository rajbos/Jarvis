import { useEffect, useState } from 'preact/hooks';
import { isIpcError, type AoeStartStep, type AoeStatus } from '../types';

export interface AoeStart {
  busy: boolean;
  step: AoeStartStep | null;
  error: string | null;
  /** When the last start succeeded, in ms since the epoch; 0 when there was none. */
  connectedAt: number;
  run: () => void;
}

const STEPS: Record<AoeStartStep, string> = {
  vm: 'Starting the VM. This can take a few minutes…',
  vpn: 'Connecting the VPN…',
  api: 'Waiting for Agent of Empires…',
};

export function startableOf(status: AoeStatus): 'vm' | 'vpn' | null {
  if (status.state !== 'offline') return null;
  if (status.vm) return 'vm';
  return status.vpn ? 'vpn' : null;
}

/** Starting the Agent of Empires machine, for every view that has the button. */
export function useAoeStart(onStatus: (status: AoeStatus) => void): AoeStart {
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<AoeStartStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectedAt, setConnectedAt] = useState(0);

  useEffect(() => window.jarvis.onAoeStartStep(setStep), []);

  const start = async () => {
    setBusy(true);
    setStep(null);
    setError(null);
    try {
      const result = await window.jarvis.startAoe();
      if (isIpcError(result)) setError(result.error);
      else {
        onStatus(result);
        setConnectedAt(Date.now());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return { busy, step, error, connectedAt, run: () => void start() };
}

export function AoeStartButton({ start, what }: { start: AoeStart; what: 'vm' | 'vpn' }) {
  return (
    <div class="aoe-start">
      <button type="button" disabled={start.busy} onClick={start.run}>
        {start.busy ? 'Starting…' : what === 'vm' ? 'Start VM' : 'Connect VPN'}
      </button>
      {start.busy && <span class="aoe-message" role="status">{start.step ? STEPS[start.step] : 'Checking…'}</span>}
      {!start.busy && start.error && <span class="aoe-message aoe-message--error" role="alert">{start.error}</span>}
    </div>
  );
}
