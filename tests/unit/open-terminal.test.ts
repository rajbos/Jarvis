/**
 * Unit tests for openTerminal(): what reaches wt.exe and the cmd.exe fallback
 * when the arguments contain hostile text (PR branch names, CI check names).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock,
}));

import { isSafeTerminalArg, openTerminal, UnsafeCmdArgError } from '../../src/services/process-launch';

const CWD = 'C:\\src\\repo';

/** Make the first `failures` spawns fail with ENOENT; returns each call's arguments. */
function spawnFails(failures: number): void {
  let calls = 0;
  spawnMock.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const fail = calls++ < failures;
    queueMicrotask(() => child.emit(fail ? 'error' : 'spawn', new Error('spawn ENOENT')));
    return child;
  });
}

async function launch(args: string[], failures: number, cwd = CWD): Promise<unknown[]> {
  spawnFails(failures);
  openTerminal(cwd, { file: 'claude', args });
  await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(failures + 1));
  return spawnMock.mock.calls[failures];
}

beforeEach(() => {
  spawnMock.mockReset();
});

describe('openTerminal via Windows Terminal', () => {
  it('passes an ordinary resume prompt through unchanged', async () => {
    const prompt = "Fix `feature/x` (#12), use `gh run view <run-id>` & this repository's tests.";
    const [file, args] = await launch(['--resume', 's1', prompt], 0);
    expect(file).toBe('wt.exe');
    expect(args).toEqual(['-d', CWD, 'claude', '--resume', 's1', prompt]);
  });

  it('escapes every semicolon, so a value cannot start a second command', async () => {
    const [, args] = await launch(['x;calc', ';', 'a\\;b;;', 'plain'], 0, 'C:\\src\\a;b');
    expect(args).toEqual(['-d', 'C:\\src\\a\\;b', 'claude', 'x\\;calc', '\\;', 'a\\\\;b\\;\\;', 'plain']);
  });
});

describe('openTerminal via the cmd.exe fallback', () => {
  it('quotes hostile values in a verbatim command line', async () => {
    const [, args, options] = await launch(['--resume', 's1', 'evil&calc& | x > y ^ `z` !OS! ;w'], 1);
    expect(args).toEqual(['/v:off', '/s', '/k', '"claude --resume s1 "evil&calc& | x > y ^ `z` !OS! ;w""']);
    expect(options).toMatchObject({ cwd: CWD, windowsVerbatimArguments: true });
  });

  it('quotes a metacharacter value without spaces', async () => {
    const [, args] = await launch(['evil&calc&'], 1);
    expect(args).toEqual(['/v:off', '/s', '/k', '"claude "evil&calc&""']);
  });

  it('opens a plain prompt when there is no command', async () => {
    spawnFails(1);
    openTerminal(CWD);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    expect(spawnMock.mock.calls[1][1]).toEqual(['/k']);
  });

  it('reports a failure of both launchers through onError', async () => {
    spawnFails(2);
    const onError = vi.fn();
    openTerminal(CWD, { file: 'claude', args: ['x & y'] }, onError);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
  });
});

describe('unescapable arguments', () => {
  const unsafe = ['x" --flag "y', '%PATH%', '100%', 'a\nb', 'a\rb', 'a\0b', 'a b\\'];

  it.each(unsafe)('refuses %j before launching anything', (arg) => {
    expect(isSafeTerminalArg(arg)).toBe(false);
    expect(() => openTerminal(CWD, { file: 'claude', args: ['--resume', arg] })).toThrow(UnsafeCmdArgError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does not put the argument in the error', () => {
    expect(() => openTerminal(CWD, { file: 'claude', args: ['%SECRET%'] })).toThrow(expect.not.objectContaining({ message: expect.stringContaining('SECRET') }));
  });
});
