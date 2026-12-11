/// <reference path="../../src/types/sql.js.d.ts" />
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';
import {
  listAgentDefinitions,
  getAgentDefinition,
  createAgentSession,
  updateAgentSession,
  storeAgentFinding,
  getAgentSession,
  extractJsonResult,
  runAgentSession,
} from '../../src/plugins/agents/runner';
import { AgentRunError, type AgentProvider } from '../../src/plugins/agents/providers/types';
import { claudeAgentProvider } from '../../src/plugins/agents/providers/claude-agent-provider';
import * as claudeAgent from '../../src/services/claude-agent';
import { streamChat } from '../../src/services/ollama';
import { getWorkflowSummaryForRepo } from '../../src/services/github-workflows';

vi.mock('../../src/services/ollama', () => ({
  streamChat: vi.fn(),
}));

vi.mock('../../src/services/github-workflows', () => ({
  getWorkflowSummaryForRepo: vi.fn(() => ({ total_runs: 0, recent_runs: [], jobs_by_run: {} })),
}));

const mockGetWorkflowSummary = vi.mocked(getWorkflowSummaryForRepo);

const mockStreamChat = vi.mocked(streamChat);

// ── Shared fixture ────────────────────────────────────────────────────────────

let db: SqlJsDatabase;
let agentId: number;

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(getSchema());
  db.run(
    `INSERT INTO agent_definitions (name, description, system_prompt, tools_allowed)
     VALUES ('Test Agent', 'A test agent', 'You are a test agent.', '[]')`,
  );
  const idResult = db.exec('SELECT last_insert_rowid() AS id');
  agentId = idResult[0].values[0][0] as number;
  vi.clearAllMocks();
});

afterEach(() => {
  db.close();
});

function agentDef() {
  return getAgentDefinition(db, agentId)!;
}

function makeMockWindow() {
  return { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } };
}

// ── extractJsonResult ─────────────────────────────────────────────────────────

describe('extractJsonResult', () => {
  it('returns null when there is no code block', () => {
    expect(extractJsonResult('No JSON here at all.')).toBeNull();
  });

  it('returns null when the code block contains malformed JSON', () => {
    expect(extractJsonResult('```json\n{ bad json }\n```')).toBeNull();
  });

  it('returns the parsed object for a valid json block', () => {
    const text = '```json\n{"summary":"ok","findings":[]}\n```';
    expect(extractJsonResult(text)).toEqual({ summary: 'ok', findings: [] });
  });

  it('returns only the first match when multiple blocks are present', () => {
    const text = [
      '```json\n{"summary":"first"}\n```',
      'some prose',
      '```json\n{"summary":"second"}\n```',
    ].join('\n');
    expect(extractJsonResult(text)).toEqual({ summary: 'first' });
  });
});

// ── listAgentDefinitions ──────────────────────────────────────────────────────

describe('listAgentDefinitions', () => {
  it('returns an empty array when no definitions exist', () => {
    db.run('DELETE FROM agent_definitions');
    expect(listAgentDefinitions(db)).toEqual([]);
  });

  it('returns all inserted definitions', () => {
    db.run(
      `INSERT INTO agent_definitions (name, description, system_prompt, tools_allowed)
       VALUES ('Second Agent', 'desc2', 'sys2', '[]')`,
    );
    const defs = listAgentDefinitions(db);
    expect(defs).toHaveLength(2);
    expect(defs.map((d) => d.name)).toContain('Test Agent');
    expect(defs.map((d) => d.name)).toContain('Second Agent');
  });
});

// ── getAgentDefinition ────────────────────────────────────────────────────────

describe('getAgentDefinition', () => {
  it('returns null for an unknown id', () => {
    expect(getAgentDefinition(db, 9999)).toBeNull();
  });

  it('returns the definition for a known id', () => {
    const def = getAgentDefinition(db, agentId);
    expect(def).not.toBeNull();
    expect(def!.name).toBe('Test Agent');
    expect(def!.system_prompt).toBe('You are a test agent.');
  });
});

