import { render } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import './settings.css';
import { ErrorBoundary, installGlobalErrorHandlers } from '../plugins/shared/ErrorBoundary';
import { GitHubAccountsSection } from './github-accounts-section';
import { DeviceCodePrompt } from './device-code-prompt';
import { McpServerSection, type McpSectionApi } from './mcp-settings-section';
import { isIpcError, type IpcErrorResponse, type CopilotUsage, type CopilotLocalMemorySetting } from '../plugins/types';
import { userCopilotFeaturesUrl } from '../plugins/shared/github-urls';

// ── Types (from preload API) ─────────────────────────────────────────────────

interface OAuthStatus {
  authenticated: boolean;
  login?: string;
  avatarUrl?: string;
  /** Not authenticated: the stored sign-in whose token can't be decrypted any more. */
  unreadableLogin?: string | null;
  /** Not authenticated: the credential single-account features use instead. */
  fallback?: { login: string; source: 'oauth' | 'pat' | 'gh-cli' } | null;
}

const FALLBACK_SOURCE: Record<'oauth' | 'pat' | 'gh-cli', string> = {
  oauth: 'Jarvis sign-in',
  pat: 'personal access token',
  'gh-cli': 'GitHub CLI token',
};

/** Why there is no usable Jarvis sign-in, and what Jarvis uses meanwhile. */
function signInStatusText(status: OAuthStatus | null): string {
  if (!status) return 'Checking…';
  const using = status.fallback
    ? ` Meanwhile Jarvis uses @${status.fallback.login}'s ${FALLBACK_SOURCE[status.fallback.source]}.`
    : '';
  if (status.unreadableLogin) {
    return `The saved sign-in for @${status.unreadableLogin} can't be read any more (the encryption key changed) — sign in again to restore it.${using}`;
  }
  return status.fallback
    ? `No Jarvis sign-in — features that work with one account use @${status.fallback.login}'s ${FALLBACK_SOURCE[status.fallback.source]}.`
    : 'Not signed in.';
}

interface PatStatus {
  hasPat: boolean;
  expired?: boolean;
  name?: string;
  login?: string;
  avatarUrl?: string;
}

interface AboutInfo {
  displayVersion: string;
  appVersion: string;
  isDev: boolean;
  branch: string | null;
  releasedAt: string | null;
  releaseUrl: string | null;
  repoUrl: string;
}
interface OnedriveRoot {
  id: number;
  path: string;
  label: string;
  addedAt: string;
}

declare const window: Window & {
  jarvis: {
    getGitHubOAuthStatus(): Promise<OAuthStatus | IpcErrorResponse>;
    getPatStatus(): Promise<PatStatus | IpcErrorResponse>;
    savePat(pat: string): Promise<{ error?: string }>;
    deletePat(): Promise<{ ok: boolean; error?: string }>;
    logout(): Promise<{ ok: boolean; error?: string }>;
    startOAuthDiscovery(): Promise<void>;
    startPatDiscovery(): Promise<void>;
    agentsList(): Promise<Array<{ id: number; name: string; description: string; system_prompt: string }> | IpcErrorResponse>;
    agentsUpdate(agentId: number, systemPrompt: string): Promise<{ ok: boolean; error?: string }>;
    onedriveListRoots(): Promise<OnedriveRoot[] | IpcErrorResponse>;
    onedriveAddRoot(label: string, folderPath?: string): Promise<{ ok?: boolean; root?: OnedriveRoot; canceled?: boolean; error?: string }>;
    onedriveRemoveRoot(rootId: number): Promise<{ ok: boolean; error?: string }>;
    groupsGetRuddrWorkspace(): Promise<{ ok: boolean; workspace: string } | IpcErrorResponse>;
    groupsSetRuddrWorkspace(workspace: string): Promise<{ ok: boolean; error?: string }>;
    getAboutInfo(): Promise<AboutInfo>;
    shellOpenUrl(url: string): Promise<{ ok: boolean; error?: string }>;
  };
};

// ── User card ────────────────────────────────────────────────────────────────

function UserCard({ name, login, avatarUrl }: { name: string; login: string; avatarUrl?: string }) {
  return (
    <div class="user-card">
      {avatarUrl && <img class="user-avatar" src={avatarUrl} alt="" />}
      <div class="user-card-info">
        <div class="user-card-name">{name}</div>
        <div class="user-card-login">@{login}</div>
      </div>
    </div>
  );
}

// ── OAuth section ────────────────────────────────────────────────────────────

