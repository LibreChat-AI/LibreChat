import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { Agents } from 'librechat-data-provider';
import type { ApprovalPreview } from '../../core/parts/approval';
import type { MessagePartsHost } from '../../react/host';
import { pendingApprovalActionFamily } from '../../react/approval';
import { buildApprovalPreviews } from '../../core/parts/approval';

export type PendingApproval = Pick<Agents.PendingAction, 'actionId'> & {
  payload: Agents.ToolApprovalInterruptPayload;
};

export function usePendingToolApproval(conversationId: string): PendingApproval | null {
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  return pendingAction?.payload.type === 'tool_approval'
    ? (pendingAction as PendingApproval)
    : null;
}

/** One paused call, with what the server allows for it and what the reader is shown of it. */
export type Review = {
  request: Agents.ToolApprovalRequest;
  config: Agents.ToolApprovalInterruptPayload['review_configs'][number] | undefined;
  preview: ReturnType<typeof buildApprovalPreviews>[number];
};

/** Whether anything can be answered at all: the server names what it takes. */
export const isAnswerable = (config: Review['config']): config is NonNullable<Review['config']> =>
  config != null && config.allowed_decisions?.length > 0;

/** Whether the server still takes this answer. What it offers can change while a run waits. */
export const isOffered = (
  config: Review['config'],
  { decision, scope }: Agents.ToolApprovalResolution,
): boolean =>
  config?.allowed_decisions?.includes(decision) === true &&
  (scope !== 'session' || config.allow_always === true);

/** `whole` cuts no preview short, for a card that decides at once and so has to show all of it. */
export function useReviews(pendingAction: PendingApproval | null, whole = false): Review[] {
  return useMemo(() => {
    if (pendingAction == null) return [];
    const configById = new Map(
      pendingAction.payload.review_configs.map((config) => [config.tool_call_id, config]),
    );
    const previews = buildApprovalPreviews(pendingAction.payload.action_requests, whole);
    return pendingAction.payload.action_requests.map((request, index) => ({
      request,
      config: configById.get(request.tool_call_id),
      preview: previews[index],
    }));
  }, [pendingAction, whole]);
}

/** One paused call, drawn by the host's tool-approval card. */
export type ApprovalRequestRenderProps = {
  approval: NonNullable<Agents.ToolCall['approval']>;
  toolCallId: string;
  args: Agents.ToolApprovalRequest['arguments'];
  /** What a call asks for that starts later turns, and the agent that asks. */
  subscribe?: ApprovalPreview['subscribe'];
  schedule?: ApprovalPreview['schedule'];
  agent?: string;
  renderFollowChoice?: MessagePartsHost['renderFollowChoice'];
};

export const requestProps = (
  actionId: string,
  { request, preview }: Review,
  config: NonNullable<Review['config']>,
): ApprovalRequestRenderProps => ({
  approval: {
    actionId,
    allowed_decisions: config.allowed_decisions,
    remember_scope: config.remember_scope,
    remember_unavailable: config.remember_unavailable,
    description: preview.description,
    allow_always: config.allow_always === true,
  },
  toolCallId: request.tool_call_id,
  args: request.arguments,
  subscribe: preview.subscribe,
  schedule: preview.schedule,
  agent: preview.agent,
});
