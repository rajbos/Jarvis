import { useEffect, useRef, useState } from 'preact/hooks';
import { IconButton } from '../shared/IconButton';
import { repoCopilotSettingsUrl, userCopilotFeaturesUrl } from '../shared/github-urls';
import type { CopilotCloudAgentConfig, CopilotRepoSettingsResult } from '../types';

interface CopilotRepoSettingsPanelProps {
  repoFullName: string;
  host: string | null;
  onClose: () => void;
}

const TOOL_LABELS: Record<string, string> = {
  codeql: 'CodeQL',
  copilot_code_review: 'Copilot code review',
  secret_scanning: 'Secret scanning',
  dependency_vulnerability_checks: 'Dependency vulnerability checks',
};

function onOff(value: boolean | null): string {
  return value === null ? 'unknown' : value ? 'on' : 'off';
}

function Row({ label, value, title }: { label: string; value: string; title?: string }) {
  const color = value === 'on' ? '#69db7c' : value === 'off' ? '#ffb74d' : '#c8c8c8';
  return (
    <div style={{ display: 'flex', gap: '0.5rem', fontSize: '0.8rem', padding: '0.12rem 0' }} title={title}>
      <span style={{ flex: 1, color: '#c8c8c8' }}>{label}</span>
      <span style={{ color }}>{value}</span>
    </div>
  );
}

function CloudAgent({ config }: { config: CopilotCloudAgentConfig }) {
  return (
    <>
      <Row label="Agent firewall" value={onOff(config.firewallEnabled)} />
      <Row label="Recommended allowlist" value={onOff(config.firewallRecommendedAllowlist)} />
      {config.customAllowlistCount > 0 && <Row label="Custom allowlist entries" value={String(config.customAllowlistCount)} />}
      <Row label="Actions runs need approval" value={onOff(config.requireActionsWorkflowApproval)} />
      <Row label="Automations" value={onOff(config.automationsEnabled)} />
      <Row label="Write access needed to trigger automations" value={onOff(config.requireWriteAccessForAutomationTriggers)} />
      <Row label="MCP configuration" value={config.hasMcpConfiguration ? 'configured' : 'none'} />
      {Object.entries(config.enabledTools).map(([key, on]) => (
        <Row key={key} label={TOOL_LABELS[key] ?? key} value={onOff(on)} title="Checks the cloud agent runs on its own changes" />
      ))}
    </>
  );
}

/** Copilot settings of one GitHub repo: the cloud agent config we can read, and links for Memory and Dreaming. */
export function CopilotRepoSettingsPanel({ repoFullName, host, onClose }: CopilotRepoSettingsPanelProps) {
  const [result, setResult] = useState<CopilotRepoSettingsResult | null>(null);
  const [loading, setLoading] = useState(true);
  // Only the latest request may update the panel (repo switch or a second refresh).
  const requestId = useRef(0);

  async function load() {
    const id = ++requestId.current;
    setLoading(true);
    let next: CopilotRepoSettingsResult;
    try {
      next = await window.jarvis.getCopilotRepoSettings(repoFullName, host ?? undefined);
    } catch (e) {
      next = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (id !== requestId.current) return;
    setResult(next);
    setLoading(false);
  }

  useEffect(() => { void load(); }, [repoFullName, host]);

  const open = (url: string) => void window.jarvis.openUrl(url);
  const settingsUrl = repoCopilotSettingsUrl(repoFullName, host);

  return (
    <div class="repo-panel copilot-settings-panel" id="copilot-repo-settings-panel">
      <div class="repo-panel-header">
        <span class="repo-panel-title">Copilot · {repoFullName}</span>
        <span style={{ flex: 1 }} />
        <IconButton icon={<>&#8635;</>} label="Refresh" onClick={() => void load()} disabled={loading} />
        <IconButton icon={<>&times;</>} label="Close" onClick={onClose} />
      </div>

      <h3 class="copilot-settings-heading">Memory &amp; Dreaming</h3>
      <div style={{ fontSize: '0.78rem', color: '#8899aa', marginBottom: '0.4rem' }}>
        GitHub has no API for these settings, so Jarvis can't show their state. Change them on GitHub:
      </div>
      <ul style={{ margin: '0 0 0.4rem 1rem', padding: 0, fontSize: '0.78rem', color: '#c8c8c8' }}>
        <li><strong>Repository memories</strong>: Settings → Copilot → Memory, "Allow Copilot to store and retrieve repository facts". Stored facts are listed there too (write access).</li>
        <li><strong>Dreaming</strong>: Settings → Copilot → Dreaming (off by default; repo admin, personally owned repos). Organization repos follow the org policy.</li>
        <li><strong>Your own</strong> Copilot Memory and Dreaming choice is a personal setting.</li>
      </ul>
      <div class="repo-card-actions" style={{ marginBottom: '0.6rem' }}>
        <button title={settingsUrl} onClick={() => open(settingsUrl)}>Repo Copilot settings</button>
        <button title={userCopilotFeaturesUrl(host)} onClick={() => open(userCopilotFeaturesUrl(host))}>My Copilot features</button>
      </div>

      <h3 class="copilot-settings-heading">Cloud agent</h3>
      {loading && <div style={{ color: '#99a', fontSize: '0.85rem' }}>Reading settings from GitHub…</div>}
      {!loading && result && !result.ok && <div style={{ color: '#ff8787', fontSize: '0.85rem' }}>{result.error}</div>}
      {!loading && result?.ok && (result.cloudAgent
        ? <CloudAgent config={result.cloudAgent} />
        : <div style={{ color: '#ffd43b', fontSize: '0.78rem' }}>{result.cloudAgentNote}</div>)}
    </div>
  );
}
