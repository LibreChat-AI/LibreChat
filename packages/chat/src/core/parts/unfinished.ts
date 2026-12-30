import { Constants, isFailurePart } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import { findPauseActionId, hasPendingAuthInPart } from '../pending';
import { isEmptyContentPart } from '../content';

/** Whether a person stopped this reply after something of it was written. */
function stoppedWithContent({ finish_reason, content, text }: TMessage): boolean {
  return (
    finish_reason === Constants.CANCELLED_FINISH_REASON &&
    (Boolean(text?.trim()) ||
      Boolean(content?.some((part) => part != null && !isEmptyContentPart(part))))
  );
}

/**
 * Whether a settled message should display its unfinished notice (`UnfinishedMessage`:
 * step limit, content filter, or generic incomplete-response box).
 *
 * Excludes turns that already carry their own terminal or waiting surface: user turns,
 * failed turns (`error === true` or a failure `ContentTypes.ERROR` part, such as an
 * expired approval/question or mid-stream error), and paused turns waiting on an
 * unresolved question, tool approval, or OAuth sign-in. A reply that a person stopped ends
 * with what was written; only an empty one shows the notice, in place of a bare author row.
 */
export function shouldShowUnfinishedNotice(message?: TMessage | null): boolean {
  if (message == null || message.unfinished !== true || message.isCreatedByUser === true) {
    return false;
  }
  if (message.error === true || stoppedWithContent(message)) {
    return false;
  }
  const content = message.content;
  if (Array.isArray(content)) {
    if (content.some((part) => isFailurePart(part))) {
      return false;
    }
    if (message.finish_reason === Constants.TOOL_CALL_LIMIT_FINISH_REASON) {
      return true;
    }
    if (findPauseActionId(content) != null) {
      return false;
    }
    if (content.some((part) => part != null && hasPendingAuthInPart(part))) {
      return false;
    }
  }
  return true;
}
