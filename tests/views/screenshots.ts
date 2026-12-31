/**
 * Renders every Jarvis window and main-window tab headless from the synthetic
 * fixtures and saves one PNG per view, so a renderer / CSS change can be looked
 * at without launching the app.
 *
 *   npm run screenshots                       → screenshots/<name>.png
 *   npm run screenshots -- -t agent-sessions  → only the views whose name matches
 *   JARVIS_SCREENSHOT_DIR=out npm run screenshots
 *
 * Output is deterministic: the fixture clock and the page clock are pinned, the
 * viewport is fixed, the locale/timezone are en-US/UTC and all CSS animations
 * and transitions are disabled (see `deterministic` in view-harness.ts).
 *
 * This file is run by vitest.screenshots.config.ts only — it is not part of
 * `npm run test:views`.
 */
import { describe, it, expect } from 'vitest';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'playwright';
import { useViewHarness, type OpenViewOptions, type ViewName } from './harness/view-harness';
import { AOE_OFFLINE_SNAPSHOT, AOE_PR_SNAPSHOT, MERGED_AOE_SNAPSHOT, NO_SESSIONS_SNAPSHOT, ORG_ACME, REPO_HAMMOCK, REPO_ROCKET } from './harness/fixtures';

const ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.resolve(ROOT, process.env.JARVIS_SCREENSHOT_DIR ?? 'screenshots');
/** Fixed clock: a Wednesday afternoon so relative dates ("Yesterday", "Mon") stay stable. */
const NOW = Date.UTC(2030, 0, 16, 14, 32, 0);
const VIEWPORT = { width: 1600, height: 900 };

interface Shot {
  /** Output file name (without .png) and the `-t` filter key. */
  name: string;
  view: ViewName;
  /** Main-window tab to click before capturing, matched against the tab bar buttons. */
  tab?: RegExp;
  /** Text that must be visible before the capture (proves the data loaded). */
  waitFor: string[];
  /** Extra steps after the tab is open (e.g. opening a Setup step). */
  prepare?: (page: Page) => Promise<void>;
  /** Capture the whole scrollable page instead of just the viewport. */
  fullPage?: boolean;
  open?: Omit<OpenViewOptions, 'now' | 'viewport' | 'deterministic'>;
}

const setupTab = (page: Page, name: RegExp) => page.locator('.setup-menu').getByRole('tab', { name });

const openAoe = (page: Page) => setupTab(page, /^Agent of Empires/).click();

const openHammock = (page: Page) => page.locator('.dash-repo-row', { hasText: 'hammock' }).locator('.dash-repo-summary').click();
const openIssueDialog = async (page: Page) => { await openHammock(page); await page.getByRole('button', { name: /Start in aoe/ }).click(); };

