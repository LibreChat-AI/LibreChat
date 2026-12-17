import type {
  RemoteAgentDeps,
  RemoteAgentHost,
  RemoteChatOutput,
  RemoteAgentServices,
} from './ports';
import type { AgentRunEnvelope, ChatCompletionRunEnvelope } from '../envelope';
import { runRemoteChat } from './chat';

/**
 * Runs an envelope of the remote agent API with the host its entry point gives it.
 *
 * Every answer, refusals included, goes through the host's output. The promise settles only after
 * the run has settled, and rejects when its settlement failed.
 */
export interface RemoteAgentExecutor {
  chat(envelope: ChatCompletionRunEnvelope, host: RemoteAgentHost<RemoteChatOutput>): Promise<void>;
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
  helpers?: Parameters<typeof runRemoteChat>[3],
): RemoteAgentExecutor {
  return {
    async chat(envelope, host) {
      assertSameCaller(envelope, host.services);
      return runRemoteChat(envelope, host, deps, helpers);
    },
  };
}