// ── DB helpers ────────────────────────────────────────────────────────────────

describe('createAgentSession', () => {
  it('inserts a row and returns a positive integer ID', () => {
    const id = createAgentSession(db, agentId, 'repo', 'org/repo');
    expect(typeof id).toBe('number');
    expect(id).toBeGreaterThan(0);
  });

  it('creates a session with status "running"', () => {
    const id = createAgentSession(db, agentId, 'repo', 'org/repo');
    const result = db.exec(`SELECT status FROM agent_sessions WHERE id = ${id}`);
    expect(result[0].values[0][0]).toBe('running');
  });
});

describe('updateAgentSession', () => {
  it('updates status, summary, raw_result, and completed_at', () => {
    const id = createAgentSession(db, agentId, 'repo', 'org/repo');
    updateAgentSession(db, id, 'completed', 'All good.', '{"raw":1}');

    const result = db.exec(`SELECT status, summary, raw_result, completed_at FROM agent_sessions WHERE id = ${id}`);
    const [status, summary, rawResult, completedAt] = result[0].values[0];
    expect(status).toBe('completed');
    expect(summary).toBe('All good.');
    expect(rawResult).toBe('{"raw":1}');
    expect(completedAt).toBeTruthy();
  });
});

describe('storeAgentFinding', () => {
  it('inserts a finding and returns a positive integer ID', () => {
    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const findingId = storeAgentFinding(db, sessionId, {
      finding_type: 'investigate',
      subject: 'some-workflow',
      reason: 'kept failing',
    });
    expect(typeof findingId).toBe('number');
    expect(findingId).toBeGreaterThan(0);
  });
});

describe('getAgentSession', () => {
  it('returns null for an unknown session ID', () => {
    expect(getAgentSession(db, 9999)).toBeNull();
  });

  it('returns the session with its findings array', () => {
    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    updateAgentSession(db, sessionId, 'completed', 'Summary text', null);
    storeAgentFinding(db, sessionId, { finding_type: 'action_required', subject: 'repo/x', reason: 'stale' });

    const session = getAgentSession(db, sessionId);
    expect(session).not.toBeNull();
    expect(session!.status).toBe('completed');
    expect(session!.agent_name).toBe('Test Agent');
    expect(session!.findings).toHaveLength(1);
    expect(session!.findings[0].subject).toBe('repo/x');
  });
});

// ── runAgentSession ───────────────────────────────────────────────────────────

