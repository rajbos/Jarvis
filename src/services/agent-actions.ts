// ── Agent session actions ─────────────────────────────────────────────────────
// Turns an agent session row into something the user can act on: bring the
// right application forward for the session, or hand the agent a follow-up
// prompt (failing checks, merge conflicts). Everything here is pure planning;
// `src/plugins/active-sessions/handler.ts` executes a plan (deep link,
// terminal, PR comment, clipboard).
//
// What each client supports:
//   Copilot app      ghapp://sessions/<id> opens the session; a prompt starts a
//                    new session on the PR (ghapp://session/new?repo&pr&prompt).
//   Copilot CLI      `copilot --resume <id>` in a terminal, `-i <prompt>` to
//                    continue with a prompt. A running session that accepts
//                    peer messages (`steerable`) gets the prompt delivered into
//                    its own window instead (services/copilot-session-message.ts).
//   Copilot cloud    ghapp://github.com/<owner>/<repo>/tasks/<id>; without a repo
//                    the PR, else https://github.com/copilot/tasks/<id>. A prompt is
//                    a PR comment mentioning @copilot, which the cloud agent picks up.
//   Claude Code CLI  `claude --resume <id> [prompt]` in a terminal.
//   Claude desktop   No per-session link exists; claude://code/new?folder&q opens
//                    a new Claude Code session in the same folder with the prompt
//                    prefilled (the user presses Enter).
//   Agent of Empires The prompt goes to the session through its API
//                    (services/aoe-sessions.ts); there is no link to a session.
//   Mistral Vibe     No link or command reaches a session; the prompt goes on the
//                    clipboard. A session started by another one (an orchestrator)
//                    gets a prompt for that orchestrator instead, so it steers its
//                    own sub-session; otherwise the prompt is for the session itself.

import type { ActiveSessionEntry, AgentActionKind, PrReadiness } from '../plugins/types';
import { isSafeTerminalArg } from './process-launch';

export type { AgentActionKind };

export const AGENT_ACTION_KINDS: readonly AgentActionKind[] = ['open', 'nudge', 'fix_checks', 'resolve_conflicts'];

/** What a nudge asks the session: report where the work stands. */
export const NUDGE_PROMPT = 'Where are we?';

export type AgentActionPlan =
  | { kind: 'deep-link'; url: string; description: string; prompt: string | null; copyPrompt: boolean }
  | { kind: 'session-message'; sessionId: string; content: string; description: string; prompt: string }
  | { kind: 'aoe-message'; sessionId: string; content: string; description: string; prompt: string }
  | { kind: 'terminal'; file: string; args: string[]; cwd: string | null; description: string; prompt: string | null; copyPrompt: boolean }
  | { kind: 'pr-comment'; repoFullName: string; prNumber: number; body: string; description: string; prompt: string }
  | { kind: 'clipboard'; description: string; prompt: string }
  | { kind: 'unsupported'; description: string; prompt: string | null };

/** Deep-link schemes the handler is allowed to open. */
export const AGENT_DEEP_LINK_SCHEMES = ['ghapp:', 'claude:', 'claude-cli:'];

const MAX_PROMPT_CHARS = 4000;

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_PROMPT_CHARS);
}

/** Why a prompt action is not available right now, or null when it is. */
export function actionUnavailableReason(kind: AgentActionKind, pr: PrReadiness | null): string | null {
  if (kind === 'open' || kind === 'nudge') return null;
  if (!pr) return 'No pull request linked yet.';
  if (pr.state !== 'OPEN') return `The PR is ${pr.state.toLowerCase()}.`;
  if (kind === 'fix_checks') {
    if (pr.checks.pending > 0) return 'Checks are still running.';
    if (pr.checks.failed === 0) return 'No failing checks.';
    return null;
  }
  if (pr.mergeable !== 'CONFLICTING') return 'No merge conflicts.';
  return null;
}

/** Follow-up prompt for the agent; null when the action does not apply. */
export function buildAgentPrompt(kind: AgentActionKind, entry: ActiveSessionEntry): string | null {
  const pr = entry.pr;
  if (kind === 'nudge') return NUDGE_PROMPT;
  if (kind === 'open' || !pr || actionUnavailableReason(kind, pr)) return null;
  const ref = `${pr.repoFullName}#${pr.prNumber}`;
  if (kind === 'fix_checks') {
    const names = pr.checks.failedNames?.length ? pr.checks.failedNames.join(', ') : 'see the PR checks';
    return oneLine(`The pull request ${pr.url} (${ref}, branch \`${pr.headRef}\`) has finished its checks and ${pr.checks.failed} of ${pr.checks.total} failed: ${names}. Look at the failing logs (\`gh pr checks ${pr.prNumber} --repo ${pr.repoFullName}\` lists the runs, \`gh run view <run-id> --repo ${pr.repoFullName} --log-failed\` shows the failing steps), find the root cause, fix it on this branch, run the relevant tests locally, then commit and push the fix to \`${pr.headRef}\`.`);
  }
  const base = pr.baseRef ?? 'the base branch';
  return oneLine(`The pull request ${pr.url} (${ref}) has merge conflicts with its base branch \`${base}\`. Fetch origin, merge \`origin/${base}\` into \`${pr.headRef}\` (rebase only if that is this repository's convention), resolve every conflict keeping the intent of both sides, make sure the build and the tests pass, then push \`${pr.headRef}\` so the PR becomes mergeable again.`);
}

