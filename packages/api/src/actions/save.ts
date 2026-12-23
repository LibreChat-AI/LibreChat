import { getProxyForUrl } from 'proxy-from-env';
import { logger } from '@librechat/data-schemas';
import { findActionRefusal, getAddressRule, isActionDomainListed } from '~/auth/domain';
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

const read = (error: unknown, key: 'code' | 'cause' | 'address'): unknown =>
  error != null && typeof error === 'object' ? Reflect.get(error, key) : undefined;

/** Logs a failed Action request and returns the text of the tool result. */
export function describeActionFailure(message: string, error: unknown): string {
  const text = logAxiosError({ message, error });
  const errors = [error, read(error, 'cause')];
  const address = errors.map((entry) => read(entry, 'address')).find(Boolean);
  if (address && errors.some((entry) => read(entry, 'code') === 'ESSRF')) {
    logger.warn(`[Actions] ${message} The host resolved to the blocked address ${address}`);
  }
  return errors.some((entry) => ADDRESS_ERRORS.has(String(read(entry, 'code'))))
    ? `${message} ${ADDRESS_RULE}`
    : text;
}
