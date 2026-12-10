/// <reference path="../../src/types/sql.js.d.ts" />
/**
 * Unit tests for the Claude Agent SDK escalation service.
 *
 * Covers the pure DB lookups (resolveLocalRepoPath, resolveEscalationRunInfo),
 * the stream-json parsing helpers, CLI-availability detection (mocked
 * child_process.spawn — no real CLI is invoked), and the end-to-end
 * runClaudeAgentQuery flow against a fake spawned process.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

// Keep the real cmd.exe escaping helpers, but make PATH resolution
// deterministic: tests choose between a resolved .exe and a .cmd-only shim.
vi.mock('../../src/services/process-launch', async (importActual) => {
  const actual = await importActual<typeof import('../../src/services/process-launch')>();
  return { ...actual, resolveExecutableOnPath: vi.fn(() => null) };
});

import { spawn } from 'child_process';
import * as fs from 'node:fs';
import {
  detectClaudeCli,
  resetClaudeCliAvailabilityCache,
  resolveLocalRepoPath,
  resolveEscalationRunInfo,
  extractTextDelta,
  parseResultLine,
  runClaudeAgentQuery,
  DEFAULT_CLAUDE_AGENT_MODEL,
  CLAUDE_AGENT_TIMEOUT_MS,
} from '../../src/services/claude-agent';
import { resolveExecutableOnPath } from '../../src/services/process-launch';

const mockSpawn = vi.mocked(spawn);
const mockResolveExe = vi.mocked(resolveExecutableOnPath);

// Synthetic stand-in for a directly executable CLI binary on Windows.
const FAKE_EXE = 'C:\\Tools\\claude.exe';

// ── Fake child_process.ChildProcess ─────────────────────────────────────────

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
  pid?: number;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn() };
  child.kill = vi.fn();
  child.unref = vi.fn();
  return child;
}

const realPlatform = process.platform;

function stubPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetClaudeCliAvailabilityCache();
  stubPlatform('win32');
  // Default: a real .exe is resolvable, so the CLI spawns directly without a shell.
  mockResolveExe.mockReturnValue(FAKE_EXE);
});

afterEach(() => {
  stubPlatform(realPlatform);
});

// ── detectClaudeCli ───────────────────────────────────────────────────────────

describe('detectClaudeCli', () => {
  it('reports available when `claude --version` exits 0', async () => {
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from('2.1.263 (Claude Code)\n'));
        child.emit('close', 0);
      }, 0);
      return child as never;
    });

    const result = await detectClaudeCli(true);
    expect(result.available).toBe(true);
    expect(result.version).toContain('2.1.263');
  });

  it('reports unavailable when spawn errors (CLI not on PATH)', async () => {
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      setTimeout(() => {
        child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }));
      }, 0);
      return child as never;
    });

    const result = await detectClaudeCli(true);
    expect(result.available).toBe(false);
    expect(result.error).toContain('ENOENT');
  });

  it('reports unavailable when the process exits non-zero', async () => {
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      setTimeout(() => child.emit('close', 1), 0);
      return child as never;
    });

    const result = await detectClaudeCli(true);
    expect(result.available).toBe(false);
    expect(result.error).toContain('1');
  });

  it('caches the result across calls unless force is passed', async () => {
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      setTimeout(() => child.emit('close', 0), 0);
      return child as never;
    });

    await detectClaudeCli(true);
    await detectClaudeCli();
    await detectClaudeCli();
    expect(mockSpawn).toHaveBeenCalledTimes(1);

    await detectClaudeCli(true);
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });
});

// ── resolveLocalRepoPath ──────────────────────────────────────────────────────

describe('resolveLocalRepoPath', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });

  afterEach(() => db.close());

  it('returns null when the repo is not linked to any local clone', () => {
    expect(resolveLocalRepoPath(db, 'org/repo')).toBeNull();
  });

  it('returns the local clone path when linked', () => {
    db.run(`INSERT INTO github_repos (full_name, name) VALUES ('org/repo', 'repo')`);
    const repoId = (db.exec('SELECT last_insert_rowid()')[0].values[0][0] as number);
    db.run(`INSERT INTO local_repos (local_path, github_repo_id) VALUES ('/home/user/repo', ?)`, [repoId]);
    const localRepoId = (db.exec('SELECT last_insert_rowid()')[0].values[0][0] as number);
    db.run(
      `INSERT INTO local_repo_remotes (local_repo_id, name, url, github_repo_id) VALUES (?, 'origin', 'https://github.com/org/repo.git', ?)`,
      [localRepoId, repoId],
    );

    expect(resolveLocalRepoPath(db, 'org/repo')).toBe('/home/user/repo');
  });
});

// ── resolveEscalationRunInfo ──────────────────────────────────────────────────

describe('resolveEscalationRunInfo', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });

  afterEach(() => db.close());

  function insertRun(id: string, conclusion: string, headSha: string, startedAt: string, workflowName = 'CI') {
    db.run(
      `INSERT INTO github_workflow_runs (id, repo_full_name, workflow_name, head_sha, conclusion, run_number, run_started_at, html_url)
       VALUES (?, 'org/repo', ?, ?, ?, ?, ?, 'https://github.com/org/repo/actions/runs/' || ?)`,
      [id, workflowName, headSha, conclusion, Number(id), startedAt, id],
    );
  }

  it('returns empty info when there is no cached run history', () => {
    const info = resolveEscalationRunInfo(db, 'org/repo');
    expect(info.firstFailureHeadSha).toBeNull();
    expect(info.lastSuccessHeadSha).toBeNull();
  });

  it('returns empty info when the most recent run is not failing', () => {
    insertRun('1', 'success', 'sha1', '2024-01-01T00:00:00Z');
    const info = resolveEscalationRunInfo(db, 'org/repo');
    expect(info.firstFailureHeadSha).toBeNull();
    expect(info.workflowName).toBe('CI');
  });

  it('finds the start of a failing streak and the last known-good commit before it', () => {
    insertRun('1', 'success', 'sha-good', '2024-01-01T00:00:00Z');
    insertRun('2', 'failure', 'sha-bad-1', '2024-01-02T00:00:00Z');
    insertRun('3', 'failure', 'sha-bad-2', '2024-01-03T00:00:00Z');

    const info = resolveEscalationRunInfo(db, 'org/repo');
    expect(info.firstFailureHeadSha).toBe('sha-bad-1');
    expect(info.firstFailureRunNumber).toBe(2);
    expect(info.lastSuccessHeadSha).toBe('sha-good');
    expect(info.workflowName).toBe('CI');
  });

  it('handles a failing streak with no known-good run in cached history', () => {
    insertRun('1', 'failure', 'sha-bad-1', '2024-01-01T00:00:00Z');
    insertRun('2', 'failure', 'sha-bad-2', '2024-01-02T00:00:00Z');

    const info = resolveEscalationRunInfo(db, 'org/repo');
    expect(info.firstFailureHeadSha).toBe('sha-bad-1');
    expect(info.lastSuccessHeadSha).toBeNull();
  });

  it('filters by workflowFilter when provided', () => {
    insertRun('1', 'success', 'ci-good', '2024-01-01T00:00:00Z', 'CI');
    insertRun('2', 'failure', 'ci-bad', '2024-01-02T00:00:00Z', 'CI');
    insertRun('3', 'failure', 'deploy-bad', '2024-01-03T00:00:00Z', 'Deploy');

    const info = resolveEscalationRunInfo(db, 'org/repo', 'CI');
    expect(info.firstFailureHeadSha).toBe('ci-bad');
    expect(info.workflowName).toBe('CI');
  });
});

// ── stream-json parsing helpers ───────────────────────────────────────────────

describe('extractTextDelta', () => {
  it('extracts text from a content_block_delta / text_delta event', () => {
    const line = JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } },
    });
    expect(extractTextDelta(line)).toBe('hello');
  });

  it('returns null for non-text-delta events', () => {
    const line = JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } });
    expect(extractTextDelta(line)).toBeNull();
  });

  it('returns null for malformed JSON', () => {
    expect(extractTextDelta('not json{')).toBeNull();
  });

  it('returns null for non-stream_event lines', () => {
    expect(extractTextDelta(JSON.stringify({ type: 'system', subtype: 'init' }))).toBeNull();
  });
});

describe('parseResultLine', () => {
  it('parses a result-type line', () => {
    const line = JSON.stringify({ type: 'result', is_error: false, result: 'done' });
    expect(parseResultLine(line)).toEqual({ type: 'result', is_error: false, result: 'done' });
  });

  it('returns null for non-result lines', () => {
    expect(parseResultLine(JSON.stringify({ type: 'stream_event' }))).toBeNull();
  });

  it('returns null for malformed JSON', () => {
    expect(parseResultLine('not json{')).toBeNull();
  });
});

// ── runClaudeAgentQuery ────────────────────────────────────────────────────────

describe('runClaudeAgentQuery', () => {
  function versionCheckChild(): FakeChild {
    const child = makeFakeChild();
    setTimeout(() => child.emit('close', 0), 0);
    return child;
  }

  it('throws clearly when the CLI is not available', async () => {
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      setTimeout(() => child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })), 0);
      return child as never;
    });

    await expect(
      runClaudeAgentQuery('system', 'user message', '/repo', () => {}),
    ).rejects.toThrow(/Claude CLI not found/);
  });

  it('streams tokens and resolves structured findings from the result line', async () => {
    let call = 0;
    mockSpawn.mockImplementation(() => {
      call++;
      if (call === 1) return versionCheckChild() as never; // --version probe

      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from(
          JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Investigating…' } } }) + '\n',
        ));
        const result = {
          type: 'result',
          is_error: false,
          result: 'Investigating…',
          total_cost_usd: 0.01,
          structured_output: {
            summary: 'Root cause found',
            findings: [{ finding_type: 'action_required', subject: 'ci.yml', reason: 'bad step' }],
          },
        };
        child.stdout.emit('data', Buffer.from(JSON.stringify(result) + '\n'));
        child.emit('close', 0);
      }, 0);
      return child as never;
    });

    const tokens: string[] = [];
    const result = await runClaudeAgentQuery('system prompt', 'user message', '/repo', (t) => tokens.push(t));

    expect(tokens).toEqual(['Investigating…']);
    expect(result.isError).toBe(false);
    expect(result.summary).toBe('Root cause found');
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].subject).toBe('ci.yml');
    expect(result.costUsd).toBe(0.01);

    // The actual query call (not the --version probe) is invoked with a
    // read-only, restricted tool set and the repo as cwd.
    const queryCall = mockSpawn.mock.calls[1];
    expect(queryCall[1]).toContain('--restricted');
    expect(queryCall[1]).toContain(DEFAULT_CLAUDE_AGENT_MODEL);
    expect(queryCall[2]).toMatchObject({ cwd: '/repo' });
  });

  it('rejects when the CLI exits without ever emitting a result line', async () => {
    let call = 0;
    mockSpawn.mockImplementation(() => {
      call++;
      if (call === 1) return versionCheckChild() as never;
      const child = makeFakeChild();
      setTimeout(() => {
        child.stderr.emit('data', Buffer.from('fatal error'));
        child.emit('close', 1);
      }, 0);
      return child as never;
    });

    await expect(
      runClaudeAgentQuery('system', 'user', '/repo', () => {}),
    ).rejects.toThrow(/without a result/);
  });

  it('surfaces is_error results without throwing', async () => {
    let call = 0;
    mockSpawn.mockImplementation(() => {
      call++;
      if (call === 1) return versionCheckChild() as never;
      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', is_error: true, result: 'refused' }) + '\n'));
        child.emit('close', 0);
      }, 0);
      return child as never;
    });

    const result = await runClaudeAgentQuery('system', 'user', '/repo', () => {});
    expect(result.isError).toBe(true);
    expect(result.errorMessage).toBe('refused');
  });
});

// ── Timeout vs user cancel ───────────────────────────────────────────────────

describe('runClaudeAgentQuery — timeout and cancel', () => {
  /** Spawn order: --version probe, a query that hangs, then any taskkill. */
  function mockHangingQuery(pid?: number): { query: FakeChild; killer: FakeChild } {
    const query = makeFakeChild();
    query.pid = pid;
    const killer = makeFakeChild();
    let call = 0;
    mockSpawn.mockImplementation(() => {
      call++;
      if (call === 1) {
        const probe = makeFakeChild();
        setTimeout(() => probe.emit('close', 0), 0);
        return probe as never;
      }
      return (call === 2 ? query : killer) as never;
    });
    return { query, killer };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('kills the process and rejects with a timeout error when the CLI never exits', async () => {
    const { query } = mockHangingQuery();
    const tokens: string[] = [];
    const settled = vi.fn();
    const run = runClaudeAgentQuery('system', 'user', '/repo', (t) => tokens.push(t)).catch((e: Error) => { settled(); return e; });

    await vi.advanceTimersByTimeAsync(CLAUDE_AGENT_TIMEOUT_MS - 1000);
    expect(settled).not.toHaveBeenCalled();
    expect(query.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    const err = await run as Error;
    expect(err.message).toMatch(/timed out after 30 minutes/);
    expect(err.name).not.toBe('AbortError');
    expect(query.kill).toHaveBeenCalledTimes(1);

    // Output that still trickles in afterwards is ignored.
    query.stdout.emit('data', Buffer.from(
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'late' } } }) + '\n',
    ));
    query.emit('close', null);
    expect(tokens).toEqual([]);
  });

  it('kills the whole process tree on Windows', async () => {
    const { query, killer } = mockHangingQuery(4321);
    const run = runClaudeAgentQuery('system', 'user', '/repo', () => {}, { timeoutMs: 60_000 }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(61_000);
    await run;

    const [file, args] = mockSpawn.mock.calls[2];
    expect(file).toMatch(/taskkill\.exe$/);
    expect(args).toEqual(['/PID', '4321', '/T', '/F']);
    expect(query.kill).not.toHaveBeenCalled();

    killer.emit('error', new Error('ENOENT')); // taskkill unavailable: fall back
    expect(query.kill).toHaveBeenCalledTimes(1);
  });

  it('a user cancel rejects with AbortError and leaves no timer behind', async () => {
    const { query } = mockHangingQuery(4321);
    const controller = new AbortController();
    const run = runClaudeAgentQuery('system', 'user', '/repo', () => {}, { signal: controller.signal }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(10);

    controller.abort();
    expect(mockSpawn.mock.calls[2][1]).toEqual(['/PID', '4321', '/T', '/F']);
    query.emit('close', null);

    expect((await run as Error).name).toBe('AbortError');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a user cancel whose process never exits stays a cancel when the timeout hits', async () => {
    mockHangingQuery();
    const controller = new AbortController();
    const run = runClaudeAgentQuery('system', 'user', '/repo', () => {}, { signal: controller.signal }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(CLAUDE_AGENT_TIMEOUT_MS);
    expect((await run as Error).name).toBe('AbortError');
  });
});

// ── Shell safety: no shell:true, prompts never cross a cmd.exe command line ──

describe('runClaudeAgentQuery — Windows command-injection safety', () => {
  interface RunOutcome {
    result: Awaited<ReturnType<typeof runClaudeAgentQuery>>;
    children: FakeChild[];
  }

  /** Run a fully successful query (version probe + result line) and capture every spawned child. */
  async function runSuccessfulQuery(
    systemPrompt: string,
    userMessage: string,
    options: Parameters<typeof runClaudeAgentQuery>[4] = {},
  ): Promise<RunOutcome> {
    const children: FakeChild[] = [];
    let call = 0;
    mockSpawn.mockImplementation(() => {
      call++;
      const child = makeFakeChild();
      children.push(child);
      setTimeout(() => {
        if (call === 1) {
          child.emit('close', 0); // --version probe
          return;
        }
        child.stdout.emit('data', Buffer.from(
          JSON.stringify({ type: 'result', is_error: false, result: 'done', structured_output: { summary: 's', findings: [] } }) + '\n',
        ));
        child.emit('close', 0);
      }, 0);
      return child as never;
    });

    const result = await runClaudeAgentQuery(systemPrompt, userMessage, '/repo', () => {}, options);
    return { result, children };
  }

  it('never spawns with shell:true when a real .exe is resolvable on Windows', async () => {
    await runSuccessfulQuery('system prompt', 'user message');

    expect(mockSpawn.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of mockSpawn.mock.calls) {
      expect((call[2] as { shell?: boolean } | undefined)?.shell).toBeFalsy();
    }
    // The query invocation goes straight to the resolved executable, with the
    // prompts as ordinary argv entries (no shell ever parses them).
    const queryCall = mockSpawn.mock.calls[1];
    expect(queryCall[0]).toBe(FAKE_EXE);
    expect(queryCall[1]).toContain('--system-prompt');
    expect(queryCall[1]).toContain('system prompt');
    expect(queryCall[1]).toContain('user message');
    expect(queryCall[2]).toMatchObject({ cwd: '/repo' });
    expect((queryCall[2] as { windowsVerbatimArguments?: boolean }).windowsVerbatimArguments).toBeUndefined();
  });

  it('detectClaudeCli never spawns with shell:true either', async () => {
    mockResolveExe.mockReturnValue(null); // .cmd shim only
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      setTimeout(() => child.emit('close', 0), 0);
      return child as never;
    });

    await detectClaudeCli(true);

    const call = mockSpawn.mock.calls[0];
    expect((call[2] as { shell?: boolean } | undefined)?.shell).toBeFalsy();
    // Falls back to an explicit cmd.exe with an escaped command line.
    expect(String(call[0]).toLowerCase().endsWith('cmd.exe')).toBe(true);
    expect(call[1]).toEqual(['/d', '/s', '/c', '"claude --version"']);
    expect((call[2] as { windowsVerbatimArguments?: boolean }).windowsVerbatimArguments).toBe(true);
  });

  it('cmd-shim fallback: prompt strings never appear on the cmd.exe command line', async () => {
    mockResolveExe.mockReturnValue(null); // only a .cmd shim on PATH
    const systemPrompt = 'You are an analyst. & calc & %PATH% `whoami` "quoted"';
    const userMessage = 'Investigate this repo: a | b & calc & > out.txt';

    const { children } = await runSuccessfulQuery(systemPrompt, userMessage);

    const queryCall = mockSpawn.mock.calls[1];
    // Spawned via cmd.exe, without shell:true, with verbatim (pre-escaped) args.
    expect(String(queryCall[0]).toLowerCase().endsWith('cmd.exe')).toBe(true);
    expect((queryCall[2] as { shell?: boolean }).shell).toBeFalsy();
    expect((queryCall[2] as { windowsVerbatimArguments?: boolean }).windowsVerbatimArguments).toBe(true);

    const cmdline = String(queryCall[1][3]);
    // The system prompt goes via a temp file; the user message via stdin.
    expect(cmdline).toContain('--system-prompt-file');
    expect(cmdline).not.toContain('& calc &');
    expect(cmdline).not.toContain('%PATH%');
    expect(cmdline).not.toContain('whoami');
    expect(cmdline).not.toContain('Investigate');
    expect(cmdline).not.toContain('a | b');
    for (const arg of queryCall[1] as string[]) {
      expect(arg).not.toContain('calc');
    }

    // The user message is piped to stdin, exactly once, and stdin is closed.
    const queryChild = children[1];
    expect(queryChild.stdin.write).toHaveBeenCalledTimes(1);
    expect(queryChild.stdin.write).toHaveBeenCalledWith(userMessage);
    expect(queryChild.stdin.end).toHaveBeenCalledTimes(1);

    // The temp system-prompt file is removed after the run.
    const match = cmdline.match(/--system-prompt-file (\S+)/);
    expect(match).not.toBeNull();
    expect(fs.existsSync(match![1])).toBe(false);
  });

  it('cmd-shim fallback: arguments with shell metacharacters are quoted in the command line', async () => {
    mockResolveExe.mockReturnValue(null);
    await runSuccessfulQuery('system', 'user', { model: 'evil & calc & | b' });

    const cmdline = String(mockSpawn.mock.calls[1][1][3]);
    expect(cmdline).toContain('"evil & calc & | b"');
    // Once the quoted span is removed, no shell operator survives anywhere.
    const stripped = cmdline.replace('"evil & calc & | b"', '');
    expect(stripped).not.toMatch(/[&|<>^`]/);
  });

  it('cmd-shim fallback: rejects (never spawns) when an argument cannot be made safe', async () => {
    mockResolveExe.mockReturnValue(null);
    mockSpawn.mockImplementation(() => {
      const child = makeFakeChild();
      setTimeout(() => child.emit('close', 0), 0); // version probe only
      return child as never;
    });

    await expect(
      runClaudeAgentQuery('system', 'user', '/repo', () => {}, { model: 'x%PATH%y' }),
    ).rejects.toThrow(/cannot be passed safely through cmd\.exe/);
    // Only the --version probe was spawned; the query itself was refused.
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('non-Windows: spawns the CLI directly without a shell and keeps prompts in argv', async () => {
    stubPlatform('linux');
    mockResolveExe.mockReturnValue(null); // irrelevant off Windows

    await runSuccessfulQuery('system prompt', 'user message');

    const queryCall = mockSpawn.mock.calls[1];
    expect(queryCall[0]).toBe('claude');
    expect(queryCall[1]).toContain('--system-prompt');
    expect(queryCall[1]).toContain('system prompt');
    expect(queryCall[1]).toContain('user message');
    expect(queryCall[2]).toMatchObject({ cwd: '/repo' });
    expect((queryCall[2] as { shell?: boolean }).shell).toBeFalsy();
    expect((queryCall[2] as { windowsVerbatimArguments?: boolean }).windowsVerbatimArguments).toBeUndefined();
    // The user message stays in argv — no stdin pipe is used off the shell path.
    const queryChild = mockSpawn.mock.results[1].value as FakeChild;
    expect(queryChild.stdin.write).not.toHaveBeenCalled();
  });
});
