import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ErrorTypes,
  decideDestinationWrite,
  destinationPolicyVersion,
} from 'librechat-data-provider';
import { getRequestId } from './tenantContext';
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
/**
 * Set only by the server, on a record that says what a content filter found. A protected scope
 * lets its message, which is made of the same fields, and its `FINDING_FIELDS` through and
 * nothing else. Parsed content cannot carry a symbol.
 */
export const FINDING_LOG: unique symbol = Symbol('contentFilterFinding');
const levelKey = Symbol.for('level');
const splatKey = Symbol.for('splat');

const ERROR_MESSAGE = '[protected] Request error (details withheld)';

/** Names from the configured rule and the fixed catalog of sources and fields, and counts. */
const FINDING_FIELDS = [
  'action',
  'detectorId',
  'ruleId',
  'label',
  'source',
  'field',
  'provenance',
  'occurrences',
  'untrackedOccurrences',
  'trackedFindings',
] as const;

const errorTypes = new Set<string>(Object.values(ErrorTypes));
/** The codes of Node.js and of its HTTP client, such as `ECONNREFUSED` and `UND_ERR_SOCKET`. */
const runtimeCode = /^(?:E[A-Z]{2,20}|(?:UND_)?ERR_[A-Z0-9_]{1,60})$/;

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

/** Whether the shared policy lets a record of fixed or allowlisted fields into the logs. */
function mayWrite(scopeId: string, writeId: string): boolean {
  const write = {
    destination: 'logs',
    scope: 'central',
    source: 'system_metadata',
    payload: 'safe_metadata',
    // These deployment events carry neither tenant identity nor tenant content.
    binding: { tenantId: 'deployment', scopeId, writeId },
  } as const;
  return decideDestinationWrite(write, {
    ...write,
    version: destinationPolicyVersion,
    proof: 'allowlisted',
  }).ok;
}

function readOwn(record: object, key: PropertyKey): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

function withRequestId(record: object): object {
  const requestId = getRequestId();
  return requestId ? { ...record, request_id: requestId } : record;
}

function projectFinding(record: object, level: string): object | undefined {
  if (!mayWrite('content-filter', `finding:${level}`)) return;
  const fields: Record<string, string | number> = {};
  for (const key of FINDING_FIELDS) {
    const value = readOwn(record, key);
    if (typeof value === 'string' || typeof value === 'number') fields[key] = value;
  }
  const message = readOwn(record, 'message');
  if (typeof message !== 'string') return;
  return withRequestId({ ...fields, level, [levelKey]: level, message, [DETACHED_LOG]: true });
}

/** Reads the code and HTTP status an error was logged with, from the record or its first detail. */
function readFailure(record: object): { code?: string; status?: number } {
  const details = readOwn(record, splatKey);
  const detail: unknown = Array.isArray(details) ? details[0] : undefined;
  const read = (key: string): unknown =>
    readOwn(record, key) ??
    (detail != null && typeof detail === 'object' ? readOwn(detail, key) : undefined);
  const code = read('code');
  const status = read('status');
  return {
    ...(typeof code === 'string' && (errorTypes.has(code) || runtimeCode.test(code)) && { code }),
    ...(typeof status === 'number' &&
      Number.isInteger(status) &&
      status >= 100 &&
      status <= 599 && { status }),
  };
}

function projectError(record: object): object | undefined {
  if (!mayWrite('request', 'error')) return;
  const failure = readFailure(record);
  /* The console hides the value of every JSON `code`, since it may be a sign-in code. */
  const facts = [
    ...(failure.status == null ? [] : [`status ${failure.status}`]),
    ...(failure.code == null ? [] : [`error ${failure.code}`]),
  ];
  const message = [ERROR_MESSAGE, ...facts].join(' · ');
  return withRequestId({
    ...failure,
    level: 'error',
    [levelKey]: 'error',
    message,
    [DETACHED_LOG]: true,
  });
}

export function projectLog(record: object): object | undefined {
  const scope = scopes.getStore();
  if (scope == null) return record;

  const level = readOwn(record, levelKey);
  if (typeof level !== 'string' || !Object.prototype.hasOwnProperty.call(logLevels, level)) return;
  if (readOwn(record, FINDING_LOG) === true) return projectFinding(record, level);

  const source = scope.operationalLogs;
  if (source == null) return level === 'error' ? projectError(record) : undefined;
  if (!Object.prototype.hasOwnProperty.call(messages, source)) return;
  if (!mayWrite('detached-operational', `${source}:${level}`)) return;

  // Only fixed source and severity survive. Never inspect the original message or metadata.
  return { level, [levelKey]: level, message: messages[source], [DETACHED_LOG]: true };
}
