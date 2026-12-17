import { logger } from '@librechat/data-schemas';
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

export function createRemoteAgentExecutor(
  deps: RemoteAgentDeps,
  helpers?: RemoteChatHelpers & RemoteResponseHelpers,
): RemoteAgentExecutor {
  return {
    async chat(envelope, host) {
      assertSameCaller(envelope, host.services);
      return runRemoteChat(envelope, host, deps, helpers);
    },
    async responses(envelope, host) {
      try {
        assertSameCaller(envelope, host.services);
      } catch (error) {
        await host.output.retire().catch((failure) => {
          logger.error(
            '[Responses API] Error ending a refused background response:',
            getSafeErrorMetadata(failure),
          );
        });
        throw error;
      }
      return runRemoteResponse(envelope, host, deps, helpers);
    },
  };
}
