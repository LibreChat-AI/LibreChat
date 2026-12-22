import { getProxyForUrl } from 'proxy-from-env';
import { logger } from '@librechat/data-schemas';
import { createSSRFSafeAgents, createSSRFSafeNodeProxyAgent } from '~/auth/agent';
import { isActionDomainListed } from '~/auth/domain';
import { actionOriginWithPort } from './domains';

type ActionTransport = ReturnType<typeof createSSRFSafeAgents> & { proxy: false };

const MAX_TRANSPORTS = 32;
const transports = new Map<string, ActionTransport>();

function warnUnresolved(origin: string): void {
  logger.warn(
    `[Actions] Request refused: LibreChat could not look up the host of ${origin}, and it is not in actions.allowedDomains in librechat.yaml, so the proxy was not asked to`,
  );
}

/**
 * Own Axios's proxy selection so it cannot replace the destination-checked agent.
 *
 * A name that cannot be looked up here is left to the proxy only when `operatorDomains` lists the
 * destination. Pass librechat.yaml's own `actions.allowedDomains` (`appConfig.config`), never the
 * merged list, which a tenant, role or user override can replace.
 */
export function getActionTransport(
  destination?: string,
  allowedAddresses?: string[] | null,
  operatorDomains?: string[] | null,
): ActionTransport {
  const proxy = destination ? getProxyForUrl(destination) : '';
  const origin = proxy ? actionOriginWithPort(destination) : undefined;
  const allowProxyDns = origin != null && isActionDomainListed(origin, operatorDomains);
  const key = JSON.stringify([proxy, allowProxyDns, allowedAddresses ?? []]);
  const cached = transports.get(key);
  if (cached) return cached;

  const agent = proxy
    ? createSSRFSafeNodeProxyAgent(proxy, allowedAddresses, {
        allowProxyDns,
        onUnresolved: warnUnresolved,
      })
    : undefined;
  const transport: ActionTransport = {
    ...(agent
      ? { httpAgent: agent, httpsAgent: agent }
      : createSSRFSafeAgents(allowedAddresses, null, { blockLiteralHosts: true })),
    proxy: false,
  };
  if (transports.size >= MAX_TRANSPORTS) {
    const oldest = transports.keys().next().value;
    if (oldest != null) transports.delete(oldest);
  }
  transports.set(key, transport);
  return transport;
}