describe('runAgentSession', () => {
  const VALID_JSON_RESPONSE =
    '```json\n{"summary":"agent summary","findings":[{"finding_type":"investigate","subject":"org/repo","reason":"flaky"}]}\n```';

  it('happy path: two streamChat calls, findings persisted, session completed', async () => {
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => {
        onToken(VALID_JSON_RESPONSE);
      })
      .mockImplementationOnce(async (_m, _msgs, onToken) => {
        onToken(VALID_JSON_RESPONSE);
      });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    expect(mockStreamChat).toHaveBeenCalledTimes(2);

    // Phase 1 messages: system + user
    const [, phase1Messages] = mockStreamChat.mock.calls[0];
    expect(phase1Messages[0].role).toBe('system');
    expect(phase1Messages[1].role).toBe('user');

    // Phase 2 messages include the assistant turn (phase-1 response)
    const [, phase2Messages] = mockStreamChat.mock.calls[1];
    expect(phase2Messages[2].role).toBe('assistant');

    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');
    expect(session!.findings).toHaveLength(1);
    expect(session!.findings[0].subject).toBe('org/repo');

    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:analysis-complete', { sessionId });
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:session-complete', { sessionId });
  });

  it('malformed JSON: session completed with no findings stored', async () => {
    const phaseResponse = 'Analysis text only, no JSON block.';
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(phaseResponse); })
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken('still no json block here'); });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');
    expect(session!.findings).toHaveLength(0);
    // summary falls back to first 300 chars of phase-1 analysis
    expect(session!.summary).toBe(phaseResponse.slice(0, 300));
  });

  it('phase 2 timeout: session completed using phase-1 fallback', async () => {
    vi.useFakeTimers();
    try {
      mockStreamChat
        .mockImplementationOnce(async (_m, _msgs, onToken) => {
          onToken(VALID_JSON_RESPONSE);
        })
        .mockImplementationOnce(async (_m, _msgs, _onToken, signal) => {
          return new Promise<void>((_resolve, reject) => {
            signal!.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        });

      const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
      const mockWin = makeMockWindow();

      const runPromise = runAgentSession(
        db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never,
      );

      // Advance past the 60-second phase-2 timeout
      await vi.advanceTimersByTimeAsync(61_000);
      await runPromise;

      expect(mockWin.webContents.send).toHaveBeenCalledWith(
        'agent:phase2-error',
        expect.objectContaining({ sessionId }),
      );
      const session = getAgentSession(db, sessionId);
      expect(session!.status).toBe('completed');
      // Phase-1 contained valid JSON, so findings should be stored via fallback
      expect(session!.findings).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('top-level error: session marked failed, window notified via session-error', async () => {
    mockStreamChat.mockRejectedValueOnce(new Error('Ollama connection refused'));

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('failed');
    expect(mockWin.webContents.send).toHaveBeenCalledWith(
      'agent:session-error',
      { sessionId, message: 'Ollama connection refused' },
    );
    expect(mockWin.webContents.send).not.toHaveBeenCalledWith(
      'agent:session-complete',
      expect.anything(),
    );
  });

  it('null window: no crash, session still completes normally', async () => {
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(VALID_JSON_RESPONSE); })
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(VALID_JSON_RESPONSE); });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');

    await expect(
      runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => null),
    ).resolves.toBeUndefined();

    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');
  });

  it('non-repo scope: session completes without notification/workflow context', async () => {
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(VALID_JSON_RESPONSE); })
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(VALID_JSON_RESPONSE); });

    const sessionId = createAgentSession(db, agentId, 'org', 'my-org');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'org', 'my-org', 'test-model', () => mockWin as never);

    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');

    // Context sent to renderer should contain the N/A placeholders
    const debugContextCall = mockWin.webContents.send.mock.calls.find(
      ([event]) => event === 'agent:debug-context',
    );
    expect(debugContextCall).toBeDefined();
    const payload = debugContextCall![1] as { userMessage: string };
    expect(payload.userMessage).toContain('N/A for non-repo scope');
  });

  it('fallback to phase-1: phase-2 returns no JSON but phase-1 has a valid block', async () => {
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => {
        onToken(VALID_JSON_RESPONSE); // phase 1 has the JSON
      })
      .mockImplementationOnce(async (_m, _msgs, onToken) => {
        onToken('Sorry, I cannot produce JSON right now.'); // phase 2 has none
      });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');
    // Findings were extracted from phase-1 fallback
    expect(session!.findings).toHaveLength(1);
    expect(session!.summary).toBe('agent summary');
  });

  it('context assembly: seeds notifications and asserts debug-context includes them', async () => {
    // Seed a notification for the target repo
    db.run(
      `INSERT INTO github_notifications
         (id, repo_full_name, repo_owner, subject_type, subject_title, reason, unread, updated_at)
       VALUES ('notif-1', 'org/repo', 'org', 'PullRequest', 'Fix the bug', 'mention', 1, '2024-01-01T00:00:00Z')`,
    );

    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(VALID_JSON_RESPONSE); })
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(VALID_JSON_RESPONSE); });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    const debugContextCall = mockWin.webContents.send.mock.calls.find(
      ([event]) => event === 'agent:debug-context',
    );
    expect(debugContextCall).toBeDefined();
    const payload = debugContextCall![1] as { sessionId: number; systemPrompt: string; userMessage: string };
    expect(payload.systemPrompt).toBe('You are a test agent.');
    expect(payload.userMessage).toContain('Fix the bug');
    expect(payload.userMessage).toContain('org/repo');
  });

  it('workflowFilter: filters notifications by subject_title and includes filter in header', async () => {
    // Seed two notifications — only one matches the filter
    db.run(
      `INSERT INTO github_notifications
         (id, repo_full_name, repo_owner, subject_type, subject_title, reason, unread, updated_at)
       VALUES ('notif-1', 'org/repo', 'org', 'CheckSuite', 'CI Build', 'ci_activity', 1, '2024-01-01T00:00:00Z')`,
    );
    db.run(
      `INSERT INTO github_notifications
         (id, repo_full_name, repo_owner, subject_type, subject_title, reason, unread, updated_at)
       VALUES ('notif-2', 'org/repo', 'org', 'CheckSuite', 'Deploy', 'ci_activity', 1, '2024-01-02T00:00:00Z')`,
    );

    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken('analysis'); })
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken('no json'); });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model',
      () => mockWin as never, 'CI Build',
    );

    const debugContextCall = mockWin.webContents.send.mock.calls.find(
      ([event]) => event === 'agent:debug-context',
    );
    const payload = debugContextCall![1] as { userMessage: string };
    // The filtered notification should appear, the other should not
    expect(payload.userMessage).toContain('CI Build');
    expect(payload.userMessage).not.toContain('Deploy');
    // Header should mention the workflow filter
    expect(payload.userMessage).toContain('workflow: "CI Build"');
  });

  it('buildWorkflowContext: includes workflow runs, jobs, and log excerpts', async () => {
    mockGetWorkflowSummary.mockReturnValueOnce({
      total_runs: 3,
      recent_runs: [
        {
          id: 101,
          repo_full_name: 'org/repo',
          workflow_id: 1,
          workflow_name: 'CI',
          run_number: 42,
          head_branch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          run_started_at: '2024-01-01T10:00:00Z',
          html_url: 'https://github.com/org/repo/actions/runs/101',
          created_at: '2024-01-01T10:00:00Z',
        },
        {
          id: 102,
          repo_full_name: 'org/repo',
          workflow_id: 1,
          workflow_name: 'CI',
          run_number: 43,
          head_branch: 'feature',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          run_started_at: '2024-01-02T10:00:00Z',
          html_url: 'https://github.com/org/repo/actions/runs/102',
          created_at: '2024-01-02T10:00:00Z',
        },
      ],
      jobs_by_run: {
        101: [
          {
            id: 201,
            run_id: 101,
            name: 'build',
            status: 'completed',
            conclusion: 'failure',
            started_at: '2024-01-01T10:01:00Z',
            completed_at: '2024-01-01T10:05:00Z',
            log_excerpt: 'Error: npm test failed with exit code 1',
            failing_step_name: 'Run tests',
            error_highlights: '##[error]Process completed with exit code 1',
          },
        ],
        102: [
          {
            id: 202,
            run_id: 102,
            name: 'build',
            status: 'completed',
            conclusion: 'success',
            started_at: '2024-01-02T10:01:00Z',
            completed_at: '2024-01-02T10:03:00Z',
            log_excerpt: null,
            failing_step_name: null,
            error_highlights: null,
          },
        ],
      },
    } as never);

    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken('analysis'); })
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken('no json'); });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    const debugContextCall = mockWin.webContents.send.mock.calls.find(
      ([event]) => event === 'agent:debug-context',
    );
    const payload = debugContextCall![1] as { userMessage: string };

    // Workflow context should include run details
    expect(payload.userMessage).toContain('WORKFLOW RUNS (last 7 days, 3 total)');
    expect(payload.userMessage).toContain('Workflow: CI');
    expect(payload.userMessage).toContain('Run #42');
    expect(payload.userMessage).toContain('failure');
    expect(payload.userMessage).toContain('Job "build": failure');
    // Log excerpt for the failed job, naming the failing step
    expect(payload.userMessage).toContain('Log excerpt for "build" (failing step: "Run tests")');
    expect(payload.userMessage).toContain('npm test failed');
    // Error highlights surfaced ahead of the full excerpt
    expect(payload.userMessage).toContain('Error highlights for "build"');
    expect(payload.userMessage).toContain('##[error]Process completed with exit code 1');
    // Successful run without log_excerpt should not have log excerpt line
    expect(payload.userMessage).toContain('Run #43');
    expect(payload.userMessage).toContain('Job "build": success');
  });

  it('phase 2 non-timeout error: session completes, error message sent to renderer', async () => {
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(VALID_JSON_RESPONSE); })
      .mockImplementationOnce(async () => { throw new Error('Network error'); });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    expect(mockWin.webContents.send).toHaveBeenCalledWith(
      'agent:phase2-error',
      expect.objectContaining({ sessionId, message: 'Network error' }),
    );
    // Still completes using phase-1 fallback
    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');
    expect(session!.findings).toHaveLength(1);
  });

  it('phase 2 non-Error throw: handles non-Error objects gracefully', async () => {
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken(VALID_JSON_RESPONSE); })
      .mockImplementationOnce(async () => { throw 'string error'; });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    expect(mockWin.webContents.send).toHaveBeenCalledWith(
      'agent:phase2-error',
      expect.objectContaining({ sessionId, message: 'string error' }),
    );
    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');
  });
});

