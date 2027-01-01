// ── Agents IPC handlers ───────────────────────────────────────────────────────
import { dialog } from 'electron';
import { execFile } from 'child_process';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import type { Database as SqlJsDatabase } from 'sql.js';
import { safeHandle, safeSend } from '../ipc-utils';
import { logger } from '../../services/logger';
import { getConfigValue, saveDatabase } from '../../storage/database';
import { loadGitHubPat } from '../../services/github-oauth';
import { accessForPrimary, accessForRepo } from '../../services/github-repo-access';
import { DEFAULT_HOST, isValidRepoFullName } from '../../services/github-host';
import {
  fetchAndStoreWorkflowData,
  getWorkflowSummaryForRepo,
  createGitHubIssue,
} from '../../services/github-workflows';
import { cleanUpOrphanedJobs } from '../../services/workflow-job-retention';
import { checkClaudeRateLimit } from '../../services/claude';
import { resolveAccessToken } from '../claude/handler';
import { detectClaudeCli, resolveLocalRepoPath, DEFAULT_CLAUDE_AGENT_MODEL } from '../../services/claude-agent';
import { claudeAgentProvider } from './providers/claude-agent-provider';
import { checkCopilotAssignable, assignCopilotToIssue } from '../../services/github-copilot';
import {
  listAgentDefinitions,
  getAgentDefinition,
  createAgentSession,
  getAgentSession,
  runAgentSession,
} from './runner';
import { githubRequest } from '../../services/github-api';

/**
 * In-flight agent sessions, keyed by sessionId, so `agents:cancel` (and app
 * quit) can abort them. Mirrors `activeChatAborts` in chat/handler.ts.
 */
const activeAgentAborts = new Map<number, AbortController>();

/** Abort every in-flight agent session (used on app quit so escalation child processes get killed). */
export function abortAllAgentSessions(): void {
  for (const ctrl of activeAgentAborts.values()) ctrl.abort();
  activeAgentAborts.clear();
}

/**
 * Shared escalation preflight: local clone present, Claude CLI installed,
 * account not currently rate limited. Used by both the readiness probe (so
 * the UI can disable the affordance up front) and the escalate handler
 * itself (so a race between the two still fails closed with a clear reason).
 */
async function checkEscalationReadiness(
  db: SqlJsDatabase,
  repoFullName: string,
): Promise<{ ok: true; localPath: string } | { ok: false; reason: string; resetAt?: number | null }> {
  const localPath = resolveLocalRepoPath(db, repoFullName);
  if (!localPath) {
    return { ok: false, reason: 'This repository is not cloned locally — clone it first to use the Claude escalation tier.' };
  }

  const cli = await detectClaudeCli();
  if (!cli.available) {
    return { ok: false, reason: `Claude CLI not found on PATH — install Claude Code to use this tier${cli.error ? ` (${cli.error})` : ''}.` };
  }

  const resolved = await resolveAccessToken(db);
  if (!resolved) {
    return { ok: false, reason: 'Not connected to Claude — open the Claude panel and sign in first.' };
  }

  const probe = await checkClaudeRateLimit(resolved.token);
  if (probe.limited) {
    const resetNote = probe.resetAt ? ` Resets ${new Date(probe.resetAt * 1000).toLocaleString()}.` : '';
    return { ok: false, reason: `Claude rate limit reached.${resetNote}`, resetAt: probe.resetAt };
  }

  return { ok: true, localPath };
}

/**
 * Compose the issue body handed to the Copilot coding agent. The agent works
 * entirely from this text, so it always includes the diagnosis plus the
 * failing workflow/step and run links from action_data — regardless of
 * whether the LLM-authored issue_body already mentioned them.
 */
function buildCopilotHandoffIssueBody(actionData: Record<string, unknown>): string {
  const diagnosis = (actionData.issue_body as string | undefined)?.trim() || '(no diagnosis text provided)';
  const workflowName = actionData.workflow_name as string | undefined;
  const failingStep = actionData.failing_step as string | undefined;
  const runUrls = (actionData.run_urls as string[] | undefined) ?? [];

  const sections = [diagnosis];
  if (workflowName || failingStep) {
    sections.push(
      [
        '## Failing workflow',
        workflowName ? `Workflow: \`${workflowName}\`` : null,
        failingStep ? `Step: \`${failingStep}\`` : null,
      ].filter(Boolean).join('\n'),
    );
  }
  if (runUrls.length > 0) {
    sections.push(['## Failing runs', ...runUrls.map((url) => `- ${url}`)].join('\n'));
  }
  sections.push(
    '---\n_This issue was created by Jarvis and assigned to the GitHub Copilot coding agent for an automated fix attempt._',
  );
  return sections.join('\n\n');
}

