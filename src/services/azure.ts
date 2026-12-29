// ── Azure REST API, with the sign-in of the Azure CLI ─────────────────────────
// Jarvis keeps no Azure credentials: it asks the Azure CLI for a short-lived token.
// That token stays in memory until shortly before it expires. It is never logged
// and never written to disk.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { logger } from './logger';
import { buildCmdCommandLine, runProcess, type ProcessResult } from './process-launch';

export const ARM = 'https://management.azure.com';
const REQUEST_TIMEOUT_MS = 30_000;
/** A token this close to its end is not used again: a request may still take a while. */
const TOKEN_MARGIN_MS = 5 * 60_000;

export type AzureErrorKind = 'cli_missing' | 'signed_out' | 'forbidden' | 'not_found' | 'throttled' | 'offline' | 'other';

/** `message` is meant for the user. It may name Azure resources, so log only `kind`. */
export class AzureError extends Error {
  constructor(readonly kind: AzureErrorKind, message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'AzureError';
  }
}

/** Everything that reaches outside this process; replaced in tests. */
export interface AzureDeps {
  /** Runs the Azure CLI, or returns null when it is not installed. */
  runAz: (args: string[]) => Promise<ProcessResult | null>;
  fetch: typeof fetch;
  now: () => number;
}

export interface AzureRequest {
  method?: 'GET' | 'POST';
  /** Sent as JSON. */
  body?: unknown;
  /** What to tell the user when the account has no permission. */
  forbidden: string;
  notFound?: string;
}

export interface AzureClient {
  /** `url` must be on management.azure.com. Returns 2xx and 409 answers; throws an AzureError for anything else. */
  request: (subscription: string, url: string, options: AzureRequest) => Promise<{ response: Response; body: unknown }>;
}

function findAzCmd(): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const file = path.join(dir.replace(/^"|"$/g, ''), 'az.cmd');
    if (path.isAbsolute(file) && fs.existsSync(file)) return file;
  }
  return null;
}

async function runAz(args: string[]): Promise<ProcessResult | null> {
  const az = findAzCmd();
  if (!az) return null;
  // On Windows the Azure CLI is a .cmd file, which only cmd.exe can start.
  const comspec = process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe';
  return runProcess(comspec, ['/d', '/s', '/c', `"${buildCmdCommandLine(az, args)}"`], { windowsVerbatimArguments: true });
}

/** Code and first line of the error in an Azure answer. */
export function armError(body: unknown): { code: string; message: string } {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return {
    code: typeof error?.code === 'string' ? error.code : '',
    message: typeof error?.message === 'string' ? error.message.split('\n')[0].slice(0, 300) : '',
  };
}

/** When the token ends, in ms since the epoch. Older versions of the Azure CLI only give a local time. */
function tokenEnd(answer: { expires_on?: unknown; expiresOn?: unknown }): number {
  const seconds = Number(answer.expires_on);
  if (seconds > 0) return seconds * 1000;
  return typeof answer.expiresOn === 'string' ? Date.parse(answer.expiresOn) || 0 : 0;
}

/** The longest wait Azure asks for. Cost Management uses headers of its own, one per kind of limit. */
function retryAfterMs(headers: Headers): number | undefined {
  const seconds = [...headers].filter(([name]) => name.endsWith('retry-after')).map(([, value]) => Number(value)).filter((n) => n > 0);
  return seconds.length > 0 ? Math.max(...seconds) * 1000 : undefined;
}

