import type { StepContext, StreamState } from './state';
import { hasPendingApprovalInPart, takeApprovals } from '../pending';

/**
 * Takes the decisions of the reader over into the streaming copy of a reply. They are written to
 * the shown list, and the next write of the copy would put the open request back.
 */
export function adoptDecisions(state: StreamState, ctx: StepContext): void {
  if (state.awaitingDecision.size === 0) {
    return;
  }
  const shown = ctx.getMessages();
  for (const id of state.awaitingDecision) {
    const copy = state.messages.get(id);
    const decided = shown?.find((message) => message.messageId === id)?.content;
    const content = copy?.content && decided && takeApprovals(copy.content, decided);
    if (copy && content) {
      state.messages.set(id, { ...copy, content });
    }
    if (!(content || copy?.content)?.some((part) => part && hasPendingApprovalInPart(part))) {
      state.awaitingDecision.delete(id);
    }
  }
}