const SHOTS: Shot[] = [
  { name: 'repo-dashboard-issue', view: 'index', waitFor: ['Start in aoe', 'Hammock swings'], prepare: openHammock },
  {
    name: 'aoe-start-issue', view: 'index', waitFor: ['Start session', 'Repository:'],
    prepare: openIssueDialog,
  },
  {
    name: 'aoe-start-vm-off', view: 'index', waitFor: ['Start VM', 'not reachable'],
    prepare: openIssueDialog,
    open: { responses: { getAoeRepositories: { state: 'offline', repositories: [REPO_HAMMOCK], startable: 'vm' } } },
  },
  {
    name: 'aoe-start-uncertain', view: 'index', waitFor: ['Try again', 'may have started'],
    prepare: async (page) => { await openIssueDialog(page); await page.getByRole('button', { name: 'Start session' }).click(); },
    open: {
      responses: {
        startAoeSession: { ok: false, uncertain: true, error: 'No confirmation from Agent of Empires. The session may have started, so check Agent of Empires first.' },
      },
    },
  },
  {
    name: 'aoe-start-free', view: 'index', tab: /Agent Sessions/, waitFor: ['Choose a repository'],
    prepare: (page) => page.getByRole('button', { name: /New aoe session/ }).click(),
  },
  {
    name: 'aoe-start-done', view: 'index', waitFor: ['Started in', 'Open in aoe'],
    prepare: async (page) => { await openIssueDialog(page); await page.getByRole('button', { name: 'Start session' }).click(); },
  },
  { name: 'repo-dashboard', view: 'index', waitFor: ['rocket-sled', 'anvil-api', 'hammock'] },
  {
    // A repo row expanded by keyboard, with the focus ring on its name.
    name: 'repo-dashboard-expanded', view: 'index', waitFor: ['Open in terminal', 'Open on GitHub'],
    prepare: async (page) => {
      const row = page.locator('.dash-repo-summary').first().getByRole('button');
      await page.keyboard.press('Tab');
      await row.focus();
      await page.keyboard.press('Enter');
    },
  },
  {
    name: 'repo-dashboard-ci-health', view: 'index', waitFor: ['rocket-sled', 'Top failing', 'Launch tests'],
    prepare: (page) => page.getByRole('button', { name: /CI health/ }).click(),
  },
  {
    name: 'repo-dashboard-ci-focus', view: 'index', waitFor: ['Filtered by CI health', 'Launch tests workflow run failed'],
    prepare: async (page) => {
      await page.getByRole('button', { name: /CI health/ }).click();
      await page.locator('.ci-health-row', { hasText: 'Launch tests' }).first().click();
    },
  },
  { name: 'groups-dashboard', view: 'index', tab: /Groups Dashboard/, waitFor: ['Acme Retainer', 'Globex Pilot'] },
  {
    name: 'agent-sessions', view: 'index', tab: /Agent Sessions/,
    waitFor: ['Teach the rocket sled to brake', 'Running 17/21', 'Failed 2/9', 'Not pushed', 'PR lookup failed', 'No PR yet', '2 new comments'],
  },
  {
    name: 'status-bar-agent-sessions', view: 'index', tab: /Agent Sessions/, waitFor: ['Teach the rocket sled to brake', 'ready for review'],
    prepare: (page) => page.locator('.bg-status-sessions').hover(),
  },
  {
    // A prompt that could only be put on the clipboard (Mistral Vibe): the row tells the user where to paste it.
    name: 'agent-sessions-clipboard-prompt', view: 'index', tab: /Agent Sessions/, waitFor: ['Teach the rocket sled to brake', 'paste'],
    prepare: (page) => page.getByRole('button', { name: /Fix \d+ failing check/ }).first().click(),
    open: {
      responses: {
        runAgentSessionAction: {
          ok: true,
          kind: 'clipboard',
          message: 'Vibe sessions can\'t be prompted from outside — copied a prompt for the orchestrator “Open issues sweep”, which started this one: switch to it in Mistral Vibe and paste (Ctrl+V)',
          prompt: 'The session you started, “Tidy the launch checklist”, needs a follow-up.',
        },
      },
    },
  },
  {
    // Agent of Empires sessions only, after sending one a prompt.
    name: 'agent-sessions-aoe', view: 'index', tab: /Agent Sessions/, waitFor: ['Grease the wheel bearings', 'Sent the prompt'],
    prepare: async (page) => {
      await page.getByRole('button', { name: /^AoE/ }).click();
      await page.getByRole('button', { name: /Where are we/ }).click();
    },
    open: {
      responses: {
        runAgentSessionAction: { ok: true, kind: 'session-message', message: 'Sent the prompt to the Agent of Empires session', prompt: 'Where are we?' },
      },
    },
  },
  {
    name: 'agent-sessions-aoe-pr-cost', view: 'index', tab: /Agent Sessions/, waitFor: ['Grease the wheel bearings', 'PR ~$4.10 + EUR 1.23* VM'],
    open: { responses: { getActiveSessions: AOE_PR_SNAPSHOT } },
  },
  {
    name: 'agent-sessions-aoe-vm-down', view: 'index', tab: /Agent Sessions/, waitFor: ['Polish the rocket nozzle', 'Grease the wheel bearings'],
    open: { responses: { getActiveSessions: AOE_OFFLINE_SNAPSHOT } },
  },
  { name: 'browser', view: 'index', tab: /Browser/, waitFor: ['Browser Skills', 'Fixture weather check'] },
  { name: 'setup', view: 'index', tab: /Setup/, waitFor: ['GitHub Account', 'Local Repositories', 'Groups', 'Ollama AI', 'Claude AI', 'Agent of Empires'] },
  {
    name: 'agent-sessions-aoe-hint', view: 'index', tab: /Agent Sessions/, waitFor: ['Using Agent of Empires'],
    open: { responses: { getActiveSessions: NO_SESSIONS_SNAPSHOT } },
  },
  {
    name: 'setup-aoe-merged', view: 'index', tab: /Setup/, waitFor: ['4 sessions, 1 merged on', 'Connected: 4 sessions, 1 merged'],
    prepare: async (page) => { await openAoe(page); await page.getByRole('button', { name: 'Test connection' }).click(); },
    open: {
      responses: {
        getActiveSessions: MERGED_AOE_SNAPSHOT,
        getAoeStatus: { state: 'connected', url: 'http://10.0.0.4:8090', hasToken: true, sessionCount: 4 },
        testAoeConnection: { state: 'connected', sessionCount: 4 },
      },
    },
  },
  {
    name: 'agent-sessions-aoe-start', view: 'index', tab: /Agent Sessions/, waitFor: ['Start VM', 'Azure could not start'],
    prepare: (page) => page.getByRole('button', { name: 'Start VM' }).click(),
    open: {
      responses: {
        getActiveSessions: {
          ...NO_SESSIONS_SNAPSHOT,
          sources: { ...NO_SESSIONS_SNAPSHOT.sources, aoe: { ok: true, count: 0, offline: true, startable: 'vm' } },
        },
        startAoe: { ok: false, error: 'Azure could not start the VM (AllocationFailed): there is no capacity for this size right now.' },
      },
    },
  },
  {
    name: 'setup-aoe-start', view: 'index', tab: /Setup/, waitFor: ['Not reachable', 'Start VM'], prepare: openAoe,
    open: {
      responses: {
        getAoeStatus: {
          state: 'offline', url: 'http://10.0.0.4:8090', hasToken: true, vpn: 'example-vpn',
          vm: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.Compute/virtualMachines/vm-example',
        },
      },
    },
  },
  {
    name: 'setup-aoe-not-set-up', view: 'index', tab: /Setup/, waitFor: ['Not set up', 'Test connection'], prepare: openAoe,
    open: { responses: { getAoeStatus: { state: 'not_configured', url: null, hasToken: false } } },
  },
  { name: 'setup-aoe-connected', view: 'index', tab: /Setup/, waitFor: ['1 session on', 'Disconnect'], prepare: openAoe },
  {
    name: 'setup-aoe-not-reachable', view: 'index', tab: /Setup/, waitFor: ['Not reachable', 'Saved.'],
    prepare: async (page) => { await openAoe(page); await page.getByRole('button', { name: 'Save', exact: true }).click(); },
    open: {
      responses: {
        getAoeStatus: { state: 'offline', url: 'http://10.0.0.4:8090', hasToken: true },
        saveAoeSettings: { state: 'offline', url: 'http://10.0.0.4:8090', hasToken: true },
      },
    },
  },
  {
    name: 'setup-aoe-token-refused', view: 'index', tab: /Setup/, waitFor: ['Token refused', 'does not accept this token'],
    prepare: async (page) => { await openAoe(page); await page.getByRole('button', { name: 'Test connection' }).click(); },
    open: {
      responses: {
        getAoeStatus: { state: 'token_refused', url: 'http://10.0.0.4:8090', hasToken: true },
        testAoeConnection: { state: 'token_refused' },
      },
    },
  },
  {
    name: 'setup-aoe-address-not-allowed', view: 'index', tab: /Setup/, waitFor: ['Address not allowed', 'Disconnect'], prepare: openAoe,
    open: { responses: { getAoeStatus: { state: 'url_not_allowed', url: 'http://aoe.example.org', hasToken: true } } },
  },
  {
    name: 'setup-orgs', view: 'index', tab: /Setup/, waitFor: ['Organizations', '2 repos'],
    prepare: (page) => page.locator('.discovery-toggle').click(),
  },
  {
    // Repo cards of one org, with the keyboard focus ring on the second card's title.
    name: 'setup-org-repos', view: 'index', tab: /Setup/, waitFor: ['rocket-sled', 'anvil-api', 'Fixture repository'],
    prepare: async (page) => {
      await page.locator('.discovery-toggle').click();
      await page.locator('.org-item', { hasText: ORG_ACME }).click();
      // Past the first card's title, star and unread badge.
      await page.locator('.repo-panel-close').focus();
      for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
    },
  },
  {
    name: 'setup-secrets', view: 'index', tab: /Setup/, waitFor: ['Repository Secrets', 'FIXTURE_DEPLOY_KEY'],
    prepare: (page) => setupTab(page, /^Secrets/).click(),
  },
  {
    name: 'setup-local-branch-cleanup', view: 'index', tab: /Setup/, waitFor: ['Branch cleanup', 'feature/turbo-boost', 'PR #41 merged'],
    prepare: async (page) => {
      await setupTab(page, /^Local Repositories/).click();
      await page.getByText('acme-labs', { exact: true }).first().click();
      await page.getByText('Clean up branches…').first().click();
    },
  },
  {
    name: 'setup-groups', view: 'index', tab: /Setup/, waitFor: ['Acme Retainer', 'Add local repo to group'],
    prepare: async (page) => {
      await setupTab(page, /^Groups/).click();
      await page.locator('.groups-layout li').getByRole('button', { name: 'Acme Retainer' }).click();
      await page.locator('.groups-layout li').first().scrollIntoViewIfNeeded();
    },
  },
  {
    name: 'setup-signed-out', view: 'index', tab: /Setup/, waitFor: ['Sign in with GitHub'],
    open: { responses: { getGitHubOAuthStatus: { authenticated: false } } },
  },
  {
    name: 'setup-oauth-expired', view: 'index', tab: /Setup/, waitFor: ['Sign in again'],
    open: {
      responses: {
        getGitHubRateLimit: {
          oauth: { configured: true, resource: null, error: 'HTTP 401 — token expired or revoked', tokenExpired: true },
          pat: { configured: false, resource: null },
          fetchedAt: '2030-01-15T12:00:00.000Z',
        },
      },
    },
  },
  { name: 'dismissed', view: 'index', tab: /Dismissed/, waitFor: ['Auto-Dismissed Notifications', 'Bump fixture-lib from 0.9.0 to 1.0.0'] },
  {
    name: 'aoe-vm-flyout', view: 'index', waitFor: ['VM running', 'Public IP', '21.10', 'up to 72 hours'],
    prepare: (page) => page.locator('.bg-status-aoe-vm').hover(),
  },
  {
    // The costs fail, the power state does not.
    name: 'aoe-vm-flyout-no-permission', view: 'index', waitFor: ['VM off', 'Cost Management Reader'],
    open: {
      responses: {
        getAoeVmStatus: { name: 'vm-example', power: 'deallocated', checkedAt: new Date(NOW).toISOString() },
        getAoeVmCosts: {
          days: [], tables: [], fetchedAt: null, retryAt: new Date(NOW + 600_000).toISOString(),
          error: 'Your Azure account may not read these costs. It needs the Cost Management Reader role on the resource group of the VM.',
        },
      },
    },
    prepare: (page) => page.locator('.bg-status-aoe-vm').hover(),
  },
  {
    name: 'copilot-flyout', view: 'index', waitFor: ['By model', '@test-user-work'],
    prepare: (page) => page.locator('.bg-status-copilot').hover(),
  },
  {
    name: 'copilot-raw-json', view: 'index', waitFor: ['raw API responses', 'GET /copilot_internal/user'],
    prepare: async (page) => {
      await page.locator('.bg-status-copilot').hover();
      await page.locator('.bg-status-copilot').getByRole('button', { name: 'Raw JSON' }).click();
    },
  },
  {
    // Running, failed and idle tasks, with the pointer on an idle task's Run button.
    name: 'background-tasks-flyout', view: 'index', waitFor: ['Fetch notifications'],
    open: {
      responses: {
        listBackgroundTasks: [
          { id: 'notifications', label: 'Fetch notifications', running: false, intervalMs: 900_000, lastStatus: 'success' },
          { id: 'ruddr-hours-discovery', label: 'Ruddr hours discovery', running: true, intervalMs: 600_000, lastStatus: 'failed' },
          {
            id: 'ruddr-project-refresh', label: 'Ruddr project refresh', running: false, intervalMs: 3_600_000,
            lastStatus: 'failed', lastError: '2030-01-14: Ruddr week page did not render within 25s (url https://www.ruddr.io/app/fixture-workspace/time/week)',
          },
        ],
      },
    },
    prepare: async (page) => {
      await page.locator('.bg-status-tasks').hover();
      await page.locator('.bg-status-task-run').first().hover();
    },
  },
  {
    name: 'pat-rate-limit-flyout', view: 'index', waitFor: ['PAT resets at', 'GraphQL % remaining'],
    prepare: (page) => page.locator('.bg-status-ratelimit').last().hover(),
  },
  {
    name: 'github-api-usage', view: 'index', waitFor: ['GitHub API usage', '@test-user', 'Calls made by Jarvis', 'notifications-sync:actor', 'Busiest requests', 'Show all 9 requests'],
    prepare: (page) => page.locator('.bg-status-ratelimit .bg-status-rate-limit').first().click(),
  },
  {
    name: 'pat-rate-limit-history', view: 'index', waitFor: ['PAT rate-limit history', 'Lowest in range'],
    prepare: async (page) => {
      await page.locator('.bg-status-ratelimit .bg-status-rate-limit').last().click();
      await page.locator('.bg-apiu-token').last().getByRole('button', { name: '30-day history' }).click();
      await page.getByRole('button', { name: '7d' }).click();
      await page.locator('.bg-rlh-chart svg').hover({ position: { x: 560, y: 120 } });
    },
  },
  {
    name: 'claude-usage-history', view: 'index', waitFor: ['Claude usage history', 'Highest in range'],
    prepare: async (page) => {
      await page.locator('.bg-status-rate-limit', { hasText: /^Claude/ }).click();
      await page.getByRole('button', { name: '7d' }).click();
    },
  },
  {
    name: 'copilot-credits-history', view: 'index', waitFor: ['Copilot AI credits', 'Highest in range'],
    prepare: (page) => page.locator('.bg-status-copilot .bg-status-rate-limit').click(),
  },
  {
    // Agent analysis in flight: the chat panel shows the "stop analysis" control.
    name: 'agent-analysis-running', view: 'index', waitFor: ['Analysing acme/rocket-sled', 'stop analysis'],
    open: { responses: { getSelectedOllamaModel: 'fixture-model:3b' } },
    prepare: async (page) => {
      await page.evaluate(() => window.__jarvisTest.emit('onOpenChat'));
      // The chat panel mounts (and subscribes to the event) asynchronously after onOpenChat, so a single emit can
      // fire before anyone listens. Re-emit until the panel reacts; the handler resets its state, so it is idempotent.
      await expect.poll(async () => {
        await page.evaluate(() => {
          window.__jarvisTest.emit('onAgentSessionStarting', {
            sessionId: 42, agentName: 'Notification Triage', scopeType: 'repo', scopeValue: 'acme/rocket-sled',
            workflowRunCount: 3, workflowFilter: null, provider: 'ollama',
          });
        });
        return page.locator('.ec-agent-stop').count();
      }, { message: 'waiting for the chat panel to pick up the agent session' }).toBe(1);
    },
  },
  {
    // Finished Claude escalation: findings panel with the reported session cost.
    name: 'agent-session-result', view: 'index', waitFor: ['Agent Findings', 'Cost: $0.43'],
    open: {
      responses: {
        getSelectedOllamaModel: 'fixture-model:3b',
        agentsGetSession: {
          id: 43, agent_id: 1, agent_name: 'Workflow Failure Analyst', scope_type: 'repo', scope_value: 'acme/rocket-sled',
          status: 'completed', started_at: '2026-01-01T10:00:00Z', completed_at: '2026-01-01T10:05:00Z', summary: 'ok',
          findings: [{
            id: 1, session_id: 43, finding_type: 'investigate', subject: 'ci.yml', reason: 'Flaky step', pattern: null,
            action_type: 'none', action_data: null, approved: null, approved_at: null, executed_at: null, execution_error: null,
          }],
          provider: 'claude-agent-sdk', model: 'fixture-model', parent_session_id: 42, cost_usd: 0.4267,
        },
      },
    },
    prepare: async (page) => {
      await page.evaluate(() => window.__jarvisTest.emit('onOpenChat'));
      await expect.poll(async () => {
        await page.evaluate(() => window.__jarvisTest.emit('onAgentSessionComplete', { sessionId: 43 }));
        return page.locator('.agent-approval-panel').count();
      }, { message: 'waiting for the chat panel to show the session result' }).toBe(1);
    },
  },
  {
    // Failed update check handed to the chat: the badge opens a diagnostic card.
    name: 'update-diagnostic', view: 'index',
    waitFor: ['Update could not be verified', 'Explain this', 'Open log', 'Rejecting downloaded update'],
    open: {
      responses: {
        getSelectedOllamaModel: 'fixture-model:3b',
        getUpdateState: {
          status: 'error',
          error: 'New version 9.9.10 is not signed by the application owner: no build provenance attestation exists for this download',
          diagnostic: {
            id: 'updates-fixture',
            source: 'updates',
            title: 'Update check failed',
            summary: 'Jarvis downloaded the update but could not prove it was built by the official release workflow, so it was not installed. This protects against tampered releases; check that the release has a build provenance attestation.',
            facts: [
              { label: 'Cause', value: 'Update could not be verified' },
              { label: 'Installed version', value: '9.9.9' },
              { label: 'Update version', value: '9.9.10' },
              { label: 'Error code', value: 'ERR_UPDATER_INVALID_SIGNATURE' },
              { label: 'Error', value: 'New version 9.9.10 is not signed by the application owner: no build provenance attestation exists for this download' },
            ],
            logFilter: 'Update',
            links: [
              { label: 'Releases page', url: 'https://example.invalid/jarvis/releases' },
              { label: 'Release v9.9.10', url: 'https://example.invalid/jarvis/releases/tag/v9.9.10' },
            ],
            retry: 'update-check',
            occurredAt: '2030-01-16T14:30:00.000Z',
          },
        },
        getDiagnosticLogTail: [
          '2030-01-16T14:29:58.000Z [INFO] [AutoUpdater] Found version 9.9.10 (url: Jarvis-Setup-9.9.10.exe)',
          '2030-01-16T14:30:00.000Z [WARN] [Updates] Rejecting downloaded update: no build provenance attestation exists for this download',
          '2030-01-16T14:30:00.000Z [WARN] [Updates] Update check failed: Error: New version 9.9.10 is not signed by the application owner',
        ],
      },
    },
    prepare: async (page) => {
      await page.getByRole('button', { name: /Update check failed/ }).click();
      await page.getByRole('button', { name: /Recent log lines/ }).click();
    },
  },
  {
    // Digest panel appended to the right of the org notifications panel.
    name: 'setup-notif-digest', view: 'index', tab: /Setup/,
    waitFor: ['Digest', REPO_ROCKET, '#9001 Add turbo boost to the sled launcher', 'Passed', '1 failed'],
    prepare: async (page) => {
      await page.locator('.discovery-toggle').click();
      await page.locator('.org-item', { hasText: ORG_ACME }).locator('.notif-badge-clickable').first().click();
      await page.getByRole('button', { name: /Digest/ }).click();
    },
  },
  {
    // SearchBar in Files mode: semantic hits with scores.
    name: 'search-files', view: 'index', waitFor: ['Launch-Sled.ps1', '87%', 'semantic'],
    prepare: async (page) => {
      await page.locator('.search-mode-btn', { hasText: 'Files' }).click();
      await page.locator('.search-wrap input').fill('pipeline minutes');
    },
  },
  { name: 'settings', view: 'settings', waitFor: ['Windows Startup', 'GitHub Accounts', 'MCP Server'], fullPage: true },
  { name: 'about', view: 'about', waitFor: ['9.9.9-fixture'] },
];

