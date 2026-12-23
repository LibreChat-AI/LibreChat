import { logger } from '@librechat/data-schemas';
import type { BlockedDestinationHandler } from '~/auth';
import { isAddressAllowed } from '~/auth/domain';
import { getOAuthUrlPort } from './oauth/url';

/** Whether a proxy opens tunnels with CONNECT, so it can be given an address instead of a name. */
export function isHttpProxy(proxyUrl: string): boolean {
  return /^https?:/i.test(proxyUrl.trim());
}

/**
 * Whether a proxy gets the address checked here instead of the host name. A host that
 * `allowedAddresses` lists goes by its name, so the proxy can resolve what only it knows.
 */
export function usesCheckedAddress(
  proxyUrl: string | undefined,
  target: string | URL,
  allowedAddresses?: string[] | null,
): boolean {
  if (!proxyUrl || !isHttpProxy(proxyUrl)) {
    return false;
  }
  const url = new URL(target);
  return !isAddressAllowed(url.hostname, allowedAddresses, getOAuthUrlPort(url));
}

/** A failed lookup looks like an outage to the caller, so the log says how to let the proxy do it. */
export const reportUnresolvedTarget: BlockedDestinationHandler = (host, port, reason) => {
  if (reason !== 'unresolved') {
    return;
  }
  logger.warn(
    `[MCP] "${host}" could not be looked up here, so it was not requested through the proxy. If only the proxy can resolve it, list "${host}:${port}" in mcpSettings.allowedAddresses.`,
  );
};
