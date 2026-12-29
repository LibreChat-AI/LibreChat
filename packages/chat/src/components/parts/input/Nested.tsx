import { useContext, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { ReactNode } from 'react';
import { pendingApprovalActionFamily } from '../../../react/approval';
import { ChatContext } from '../../../react/chat/context';
import { HostedToolInput } from '../../approval/hosted';

/**
 * What the tools of a subagent ask while it runs. Its steps are kept apart from the message until
 * the reply is saved, so the questions are read from the pause itself and drawn below its row.
 */
export default function NestedInputs({
  conversationId: fallback,
  isOwner,
}: {
  conversationId: string;
  /** Whether the call with this id is the subagent's own, or one that was made inside it. */
  isOwner: (toolCallId: string) => boolean;
}): ReactNode {
  const conversationId = useContext(ChatContext)?.conversation?.conversationId ?? fallback;
  const action = useAtomValue(pendingApprovalActionFamily(conversationId));
  const payload = action?.payload.type === 'tool_input' ? action.payload : undefined;
  const parentId = payload?.subagent?.parent_tool_call_id;
  const actionId = action?.actionId;
  const waiting = useMemo(
    () =>
      actionId == null
        ? []
        : (payload?.requests ?? []).map(({ tool_call_id, request }) => ({
            id: tool_call_id,
            inputs: [{ actionId, form: request }],
          })),
    [actionId, payload],
  );
  if (parentId == null || !isOwner(parentId)) return null;
  return waiting.map(({ id, inputs }) => (
    <HostedToolInput key={id} toolCallId={id} inputs={inputs} />
  ));
}