function isCopilotApp(entry: ActiveSessionEntry): boolean {
  return entry.session.client.startsWith('Copilot app');
}

/**
 * Plan a CLI resume in a terminal. Prompts quote branch and check names, which
 * others control; one that cannot cross the terminal's command line intact goes
 * on the clipboard instead.
 */
function terminalResume(cli: { file: string; name: string; promptFlags: string[] }, sessionId: string, cwd: string | null, prompt: string | null): AgentActionPlan {
  const args = ['--resume', sessionId];
  const copyPrompt = prompt !== null && !isSafeTerminalArg(prompt);
  if (prompt !== null && !copyPrompt) args.push(...cli.promptFlags, prompt);
  const suffix = copyPrompt ? ' — the prompt is on your clipboard, paste it there' : prompt ? ' with the prompt' : '';
  return {
    kind: 'terminal',
    file: cli.file,
    args,
    cwd,
    description: `Resume the ${cli.name} session in a terminal${suffix}`,
    prompt,
    copyPrompt,
  };
}

function quoted(title: string | null, fallbackId: string): string {
  return title ? `“${title}”` : `session ${fallbackId.slice(0, 8)}`;
}

/**
 * Mistral Vibe cannot be reached from outside the app, so the prompt goes on
 * the clipboard. When an orchestrator started the session, the prompt is
 * written for the orchestrator: it hands the work to the session it owns.
 */
function vibeClipboard(entry: ActiveSessionEntry, prompt: string): AgentActionPlan {
  const { session, pr } = entry;
  const self = quoted(session.title, session.sessionId);
  const orchestrator = session.orchestrator;
  if (orchestrator) {
    const where = session.cwd ? ` in \`${session.cwd}\`` : '';
    const about = pr ? ` on ${pr.url}` : '';
    return {
      kind: 'clipboard',
      // Only the preamble is normalized: re-capping the whole text could cut off the task's own final steps.
      prompt: `${oneLine(`The session you started, ${self} (Mistral Vibe session ${session.sessionId}${where}), needs a follow-up${about}. Hand it this task, or do it yourself in that session's worktree if it cannot take it, and report back once it is pushed:`)} ${prompt}`,
      description: `Vibe sessions can't be prompted from outside — copied a prompt for the orchestrator ${quoted(orchestrator.title, orchestrator.sessionId)}, which started this one: switch to it in Mistral Vibe and paste (Ctrl+V)`,
    };
  }
  return {
    kind: 'clipboard',
    prompt,
    description: `Vibe sessions can't be prompted from outside — copied the prompt: switch to ${self} in Mistral Vibe and paste it (Ctrl+V)`,
  };
}

function unsupported(description: string, prompt: string | null): AgentActionPlan {
  return { kind: 'unsupported', description, prompt };
}

/**
 * How to surface the session (and, with a prompt, continue it). Pure; the
 * caller executes the returned plan.
 */
