import type { AdminConnections, ConnectionSetup } from 'librechat-data-provider';

/** The providers a deployment offers; a server that predates the list describes GitHub alone. */
export function setups(data?: AdminConnections): ConnectionSetup[] {
  if (data == null) {
    return [];
  }
  return (
    data.providers ?? [{ provider: 'github', configured: data.configured, ingress: data.ingress }]
  );
}