// ── Provider seam ─────────────────────────────────────────────────────────────
// runAgentSession delegates the actual analysis to an AgentProvider (Ollama
// by default). These tests verify it works with any conforming provider —
// not just Ollama — and that provider callbacks map onto the right IPC
// events, and that cwd/signal options reach the provider unchanged.

describe('runAgentSession — provider seam', () => {
  it('delegates to a custom provider instead of calling Ollama directly', async () => {
    const fakeProvider: AgentProvider = {
      id: 'fake-provider',
      run: vi.fn().mockImplementation(async (_model, _sys, _user, callbacks) => {
        callbacks.onToken('hello ');
        callbacks.onToken('world');
        callbacks.onAnalysisComplete();
        return {
          analysisText: 'hello world',
          summary: 'A fake summary',
          findings: [{ finding_type: 'investigate', subject: 'org/repo', reason: 'fake reason' }],
        };
      }),
    };

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'claude-opus-5', () => mockWin as never,
      undefined, fakeProvider, { cwd: '/home/user/repo' },
    );

    expect(mockStreamChat).not.toHaveBeenCalled();
    expect(fakeProvider.run).toHaveBeenCalledTimes(1);
    const [model, systemPrompt, , , options] = (fakeProvider.run as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(model).toBe('claude-opus-5');
    expect(systemPrompt).toBe('You are a test agent.');
    expect(options).toEqual({ cwd: '/home/user/repo' });

    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:token', 'hello ');
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:token', 'world');
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:analysis-complete', { sessionId });
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:session-complete', { sessionId });

    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');
    expect(session!.summary).toBe('A fake summary');
    expect(session!.findings).toHaveLength(1);
    expect(session!.findings[0].subject).toBe('org/repo');
  });

  it('maps a provider-reported findings error onto the agent:phase2-error channel', async () => {
    const fakeProvider: AgentProvider = {
      id: 'fake-provider',
      run: vi.fn().mockImplementation(async (_model, _sys, _user, callbacks) => {
        callbacks.onAnalysisComplete();
        callbacks.onFindingsError?.('no structured findings');
        return { analysisText: 'text', summary: 'summary', findings: [] };
      }),
    };

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'claude-opus-5', () => mockWin as never,
      undefined, fakeProvider,
    );

    expect(mockWin.webContents.send).toHaveBeenCalledWith(
      'agent:phase2-error',
      { sessionId, message: 'no structured findings' },
    );
  });

  it('fills the {{JSON_OUTPUT_INSTRUCTION}} placeholder per provider.id', async () => {
    const templatedDef = { ...agentDef(), system_prompt: 'Analyse.\n{{JSON_OUTPUT_INSTRUCTION}}\nDone.' };
    const capture = async (providerId: string) => {
      const fakeProvider: AgentProvider = {
        id: providerId,
        run: vi.fn().mockImplementation(async (_model, _sys, _user, callbacks) => {
          callbacks.onAnalysisComplete();
          return { analysisText: '', summary: null, findings: [] };
        }),
      };
      const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
      await runAgentSession(
        db, sessionId, templatedDef, 'repo', 'org/repo', 'claude-opus-5', () => makeMockWindow() as never,
        undefined, fakeProvider,
      );
      return (fakeProvider.run as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    };

    const ollamaPrompt = await capture('ollama');
    expect(ollamaPrompt).toContain('emit exactly ONE JSON block');
    expect(ollamaPrompt).not.toContain('{{JSON_OUTPUT_INSTRUCTION}}');

    const claudePrompt = await capture('claude-agent-sdk');
    expect(claudePrompt).toContain('captured separately via the response schema');
    expect(claudePrompt).not.toContain('{{JSON_OUTPUT_INSTRUCTION}}');
  });

  it('marks the session failed when the provider throws', async () => {
    const fakeProvider: AgentProvider = {
      id: 'fake-provider',
      run: vi.fn().mockRejectedValue(new Error('CLI not found')),
    };

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'claude-opus-5', () => mockWin as never,
      undefined, fakeProvider,
    );

    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('failed');
    expect(mockWin.webContents.send).toHaveBeenCalledWith(
      'agent:session-error',
      { sessionId, message: 'CLI not found' },
    );
  });

  it('defaults to the Ollama provider when none is passed (backwards compatible)', async () => {
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken('```json\n{"summary":"ok","findings":[]}\n```'); })
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken('```json\n{"summary":"ok","findings":[]}\n```'); });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never);

    expect(mockStreamChat).toHaveBeenCalledTimes(2);
    const session = getAgentSession(db, sessionId);
    expect(session!.status).toBe('completed');
  });
});

