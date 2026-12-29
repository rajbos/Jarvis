// ── Starting the Agent of Empires machine ─────────────────────────────────────
// Brings a machine that was off back within reach: starts the Azure VM, connects
// the Windows VPN, and waits until the sessions API answers. Runs only on a click,
// because a running VM costs money.
//
// The VM is started through the Azure REST API with a short-lived token from the
// Azure CLI, so Jarvis keeps no Azure credentials. The VPN is dialled with
// rasdial.exe, which uses the certificate or credentials Windows stored for it.

import * as path from 'node:path';
import type { AoeConnection, AoeStartStep } from '../plugins/types';
import { checkAoeConnection, type AoeConfig } from './aoe-sessions';
import { ARM, armError, azure, COMPUTE_API_VERSION, parseVmId, readPowerState, type AzureClient } from './azure';
import { logger } from './logger';
import { runProcess, type ProcessResult } from './process-launch';

/** What there is to start. At least one of the two is set. */
export interface AoeStartTarget {
  /** Azure resource ID of the VM. */
  vm: string | null;
  /** Name of the Windows VPN connection. */
  vpn: string | null;
}

/** Everything that reaches outside this process; replaced in tests. */
export interface AoeStartDeps {
  azure: AzureClient;
  runRasdial: (args: string[]) => Promise<ProcessResult>;
  check: (config: AoeConfig) => Promise<AoeConnection>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const POLL_MS = 5_000;
const VM_TIMEOUT_MS = 6 * 60_000;
/** The machine has just booted, so its services may need a moment. */
const API_TIMEOUT_MS = 2 * 60_000;
const VPN_ATTEMPTS = 6;
/** rasdial: this name is not in the phone book. Trying again does not help. */
const RAS_NOT_IN_PHONEBOOK = 623;
/** rasdial: no certificate that can be used with this connection. */
const RAS_NO_CERTIFICATE = 798;

/** Checks what was typed or found in config.json. Null when there is nothing to start; throws a message for the user. */
export function parseStartTarget(vmInput: string | undefined, vpnInput: string | undefined): AoeStartTarget | null {
  const vm = vmInput?.trim() || null;
  const vpn = vpnInput?.trim() || null;
  if (vm && !parseVmId(vm)) {
    throw new Error('The Azure VM must be a resource ID: /subscriptions/…/resourceGroups/…/providers/Microsoft.Compute/virtualMachines/…');
  }
  // A leading slash would make it an option of rasdial.
  if (vpn && (vpn.length > 255 || /^[/-]|["\p{Cc}]/u.test(vpn))) throw new Error('This is not the name of a VPN connection.');
  return vm || vpn ? { vm, vpn } : null;
}

const DEFAULT_DEPS: AoeStartDeps = {
  azure,
  runRasdial: (args) => runProcess(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rasdial.exe'), args),
  check: checkAoeConnection,
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  now: Date.now,
};

// ── Azure ─────────────────────────────────────────────────────────────────────

async function startVm(vm: string, deps: AoeStartDeps): Promise<void> {
  const deadline = deps.now() + VM_TIMEOUT_MS;
  const forbidden = 'Your Azure account may not start this VM.';
  const call = (url: string, method: 'GET' | 'POST' = 'GET') => deps.azure.request(parseVmId(vm)!.subscription, url, {
    method, forbidden, notFound: 'Azure does not know this VM. Check the resource ID.',
  });
  const waitOrGiveUp = async (): Promise<void> => {
    if (deps.now() >= deadline) throw new Error('The VM did not start in time. Look at it in the Azure portal.');
    await deps.sleep(POLL_MS);
  };
  const powerState = () => readPowerState(vm, deps.azure, forbidden);

  if (await powerState() === 'running') return;

  // Azure refuses a start (409) while the VM is still being turned off.
  let started: Response;
  for (;;) {
    const { response, body } = await call(`${ARM}${vm}/start?api-version=${COMPUTE_API_VERSION}`, 'POST');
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
