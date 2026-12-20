import { AsyncLocalStorage } from 'node:async_hooks';
import { decideDestinationWrite, destinationPolicyVersion } from 'librechat-data-provider';
import { logLevels } from './utils';

const messages = {
  schedule: '[schedules] Protected worker diagnostic (details withheld)',
  search: '[search] Protected worker diagnostic (details withheld)',
  trigger: '[agent-triggers] Protected worker diagnostic (details withheld)',
  queue: '[agentQueuedTurns] Protected worker diagnostic (details withheld)',
  subscription: '[events] Protected worker diagnostic (details withheld)',
  subagent: '[subagents] Protected worker diagnostic (details withheld)',
  tool: '[background] Protected worker diagnostic (details withheld)',
  dispatch: '[dispatch] Protected worker diagnostic (details withheld)',
};

export type DetachedLogSource = keyof typeof messages;
export const DETACHED_LOG: unique symbol = Symbol('detachedOperationalLog');
const levelKey = Symbol.for('level');

interface TelemetryScope {
  readonly operationalLogs?: DetachedLogSource;
  readonly tenantId?: string;
}

// Independent of database tenant context: a nested runAsSystem must not reopen logs.
const scopes = new AsyncLocalStorage<TelemetryScope | undefined>();

export function withProtectedTelemetryScope<T>(scope: TelemetryScope | undefined, run: () => T): T {
  return scopes.run(scope, run);
}

export function getProtectedTelemetryScope(): TelemetryScope | undefined {
  return scopes.getStore();
}

export function projectLog(record: object): object | undefined {
  const scope = scopes.getStore();
  if (scope == null) return record;

  const source = scope.operationalLogs;
  if (source == null || !Object.prototype.hasOwnProperty.call(messages, source)) return;
  const level = Object.getOwnPropertyDescriptor(record, levelKey)?.value;
  if (typeof level !== 'string' || !Object.prototype.hasOwnProperty.call(logLevels, level)) return;

  const write = {
    destination: 'logs',
    scope: 'central',
    source: 'system_metadata',
    payload: 'safe_metadata',
    // This fixed deployment event carries neither tenant identity nor tenant content.
    binding: {
      tenantId: 'deployment',
      scopeId: 'detached-operational',
      writeId: `${source}:${level}`,
    },
  } as const;
  if (
    !decideDestinationWrite(write, {
      ...write,
      version: destinationPolicyVersion,
      proof: 'allowlisted',
    }).ok
  )
    return;

  // Only fixed source and severity survive. Never inspect the original message or metadata.
  return { level, [levelKey]: level, message: messages[source], [DETACHED_LOG]: true };
}