describe('runAgentSession — cost and timeout', () => {
  async function run(provider: AgentProvider, signal?: AbortSignal) {
    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo', { provider: provider.id });
    const mockWin = makeMockWindow();
    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'test-model', () => mockWin as never, undefined,
      provider, { cwd: '/repo', signal },
    );
    return { sessionId, mockWin, session: getAgentSession(db, sessionId)! };
  }

  it('persists the cost the Claude CLI reports', async () => {
    const spy = vi.spyOn(claudeAgent, 'runClaudeAgentQuery').mockResolvedValue({
      analysisText: 'text', summary: 'sum', findings: [], costUsd: 0.1234, isError: false,
    });
    const { session } = await run(claudeAgentProvider);
    spy.mockRestore();
    expect(session).toMatchObject({ status: 'completed', summary: 'sum', cost_usd: 0.1234 });
  });

  it('keeps the cost of a session that ended in an error', async () => {
    const spy = vi.spyOn(claudeAgent, 'runClaudeAgentQuery').mockResolvedValue({
      analysisText: '', summary: null, findings: [], costUsd: 0.5, isError: true, errorMessage: 'refused',
    });
    await expect(
      claudeAgentProvider.run('m', 's', 'u', { onToken: () => {}, onAnalysisComplete: () => {} }, { cwd: '/repo' }),
    ).rejects.toBeInstanceOf(AgentRunError);
    const { session } = await run(claudeAgentProvider);
    spy.mockRestore();
    expect(session).toMatchObject({ status: 'failed', cost_usd: 0.5 });
  });

  it('leaves the cost null for a provider that reports none', async () => {
    const { session } = await run({ id: 'ollama', run: async () => ({ analysisText: 't', summary: 's', findings: [] }) });
    expect(session).toMatchObject({ status: 'completed', cost_usd: null });
  });

  it('still completes and reads back on a database without the cost_usd column', async () => {
    db.run('ALTER TABLE agent_sessions DROP COLUMN cost_usd');
    const { session } = await run({
      id: 'claude-agent-sdk', run: async () => ({ analysisText: 't', summary: 's', findings: [], costUsd: 0.2 }),
    });
    expect(session).toMatchObject({ status: 'completed', summary: 's', cost_usd: null });
  });

  it('marks a timed-out run failed with its message, even when it could have been cancelled', async () => {
    const { session, sessionId, mockWin } = await run(
      { id: 'claude-agent-sdk', run: async () => { throw new Error('The Claude session timed out after 30 minutes and was stopped.'); } },
      new AbortController().signal,
    );
    expect(session.status).toBe('failed');
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:session-error', {
      sessionId, message: 'The Claude session timed out after 30 minutes and was stopped.',
    });
    expect(mockWin.webContents.send).not.toHaveBeenCalledWith('agent:session-cancelled', expect.anything());
  });
});

