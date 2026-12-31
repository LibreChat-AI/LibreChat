import { ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import type { LiveAskPauses } from '../../../react/parts/ask';
import type { ToolMeta } from '../../../core/parts/outcome';
import { getSubmittedAskAnswer } from '../../../core/parts/questions';
import { ASK_USER_QUESTION } from '../../../core/ask';
/**
 * Locally-submitted answers survive mid-stream SSE message-copy overwrites until
 * finalize stamps `output`, so both homogeneous and mixed groups treat an
 * answered `ask_user_question` call as settled right away.
 */
export function isToolCompleted(meta: ToolMeta, part: StoredContentPart): boolean {
  return (
    meta.hasOutput === true ||
    (meta.name === ASK_USER_QUESTION && getSubmittedAskAnswer(part) !== undefined)
  );
}

/** True while an unanswered `ask_user_question` call owns a live interactive pause. */
export function isLivePausedAsk(
  meta: ToolMeta,
  part: StoredContentPart,
  pauses: LiveAskPauses | null,
): boolean {
  if (pauses == null || meta.name !== ASK_USER_QUESTION) {
    return false;
  }
  if (meta.failed || meta.cancelled) {
    return false;
  }
  const id = part.type === ContentTypes.TOOL_CALL ? part.tool_call?.id : undefined;
  return pauses.hasUnattributed || (id != null && pauses.ids.includes(id));
}