// Bundled Chromium, so local shots match the ones CI posts on a pull request.
const harness = useViewHarness('bundled');

describe('view screenshots', () => {
  for (const shot of SHOTS) {
    it(shot.name, async () => {
      const view = await harness.open(shot.view, { ...shot.open, now: NOW, viewport: VIEWPORT, deterministic: true });
      const { page } = view;
      if (shot.tab) {
        await page.locator('.tab-bar').getByRole('button', { name: shot.tab }).click();
        await expect.poll(() => page.locator('.tab-active').innerText()).toMatch(shot.tab);
      }
      await shot.prepare?.(page);
      for (const text of shot.waitFor) {
        // Case-insensitive: several headings are upper-cased by CSS.
        await expect
          .poll(async () => (await page.locator('body').innerText()).toLowerCase(), { message: `waiting for "${text}"` })
          .toContain(text.toLowerCase());
      }
      // Let the last data-driven re-render and font loading settle.
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(250);

      await mkdir(OUT_DIR, { recursive: true });
      const file = path.join(OUT_DIR, `${shot.name}.png`);
      await page.screenshot({ path: file, fullPage: shot.fullPage ?? false, animations: 'disabled', caret: 'hide' });
      console.log(`screenshot: ${file}`);

      expect(view.blockedRequests, 'requests that tried to leave the harness').toEqual([]);
      expect(view.errors, 'page errors / console.error output').toEqual([]);
    });
  }
});
