// ── Starting the Agent of Empires machine ─────────────────────────────────────
// Brings a machine that was off back within reach: starts the Azure VM, connects
// the Windows VPN, and waits until the sessions API answers. Runs only on a click,
// because a running VM costs money.
//
// The VM is started through the Azure REST API with a short-lived token from the
// Azure CLI, so Jarvis keeps no Azure credentials. The VPN is dialled with
// rasdial.exe, which uses the certificate or credentials Windows stored for it.

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AoeConnection, AoeStartStep } from '../plugins/types';
import { checkAoeConnection, type AoeConfig } from './aoe-sessions';
import { logger } from './logger';
import { buildCmdCommandLine } from './process-launch';

/** What there is to start. At least one of the two is set. */
export interface AoeStartTarget {
  /** Azure resource ID of the VM. */
  vm: string | null;
  /** Name of the Windows VPN connection. */
  vpn: string | null;
}

export interface ProcessResult {
  /** null when the program did not start or was stopped after the timeout. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Everything that reaches outside this process; replaced in tests. */
export interface AoeStartDeps {
  /** Runs the Azure CLI, or returns null when it is not installed. */
  runAz: (args: string[]) => Promise<ProcessResult | null>;
  runRasdial: (args: string[]) => Promise<ProcessResult>;
  fetch: typeof fetch;
  check: (config: AoeConfig) => Promise<AoeConnection>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const ARM = 'https://management.azure.com';
const API_VERSION = '2024-07-01';
const REQUEST_TIMEOUT_MS = 30_000;
const PROCESS_TIMEOUT_MS = 90_000;
const POLL_MS = 5_000;
const VM_TIMEOUT_MS = 6 * 60_000;
/** The machine has just booted, so its services may need a moment. */
const API_TIMEOUT_MS = 2 * 60_000;
const VPN_ATTEMPTS = 6;
/** rasdial: this name is not in the phone book. Trying again does not help. */
const RAS_NOT_IN_PHONEBOOK = 623;
/** rasdial: no certificate that can be used with this connection. */
const RAS_NO_CERTIFICATE = 798;

const VM_ID = /^\/subscriptions\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/resourceGroups\/[\w.()-]{1,90}\/providers\/Microsoft\.Compute\/virtualMachines\/[\w.-]{1,64}$/i;

/** Checks what was typed or found in config.json. Null when there is nothing to start; throws a message for the user. */
export function parseStartTarget(vmInput: string | undefined, vpnInput: string | undefined): AoeStartTarget | null {
  const vm = vmInput?.trim() || null;
  const vpn = vpnInput?.trim() || null;
  if (vm && !(VM_ID.test(vm) && !/\/\.{1,2}(\/|$)/.test(vm))) {
    throw new Error('The Azure VM must be a resource ID: /subscriptions/…/resourceGroups/…/providers/Microsoft.Compute/virtualMachines/…');
  }
  // A leading slash would make it an option of rasdial.
  if (vpn && (vpn.length > 255 || /^[/-]|["\p{Cc}]/u.test(vpn))) throw new Error('This is not the name of a VPN connection.');
  return vm || vpn ? { vm, vpn } : null;
}

function run(file: string, args: string[], options: { windowsVerbatimArguments?: boolean } = {}): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { ...options, timeout: PROCESS_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      resolve({ code, stdout, stderr });
    });
    // Neither program may wait for an answer that nobody can type.
    child.stdin?.end();
  });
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
  return run(comspec, ['/d', '/s', '/c', `"${buildCmdCommandLine(az, args)}"`], { windowsVerbatimArguments: true });
}

const DEFAULT_DEPS: AoeStartDeps = {
  runAz,
  runRasdial: (args) => run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rasdial.exe'), args),
  fetch: (...args) => fetch(...args),
  check: checkAoeConnection,
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  now: Date.now,
};

// ── Azure ─────────────────────────────────────────────────────────────────────

async function azureToken(subscription: string, deps: AoeStartDeps): Promise<string> {
  const result = await deps.runAz(['account', 'get-access-token', '--subscription', subscription, '--resource', `${ARM}/`, '--output', 'json', '--only-show-errors']);
  if (!result) throw new Error('The Azure CLI is not installed. Jarvis uses its sign-in to start the VM.');
  if (result.code === 0) {
    try {
      const { accessToken } = JSON.parse(result.stdout) as { accessToken?: unknown };
      if (typeof accessToken === 'string' && accessToken) return accessToken;
    } catch { /* reported below, without the output: it may hold the token */ }
  }
  logger.warn(`[AoeStart] the Azure CLI gave no token (exit code ${result.code})`);
  throw new Error('The Azure CLI is not signed in for this subscription. Run "az login" in a terminal and try again.');
}

function armError(body: unknown): { code: string; message: string } {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return {
    code: typeof error?.code === 'string' ? error.code : '',
    message: typeof error?.message === 'string' ? error.message.split('\n')[0].slice(0, 300) : '',
  };
}

async function startVm(vm: string, deps: AoeStartDeps): Promise<void> {
  const token = await azureToken(VM_ID.exec(vm)![1], deps);
  const deadline = deps.now() + VM_TIMEOUT_MS;

  const call = async (url: string, method = 'GET'): Promise<{ response: Response; body: unknown }> => {
    let response: Response;
    try {
      response = await deps.fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        // A redirect would send the token somewhere else.
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new Error('Azure did not answer. Is this computer online?');
    }
    const body: unknown = await response.json().catch(() => null);
    if (response.ok || response.status === 409) return { response, body };
    const { code, message } = armError(body);
    if (response.status === 403) throw new Error('Your Azure account may not start this VM.');
    if (response.status === 404) throw new Error('Azure does not know this VM. Check the resource ID.');
    throw new Error(`Azure answered HTTP ${response.status}${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`);
  };
  const waitOrGiveUp = async (): Promise<void> => {
    if (deps.now() >= deadline) throw new Error('The VM did not start in time. Look at it in the Azure portal.');
    await deps.sleep(POLL_MS);
  };
  const powerState = async (): Promise<string> => {
    const { body } = await call(`${ARM}${vm}/instanceView?api-version=${API_VERSION}`);
    const statuses = (body as { statuses?: Array<{ code?: unknown }> } | null)?.statuses;
    const power = Array.isArray(statuses) ? statuses.map((s) => String(s?.code)).find((c) => c.startsWith('PowerState/')) : undefined;
    return power?.slice('PowerState/'.length) ?? 'unknown';
  };

  if (await powerState() === 'running') return;

  // Azure refuses a start (409) while the VM is still being turned off.
  let started: Response;
  for (;;) {
    const { response, body } = await call(`${ARM}${vm}/start?api-version=${API_VERSION}`, 'POST');
    if (response.ok) {
      started = response;
      break;
    }
    if (deps.now() >= deadline) throw new Error(`Azure refused to start the VM: ${armError(body).message || 'it is busy with another change'}`);
    await waitOrGiveUp();
  }

  // Only this operation tells why a start failed, for example when Azure has no capacity.
  const operation = started.headers.get('azure-asyncoperation');
  const operationUrl = operation && URL.canParse(operation) && new URL(operation).origin === ARM ? operation : null;
  for (;;) {
    if (operationUrl) {
      const { body } = await call(operationUrl);
      const status = (body as { status?: unknown } | null)?.status;
      if (status === 'Succeeded') return;
      if (status === 'Failed' || status === 'Canceled') {
        const { code, message } = armError(body);
        throw new Error(`Azure could not start the VM${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`);
      }
    } else if (await powerState() === 'running') return;
    await waitOrGiveUp();
  }
}

// ── VPN ───────────────────────────────────────────────────────────────────────

async function connectVpn(vpn: string, deps: AoeStartDeps): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    // Also succeeds when the VPN is already connected.
    const { code } = await deps.runRasdial([vpn]);
    if (code === 0) return;
    logger.info(`[AoeStart] rasdial attempt ${attempt} ended with ${code}`);
    if (code === RAS_NOT_IN_PHONEBOOK) throw new Error(`Windows has no VPN connection named "${vpn}".`);
    if (code === RAS_NO_CERTIFICATE) throw new Error('Windows found no certificate for the VPN (error 798).');
    if (attempt >= VPN_ATTEMPTS) throw new Error(`The VPN did not connect${code === null ? '' : ` (error ${code})`}.`);
    await deps.sleep(POLL_MS);
  }
}

// ── All steps ─────────────────────────────────────────────────────────────────

/**
 * Starts what is needed and returns the answer of the sessions API. Does nothing
 * when that API already answers. Throws a message for the user, never with a token in it.
 */
export async function startAoeMachine(
  config: AoeConfig,
  target: AoeStartTarget,
  onStep: (step: AoeStartStep) => void,
  deps: AoeStartDeps = DEFAULT_DEPS,
): Promise<AoeConnection> {
  const before = await deps.check(config);
  if (before.state !== 'offline') return before;

  if (target.vm) {
    onStep('vm');
    await startVm(target.vm, deps);
  }
  if (target.vpn) {
    onStep('vpn');
    await connectVpn(target.vpn, deps);
  }
  onStep('api');
  const deadline = deps.now() + API_TIMEOUT_MS;
  for (;;) {
    const connection = await deps.check(config);
    if (connection.state !== 'offline') return connection;
    if (deps.now() >= deadline) {
      throw new Error(`${target.vpn ? 'The VPN is connected' : 'The VM is running'}, but Agent of Empires does not answer.${target.vpn ? '' : ' Is the VPN connected?'}`);
    }
    await deps.sleep(POLL_MS);
  }
}
