// ── IPC argument validation schemas ───────────────────────────────────────────
// Zod schemas for validating renderer-supplied IPC arguments before they reach
// handlers. Import these alongside `safeHandleValidated` from `./ipc-utils`.
import { z } from 'zod';

// ── URLs ──────────────────────────────────────────────────────────────────────

/** http/https URL — safe for shell.openExternal. */
export const httpUrlSchema = z
  .string()
  .url()
  .refine((url) => url.startsWith('https://') || url.startsWith('http://'), {
    message: 'URL must use http or https scheme',
  });

/** GitHub web URL (github.com or a GitHub Enterprise host). */
export const githubWebUrlSchema = z
  .string()
  .url()
  .refine(
    (url) => /^https:\/\/(?:github\.com|[a-z0-9-]+\.ghe\.com)\//.test(url),
    { message: 'URL must be a GitHub web URL (github.com or *.ghe.com)' },
  );

/** Any URL scheme allowed for shell.openExternal in this app. */
export const openExternalUrlSchema = z
  .string()
  .refine(
    (url) =>
      url.startsWith('https://') ||
      url.startsWith('http://') ||
      url.startsWith('onenote:'),
    { message: 'Unsupported URL scheme (allowed: https, http, onenote)' },
  );

// ── File paths ────────────────────────────────────────────────────────────────

/**
 * Non-empty absolute path string. Accepts Windows drive-letter paths
 * (C:\..., C:/...), Windows UNC paths (\\server\share), and POSIX paths
 * (/home/...). Platform-agnostic: validated on any OS regardless of the
 * host platform, since the renderer may supply paths for the user's OS.
 */
export const absolutePathSchema = z
  .string()
  .min(1, 'Path must not be empty')
  .refine(
    (p) => /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\\\'),
    { message: 'Path must be absolute' },
  );

// ── Credentials ───────────────────────────────────────────────────────────────

/** Non-empty PAT / token string. */
export const patSchema = z.string().min(1, 'Token must not be empty');

// ── Common primitives ─────────────────────────────────────────────────────────

export const nonEmptyStringSchema = z.string().min(1, 'Must not be empty');
export const positiveIntSchema = z.number().int().positive();
export const nonNegativeIntSchema = z.number().int().min(0);