describe('runAgentSession — cancellation', () => {
  it('marks the session cancelled and emits agent:session-cancelled when the provider aborts', async () => {
    const controller = new AbortController();
    const fakeProvider: AgentProvider = {
      id: 'fake-provider',
      run: vi.fn().mockImplementation(async () => {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }),
    };

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'm', () => mockWin as never,
      undefined, fakeProvider, { signal: controller.signal },
    );

    expect(getAgentSession(db, sessionId)!.status).toBe('cancelled');
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:session-cancelled', { sessionId });
    expect(mockWin.webContents.send).not.toHaveBeenCalledWith('agent:session-error', expect.anything());
    expect(mockWin.webContents.send).not.toHaveBeenCalledWith('agent:session-complete', expect.anything());
  });

  it('still reports a genuine failure as failed when not aborted', async () => {
    const fakeProvider: AgentProvider = {
      id: 'fake-provider',
      run: vi.fn().mockRejectedValue(new Error('boom')),
    };
    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'm', () => mockWin as never,
      undefined, fakeProvider, { signal: new AbortController().signal },
    );

    expect(getAgentSession(db, sessionId)!.status).toBe('failed');
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:session-error', { sessionId, message: 'boom' });
  });

  it('cancels an Ollama-tier run mid phase 1 by passing the signal to streamChat', async () => {
    const controller = new AbortController();
    mockStreamChat.mockImplementationOnce(async (_m, _msgs, onToken, signal) => {
      onToken('partial');
      controller.abort();
      if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'm', () => mockWin as never,
      undefined, undefined, { signal: controller.signal },
    );

    expect(mockStreamChat).toHaveBeenCalledTimes(1); // phase 2 never starts
    expect(mockStreamChat.mock.calls[0][3]).toBe(controller.signal);
    expect(getAgentSession(db, sessionId)!.status).toBe('cancelled');
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:session-cancelled', { sessionId });
  });

  it('fails (not cancels) the session when Ollama stalls in phase 1', async () => {
    const { OllamaTimeoutError } = await vi.importActual<typeof import('../../src/services/ollama')>('../../src/services/ollama');
    mockStreamChat.mockRejectedValueOnce(new OllamaTimeoutError(60_000));

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'm', () => mockWin as never,
      undefined, undefined, { signal: new AbortController().signal },
    );

    expect(getAgentSession(db, sessionId)!.status).toBe('failed');
    expect(mockWin.webContents.send).toHaveBeenCalledWith(
      'agent:session-error', { sessionId, message: expect.stringContaining('stopped responding') },
    );
  });

  it('cancels during Ollama phase 2 instead of treating it as a phase-2 failure', async () => {
    const controller = new AbortController();
    mockStreamChat
      .mockImplementationOnce(async (_m, _msgs, onToken) => { onToken('analysis'); })
      .mockImplementationOnce(async (_m, _msgs, _onToken, signal) => {
        controller.abort();
        if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      });

    const sessionId = createAgentSession(db, agentId, 'repo', 'org/repo');
    const mockWin = makeMockWindow();

    await runAgentSession(
      db, sessionId, agentDef(), 'repo', 'org/repo', 'm', () => mockWin as never,
      undefined, undefined, { signal: controller.signal },
    );

    expect(getAgentSession(db, sessionId)!.status).toBe('cancelled');
    expect(mockWin.webContents.send).not.toHaveBeenCalledWith('agent:phase2-error', expect.anything());
    expect(mockWin.webContents.send).toHaveBeenCalledWith('agent:session-cancelled', { sessionId });
  });
});
