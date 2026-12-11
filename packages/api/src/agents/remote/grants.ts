import type { AgentKeyMCPGrantHost, RemoteKeyGrantInput } from '~/apiKeys/grants';
import type { RequestScopedMCPConnectionStore } from '~/mcp/types';
import { grantExecution, narrowContextGrantedTools } from '../authority/execution';
import { createMCPRequestContext, cleanupMCPRequestContext } from '~/mcp/request';

export interface RemoteAgentGrantServices {
  context: RequestScopedMCPConnectionStore;
  prepareGrant: (input: Pick<RemoteKeyGrantInput, 'executionContext' | 'signal'>) => Promise<void>;
  narrowTools: (agentId: string, names: string[]) => string[];
  isGranted: () => boolean;
  release: () => Promise<void>;
}

/** Every native run owns a connection store so live tool checks use the same grant as discovery. */
export function createRemoteAgentGrantServices(
  host: Pick<AgentKeyMCPGrantHost, 'prepareContext'>,
  user: NonNullable<RemoteKeyGrantInput['user']>,
  authenticatedKeyId?: string,
): RemoteAgentGrantServices {
  const context = createMCPRequestContext();
  return {
    context,
    prepareGrant: (input) => host.prepareContext({ ...input, user, authenticatedKeyId, context }),
    narrowTools: (agentId, names) => narrowContextGrantedTools(context, agentId, names),
    isGranted: () => grantExecution(context)?.enrolled === true,
    release: () => cleanupMCPRequestContext(context),
  };
}