function OAuthSection() {
  const [status, setStatus] = useState<OAuthStatus | null>(null);
  const [runningDiscovery, setRunningDiscovery] = useState(false);

  const refresh = async () => {
    try {
      const result = await window.jarvis.getGitHubOAuthStatus();
      if (isIpcError(result)) {
        console.error('[Jarvis] Failed to check OAuth status:', result.error);
        return;
      }
      setStatus(result);
    } catch (err) {
      console.error('[Jarvis] Failed to check OAuth status:', err);
    }
  };

  const [signIn, setSignIn] = useState<{ userCode?: string; verificationUri?: string; copied?: boolean; error?: string } | null>(null);
  useEffect(() => {
    refresh();
    // Sign-in may be started here, from the Copilot section or from the main window.
    return window.jarvis.onOAuthComplete((result) => {
      setSignIn(result.error ? { error: result.error } : null);
      void refresh();
    });
  }, []);

  const handleSignIn = async () => {
    setSignIn({});
    const result = await window.jarvis.startGitHubOAuth();
    setSignIn(result.error
      ? { error: result.error }
      : { userCode: result.userCode, verificationUri: result.verificationUri, copied: result.copied });
  };

  const handleLogout = async () => {
    if (!confirm('Sign out of GitHub? This will remove your OAuth session.')) return;
    const result = await window.jarvis.logout();
    if (isIpcError(result)) {
      console.error('[Jarvis] Failed to sign out:', result.error);
      alert('Error: ' + result.error);
    }
    await refresh();
  };

  const handleDiscovery = async () => {
    setRunningDiscovery(true);
    try {
      await window.jarvis.startOAuthDiscovery();
    } catch (err) {
      console.error('OAuth discovery failed:', err);
    }
    setRunningDiscovery(false);
  };

  return (
    <div class="section">
      <h2>Primary GitHub sign-in</h2>
      {status?.authenticated ? (
        <>
          <UserCard
            name={status.login || ''}
            login={status.login || ''}
            avatarUrl={status.avatarUrl}
          />
          <div class="btn-row">
            <button
              class="btn-secondary"
              onClick={handleDiscovery}
              disabled={runningDiscovery}
            >
              {runningDiscovery ? 'Starting\u2026' : 'Run OAuth Discovery'}
            </button>
            <div style={{ flex: 1 }} />
            <button class="btn-danger" onClick={handleLogout}>
              Sign out
            </button>
          </div>
        </>
      ) : (
        <>
          <p style={{ fontSize: '0.85rem', color: status?.unreadableLogin ? '#ffb74d' : '#778' }}>{signInStatusText(status)}</p>
          <div class="btn-row">
            <button
              class="btn-save"
              onClick={() => void handleSignIn()}
              disabled={signIn !== null && !signIn.error}
            >
              {signIn !== null && !signIn.error
                ? 'Waiting for GitHub…'
                : status?.unreadableLogin ? `Sign in again as @${status.unreadableLogin}` : 'Sign in with GitHub'}
            </button>
          </div>
          {signIn && (signIn.userCode && !signIn.error
            ? <DeviceCodePrompt key={signIn.userCode} userCode={signIn.userCode} verificationUri={signIn.verificationUri} copied={signIn.copied} />
            : (
              <p class="hint" style={{ marginTop: '0.4rem' }}>
                {signIn.error
                  ? <span style={{ color: '#ff8080' }}>Sign-in failed: {signIn.error}</span>
                  : 'Starting GitHub sign-in…'}
              </p>
            ))}
        </>
      )}
    </div>
  );
}

