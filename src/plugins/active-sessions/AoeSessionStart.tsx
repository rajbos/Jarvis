// ── Starting an Agent of Empires session ──────────────────────────────────────
// The provider sits around the whole main window: it knows which repositories the
// VM has, and shows the one dialog that can start a session. Every view only has a
// button that opens this dialog with a draft; nothing starts before the user
// confirms there.
import { createContext, type ComponentChildren } from 'preact';
import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import { isIpcError, type AoeRepositories, type AoeStartSessionResult, type AoeStatus } from '../types';
import { AoeStartButton, type AoeStart } from './aoe-start-button';
import { countChars, MAX_PROMPT_CHARS, MAX_TITLE_CHARS, type AoeSessionDraft } from './aoe-session-draft';

interface Starter {
  /** Null until the first answer. */
  vm: AoeRepositories | null;
  open: (draft: AoeSessionDraft) => void;
}

const StarterContext = createContext<Starter | null>(null);

export function AoeSessionStartProvider({ status, start, children }: { status: AoeStatus | null; start: AoeStart; children: ComponentChildren }) {
  const [vm, setVm] = useState<AoeRepositories | null>(null);
  const [draft, setDraft] = useState<AoeSessionDraft | null>(null);
  const request = useRef(0);

  const load = async () => {
    const current = ++request.current;
    let result: Awaited<ReturnType<typeof window.jarvis.getAoeRepositories>>;
    try {
      result = await window.jarvis.getAoeRepositories();
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (current !== request.current) return;
    if (isIpcError(result)) {
      const { error } = result;
      setVm((known) => ({ state: 'error', repositories: known?.repositories ?? [], error }));
    } else setVm(result);
  };

  // A new status can mean other settings, and after a start the machine answers again.
  useEffect(() => { void load(); }, [status, start.connectedAt]);
  // Every sweep also finds out whether the machine is on.
  useEffect(() => window.jarvis.onActiveSessionsUpdated(() => void load()), []);

  const open = (next: AoeSessionDraft) => {
    setDraft(next);
    void load();
  };

  return (
    <StarterContext.Provider value={{ vm, open }}>
      {children}
      {draft && <StartDialog draft={draft} vm={vm} start={start} onClose={() => setDraft(null)} />}
    </StarterContext.Provider>
  );
}

/** Opens the dialog for an issue or a failed run. Not there when the VM does not have the repository. */
export function StartAoeSessionButton({ draft }: { draft: AoeSessionDraft | null }) {
  const starter = useContext(StarterContext);
  const repository = starter?.vm?.repositories.find((r) => r.toLowerCase() === draft?.repository?.toLowerCase());
  if (!starter || !draft || !repository) return null;
  return (
    <button
      type="button"
      class="dash-analyse-btn"
      title="Start an Agent of Empires session for this on the VM. You can change the prompt first."
      onClick={(e) => { e.stopPropagation(); starter.open({ ...draft, repository }); }}
    >
      🏰 Start in aoe
    </button>
  );
}

/** Opens the dialog with an empty prompt. Not there until Agent of Empires is set up. */
export function NewAoeSessionButton() {
  const starter = useContext(StarterContext);
  if (!starter?.vm || starter.vm.state === 'not_configured') return null;
  return (
    <button
      type="button"
      class="as-action aoe-new-toolbar"
      title="Start an Agent of Empires session on the VM"
      onClick={() => starter.open({ repository: null, title: '', prompt: '' })}
    >
      🏰 New aoe session
    </button>
  );
}

/** Why no session can start right now, with the way out when Jarvis has one. */
function VmState({ vm, start }: { vm: AoeRepositories | null; start: AoeStart }) {
  if (!vm) return <p class="aoe-message" role="status">Checking the VM…</p>;
  switch (vm.state) {
    case 'ok':
      return vm.repositories.length > 0 ? null : <p class="aoe-message aoe-message--error">The VM has no repositories yet.</p>;
    case 'offline':
      return (
        <div class="aoe-start">
          <span class="aoe-message">Agent of Empires is not reachable{vm.startable ? '.' : '. Turn on the machine or the VPN first.'}</span>
          {vm.startable && <AoeStartButton start={start} what={vm.startable} />}
        </div>
      );
    case 'outdated':
      return <p class="aoe-message aoe-message--error">The API on the VM is too old to start sessions. Update the VM first.</p>;
    case 'not_configured':
      return <p class="aoe-message aoe-message--error">Agent of Empires is not set up (Setup → Agent of Empires).</p>;
    case 'error':
      return <p class="aoe-message aoe-message--error">{vm.error}</p>;
  }
}

function StartDialog({ draft, vm, start, onClose }: { draft: AoeSessionDraft; vm: AoeRepositories | null; start: AoeStart; onClose: () => void }) {
  const [chosen, setChosen] = useState(draft.repository ?? '');
  const [title, setTitle] = useState(draft.title);
  const [prompt, setPrompt] = useState(draft.prompt);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AoeStartSessionResult | null>(null);
  const attempt = useRef<{ content: string; id: string } | null>(null);
  const promptField = useRef<HTMLTextAreaElement>(null);

  const repositories = vm?.repositories ?? [];
  const repository = chosen || (repositories.length === 1 ? repositories[0] : '');
  const missing = vm?.state === 'ok' && repository !== '' && !repositories.includes(repository);
  const length = countChars(prompt);
  const ready = vm?.state === 'ok' && repository !== '' && !missing && prompt.trim() !== '' && length <= MAX_PROMPT_CHARS;

  useEffect(() => { promptField.current?.focus(); }, []);
  useEffect(() => {
    // While it starts, the dialog stays: its answer is the only link to the new session.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const confirm = async () => {
    // The same content again is a retry, which must not start a second session.
    const content = JSON.stringify([repository, title.trim(), prompt]);
    if (attempt.current?.content !== content) attempt.current = { content, id: crypto.randomUUID() };
    setBusy(true);
    setResult(null);
    try {
      setResult(await window.jarvis.startAoeSession({ repository, title: title.trim(), prompt, attemptId: attempt.current.id }));
    } catch (err) {
      setResult({ ok: false, uncertain: true, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  if (result?.ok) {
    const { url } = result;
    return (
      <Modal onClose={onClose}>
        <p class="aoe-message aoe-message--ok" role="status">✓ Started in {repository}. The session appears in Agent Sessions in a moment.</p>
        <div class="agent-selector-actions">
          <button type="button" class="agent-cancel-btn" onClick={onClose}>Close</button>
          {url && <button type="button" class="agent-start-btn" onClick={() => void window.jarvis.openUrl(url)}>↗ Open in aoe</button>}
        </div>
      </Modal>
    );
  }

  return (
    <Modal onClose={busy ? null : onClose}>
      {draft.repository ? (
        <div class="agent-selector-scope">
          <span class="agent-scope-label">Repository:</span>
          <span class="agent-scope-value">{repository}</span>
        </div>
      ) : (
        <label class="agent-selector-field">
          <span class="agent-selector-label">Repository</span>
          <select class="agent-selector-select" value={repository} disabled={busy} onChange={(e) => setChosen(e.currentTarget.value)}>
            <option value="" disabled>Choose a repository on the VM</option>
            {repositories.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
      )}
      <label class="agent-selector-field">
        <span class="agent-selector-label">Title (optional)</span>
        <input class="aoe-new-input" type="text" maxLength={MAX_TITLE_CHARS} value={title} disabled={busy} onInput={(e) => setTitle(e.currentTarget.value)} />
      </label>
      <label class="agent-selector-field">
        <span class="agent-selector-label">Prompt</span>
        <textarea ref={promptField} class="aoe-new-input" value={prompt} disabled={busy} onInput={(e) => setPrompt(e.currentTarget.value)} />
        <span class={`aoe-new-count${length > MAX_PROMPT_CHARS ? ' aoe-new-count--over' : ''}`}>{length} / {MAX_PROMPT_CHARS}</span>
      </label>

      <VmState vm={vm} start={start} />
      {missing && <p class="aoe-message aoe-message--error">The VM does not have this repository any more.</p>}
      {busy && (
        <p class="aoe-message" role="status">
          <span class="dismiss-spinner" /> Starting the session. This can take up to 2 minutes…
        </p>
      )}
      {result && (
        <p class="agent-selector-error" role="alert">
          {result.error}
          {result.uncertain && ' If it is not there, try again here: without changes, that never starts a second session.'}
        </p>
      )}

      <div class="agent-selector-actions">
        <button type="button" class="agent-cancel-btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" class="agent-start-btn" disabled={busy || !ready} onClick={() => void confirm()}>
          {busy ? 'Starting…' : result ? 'Try again' : 'Start session'}
        </button>
      </div>
    </Modal>
  );
}

/** Without `onClose` it cannot be closed now. A click next to it never closes it, because that would lose the prompt. */
function Modal({ onClose, children }: { onClose: (() => void) | null; children: ComponentChildren }) {
  return (
    <div class="agent-selector-overlay">
      <div class="agent-selector-modal aoe-new-modal" role="dialog" aria-modal="true" aria-label="Start an Agent of Empires session">
        <div class="agent-selector-header">
          <span class="agent-selector-title">🏰 Start an Agent of Empires session</span>
          <button type="button" class="agent-selector-close" title="Close" aria-label="Close" disabled={!onClose} onClick={() => onClose?.()}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}