export function createAzureClient(deps: AzureDeps): AzureClient {
  const tokens = new Map<string, { value: string; reuseUntil: number }>();
  const pending = new Map<string, Promise<string>>();

  const askToken = async (subscription: string): Promise<string> => {
    const result = await deps.runAz(['account', 'get-access-token', '--subscription', subscription, '--resource', `${ARM}/`, '--output', 'json', '--only-show-errors']);
    if (!result) throw new AzureError('cli_missing', 'The Azure CLI is not installed. Jarvis uses its sign-in to reach Azure.');
    if (result.code === 0) {
      try {
        const answer = JSON.parse(result.stdout) as { accessToken?: unknown; expires_on?: unknown; expiresOn?: unknown };
        if (typeof answer.accessToken === 'string' && answer.accessToken) {
          tokens.set(subscription, { value: answer.accessToken, reuseUntil: tokenEnd(answer) - TOKEN_MARGIN_MS });
          return answer.accessToken;
        }
      } catch { /* reported below, without the output: it may hold the token */ }
    }
    logger.warn(`[Azure] the Azure CLI gave no token (exit code ${result.code})`);
    if (/getaddrinfo|NameResolution|Failed to resolve|Max retries exceeded|Connection aborted/i.test(result.stderr)) {
      throw new AzureError('offline', 'The Azure CLI could not reach Azure. Is this computer online?');
    }
    throw new AzureError('signed_out', 'The Azure CLI is not signed in for this subscription. Run "az login" in a terminal and try again.');
  };

  // Callers at the same moment share one run of the Azure CLI.
  const getToken = (subscription: string): Promise<string> => {
    const known = tokens.get(subscription);
    if (known && deps.now() < known.reuseUntil) return Promise.resolve(known.value);
    let asking = pending.get(subscription);
    if (!asking) {
      asking = askToken(subscription).finally(() => pending.delete(subscription));
      pending.set(subscription, asking);
    }
    return asking;
  };

  const forgetToken = (subscription: string, value: string): void => {
    if (tokens.get(subscription)?.value === value) tokens.delete(subscription);
  };

  const request: AzureClient['request'] = async (subscription, url, options) => {
    if (!URL.canParse(url) || new URL(url).origin !== ARM) throw new AzureError('other', 'Jarvis only sends the Azure token to Azure.');
    for (let attempt = 1; ; attempt++) {
      const token = await getToken(subscription);
      let response: Response;
      try {
        response = await deps.fetch(url, {
          method: options.method ?? 'GET',
          headers: { Authorization: `Bearer ${token}`, ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          // A redirect would send the token somewhere else.
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        throw new AzureError('offline', 'Azure did not answer. Is this computer online?');
      }
      const body: unknown = await response.json().catch(() => null);
      if (response.ok || response.status === 409) return { response, body };

      const { code, message } = armError(body);
      // Cost Management answers 401 instead of 403 when the account has no role.
      const denied = response.status === 403 || (response.status === 401 && /AccessDenied|AuthorizationFailed/i.test(code));
      // The user may sign in with another account or get a role: do not hold on to this token.
      if (response.status === 401 || denied) forgetToken(subscription, token);
      if (denied) throw new AzureError('forbidden', options.forbidden);
      if (response.status === 401) {
        if (attempt === 1) continue;
        throw new AzureError('signed_out', 'Azure does not accept the sign-in of the Azure CLI. Run "az login" in a terminal and try again.');
      }
      if (response.status === 404 && options.notFound) throw new AzureError('not_found', options.notFound);
      if (response.status === 429) throw new AzureError('throttled', 'Azure is limiting the number of requests.', retryAfterMs(response.headers));
      throw new AzureError('other', `Azure answered HTTP ${response.status}${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`);
    }
  };

  return { request };
}

/** Shared by everything that talks to Azure, so that they also share the token. */
export const azure: AzureClient = createAzureClient({ runAz, fetch: (...args) => fetch(...args), now: Date.now });

// ── Virtual machines ──────────────────────────────────────────────────────────

export const COMPUTE_API_VERSION = '2024-07-01';

const VM_ID = /^(\/subscriptions\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/resourceGroups\/[\w.()-]{1,90})\/providers\/Microsoft\.Compute\/virtualMachines\/([\w.-]{1,64})$/i;

/** The parts of a VM's resource ID, or null when it is not one. */
export function parseVmId(id: string): { subscription: string; resourceGroup: string; name: string } | null {
  const match = VM_ID.exec(id);
  if (!match || /\/\.{1,2}(\/|$)/.test(id)) return null;
  return { resourceGroup: match[1], subscription: match[2], name: match[3] };
}

/** The power state as Azure names it: `running`, `deallocated`, `starting`, … or `unknown`. */
export async function readPowerState(vm: string, client: AzureClient, forbidden: string): Promise<string> {
  const { body } = await client.request(parseVmId(vm)!.subscription, `${ARM}${vm}/instanceView?api-version=${COMPUTE_API_VERSION}`, {
    forbidden, notFound: 'Azure does not know this VM. Check the resource ID.',
  });
  const statuses = (body as { statuses?: Array<{ code?: unknown }> } | null)?.statuses;
  const power = Array.isArray(statuses) ? statuses.map((s) => String(s?.code)).find((c) => c.startsWith('PowerState/')) : undefined;
  return power?.slice('PowerState/'.length) ?? 'unknown';
}
