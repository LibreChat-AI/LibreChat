import { useContext, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { ReactNode } from 'react';
import { pendingApprovalActionFamily } from '../../../react/approval';
import { useSentToolInputs } from '../../../react/parts/inputs';
import { useMessagesHost } from '../../../react/messages/host';
import { ChatContext } from '../../../react/chat/context';
import { HostedToolInput } from '../../approval/hosted';
import { own } from '../../../core/parts/inputs';

/**
 * What the tools of a subagent ask while it runs. Its steps are kept apart from the message until
 * the reply is saved, so the questions are read from the pause itself. They are drawn below the
 * row of the reply under which the subagent runs, and in the panel of every subagent on the way.
 */
export default function NestedInputs({
  conversationId: fallback,
  toolCallId,
  isPanel = false,
}: {
  conversationId: string;
  /** The call that started the subagent which is shown. */
  toolCallId: string;
  isPanel?: boolean;
}): ReactNode {
  const conversationId = useContext(ChatContext)?.conversation?.conversationId ?? fallback;
  const agentsMap = useMessagesHost().useAgentsMap();
  const action = useAtomValue(pendingApprovalActionFamily(conversationId));
  const payload = action?.payload.type === 'tool_input' ? action.payload : undefined;
  const subagent = payload?.subagent;
  const actionId = action?.actionId;
  const getSent = useSentToolInputs(action);
  const waiting = useMemo(
    () =>
      actionId == null
        ? []
        : (payload?.requests ?? []).map(({ tool_call_id, request }) => ({
            id: tool_call_id,
            inputs: [...getSent(tool_call_id), { actionId, form: request }],
          })),
    [actionId, getSent, payload],
  );
  if (!subagent) return null;
  const path = subagent.path ?? [subagent.parent_tool_call_id];
  if (isPanel ? !path.includes(toolCallId) : path[0] !== toolCallId) return null;
  const agent = own(agentsMap, subagent.agent_id ?? '')?.name ?? undefined;
  return waiting.map(({ id, inputs }) => (
    <HostedToolInput key={id} toolCallId={id} inputs={inputs} agent={agent} />
  ));
}