// ── Copilot AI credits section ───────────────────────────────────────────────
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function CopilotUsageSection() {
  const [usage, setUsage] = useState<CopilotUsage | null>(null);
  const [budget, setBudget] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [checking, setChecking] = useState(false);
  const [reauth, setReauth] = useState<{ userCode?: string; verificationUri?: string; copied?: boolean; error?: string } | null>(null);
  useEffect(() => {
    window.jarvis.getCopilotBudget()
      .then((res) => {
        if (isIpcError(res)) return;
        setBudget(res.budgetCredits);
        setDraft(res.budgetCredits !== null ? String(res.budgetCredits) : '');
      })
      .catch(() => { /* non-fatal */ });
    window.jarvis.getCopilotUsage()
      .then((res) => { if (!isIpcError(res)) setUsage(res); })
      .catch(() => { /* non-fatal */ });
    return window.jarvis.onCopilotUsageUpdated(setUsage);
  }, []);
  // After a re-authorization started here completes, clear the pending state. The main
  // process re-checks usage with the new token and pushes it via onCopilotUsageUpdated.
  const reauthActive = useRef(false);
  useEffect(() => {
    return window.jarvis.onOAuthComplete((result) => {
      if (!reauthActive.current) return;
      reauthActive.current = false;
      setReauth(result.error ? { error: result.error } : null);
    });
  }, []);
  const handleCheck = async () => {
    setChecking(true);
    try {
      const res = await window.jarvis.refreshCopilotUsage();
      if (!isIpcError(res)) setUsage(res);
    } finally {
      setChecking(false);
    }
  };
  const draftValue = draft.trim() === '' ? null : Number(draft);
  const draftValid = draftValue === null || (Number.isFinite(draftValue) && draftValue >= 0);
  const handleSave = async () => {
    if (!draftValid) return;
    setSaving(true);
    setSaved(false);
    try {
      const res = await window.jarvis.setCopilotBudget(draftValue);
      if (isIpcError(res)) {
        alert('Error: ' + res.error);
        return;
      }
      setBudget(res.budgetCredits);
      setDraft(res.budgetCredits !== null ? String(res.budgetCredits) : '');
      setSaved(true);
    } finally {
      setSaving(false);
    }
  };
  const handleReauthorize = async () => {
    setReauth({});
    reauthActive.current = true;
    const result = await window.jarvis.startGitHubOAuth();
    if (result.error) {
      reauthActive.current = false;
      setReauth({ error: result.error });
      return;
    }
    setReauth({ userCode: result.userCode, verificationUri: result.verificationUri, copied: result.copied });
  };
  // Only offer re-authorization when the OAuth token actually lacks `user` — if it already
  // has it, another round-trip through GitHub changes nothing.
  const showReauth = usage?.configured && usage.oauthHasUserScope === false;
  const needsSignIn = usage?.missingScope && usage.oauthHasUserScope === undefined;
  return (
    <div class="section">
      <h2>GitHub Copilot AI Credits</h2>
      <p class="hint">
        Copilot usage is billed in AI credits (1 AIC = $0.01) per calendar month; usage resets on the 1st (UTC).
        Set your monthly budget to track usage against it — Jarvis checks every 30 minutes and notifies you at 80% and 100%.
        When the GitHub CLI (<code>gh</code>) is logged in, Jarvis reads the same quota VS Code shows, including seats billed
        through an organization or enterprise. Without it, only usage on your personal Copilot plan is reported.
      </p>
      <div class="btn-row" style={{ alignItems: 'center', gap: '0.5rem' }}>
        <input
          type="number"
          min="0"
          step="100"
          placeholder="e.g. 3000"
          value={draft}
          onInput={(e) => { setDraft((e.target as HTMLInputElement).value); setSaved(false); }}
          onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Enter') void handleSave(); }}
        />
        <span class="hint" style={{ margin: 0 }}>
          AI credits / month{draftValue !== null && draftValid ? ` ≈ $${(draftValue * 0.01).toFixed(2)}` : ''}
        </span>
        <button
          class="btn-save"
          onClick={() => void handleSave()}
          disabled={saving || !draftValid || draftValue === budget}
        >
          {saving ? 'Saving…' : saved ? '\u2713 Saved' : 'Save'}
        </button>
      </div>
      {usage && (
        <p class="hint" style={{ marginTop: '0.6rem' }}>
          {!usage.configured
            ? 'Log in to the GitHub CLI (gh auth login) or connect GitHub (OAuth or PAT) to track Copilot usage.'
            : usage.error
              ? <>
                  <span style={{ color: '#ffb74d' }}>{usage.error}</span>
                  {needsSignIn && <> Sign in under <strong>GitHub Account</strong> above.</>}
                </>
              : <>
                  {MONTH_NAMES[usage.month - 1]} {usage.year}: <strong>{Math.round(usage.creditsUsed).toLocaleString()}</strong>
                  {usage.budgetCredits !== null ? ` of ${usage.budgetCredits.toLocaleString()}` : ''} AI credits used
                  {usage.entitlementCredits ? ` (${usage.entitlementCredits.toLocaleString()} included in the ${usage.plan ?? ''} plan)` : ''}
                  {usage.source ? ` via ${usage.source === 'gh-cli' ? 'GitHub CLI' : usage.source === 'oauth' ? 'GitHub OAuth' : 'PAT'}` : ''}.
                </>}
        </p>
      )}
      {reauth && (reauth.userCode && !reauth.error
        ? (
          <DeviceCodePrompt key={reauth.userCode} userCode={reauth.userCode} verificationUri={reauth.verificationUri} copied={reauth.copied}>
            GitHub then asks for additional permission to <strong>Personal user data (Full access)</strong> — that is the <code>user</code> scope
            needed for billing data. GitHub doesn't let you pick individual scopes.
          </DeviceCodePrompt>
        )
        : (
          <p class="hint" style={{ marginTop: '0.4rem' }}>
            {reauth.error
              ? <span style={{ color: '#ff8080' }}>Re-authorization failed: {reauth.error}</span>
              : 'Starting GitHub authorization…'}
          </p>
        ))}
      <div class="btn-row">
        <button class="btn-secondary" onClick={() => void handleCheck()} disabled={checking}>
          {checking ? 'Checking…' : 'Check usage now'}
        </button>
        {showReauth && (
          <button
            class="btn-secondary"
            title="Re-run the GitHub device sign-in. GitHub will show this as 'Personal user data — Full access' (the `user` scope), which is needed to read billing usage."
            onClick={() => void handleReauthorize()}
            disabled={reauth !== null && !reauth.error}
          >
            Re-authorize GitHub (grant billing access)
          </button>
        )}
      </div>
    </div>
  );
}
// ── Copilot Memory section ───────────────────────────────────────────────────
// The GitHub side (Copilot Memory, Dreaming) has no API, so only the local
// client switches are read; GitHub's settings page is one click away.