export function registerHandlers(
  db: SqlJsDatabase,
  getWindow: () => BrowserWindow | null,
): void {
  cleanUpOrphanedJobs(db);

  // ── Agent definitions ─────────────────────────────────────────────────────

  safeHandle('agents:list', () => {
    return listAgentDefinitions(db);
  });

  safeHandle('agents:update', (_event, agentId: number, systemPrompt: string) => {
    if (typeof agentId !== 'number') return { ok: false, error: 'Invalid agentId' };
    if (typeof systemPrompt !== 'string' || systemPrompt.trim().length === 0) return { ok: false, error: 'Invalid systemPrompt' };
    db.run(
      `UPDATE agent_definitions SET system_prompt = ?, updated_at = datetime('now') WHERE id = ?`,
      [systemPrompt, agentId],
    );
    saveDatabase();
    return { ok: true };
  });

  // ── Run an agent session ──────────────────────────────────────────────────

  safeHandle(
    'agents:run',
    async (
      _event,
      agentId: number,
      scopeType: 'repo' | 'org' | 'global',
      scopeValue: string,
      workflowFilter?: string,
    ) => {
      if (typeof agentId !== 'number') return { ok: false, error: 'Invalid agentId' };
      if (!['repo', 'org', 'global'].includes(scopeType)) return { ok: false, error: 'Invalid scopeType' };
      if (typeof scopeValue !== 'string' || scopeValue.length === 0) return { ok: false, error: 'Invalid scopeValue' };
      if (scopeType === 'repo' && !isValidRepoFullName(scopeValue)) return { ok: false, error: 'Invalid repo name' };
      if (workflowFilter !== undefined && typeof workflowFilter !== 'string') return { ok: false, error: 'Invalid workflowFilter' };

      const model = getConfigValue(db, 'selected_ollama_model');
      if (!model) return { ok: false, error: 'No Ollama model selected. Please select one in settings.' };

      const agentDef = getAgentDefinition(db, agentId);
      if (!agentDef) return { ok: false, error: `Agent definition ${agentId} not found` };

      const sessionId = createAgentSession(db, agentId, scopeType, scopeValue, { provider: 'ollama', model });
      saveDatabase();

      // Query cached workflow run count so the renderer can show it immediately
      let workflowRunCount = 0;
      if (scopeType === 'repo') {
        try {
          const countResult = db.exec(
            'SELECT COUNT(*) FROM github_workflow_runs WHERE repo_full_name = ?',
            [scopeValue],
          );
          workflowRunCount = (countResult[0]?.values[0]?.[0] as number) ?? 0;
        } catch { /* non-fatal */ }
      }

      // Notify the renderer immediately so it can show a "waiting for model" state
      // before the first token arrives (Ollama startup + context assembly can take seconds)
      safeSend(getWindow(), 'agent:session-starting', {
        sessionId,
        agentName: agentDef.name,
        scopeType,
        scopeValue,
        workflowRunCount,
        workflowFilter: workflowFilter ?? null,
        provider: 'ollama',
      });

      // Fire and forget — results come back via agent:session-complete event
      const controller = new AbortController();
      activeAgentAborts.set(sessionId, controller);
      void runAgentSession(
        db, sessionId, agentDef, scopeType, scopeValue, model, getWindow, workflowFilter,
        undefined, { signal: controller.signal },
      ).then(() => {
        saveDatabase();
      }).catch((err: unknown) => {
        logger.error('[Agents] Session runner error:', err);
        saveDatabase();
      }).finally(() => {
        activeAgentAborts.delete(sessionId);
      });

      return { sessionId };
    },
  );

  // ── Session query ─────────────────────────────────────────────────────────

  safeHandle('agents:get-session', (_event, sessionId: number) => {
    if (typeof sessionId !== 'number') return null;
    return getAgentSession(db, sessionId);
  });

  // ── Claude Agent SDK escalation ───────────────────────────────────────────

  safeHandle('agents:escalation-readiness', async (_event, repoFullName: string) => {
    if (!isValidRepoFullName(repoFullName)) {
      return { ok: false, reason: 'Invalid repository' };
    }
    const readiness = await checkEscalationReadiness(db, repoFullName);
    if (!readiness.ok) return { ok: false, reason: readiness.reason, resetAt: readiness.resetAt ?? null };
    return { ok: true };
  });

  safeHandle('agents:escalate', async (_event, sourceSessionId: number) => {
    if (typeof sourceSessionId !== 'number') return { ok: false, error: 'Invalid sessionId' };

    const sourceSession = getAgentSession(db, sourceSessionId);
    if (!sourceSession) return { ok: false, error: 'Source session not found' };
    if (sourceSession.scope_type !== 'repo') {
      return { ok: false, error: 'Escalation is only available for repo-scoped sessions' };
    }

    const repoFullName = sourceSession.scope_value;
    if (!isValidRepoFullName(repoFullName)) return { ok: false, error: 'Invalid repo name' };
    const readiness = await checkEscalationReadiness(db, repoFullName);
    if (!readiness.ok) return { ok: false, error: readiness.reason };

    const agentDef = getAgentDefinition(db, sourceSession.agent_id);
    if (!agentDef) return { ok: false, error: `Agent definition ${sourceSession.agent_id} not found` };

    const model = DEFAULT_CLAUDE_AGENT_MODEL;
    const sessionId = createAgentSession(db, sourceSession.agent_id, 'repo', repoFullName, {
      provider: 'claude-agent-sdk',
      model,
      parentSessionId: sourceSessionId,
    });
    saveDatabase();

    safeSend(getWindow(), 'agent:session-starting', {
      sessionId,
      agentName: agentDef.name,
      scopeType: 'repo',
      scopeValue: repoFullName,
      workflowRunCount: 0,
      provider: 'claude-agent-sdk',
    });

    // Fire and forget — results come back via agent:session-complete event
    const controller = new AbortController();
    activeAgentAborts.set(sessionId, controller);
    void runAgentSession(
      db, sessionId, agentDef, 'repo', repoFullName, model, getWindow, undefined,
      claudeAgentProvider, { cwd: readiness.localPath, signal: controller.signal },
    ).then(() => {
      saveDatabase();
    }).catch((err: unknown) => {
      logger.error('[Agents] Escalated session runner error:', err);
      saveDatabase();
    }).finally(() => {
      activeAgentAborts.delete(sessionId);
    });

    return { ok: true, sessionId };
  });

  // ── Cancel a running session ──────────────────────────────────────────────

  safeHandle('agents:cancel', (_event, sessionId: number) => {
    if (typeof sessionId !== 'number') return { ok: false, error: 'Invalid sessionId' };
    const ctrl = activeAgentAborts.get(sessionId);
    if (!ctrl) return { ok: false, error: 'No running session with that id' };
    // The runner marks the session 'cancelled' and emits agent:session-cancelled.
    ctrl.abort();
    activeAgentAborts.delete(sessionId);
    return { ok: true };
  });

  // ── Finding approval lifecycle ────────────────────────────────────────────

  safeHandle('agents:approve-finding', (_event, findingId: number) => {
    if (typeof findingId !== 'number') return { ok: false };
    db.run(
      `UPDATE agent_findings SET approved = 1, approved_at = datetime('now') WHERE id = ?`,
      [findingId],
    );
    saveDatabase();
    return { ok: true };
  });

  safeHandle('agents:reject-finding', (_event, findingId: number) => {
    if (typeof findingId !== 'number') return { ok: false };
    db.run(
      `UPDATE agent_findings SET approved = 0, approved_at = datetime('now') WHERE id = ?`,
      [findingId],
    );
    saveDatabase();
    return { ok: true };
  });

  // ── Execute an approved finding's action ──────────────────────────────────

  safeHandle('agents:execute-finding', async (_event, findingId: number) => {
    if (typeof findingId !== 'number') return { ok: false, error: 'Invalid findingId' };

    const stmt = db.prepare(
      `SELECT f.id, f.action_type, f.action_data, f.approved, f.executed_at,
              s.scope_value AS repo_full_name
       FROM agent_findings f
       JOIN agent_sessions s ON s.id = f.session_id
       WHERE f.id = ?`,
    );
    stmt.bind([findingId]);
    if (!stmt.step()) { stmt.free(); return { ok: false, error: 'Finding not found' }; }
    const row = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();

    if (row.approved !== 1) return { ok: false, error: 'Finding not approved' };
    if (row.executed_at) return { ok: false, error: 'Finding already executed' };

    const actionType = row.action_type as string;
    const actionData = row.action_data
      ? (JSON.parse(row.action_data as string) as Record<string, unknown>)
      : {};
    const repoFullName = row.repo_full_name as string;
    // The session's scope_value originates in agent findings JSON (LLM output),
    // so validate it before it reaches a GitHub API call, git clone, or a path.
    if (!isValidRepoFullName(repoFullName)) {
      logger.warn('[Agents] Rejected finding with invalid repo full name:', JSON.stringify(repoFullName));
      return { ok: false, error: 'Invalid repo name' };
    }

    try {
      if (actionType === 'close_notifications') {
        const auth = await accessForPrimary(db);
        if (!auth) return { ok: false, error: 'Not authenticated with GitHub' };
        const ids = (actionData.notification_ids as string[] | undefined) ?? [];
        const dismissed: string[] = [];
        const errors: string[] = [];
        for (const id of ids) {
          try {
            const resp = await githubRequest(`https://api.github.com/notifications/threads/${id}`, {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${auth.token}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
              },
            }, { purpose: 'agents:mark-read' });
            if (!resp.ok && resp.status !== 404) {
              errors.push(`${id}: HTTP ${resp.status}`);
            } else {
              db.run('DELETE FROM github_notifications WHERE id = ?', [id]);
              dismissed.push(id);
            }
          } catch (e) {
            errors.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
            logger.warn(`[Agents] Could not mark notification ${id} read:`, e);
          }
        }
        if (errors.length > 0) {
          logger.warn('[Agents] close_notifications partial errors:', errors);
        }
        // Mark executed and return dismissed IDs so renderer can update its lists
        db.run(
          `UPDATE agent_findings SET executed_at = datetime('now'), execution_error = ? WHERE id = ?`,
          [errors.length > 0 ? errors.join(', ') : null, findingId],
        );
        saveDatabase();
        return { ok: true, dismissedIds: dismissed };
      } else if (actionType === 'create_issue') {
        const auth = await accessForRepo(db, repoFullName, DEFAULT_HOST);
        if (!auth) return { ok: false, error: 'Not authenticated with GitHub' };
        const title = (actionData.issue_title as string | undefined) ?? 'Issue from Jarvis agent';
        const body = (actionData.issue_body as string | undefined) ?? '';
        const labels = (actionData.issue_labels as string[] | undefined) ?? [];
        await createGitHubIssue(auth.token, repoFullName, title, body, labels);
      } else if (actionType === 'assign_copilot') {
        const auth = await accessForRepo(db, repoFullName, DEFAULT_HOST);
        if (!auth) return { ok: false, error: 'Not authenticated with GitHub' };

        const availability = await checkCopilotAssignable(auth.token, repoFullName);
        if (!availability.available) {
          const detail = availability.detail ? ` — ${availability.detail}` : '';
          const message = availability.reason === 'not_enabled_or_no_seat'
            ? 'Copilot coding agent is not assignable for this repository. Enable the coding agent for ' +
              'this repository/organization in GitHub Copilot settings, and make sure your GitHub account ' +
              'holds a Copilot Pro, Pro+, Business, or Enterprise seat.'
            : availability.reason === 'repo_not_found_or_no_access'
              ? `The authenticated GitHub account cannot access ${repoFullName} — check org OAuth app approval and repo permissions.`
              : `Could not verify Copilot coding agent availability for ${repoFullName}${detail}.`;
          throw new Error(message);
        }

        const title = (actionData.issue_title as string | undefined) ?? 'Workflow failure diagnosed by Jarvis';
        const labels = (actionData.issue_labels as string[] | undefined) ?? [];
        const body = buildCopilotHandoffIssueBody(actionData);
        const issue = await createGitHubIssue(auth.token, repoFullName, title, body, labels);

        try {
          await assignCopilotToIssue(auth.token, repoFullName, issue.node_id);
        } catch (assignErr) {
          const assignMsg = assignErr instanceof Error ? assignErr.message : String(assignErr);
          throw new Error(
            `Issue created (${issue.url}) but assigning Copilot coding agent failed: ${assignMsg}`,
            { cause: assignErr },
          );
        }
      } else if (actionType === 'clone_repo') {
        const result = await dialog.showOpenDialog({
          title: `Select parent folder to clone ${repoFullName} into`,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || result.filePaths.length === 0) {
          return { ok: false, error: 'No folder selected — clone cancelled' };
        }
        const parentDir = result.filePaths[0];
        const repoName = repoFullName.split('/').pop() ?? repoFullName;
        const cloneUrl = `https://github.com/${repoFullName}.git`;
        const destDir = path.join(parentDir, repoName);
        // Defense in depth: the validator above already blocks traversal, but
        // never clone outside the user-selected parent folder.
        const resolvedParent = path.resolve(parentDir);
        const resolvedDest = path.resolve(destDir);
        if (resolvedDest !== resolvedParent && !resolvedDest.startsWith(resolvedParent + path.sep)) {
          return { ok: false, error: 'Clone destination would escape the selected folder' };
        }
        await new Promise<void>((resolve, reject) => {
          execFile('git', ['clone', cloneUrl, destDir], (err) => {
            if (err) reject(new Error(`git clone failed: ${err.message}`));
            else resolve();
          });
        });
      } else {
        return { ok: false, error: `Unknown action type: ${actionType}` };
      }

      db.run(
        `UPDATE agent_findings SET executed_at = datetime('now'), execution_error = NULL WHERE id = ?`,
        [findingId],
      );
      saveDatabase();
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      db.run(
        `UPDATE agent_findings SET execution_error = ? WHERE id = ?`,
        [message, findingId],
      );
      saveDatabase();
      return { ok: false, error: message };
    }
  });

  // ── Copilot coding agent handoff — preflight capability check ──────────────
  // Lets the UI disable the "assign Copilot" action with a concrete reason
  // instead of offering a button that would always fail.

  safeHandle('agents:check-copilot-availability', async (_event, repoFullName: string) => {
    if (!isValidRepoFullName(repoFullName)) {
      return { available: false, reason: 'api_error', detail: 'Invalid repo name' };
    }
    const auth = await accessForRepo(db, repoFullName, DEFAULT_HOST);
    if (!auth) return { available: false, reason: 'not_authenticated' };
    return checkCopilotAssignable(auth.token, repoFullName);
  });

  // ── Workflow data fetching ────────────────────────────────────────────────

  safeHandle('github:fetch-workflow-runs', async (_event, repoFullName: string) => {
    if (!isValidRepoFullName(repoFullName)) {
      return { ok: false, error: 'Invalid repo name' };
    }
    const auth = await accessForRepo(db, repoFullName, DEFAULT_HOST);
    if (!auth) return { ok: false, error: 'Not authenticated with GitHub' };
    const pat = loadGitHubPat(db);
    try {
      const { runsStored } = await fetchAndStoreWorkflowData(db, auth.token, repoFullName);
      saveDatabase();
      return { ok: true, count: runsStored };
    } catch (err) {
      // GitHub returns 403 when OAuth app is blocked by the org, 404 for private repos
      // the token can't access. Retry with PAT when available.
      if (pat && err instanceof Error && /GitHub API error (403|404):/.test(err.message)) {
        try {
          const { runsStored } = await fetchAndStoreWorkflowData(db, pat, repoFullName);
          saveDatabase();
          return { ok: true, count: runsStored };
        } catch (patErr) {
          return { ok: false, error: patErr instanceof Error ? patErr.message : String(patErr) };
        }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  safeHandle('github:get-workflow-summary', (_event, repoFullName: string) => {
    if (typeof repoFullName !== 'string' || repoFullName.length === 0) {
      return { repo_full_name: repoFullName, total_runs: 0, recent_runs: [], jobs_by_run: {} };
    }
    return getWorkflowSummaryForRepo(db, repoFullName);
  });

  safeHandle('github:get-cached-workflow-info', (_event, repoFullName: string) => {
    if (typeof repoFullName !== 'string' || repoFullName.length === 0) {
      return { fetchedAt: null, runCount: 0 };
    }
    const result = db.exec(
      `SELECT MAX(fetched_at) AS latest, COUNT(*) AS cnt FROM github_workflow_runs WHERE repo_full_name = ?`,
      [repoFullName],
    );
    const row = result[0]?.values[0];
    return {
      fetchedAt: (row?.[0] as string | null) ?? null,
      runCount: (row?.[1] as number) ?? 0,
    };
  });
}
