import type { TCodeEnvironmentPairingResponse } from '../types';

export type CodeWorkerShell = 'posix' | 'powershell';
export type CodeWorkerPairing = TCodeEnvironmentPairingResponse['pairing'];

export interface CodeWorkerRunOptions {
  defaultWorkspace?: boolean;
  allowWorkspaceWrites?: boolean;
  allowWorkspaceCommands?: boolean;
}

export function isCodeWorkerShell(value: string): value is CodeWorkerShell {
  return value === 'posix' || value === 'powershell';
}

/** Whether the worker pairs with this address only with `--allow-http`: `http://` to another host. */
export function needsAllowHttp(endpoint: string): boolean {
  try {
    const { protocol, hostname } = new URL(endpoint);
    return protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Installs the worker and starts setup against `instance`, quoted only when a shell needs it. */
export function createComputerSetupCommand(instance: string): string {
  const address = /^[\w:/.%-]+$/.test(instance) ? instance : quotePosix(instance);
  return `npm install -g @librechat/code\nlc-code setup ${address}`;
}

export function createCodeWorkerSetupCommand(
  pairing: CodeWorkerPairing,
  shell: CodeWorkerShell,
  options: CodeWorkerRunOptions = {},
): string {
  const quote = shell === 'powershell' ? quotePowerShell : quotePosix;
  /* Last, because versions before 0.3.0 do not know the option and ignore it only there. */
  const consent = needsAllowHttp(pairing.endpoint) ? ' --allow-http' : '';
  const pair = `librechat-code pair ${quote(pairing.endpoint)} ${quote(pairing.code)} --worker-id ${quote(pairing.workerId)}${consent}`;
  const runArgs = [
    options.defaultWorkspace === false ? null : '--default-workspace',
    options.allowWorkspaceWrites === true ? '--allow-workspace-writes' : null,
    options.allowWorkspaceCommands === true ? '--allow-workspace-commands' : null,
  ].filter((value): value is string => value != null);
  const run = ['librechat-code run', ...runArgs].join(' ');

  if (shell === 'powershell') {
    return `${pair}\n$env:LIBRECHAT_CODE_WORKER_ID = ${quote(pairing.workerId)}\n${run}`;
  }

  return `${pair}\nLIBRECHAT_CODE_WORKER_ID=${quote(pairing.workerId)} ${run}`;
}