export function planAgentAction(kind: AgentActionKind, entry: ActiveSessionEntry): AgentActionPlan {
  const { session, pr } = entry;
  const prompt = buildAgentPrompt(kind, entry);
  if (kind !== 'open' && !prompt) {
    return unsupported(actionUnavailableReason(kind, pr) ?? 'Action not available.', null);
  }

  // ── Agent of Empires ───────────────────────────────────────────────────────
  if (session.origin === 'aoe') {
    if (!prompt) return unsupported('Open this session in Agent of Empires.', null);
    if (session.offline) return unsupported('Agent of Empires is not reachable — is the machine on and the VPN connected?', prompt);
    return {
      kind: 'aoe-message',
      sessionId: session.sessionId,
      content: prompt,
      description: 'Sent the prompt to the Agent of Empires session',
      prompt,
    };
  }

  // ── Running Copilot CLI session that accepts messages ──────────────────────
  // The prompt lands in the session's own window, so nothing new is started.
  const steerable = session.origin === 'local' && session.provider === 'copilot' && session.steerable === true;
  if (prompt && steerable) {
    return {
      kind: 'session-message',
      sessionId: session.sessionId,
      content: prompt,
      description: 'Sent the prompt into the running Copilot session',
      prompt,
    };
  }
  if (kind === 'nudge') {
    return unsupported(
      session.provider === 'copilot' && session.origin === 'local'
        ? 'This Copilot session does not accept messages — enable sessionManagementTools in ~/.copilot/settings.json and restart the session.'
        : 'Only running Copilot CLI sessions can be nudged in place.',
      prompt,
    );
  }

  // ── Copilot cloud agent ────────────────────────────────────────────────────
  if (session.origin === 'cloud') {
    if (prompt && pr) {
      return {
        kind: 'pr-comment',
        repoFullName: pr.repoFullName,
        prNumber: pr.prNumber,
        body: `@copilot ${prompt}`,
        description: `Comment on ${pr.repoFullName}#${pr.prNumber} asking @copilot to continue`,
        prompt,
      };
    }
    if (session.repoFullName && session.cloudTaskId) {
      return {
        kind: 'deep-link',
        url: `ghapp://github.com/${session.repoFullName}/tasks/${encodeURIComponent(session.cloudTaskId)}`,
        description: 'Open the task in the GitHub Copilot app',
        prompt: null,
        copyPrompt: false,
      };
    }
    if (pr) return { kind: 'deep-link', url: pr.url, description: 'Open the pull request on GitHub', prompt: null, copyPrompt: false };
    if (session.cloudTaskId) {
      return {
        kind: 'deep-link',
        url: `https://github.com/copilot/tasks/${encodeURIComponent(session.cloudTaskId)}`,
        description: 'Open the task on github.com',
        prompt: null,
        copyPrompt: false,
      };
    }
    return unsupported('This cloud task has no task id, repository or PR to open.', null);
  }

  // ── Copilot app ────────────────────────────────────────────────────────────
  if (session.provider === 'copilot' && isCopilotApp(entry)) {
    if (prompt) {
      const repo = pr?.repoFullName ?? session.repoFullName;
      if (repo) {
        const params = new URLSearchParams({ repo, mode: 'interactive', prompt });
        if (pr) params.set('pr', String(pr.prNumber));
        return {
          kind: 'deep-link',
          url: `ghapp://session/new?${params.toString()}`,
          description: `Start a new Copilot app session on ${repo}${pr ? `#${pr.prNumber}` : ''} with the prompt`,
          prompt,
          copyPrompt: false,
        };
      }
      return {
        kind: 'deep-link',
        url: `ghapp://sessions/${encodeURIComponent(session.sessionId)}`,
        description: 'Open the session in the Copilot app — the prompt is on your clipboard, paste it there',
        prompt,
        copyPrompt: true,
      };
    }
    return {
      kind: 'deep-link',
      url: `ghapp://sessions/${encodeURIComponent(session.sessionId)}`,
      description: 'Open the session in the GitHub Copilot app',
      prompt: null,
      copyPrompt: false,
    };
  }

  // ── Copilot CLI ────────────────────────────────────────────────────────────
  if (session.provider === 'copilot') {
    return terminalResume({ file: 'copilot', name: 'Copilot CLI', promptFlags: ['-i'] }, session.sessionId, session.cwd, prompt);
  }

  // ── Mistral Vibe Desktop ───────────────────────────────────────────────────
  if (session.provider === 'mistral-vibe') {
    if (prompt) return vibeClipboard(entry, prompt);
    const by = session.orchestrator ? ` It was started by ${quoted(session.orchestrator.title, session.orchestrator.sessionId)}.` : '';
    return unsupported(`Mistral Vibe Desktop has no link or command to open or continue a session — switch to it in the app.${by}`, null);
  }

  // ── Claude Code (desktop app) ──────────────────────────────────────────────
  if (session.entrypoint === 'claude-desktop') {
    if (!session.cwd) return unsupported('Claude Desktop has no link to an existing session and this one has no folder.', prompt);
    const params = new URLSearchParams({ folder: session.cwd });
    if (prompt) params.set('q', prompt);
    return {
      kind: 'deep-link',
      url: `claude://code/new?${params.toString()}`,
      description: prompt
        ? 'Claude Desktop cannot resume a session by link — opens a new Claude Code session in the same folder with the prompt prefilled'
        : 'Claude Desktop cannot bring a session forward by link — opens a new Claude Code session in the same folder',
      prompt,
      copyPrompt: false,
    };
  }

  // ── Claude Code (terminal) ─────────────────────────────────────────────────
  return terminalResume({ file: 'claude', name: 'Claude Code', promptFlags: [] }, session.sessionId, session.cwd, prompt);
}
