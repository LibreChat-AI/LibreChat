import {
  logger,
  tenantStorage,
  SYSTEM_TENANT_ID,
  isReservedTenantId,
} from '@librechat/data-schemas';
import type { TenantContext } from '@librechat/data-schemas';
import type {
  RemoteAgentDeps,
  RemoteAgentHost,
  RemoteChatOutput,
  RemoteAgentServices,
  RemoteResponsesOutput,
} from './ports';
import type {
  AgentRunEnvelope,
  ResponsesRunEnvelope,
  ChatCompletionRunEnvelope,
} from '../envelope';
import type { RemoteResponseHelpers } from './responses';
import type { RemoteChatHelpers } from './chat';
import { getSafeErrorMetadata } from '~/utils/errors';
import { runRemoteResponse } from './responses';
import { runRemoteChat } from './chat';

/**
 * Runs an envelope of the remote agent API with the host its entry point gives it.
 *
 * Every answer, refusals included, goes through the host's output. The promise settles only after
 * the run has settled, and rejects when its settlement failed.
 */
export interface RemoteAgentExecutor {
  chat(envelope: ChatCompletionRunEnvelope, host: RemoteAgentHost<RemoteChatOutput>): Promise<void>;
  /** Also runs a background worker, whose caller was answered before. */
  responses(
    envelope: ResponsesRunEnvelope,
    host: RemoteAgentHost<RemoteResponsesOutput>,
  ): Promise<void>;
}

/** The envelope says who the run is for, and the host acts for its own caller: they must agree. */
function assertSameCaller(
  { principal }: AgentRunEnvelope,
  { user, tenantId }: RemoteAgentServices,
): void {
  if (
    user?.id !== principal.userId ||
    (user.role ?? undefined) !== principal.role ||
    (tenantId ?? undefined) !== principal.tenantId
  ) {
    throw new Error('A remote agent run must be executed by a host of the caller it is for');
  }
}

/**
 * Scopes the run's database and cache reads to its caller, which the HTTP middleware does for a
 * route and nothing does for a caller inside the process. A scope already entered must agree.
 */
function enterCallerScope({ principal, requestId }: AgentRunEnvelope): TenantContext {
  const { userId, tenantId } = principal;
  const current = tenantStorage.getStore();
  if (
    tenantId === SYSTEM_TENANT_ID ||
    isReservedTenantId(tenantId) ||
    (current?.tenantId !== undefined && current.tenantId !== tenantId) ||
    (current?.userId !== undefined && current.userId !== userId)
  ) {
    throw new Error('A remote agent run must be executed in the scope of the caller it is for');
  }
  return { requestId, ...current, userId, tenantId };
}

export function createRemoteAgentExecutor(
  deps: RemoteAgentDeps,
  helpers?: RemoteChatHelpers & RemoteResponseHelpers,
): RemoteAgentExecutor {
  return {
    async chat(envelope, host) {
      assertSameCaller(envelope, host.services);
      return tenantStorage.run(enterCallerScope(envelope), async () =>
        runRemoteChat(envelope, host, deps, helpers),
      );
    },
    async responses(envelope, host) {
      let scope: TenantContext;
      try {
        assertSameCaller(envelope, host.services);
        scope = enterCallerScope(envelope);
      } catch (error) {
        await host.output.retire().catch((failure) => {
          logger.error(
            '[Responses API] Error ending a refused background response:',
            getSafeErrorMetadata(failure),
          );
        });
        throw error;
      }
      return tenantStorage.run(scope, async () => runRemoteResponse(envelope, host, deps, helpers));
    },
  };
}