function memorySourceText(s: CopilotLocalMemorySetting): string {
  if (s.error) return s.error;
  if (!s.hasSettingsFile) return 'no settings file — default';
  return s.value === null ? 'not set — default' : 'set in settings';
}

function CopilotMemorySection() {
  const [settings, setSettings] = useState<CopilotLocalMemorySetting[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    window.jarvis.getCopilotLocalMemorySettings()
      .then((res) => {
        if (isIpcError(res)) { setError(res.error); return; }
        setError(null);
        setSettings(res.settings);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(load, []);

  return (
    <div class="section">
      <h2>GitHub Copilot Memory</h2>
      <p class="hint">
        Copilot Memory lets Copilot keep facts about you and your repositories between sessions; Copilot Dreaming
        tidies those memories in the background (off by default, uses AI credits). GitHub has no API for either, so
        your account choice lives on GitHub. Per-repository settings are under <strong>Copilot settings…</strong> on a
        local repository card. Below are the memory switches of the Copilot clients on this machine.
      </p>
      {error && <p class="hint" style={{ color: '#ff8080' }}>{error}</p>}
      {settings && (
        <table class="copilot-memory-table">
          <thead><tr><th>Client</th><th>Memory</th><th>Source</th></tr></thead>
          <tbody>
            {settings.map((s) => (
              <tr key={s.client} title={`${s.settingKey} in ${s.file}`}>
                <td>{s.label}</td>
                <td style={{ color: s.effective ? '#69db7c' : '#ffb74d' }}>{s.effective ? 'on' : 'off'}</td>
                <td class="hint" style={{ margin: 0 }}>
                  {memorySourceText(s)} <code>{s.settingKey}</code>{s.note ? <> · {s.note}</> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div class="btn-row">
        <button class="btn-secondary" onClick={() => void window.jarvis.openUrl(userCopilotFeaturesUrl())}>
          Open my Copilot features on GitHub
        </button>
        <button class="btn-secondary" onClick={load}>Re-read local settings</button>
      </div>
    </div>
  );
}

// ── PAT section ──────────────────────────────────────────────────────────────

function PatSection() {
  const [status, setStatus] = useState<PatStatus | null>(null);
  const [patInput, setPatInput] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [runningDiscovery, setRunningDiscovery] = useState(false);
  const [updating, setUpdating] = useState(false);

  const refresh = async () => {
    try {
      const result = await window.jarvis.getPatStatus();
      if (isIpcError(result)) {
        console.error('[Jarvis] Failed to check PAT status:', result.error);
        return;
      }
      setStatus(result);
    } catch (err) {
      console.error('[Jarvis] Failed to check PAT status:', err);
    }
  };

  useEffect(() => {
    refresh();
  }, []);

  const handleSave = async () => {
    setError('');
    if (!patInput.trim()) {
      setError('Please enter a token');
      return;
    }
    setSaving(true);
    const result = await window.jarvis.savePat(patInput.trim());
    setSaving(false);
    if (result.error) {
      setError(result.error);
    } else {
      setPatInput('');
      setError('');
      setUpdating(false);
      await refresh();
    }
  };

  const cancelUpdate = () => {
    setUpdating(false);
    setPatInput('');
    setError('');
  };

  const handleRemove = async () => {
    const result = await window.jarvis.deletePat();
    if (isIpcError(result)) {
      console.error('[Jarvis] Failed to delete PAT:', result.error);
      alert('Error: ' + result.error);
    }
    await refresh();
  };

  const handleDiscovery = async () => {
    setRunningDiscovery(true);
    try {
      await window.jarvis.startPatDiscovery();
    } catch (err) {
      console.error('PAT discovery failed:', err);
    }
    setRunningDiscovery(false);
  };

  return (
    <div class="section">
      <h2>GitHub Access — Personal Access Token</h2>

      {status?.hasPat && status.expired && (
        <div class="pat-error" style={{ marginBottom: '0.5rem' }}>
          ⚠️ Your saved Personal Access Token has expired or been revoked. GitHub features
          that rely on it (like org repo discovery) will fail until you enter a new token below.
        </div>
      )}
      {(!status?.hasPat || status.expired || updating) && (
        <div>
          <label for="pat-input">
            {updating ? 'Enter the new token to replace your current PAT' : 'Enter token to add or replace PAT'}
          </label>
          <div class="btn-row" style={{ marginTop: 0 }}>
            <input
              type="password"
              id="pat-input"
              placeholder="ghp_... or github_pat_..."
              value={patInput}
              onInput={(e: Event) => setPatInput((e.target as HTMLInputElement).value)}
            />
            <button class="btn-save" onClick={handleSave} disabled={saving}>
              {saving ? 'Saving...' : updating ? 'Update' : 'Save'}
            </button>
            {updating && (
              <button class="btn-secondary" onClick={cancelUpdate} disabled={saving}>
                Cancel
              </button>
            )}
          </div>
        </div>
      )}
      {status?.hasPat && !status.expired && (
        <>
          <UserCard
            name={status.name || status.login || 'PAT User'}
            login={status.login || ''}
            avatarUrl={status.avatarUrl}
          />
          <div class="btn-row">
            <button
              class="btn-secondary"
              onClick={handleDiscovery}
              disabled={runningDiscovery}
            >
              {runningDiscovery ? 'Running\u2026' : 'Run PAT Discovery'}
            </button>
            <button
              class="btn-secondary"
              onClick={() => { setUpdating(true); setError(''); }}
              disabled={updating}
            >
              Update token
            </button>
            <div style={{ flex: 1 }} />
            <button class="btn-danger" onClick={handleRemove}>
              Remove
            </button>
          </div>
        </>
      )}

      {error && <div class="pat-error">{error}</div>}

      <p class="hint">
        A PAT with <code>repo</code> + <code>read:org</code> scopes discovers repos in orgs that
        block OAuth apps.
      </p>
    </div>
  );
}

// ── Agent Prompts section ─────────────────────────────────────────────

interface AgentDef {
  id: number;
  name: string;
  description: string;
  system_prompt: string;
}

function AgentPromptsSection() {
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [prompt, setPrompt] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    window.jarvis.agentsList().then((list) => {
      if (isIpcError(list)) {
        console.error('[Jarvis] Failed to load agents:', list.error);
        return;
      }
      setAgents(list);
      if (list.length > 0) {
        setSelectedId(list[0].id);
        setPrompt(list[0].system_prompt);
      }
    }).catch(console.error);
  }, []);

  const selectAgent = (id: number) => {
    const agent = agents.find((a) => a.id === id);
    if (!agent) return;
    setSelectedId(id);
    setPrompt(agent.system_prompt);
    setSaveState('idle');
  };

  const handleSave = async () => {
    if (!selectedId) return;
    setSaving(true);
    setSaveState('idle');
    const result = await window.jarvis.agentsUpdate(selectedId, prompt);
    setSaving(false);
    if (result.ok) {
      setSaveState('saved');
      setAgents((prev) => prev.map((a) => a.id === selectedId ? { ...a, system_prompt: prompt } : a));
    } else {
      setSaveState('error');
      setSaveError(result.error ?? 'Unknown error');
    }
  };

  const handleReset = () => {
    const agent = agents.find((a) => a.id === selectedId);
    if (agent) setPrompt(agent.system_prompt);
    setSaveState('idle');
  };

  const selected = agents.find((a) => a.id === selectedId);

  return (
    <div class="section">
      <h2>Agent Prompts</h2>
      <div class="agent-tab-row">
        {agents.map((a) => (
          <button
            key={a.id}
            class={`btn-agent-tab${selectedId === a.id ? ' active' : ''}`}
            onClick={() => selectAgent(a.id)}
          >
            {a.name}
          </button>
        ))}
      </div>
      {selected && (
        <>
          <p class="hint" style={{ marginTop: '0.4rem', marginBottom: '0.5rem' }}>{selected.description}</p>
          <textarea
            class="agent-prompt-editor"
            value={prompt}
            rows={18}
            spellcheck={false}
            onInput={(e) => { setPrompt((e.target as HTMLTextAreaElement).value); setSaveState('idle'); }}
          />
          <div class="btn-row" style={{ marginTop: '0.5rem' }}>
            <button class="btn-save" onClick={handleSave} disabled={saving}>
              {saving ? 'Saving…' : saveState === 'saved' ? '\u2713 Saved' : 'Save Prompt'}
            </button>
            <button class="btn-secondary" onClick={handleReset} disabled={saving}>
              Reset
            </button>
          </div>
          {saveState === 'error' && <div class="pat-error" style={{ marginTop: '0.4rem' }}>{saveError}</div>}
        </>
      )}
    </div>
  );
}

// ── OneDrive Section ─────────────────────────────────────────────────────────

function OneDriveSection() {
  const [roots, setRoots] = useState<OnedriveRoot[]>([]);
  const [label, setLabel] = useState('');
  const [folderPath, setFolderPath] = useState('');
  const [adding, setAdding] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState('');

  const refresh = async () => {
    try {
      const result = await window.jarvis.onedriveListRoots();
      if (isIpcError(result)) {
        console.error('[OneDrive] Failed to list roots:', result.error);
        return;
      }
      setRoots(result);
    } catch (err) {
      console.error('[OneDrive] Failed to list roots:', err);
    }
  };

  useEffect(() => {
    refresh();
  }, []);

  const handleBrowse = async () => {
    setBrowsing(true);
    setError('');
    const result = await window.jarvis.onedriveBrowseFolder();
    setBrowsing(false);
    if (result.canceled || !result.folderPath) return;
    setFolderPath(result.folderPath);
  };

  const handleAdd = async () => {
    if (!label.trim()) {
      setError('Please enter a label for this root folder');
      return;
    }
    if (!folderPath) {
      setError('Please select a folder first');
      return;
    }
    setAdding(true);
    setError('');
    const result = await window.jarvis.onedriveAddRoot(label.trim(), folderPath);
    setAdding(false);
    if (result.canceled) return;
    if (!result.ok) {
      setError(result.error ?? 'Failed to add root');
      return;
    }
    setLabel('');
    setFolderPath('');
    await refresh();
  };

  const handleRemove = async (rootId: number, rootLabel: string) => {
    if (!confirm(`Remove OneDrive root "${rootLabel}"? Customer folder links for this root will also be removed.`)) return;
    const result = await window.jarvis.onedriveRemoveRoot(rootId);
    if (!result.ok) {
      setError(result.error ?? 'Failed to remove root');
      return;
    }
    await refresh();
  };

  return (
    <div class="section">
      <h2>OneDrive Customer Data Roots</h2>
      <p class="hint">
        Configure the OneDrive folders where your customer data lives. Jarvis will discover
        customer subfolders by matching group names — no files are downloaded.
        Add one root per entity you work for.
      </p>

      <div class="btn-row" style={{ marginTop: '0.75rem', alignItems: 'flex-end', gap: '0.5rem' }}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
          <label for="onedrive-label" style={{ fontSize: '0.82rem', color: '#aaa' }}>
            Label (e.g. "Contoso" or "Personal")
          </label>
          <input
            type="text"
            id="onedrive-label"
            placeholder="Entity name…"
            value={label}
            onInput={(e: Event) => setLabel((e.target as HTMLInputElement).value)}
            onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Enter') void handleAdd(); }}
          />
        </div>
      </div>

      <div class="btn-row" style={{ marginTop: '0.4rem', alignItems: 'center', gap: '0.5rem' }}>
        <div
          style={{
            flex: 1,
            padding: '0.4rem 0.6rem',
            background: '#1a1a28',
            border: '1px solid #333',
            borderRadius: '4px',
            fontSize: '0.8rem',
            color: folderPath ? '#ccd' : '#556',
            fontFamily: 'monospace',
            cursor: 'pointer',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          onClick={() => void handleBrowse()}
        >
          {folderPath || 'Click Browse to select a folder…'}
        </div>
        <button class="btn-secondary" onClick={() => void handleBrowse()} disabled={browsing} style={{ flexShrink: 0 }}>
          {browsing ? 'Browsing…' : 'Browse'}
        </button>
        <button class="btn-save" onClick={() => void handleAdd()} disabled={adding || !label.trim() || !folderPath} style={{ flexShrink: 0 }}>
          {adding ? 'Adding…' : 'Add'}
        </button>
      </div>

      {error && <div class="pat-error" style={{ marginTop: '0.4rem' }}>{error}</div>}

      {roots.length === 0 && (
        <p style={{ fontSize: '0.85rem', color: '#778', marginTop: '0.75rem' }}>
          No OneDrive roots configured yet.
        </p>
      )}

      {roots.length > 0 && (
        <ul style={{ listStyle: 'none', padding: 0, margin: '0.75rem 0 0' }}>
          {roots.map((r) => (
            <li
              key={r.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0.45rem 0.6rem',
                marginBottom: '0.35rem',
                background: '#1e1e2a',
                borderRadius: '5px',
                border: '1px solid #333',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: '0.85rem', color: '#dde' }}>{r.label}</div>
                <div style={{ fontSize: '0.75rem', color: '#778', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {r.path}
                </div>
              </div>
              <button
                class="btn-danger"
                style={{ marginLeft: '0.75rem', padding: '0.2rem 0.5rem', fontSize: '0.78rem', flexShrink: 0 }}
                onClick={() => void handleRemove(r.id, r.label)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Ruddr Section ───────────────────────────────────────────────────────────

function RuddrSection() {
  const [workspace, setWorkspace] = useState('');
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    window.jarvis.groupsGetRuddrWorkspace()
      .then((res) => {
        if (isIpcError(res)) {
          console.error('[Jarvis] Failed to load Ruddr workspace:', res.error);
          return;
        }
        setWorkspace(res.workspace); setDraft(res.workspace);
      })
      .catch(() => { /* non-fatal */ });
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setSaved(false);
    try {
      const result = await window.jarvis.groupsSetRuddrWorkspace(draft.trim());
      if (isIpcError(result) || result.error) {
        console.error('[Jarvis] Failed to save Ruddr workspace:', result.error);
        return;
      }
      setWorkspace(draft.trim());
      setSaved(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="section">
      <h2>Ruddr</h2>
      <p class="hint">
        Enter your Ruddr workspace slug — the part after <code>ruddr.io/app/</code>.
        Used when matching groups to Ruddr projects.
      </p>
      <div class="btn-row" style={{ alignItems: 'center', gap: '0.5rem' }}>
        <input
          id="ruddr-ws-input"
          type="text"
          placeholder="e.g. my-company"
          value={draft}
          onInput={(e) => { setDraft((e.target as HTMLInputElement).value); setSaved(false); }}
          onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Enter') void handleSave(); }}
        />
        <button
          class="btn-save"
          onClick={() => void handleSave()}
          disabled={saving || draft.trim() === workspace}
        >
          {saving ? 'Saving…' : saved ? '\u2713 Saved' : 'Save'}
        </button>
      </div>
      {workspace && (
        <p class="hint" style={{ marginTop: '0.4rem' }}>
          Current: <code>ruddr.io/app/<strong>{workspace}</strong>/…</code>
        </p>
      )}
    </div>
  );
}

// ── Startup Section ──────────────────────────────────────────────────────────
interface StartupSettings {
  openAtLogin: boolean;
  startMinimized: boolean;
  canRegisterAtLogin: boolean;
}
function StartupSection() {
  const [settings, setSettings] = useState<StartupSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    window.jarvis.getStartupSettings()
      .then(setSettings)
      .catch((err: unknown) => console.error('[Settings] Failed to load startup settings:', err));
  }, []);
  const handleSave = async () => {
    if (!settings) return;
    setSaving(true);
    setSaved(false);
    try {
      const result = await window.jarvis.setStartupSettings({
        openAtLogin: settings.openAtLogin,
        startMinimized: settings.startMinimized,
      });
      if (!result.ok) throw new Error(result.error ?? 'Failed to save startup settings');
      setSaved(true);
    } catch (err) {
      console.error('[Settings] Failed to save startup settings:', err);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div class="section">
      <h2>Windows Startup</h2>
      <label class="checkbox-row">
        <input
          type="checkbox"
          checked={settings?.openAtLogin ?? false}
          disabled={!settings?.canRegisterAtLogin}
          onChange={(e) => setSettings((current) => current && ({ ...current, openAtLogin: e.currentTarget.checked }))}
        />
        <span>Start Jarvis when I sign in to Windows</span>
      </label>
      <label class="checkbox-row">
        <input
          type="checkbox"
          checked={settings?.startMinimized ?? false}
          onChange={(e) => setSettings((current) => current && ({ ...current, startMinimized: e.currentTarget.checked }))}
        />
        <span>Start minimized to the system tray</span>
      </label>
      {!settings?.canRegisterAtLogin && (
        <p class="hint">Windows login registration is available in the installed app. Development runs use the isolated repository profile.</p>
      )}
      <div class="btn-row">
        <button class="btn-save" onClick={() => void handleSave()} disabled={!settings || saving}>
          {saving ? 'Saving…' : saved ? '✓ Saved' : 'Save Startup Settings'}
        </button>
      </div>
    </div>
  );
}
// ── App ──────────────────────────────────────────────────────────────────────
function App() {
  return (
    <>
      <h1>Settings</h1>
      {/* One ErrorBoundary per section, so a crashing section leaves the others usable. */}
      <ErrorBoundary label="Windows Startup"><StartupSection /></ErrorBoundary>
      <ErrorBoundary label="GitHub sign-in"><OAuthSection /></ErrorBoundary>
      <ErrorBoundary label="Personal Access Token"><PatSection /></ErrorBoundary>
      <ErrorBoundary label="GitHub Accounts"><GitHubAccountsSection /></ErrorBoundary>
      <ErrorBoundary label="Copilot AI Credits"><CopilotUsageSection /></ErrorBoundary>
      <ErrorBoundary label="Copilot Memory"><CopilotMemorySection /></ErrorBoundary>
      <ErrorBoundary label="OneDrive"><OneDriveSection /></ErrorBoundary>
      <ErrorBoundary label="Ruddr"><RuddrSection /></ErrorBoundary>
      <ErrorBoundary label="MCP Server"><McpServerSection api={window.jarvis as unknown as McpSectionApi} /></ErrorBoundary>
      <ErrorBoundary label="Repo Dashboard"><DashboardSettingsSection /></ErrorBoundary>
      <ErrorBoundary label="Agent Prompts"><AgentPromptsSection /></ErrorBoundary>
    </>
  );
}
// ── Dashboard Settings Section ───────────────────────────────────────────────

type DashboardCardFilter = 'all' | 'healthy' | 'warnings' | 'notifications' | 'human-notifications' | 'failed-runs';
type DashboardSortMode = 'attention' | 'local-activity' | 'remote-activity';
type DashboardNotifSort = 'count' | 'name';

interface DashboardPreferences {
  dashboardDefaultFilter?: DashboardCardFilter;
  dashboardSortMode?: DashboardSortMode;
  dashboardNotifSort?: DashboardNotifSort;
}

function DashboardSettingsSection() {
  const [prefs, setPrefs] = useState<DashboardPreferences>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const loadPrefs = async () => {
    try {
      const allPrefs = await window.jarvis.getPreferences();
      setPrefs({
        dashboardDefaultFilter: allPrefs.dashboardDefaultFilter,
        dashboardSortMode: allPrefs.dashboardSortMode,
        dashboardNotifSort: allPrefs.dashboardNotifSort,
      });
    } catch (err) {
      console.error('[Settings] Failed to load dashboard preferences:', err);
    }
  };

  useEffect(() => {
    void loadPrefs();
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setSaved(false);
    try {
      await window.jarvis.setPreferences({
        dashboardDefaultFilter: prefs.dashboardDefaultFilter,
        dashboardSortMode: prefs.dashboardSortMode,
        dashboardNotifSort: prefs.dashboardNotifSort,
      });
      setSaved(true);
    } catch (err) {
      console.error('[Settings] Failed to save dashboard preferences:', err);
    } finally {
      setSaving(false);
    }
  };

  const cardFilterOptions = [
    { value: 'all' as DashboardCardFilter, label: 'All Repos', description: 'Show all repos by default' },
    { value: 'healthy' as DashboardCardFilter, label: 'Healthy', description: 'Show only repos without warnings' },
    { value: 'warnings' as DashboardCardFilter, label: 'Need Attention', description: 'Show repos with branch or remote warnings' },
    { value: 'notifications' as DashboardCardFilter, label: 'With Notifications', description: 'Show repos that have unread notifications' },
    { value: 'human-notifications' as DashboardCardFilter, label: 'People First', description: 'Show notifications from other users' },
    { value: 'failed-runs' as DashboardCardFilter, label: 'Failed Runs', description: 'Show repos with failed workflow runs' },
  ];

  const sortModeOptions = [
    { value: 'attention' as DashboardSortMode, label: 'Attention First', description: 'Repos with warnings first, then alphabetical' },
    { value: 'local-activity' as DashboardSortMode, label: 'Local Activity', description: 'Most recently committed repos first' },
    { value: 'remote-activity' as DashboardSortMode, label: 'Remote Activity', description: 'Most recently pushed repos first' },
  ];

  const notifSortOptions = [
    { value: 'count' as DashboardNotifSort, label: 'By Count', description: 'Sort notifications by count' },
    { value: 'name' as DashboardNotifSort, label: 'By Name', description: 'Sort notifications alphabetically' },
  ];

  return (
    <div class="section">
      <h2>Repo Dashboard</h2>
      <p class="hint">Configure default views and sorting for the Repo Dashboard tab.</p>

      <div class="settings-grid">
        <div class="settings-group">
          <label>Default View</label>
          <select
            value={prefs.dashboardDefaultFilter ?? 'all'}
            onChange={(e) => setPrefs({ ...prefs, dashboardDefaultFilter: e.currentTarget.value as DashboardCardFilter })}
            class="settings-select"
          >
            {cardFilterOptions.map((opt) => (
              <option key={opt.value} value={opt.value} title={opt.description}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div class="settings-group">
          <label>Sort Repos By</label>
          <select
            value={prefs.dashboardSortMode ?? 'attention'}
            onChange={(e) => setPrefs({ ...prefs, dashboardSortMode: e.currentTarget.value as DashboardSortMode })}
            class="settings-select"
          >
            {sortModeOptions.map((opt) => (
              <option key={opt.value} value={opt.value} title={opt.description}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div class="settings-group">
          <label>Notification Sort</label>
          <select
            value={prefs.dashboardNotifSort ?? 'count'}
            onChange={(e) => setPrefs({ ...prefs, dashboardNotifSort: e.currentTarget.value as DashboardNotifSort })}
            class="settings-select"
          >
            {notifSortOptions.map((opt) => (
              <option key={opt.value} value={opt.value} title={opt.description}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div class="btn-row" style={{ marginTop: '0.75rem' }}>
        <button class="btn-save" onClick={handleSave} disabled={saving}>
          {saving ? 'Saving...' : saved ? '\u2713 Saved' : 'Save Dashboard Settings'}
        </button>
      </div>
    </div>
  );
}

// ── Mount ────────────────────────────────────────────────────────────────────

const root = document.getElementById('app')!;
installGlobalErrorHandlers();
render(<ErrorBoundary label="this window"><App /></ErrorBoundary>, root);
