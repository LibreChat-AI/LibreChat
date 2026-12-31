import { getProxyForUrl } from 'proxy-from-env';
import { logger } from '@librechat/data-schemas';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ToolCause, ToolFault } from 'librechat-data-provider';
import { findActionRefusal, getAddressRule, isActionDomainListed } from '~/auth/domain';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getOutboundTimeout } from '~/utils/timeouts';
import { readFault } from '~/insights/faults';
import { logAxiosError } from '~/utils/axios';

type ActionPolicy = { allowedDomains?: string[] | null; allowedAddresses?: string[] | null };

/** The parts of an app config that decide where Actions may send requests. */
export interface ActionPolicyConfig {
  actions?: ActionPolicy | null;
  /** librechat.yaml's own values, which a stored override cannot replace. */
  config?: { actions?: ActionPolicy | null } | null;
}

/** The client shows its own text for the code; the message is for other API callers. */
export interface ActionRefusal {
  code: 'ACTION_DOMAIN_NOT_ALLOWED' | 'ACTION_ADDRESS_NOT_ALLOWED';
  message: string;
}

const ADDRESS_RULE = getAddressRule('actions.allowedAddresses');

/**
 * What to tell a user who saves an Action for an origin it cannot use, or null. A private address
 * and a name that cannot be looked up get the same answer; the server log says which it was. A
 * name only the proxy can look up passes when librechat.yaml's own `actions.allowedDomains` lists
 * it, as it does for the Action's requests.
 */
export async function refuseSavedOrigin(
  origin: string | null | undefined,
  appConfig: ActionPolicyConfig | undefined,
): Promise<ActionRefusal | null> {
  const { allowedDomains, allowedAddresses } = appConfig?.actions ?? {};
  const refusal = await findActionRefusal(origin, allowedDomains, allowedAddresses);
  if (refusal == null) return null;
  if (!origin || refusal === 'domain') {
    return { code: 'ACTION_DOMAIN_NOT_ALLOWED', message: 'Domain not allowed' };
  }
  if (
    refusal === 'unresolved' &&
    getProxyForUrl(origin) &&
    isActionDomainListed(origin, appConfig?.config?.actions?.allowedDomains)
  ) {
    return null;
  }
  const reason =
    refusal === 'unresolved' ? 'its host could not be looked up' : 'it has a private address';
  logger.warn(`[Actions] Not saved: ${origin} was refused because ${reason}`);
  return { code: 'ACTION_ADDRESS_NOT_ALLOWED', message: ADDRESS_RULE };
}

const ADDRESS_ERRORS = new Set(['ESSRF', 'ENOTFOUND', 'ENODATA', 'EAI_AGAIN', 'EAI_FAIL']);
const NETWORK_ERRORS = new Set([
  'ENOTFOUND',
  'ENODATA',
  'EAI_AGAIN',
  'EAI_FAIL',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ERR_NETWORK',
]);
const TIMEOUT_ERRORS = new Set(['ETIMEDOUT', 'ECONNABORTED']);
const TIMED_OUT =
  /\btimed out\b|\b(?:due to|request) timeout\b|\btimeout of \d+ ?ms exceeded\b|\b(?:ETIMEDOUT|ECONNABORTED)\b/i;

/** The classified failure of an Action call, carried out-of-band so the model text stays intact. */
export interface ActionFailure {
  cause: ToolCause;
  fault?: ToolFault;
}

const actionFailureStorage = new AsyncLocalStorage<{ failure?: ActionFailure }>();

/** Observes whether an Action tool invocation reported a failure through {@link describeActionFailure}. */
export async function observeActionFailure<T>(
  run: () => Promise<T>,
  onFailure?: (failure: ActionFailure) => void,
): Promise<T> {
  const box: { failure?: ActionFailure } = {};
  const value = await actionFailureStorage.run(box, run);
  if (box.failure) onFailure?.(box.failure);
  return value;
}

/** Isolates nested tool calls (such as PTC inner calls) from an enclosing Action observer. */
export function withoutActionFailureObservation<T>(run: () => Promise<T>): Promise<T> {
  return actionFailureStorage.run({}, run);
}

const read = (error: unknown, key: 'code' | 'cause' | 'address' | 'name'): unknown => {
  if (error == null || typeof error !== 'object') return undefined;
  try {
    return Reflect.get(error, key);
  } catch {
    return undefined;
  }
};

function classifyActionFailure(error: unknown, text: string): ActionFailure {
  const errors = [error, read(error, 'cause')];
  if (
    getOutboundTimeout(error) != null ||
    errors.some(
      (entry) =>
        TIMEOUT_ERRORS.has(String(read(entry, 'code'))) || read(entry, 'name') === 'TimeoutError',
    ) ||
    TIMED_OUT.test(text.slice(0, 2_000))
  ) {
    return { cause: 'timeout' };
  }
  if (errors.some((entry) => read(entry, 'code') === 'ESSRF')) {
    return { cause: 'failed', fault: 'denied' };
  }
  if (errors.some((entry) => NETWORK_ERRORS.has(String(read(entry, 'code'))))) {
    return { cause: 'failed', fault: 'network' };
  }
  const { status } = getSafeErrorMetadata(error);
  if (status === 401) return { cause: 'failed', fault: 'auth' };
  if (status === 403) return { cause: 'failed', fault: 'denied' };
  if (status === 429) return { cause: 'failed', fault: 'rate' };
  return { cause: 'failed', fault: readFault('failed', text) };
}

/** Logs a failed Action request and returns the text of the tool result. */
export function describeActionFailure(message: string, error: unknown): string {
  const text = logAxiosError({ message, error });
  const errors = [error, read(error, 'cause')];
  const address = errors.map((entry) => read(entry, 'address')).find(Boolean);
  if (address && errors.some((entry) => read(entry, 'code') === 'ESSRF')) {
    logger.warn(`[Actions] ${message} The host resolved to the blocked address ${address}`);
  }
  const store = actionFailureStorage.getStore();
  if (store) {
    store.failure = classifyActionFailure(error, text);
  }
  return errors.some((entry) => ADDRESS_ERRORS.has(String(read(entry, 'code'))))
    ? `${message} ${ADDRESS_RULE}`
    : text;
}
