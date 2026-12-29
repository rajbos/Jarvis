import { useEffect, useRef, useState } from 'preact/hooks';
import { isIpcError, type AoeConnection, type AoeStatus, type IpcErrorResponse } from '../types';
import { parseAoeSnippet } from './aoe-settings-snippet';
import { sessionCountLabel } from './AoeStep';
import { AoeStartButton, startableOf, type AoeStart } from './aoe-start-button';

interface AoePanelProps {
  status: AoeStatus | null;
  /** Called with the new status after saving or disconnecting. */
  onStatus: (status: AoeStatus) => void;
  start: AoeStart;
  /** How many of the sessions have a merged PR, as of the last sweep. */
  mergedCount: number;
  onClose: () => void;
}

const DOCS_URL = 'https://github.com/rajbos/Jarvis/blob/main/docs/AGENT-OF-EMPIRES.md';

type Action = 'test' | 'save' | 'disconnect';
interface Message { tone: 'ok' | 'info' | 'error'; text: string }
/** Turned into text when shown: the merged count arrives after the connection does. */
interface ConnectionResult { connection: AoeConnection | AoeStatus; suffix: string }

/** What one call to the machine showed. `suffix` says what happens next, or what was stored. */
function connectionMessage({ connection, suffix }: ConnectionResult, mergedCount: number): Message {
  switch (connection.state) {
    case 'connected': return { tone: 'ok', text: `Connected: ${sessionCountLabel(connection.sessionCount ?? 0, mergedCount)}. ${suffix}` };
    case 'offline': return { tone: 'info', text: `Not reachable: the machine is off or the VPN is down. ${suffix}` };
    case 'token_refused': return { tone: 'error', text: `The machine answers, but does not accept this token. ${suffix}` };
    default: return { tone: 'error', text: `${connection.error ?? 'The API did not answer as expected'}. ${suffix}` };
  }
}

