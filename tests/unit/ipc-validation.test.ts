/**
 * Tests for `safeHandleValidated` and the IPC validation schemas.
 *
 * Verifies that:
 * - Valid input passes through to the handler
 * - Invalid input returns `{ ok: false, error }` and does NOT call the handler
 * - Zod schemas correctly validate URLs, paths, and other inputs
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';

// ── Mock electron ─────────────────────────────────────────────────────────────
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
}));

vi.mock('../../src/services/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

import { safeHandleValidated } from '../../src/plugins/ipc-utils';
import {
  httpUrlSchema,
  githubWebUrlSchema,
  openExternalUrlSchema,
  absolutePathSchema,
  patSchema,
  nonEmptyStringSchema,
  positiveIntSchema,
} from '../../src/plugins/ipc-schemas';

// ── Helper ────────────────────────────────────────────────────────────────────

function callHandler(channel: string, ...args: unknown[]): unknown {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for channel "${channel}"`);
  const fakeEvent = { sender: { id: 1 } };
  return handler(fakeEvent, ...args);
}

// ── safeHandleValidated ───────────────────────────────────────────────────────

describe('safeHandleValidated', () => {
  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
  });

  it('calls the handler with validated args when input is valid', () => {
    const handlerFn = vi.fn().mockReturnValue({ ok: true });
    safeHandleValidated('test:valid', z.tuple([z.string()]), handlerFn);

    const result = callHandler('test:valid', 'hello');
    expect(handlerFn).toHaveBeenCalledWith(expect.anything(), 'hello');
    expect(result).toEqual({ ok: true });
  });

  it('returns error and does not call handler when input fails validation', () => {
    const handlerFn = vi.fn();
    safeHandleValidated('test:invalid', z.tuple([z.string().min(5)]), handlerFn);

    const result = callHandler('test:invalid', 'hi') as { ok: boolean; error: string };
    expect(handlerFn).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Invalid input');
  });

  it('validates multiple arguments', () => {
    const handlerFn = vi.fn().mockReturnValue({ ok: true });
    safeHandleValidated(
      'test:multi',
      z.tuple([z.string(), z.number().positive()]),
      handlerFn,
    );

    // Valid
    callHandler('test:multi', 'name', 42);
    expect(handlerFn).toHaveBeenCalledWith(expect.anything(), 'name', 42);

    // Invalid: negative number
    vi.clearAllMocks();
    const result = callHandler('test:multi', 'name', -1) as { ok: boolean };
    expect(handlerFn).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });

  it('handles async handlers correctly', async () => {
    const handlerFn = vi.fn().mockResolvedValue({ ok: true, data: 'async' });
    safeHandleValidated('test:async', z.tuple([z.string()]), handlerFn);

    const result = await callHandler('test:async', 'hello');
    expect(result).toEqual({ ok: true, data: 'async' });
  });

  it('returns error payload when async handler throws', async () => {
    const handlerFn = vi.fn().mockRejectedValue(new Error('async error'));
    safeHandleValidated('test:async-error', z.tuple([z.string()]), handlerFn);

    const result = await callHandler('test:async-error', 'hello') as { ok: boolean; error: string };
    expect(result.ok).toBe(false);
    expect(result.error).toBe('async error');
  });
});

// ── URL schemas ───────────────────────────────────────────────────────────────

describe('URL schemas', () => {
  describe('httpUrlSchema', () => {
    it('accepts https URLs', () => {
      expect(httpUrlSchema.safeParse('https://example.com').success).toBe(true);
    });

    it('accepts http URLs', () => {
      expect(httpUrlSchema.safeParse('http://example.com').success).toBe(true);
    });

    it('rejects ftp URLs', () => {
      expect(httpUrlSchema.safeParse('ftp://example.com').success).toBe(false);
    });

    it('rejects non-URL strings', () => {
      expect(httpUrlSchema.safeParse('not a url').success).toBe(false);
    });
  });

  describe('githubWebUrlSchema', () => {
    it('accepts github.com URLs', () => {
      expect(githubWebUrlSchema.safeParse('https://github.com/owner/repo').success).toBe(true);
    });

    it('accepts GitHub Enterprise URLs', () => {
      expect(githubWebUrlSchema.safeParse('https://mycorp.ghe.com/owner/repo').success).toBe(true);
    });

    it('rejects non-GitHub URLs', () => {
      expect(githubWebUrlSchema.safeParse('https://example.com/foo').success).toBe(false);
    });

    it('rejects http (non-https) GitHub URLs', () => {
      expect(githubWebUrlSchema.safeParse('http://github.com/owner/repo').success).toBe(false);
    });
  });

  describe('openExternalUrlSchema', () => {
    it('accepts https URLs', () => {
      expect(openExternalUrlSchema.safeParse('https://example.com').success).toBe(true);
    });

    it('accepts http URLs', () => {
      expect(openExternalUrlSchema.safeParse('http://example.com').success).toBe(true);
    });

    it('accepts onenote: URLs', () => {
      expect(openExternalUrlSchema.safeParse('onenote:https://example.com').success).toBe(true);
    });

    it('rejects file:// URLs', () => {
      expect(openExternalUrlSchema.safeParse('file:///etc/passwd').success).toBe(false);
    });

    it('rejects javascript: URLs', () => {
      expect(openExternalUrlSchema.safeParse('javascript:alert(1)').success).toBe(false);
    });
  });
});

// ── Path schemas ──────────────────────────────────────────────────────────────

describe('absolutePathSchema', () => {
  it('accepts absolute Windows paths', () => {
    expect(absolutePathSchema.safeParse('C:\\Users\\test\\folder').success).toBe(true);
  });

  it('accepts absolute POSIX paths', () => {
    expect(absolutePathSchema.safeParse('/home/user/folder').success).toBe(true);
  });

  it('rejects empty strings', () => {
    expect(absolutePathSchema.safeParse('').success).toBe(false);
  });

  it('rejects relative paths', () => {
    expect(absolutePathSchema.safeParse('relative/path').success).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(absolutePathSchema.safeParse(123).success).toBe(false);
    expect(absolutePathSchema.safeParse(null).success).toBe(false);
  });
});

// ── Credential schemas ────────────────────────────────────────────────────────

describe('patSchema', () => {
  it('accepts non-empty strings', () => {
    expect(patSchema.safeParse('ghp_abc123').success).toBe(true);
  });

  it('rejects empty strings', () => {
    expect(patSchema.safeParse('').success).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(patSchema.safeParse(123).success).toBe(false);
    expect(patSchema.safeParse(null).success).toBe(false);
  });
});

// ── Primitive schemas ─────────────────────────────────────────────────────────

describe('primitive schemas', () => {
  it('nonEmptyStringSchema rejects empty strings', () => {
    expect(nonEmptyStringSchema.safeParse('').success).toBe(false);
    expect(nonEmptyStringSchema.safeParse('hello').success).toBe(true);
  });

  it('positiveIntSchema rejects zero and negatives', () => {
    expect(positiveIntSchema.safeParse(0).success).toBe(false);
    expect(positiveIntSchema.safeParse(-1).success).toBe(false);
    expect(positiveIntSchema.safeParse(1).success).toBe(true);
  });

  it('positiveIntSchema rejects non-integers', () => {
    expect(positiveIntSchema.safeParse(1.5).success).toBe(false);
  });
});
