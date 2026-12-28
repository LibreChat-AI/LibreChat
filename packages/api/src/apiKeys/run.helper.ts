import type { AgentKeyMCPIdentity } from 'librechat-data-provider';
import type { RunGrantStorage } from '@librechat/data-schemas';
import type { ApiKeyAuthRequest } from './middleware';
import type { ServerRequest } from '~/types';
import {
  createRemoteExecutionContext,
  createTriggerExecutionContext,
} from '~/agents/authority/context';
import { createAgentKeyMCPGrantHost, getRemoteRunKeyId, keySubject } from './grants';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';
import { initializeWithAuthority } from '~/agents/authority/host';
import { getMCPRequestContext } from '~/mcp/request';
import { isTriggered } from '~/agents/chat/origin';

type KeyRunRequest = ServerRequest & Pick<ApiKeyAuthRequest, 'apiKeyId' | 'apiKeyBound'>;

/** A key that its owner has granted nothing. */
const storage: RunGrantStorage<AgentKeyMCPIdentity> = {
  readRunGrant: async ({ agentId }) => ({
    agentId,
    enabled: true,
    configRevision: 0,
    enrollment: null,
  }),
  confirmRunGrant: async () => false,
  revokeRunGrant: async () => false,
  admitRunGrant: async () => false,
  pinRunGrantTool: async () => false,
  flagRunGrantTool: async () => false,
};

/**
 * Puts a request under the API key it runs for, as its entry point does before any tool is
 * loaded: the Agents API for a request or a queued response, the chat route for an event that a
 * key posted. The request's own config says whether keys are limited to what was granted to them.
 * `getKey` finds the stored key; without it, every key is a personal one.
 */
export async function startKeyRun(
  req: KeyRunRequest,
  agentId: string,
  getKey: Parameters<typeof createAgentKeyMCPGrantHost>[0]['getKey'] = async () => ({}),
): Promise<void> {
  const { user, config } = req;
  if (!user?.id) throw new Error('A run needs a user');
  const run = Object.assign(req, { user: { ...user, id: user.id } });
  const getAppConfig = async () => config;
  const host = createAgentKeyMCPGrantHost({
    storage,
    findUser: async () => null,
    getRoleByName: async () => null,
    getAgent: async () => null,
    getEffectivePermissions: async () => 0,
    getKey,
    enrollment: {
      getAppConfig,
      getNodes: async () => [],
      getServers: async () => ({}),
      getModelsConfig: async () => ({}),
      ensureConfigServers: async () => ({}),
      resolveGraphAccess: async () => {
        throw new Error('No grant is made here');
      },
    },
  });
  if (isTriggered(run)) {
    await initializeWithAuthority(
      {
        req: run,
        context: getMCPRequestContext(run),
        executionContext: createTriggerExecutionContext(run),
      },
      [keySubject(() => host)],
      async () => undefined,
    );
    return;
  }
  await host.prepare({
    req: run,
    executionContext: createRemoteExecutionContext({
      agentId,
      principal: { userId: user.id },
      protocol: 'responses',
      background: getBackgroundResponseWorkerRecord(run) != null,
      keyId: getRemoteRunKeyId(run),
    }),
  });
}
