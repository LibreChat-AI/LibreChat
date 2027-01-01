import { EModelEndpoint } from 'librechat-data-provider';
import type { RemoteAgentServices } from './ports';
import type { createRun } from '../run';
import { resolveCheckpointerConfig } from '../checkpoints/config';
import { resolveStoredCodeApprovalMode } from '../hitl/byom';
import { resolveRunToolApprovalAllows } from '../hitl/allow';
import { createCallRefusals } from '../hitl/refusals';

type RunParams = Parameters<typeof createRun>[0];
type ForegroundOptions = Required<Pick<RunParams, 'refusals' | 'pauseGap' | 'hitlCapable'>> &
  Pick<RunParams, 'codeApprovalMode' | 'toolApprovalAllows' | 'toolApprovalStorage'>;

/**
 * How an API request whose caller waits for the answer treats approvals. It cannot pause, so a
 * call that needs one is refused and the run goes on. What the person stored counts as in a
 * background response, except that of the approval modes only `ask` does.
 */
export function getForegroundOptions(
  { agents, conversationId }: { agents: RunParams['agents']; conversationId: string },
  {
    keyId,
    appConfig,
    toolApprovals,
    resolvedConversation,
  }: Pick<RemoteAgentServices, 'keyId' | 'appConfig' | 'toolApprovals' | 'resolvedConversation'>,
): ForegroundOptions {
  const config = appConfig?.endpoints?.[EModelEndpoint.agents];
  return {
    hitlCapable: false,
    pauseGap: 'foreground',
    /** Only a personal key starts a background response, and only a durable pause can wait. */
    refusals: createCallRefusals({
      canWaitInBackground:
        keyId != null && resolveCheckpointerConfig(config?.checkpointer).type === 'mongo',
    }),
    codeApprovalMode: resolveStoredCodeApprovalMode({
      agents,
      asksOnly: true,
      stored: resolvedConversation?.codeApprovalMode,
      approvalsEnabled: config?.toolApproval?.enabled !== false,
    }),
    toolApprovalAllows: resolveRunToolApprovalAllows(
      config?.toolApproval,
      resolvedConversation,
      conversationId,
    ),
    toolApprovalStorage: toolApprovals,
  };
}