function sameServer(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export function AoePanel({ status, onStatus, start, mergedCount, onClose }: AoePanelProps) {
  const [url, setUrl] = useState(status?.url ?? '');
  const [token, setToken] = useState('');
  const [vm, setVm] = useState(status?.vm ?? '');
  const [vpn, setVpn] = useState(status?.vpn ?? '');
  const [busy, setBusy] = useState<Action | null>(null);
  const [result, setMessage] = useState<Message | ConnectionResult | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // The card is the last one on the tab, so it, or a new message at its end, may be below the fold.
  useEffect(() => { panelRef.current?.scrollIntoView({ block: 'nearest' }); }, [result]);

  const handlePaste = (event: ClipboardEvent) => {
    const snippet = parseAoeSnippet(event.clipboardData?.getData('text') ?? '');
    if (!snippet) return;
    event.preventDefault();
    setUrl(snippet.url);
    setToken(snippet.token);
    if (snippet.vm) setVm(snippet.vm);
    if (snippet.vpn) setVpn(snippet.vpn);
    setMessage({ tone: 'info', text: 'Filled in the fields from the pasted settings. Not saved yet.' });
  };

  async function run<T extends object>(action: Action, call: () => Promise<T | IpcErrorResponse>, onDone: (result: T) => void): Promise<void> {
    setBusy(action);
    setMessage(null);
    try {
      const result = await call();
      if (isIpcError(result)) setMessage({ tone: 'error', text: result.error });
      else onDone(result as T);
    } catch (err) {
      setMessage({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }

  const test = () => run('test', () => window.jarvis.testAoeConnection(url, token), (connection) => {
    const saved = token === '' && url.trim() === status?.url;
    setMessage({ connection, suffix: saved ? '' : 'Not saved yet.' });
  });

  const save = () => run('save', () => window.jarvis.saveAoeSettings(url, token, vm, vpn), (next) => {
    onStatus(next);
    setUrl(next.url ?? '');
    setToken('');
    setVm(next.vm ?? '');
    setVpn(next.vpn ?? '');
    setMessage({ connection: next, suffix: 'Saved.' });
  });

  const disconnect = () => run('disconnect', () => window.jarvis.disconnectAoe(), (next) => {
    onStatus(next);
    setUrl('');
    setToken('');
    setVm('');
    setVpn('');
    setMessage({ tone: 'info', text: 'Disconnected. The address, the token and the remembered sessions are removed.' });
  });

  const startable = status && startableOf(status);
  const hasToken = status?.hasToken ?? false;
  // The main process enforces this; here it only decides what the form asks for.
  const keepsToken = hasToken && sameServer(url.trim(), status?.url ?? '');
  const incomplete = !url.trim() || (!token.trim() && !keepsToken);
  // The sweep only knows the sessions of the saved address.
  const message = result && 'connection' in result
    ? connectionMessage(result, sameServer(url.trim(), status?.url ?? '') ? mergedCount : 0)
    : result;
  let tokenHint = 'API token';
  if (keepsToken) tokenHint = 'A token is stored. Leave empty to keep it';
  else if (hasToken) tokenHint = 'Enter the token again for this address';

  return (
    <div class="org-panel ollama-panel aoe-panel" ref={panelRef}>
      <div class="org-panel-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span>Agent of Empires</span>
        <button class="repo-panel-close" title="Close" aria-label="Close" onClick={onClose}>&times;</button>
      </div>
      <p>
        Shows the sessions of Agent of Empires in Agent Sessions. The machine that runs them needs the{' '}
        <a href={DOCS_URL} onClick={(e) => { e.preventDefault(); void window.jarvis.openUrl(DOCS_URL); }}>sessions API described in the docs</a>.
      </p>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label class="aoe-field">
          Address
          <input
            type="text"
            value={url}
            placeholder="http://10.0.0.4:8090"
            spellcheck={false}
            onPaste={handlePaste}
            onInput={(e) => setUrl(e.currentTarget.value)}
          />
        </label>
        <label class="aoe-field">
          Token
          <input
            type="password"
            value={token}
            placeholder={tokenHint}
            autocomplete="off"
            onPaste={handlePaste}
            onInput={(e) => setToken(e.currentTarget.value)}
          />
        </label>
        <p>To start the machine from Jarvis, also enter one or both of these. A running Azure VM costs money; Jarvis only starts it when you click.</p>
        <label class="aoe-field">
          Azure VM (optional)
          <input
            type="text"
            value={vm}
            placeholder="/subscriptions/…/virtualMachines/…"
            title="The resource ID of the VM. Jarvis starts it with the sign-in of the Azure CLI."
            spellcheck={false}
            onPaste={handlePaste}
            onInput={(e) => setVm(e.currentTarget.value)}
          />
        </label>
        <label class="aoe-field">
          VPN connection (optional)
          <input
            type="text"
            value={vpn}
            placeholder="Its name in Windows"
            spellcheck={false}
            onPaste={handlePaste}
            onInput={(e) => setVpn(e.currentTarget.value)}
          />
        </label>
        <p style={{ marginBottom: 0 }}>You can also paste the whole <code>"agentOfEmpires"</code> settings snippet into any field.</p>
        <div class="aoe-actions">
          <button type="submit" class="aoe-save" disabled={busy !== null || incomplete}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
          <button type="button" disabled={busy !== null || incomplete} onClick={() => void test()}>{busy === 'test' ? 'Testing…' : 'Test connection'}</button>
          {status !== null && (status.url !== null || hasToken) && (
            <button
              type="button"
              class="aoe-disconnect"
              title="Remove the address, the token and the remembered sessions"
              disabled={busy !== null}
              onClick={() => void disconnect()}
            >
              {busy === 'disconnect' ? 'Removing…' : 'Disconnect'}
            </button>
          )}
        </div>
      </form>
      {startable && <div class="aoe-start-row"><AoeStartButton start={start} what={startable} /></div>}
      {message && <div class={`aoe-message aoe-message--${message.tone}`} role="status">{message.text}</div>}
    </div>
  );
}
