import { getProxyForUrl } from 'proxy-from-env';
import { createSSRFSafeAgents, createSSRFSafeNodeProxyAgent } from '~/auth/agent';

type ActionTransport = ReturnType<typeof createSSRFSafeAgents> & { proxy: false };

const MAX_TRANSPORTS = 32;
const transports = new Map<string, ActionTransport>();

/** Own Axios's proxy selection so it cannot replace the destination-checked agent. */
export function getActionTransport(
  destination?: string,
  allowedAddresses?: string[] | null,
): ActionTransport {
  const proxy = destination ? getProxyForUrl(destination) : '';
  const key = JSON.stringify([proxy, allowedAddresses ?? []]);
  const cached = transports.get(key);
  if (cached) return cached;

  const agent = proxy ? createSSRFSafeNodeProxyAgent(proxy, allowedAddresses) : undefined;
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
