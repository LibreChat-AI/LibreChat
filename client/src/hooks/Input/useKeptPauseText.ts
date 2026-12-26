import { useEffect, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { findPauseActionId } from '@librechat/chat';
import { APPROVAL_EXPIRED_ERROR, Constants, ContentTypes } from 'librechat-data-provider';
import {
  useAskAnswerHost,
  takePauseCardText,
  askAnswerTextAtom,
  expandedAskActionsAtom,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { getAskAnswerDraftId, getPauseDraftId, forceResize, getDraft, setDraft } from '~/utils';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { useOptionalChatFormContext } from '~/Providers';
import { useCachedMessages } from '~/data-provider';

/** A pause by the request it made and the reply it was made on. */
type Pause = { actionId: string; reply: string };

/**
 * The chat's last reply, when it ends by saying that what it waited on expired. Only the last part
 * counts: an edited rerun carries the notice of an older pause along, ahead of its own parts.
 */
const expiredReply = (messages: TMessage[] | null | undefined): string | null => {
  const reply = messages?.[messages.length - 1];
  const last = reply?.content?.[reply.content.length - 1];
  const expired =
    last?.type === ContentTypes.ERROR && last[ContentTypes.ERROR] === APPROVAL_EXPIRED_ERROR;
  return expired ? (reply?.messageId ?? null) : null;
};

/**
 * The pause drawn on the chat's last reply. A side chat keeps no pending record beside its list,
 * so the list is what says it is waiting.
 */
const drawnPause = (messages: TMessage[] | null | undefined): Pause | null => {
  const reply = messages?.[messages.length - 1];
  const actionId = reply ? findPauseActionId(reply.content) : null;
  return reply && actionId ? { actionId, reply: reply.messageId } : null;
};

/** The pause last recorded for a chat, by any of its tabs. */
const readPause = (id: string): Pause | null => {
  const [actionId, reply = ''] = getDraft(id)?.split('\n') ?? [];
  return actionId ? { actionId, reply } : null;
};

/** Whether the composer already holds this block, as opposed to words that happen to occur in it. */
const holds = (draft: string, block: string): boolean =>
  draft === block || draft.endsWith(`\n\n${block}`);

/**
 * Puts text typed for a question or approval into the composer when the request expires before it
 * was sent: the card closes, so the message box is where the text stays readable. It works from
 * the saved answer draft too, so a tab that was closed finds it on the next visit.
 *
 * Call it after `useAutoSave`, which restores the conversation's own draft as the answer phase
 * ends; the kept text is added to that draft rather than replaced by it.
 */
export default function useKeptPauseText(
  conversationId?: string | null,
  textAreaRef?: RefObject<HTMLTextAreaElement>,
  index = 0,
): void {
  const enabled = conversationId != null && conversationId !== Constants.NEW_CONVO;
  const scope = enabled ? conversationId : '';
  const pending = useAtomValue(pendingApprovalActionFamily(scope));
  const { data: expired } = useCachedMessages(scope, expiredReply);
  const { data: drawn } = useCachedMessages(scope, drawnPause);
  const formContext = useOptionalChatFormContext();
  const saveDrafts = useAskAnswerHost();
  const { isTemporary } = useChatSettings();
  /** As in autosave: the setting describes main chat alone, not a side chat. */
  const temporary = index === 0 && isTemporary;
  const store = useStore();
  /** The saved record is shared by every tab on this chat; each tab keeps its own as well, so
   *  the first one to take the text does not leave the others holding theirs. */
  const seen = useRef<(Pause & { scope: string }) | null>(null);

  useEffect(() => {
    if (!scope) {
      return;
    }
    const pauseId = getPauseDraftId(scope);
    if (expired == null) {
      const waiting = pending
        ? { actionId: pending.actionId, reply: pending.responseMessageId ?? '' }
        : drawn;
      if (waiting) {
        seen.current = { scope, ...waiting };
        setDraft({ id: pauseId, value: `${waiting.actionId}\n${waiting.reply}` });
      }
      return;
    }
    /** The notice can be drawn a render before the pause is cleared. Acting then would write into
     *  a composer autosave is still about to take back from the question. */
    if (pending != null) {
      return;
    }
    /** A tab can still show an older expiry while another has paused on a later reply, so only a
     *  pause of the reply that expired is taken. The saved record is the newest pause; this tab's
     *  own is for when another tab took it. */
    const made = (pause: Pause | null) =>
      pause != null && (!pause.reply || pause.reply === expired);
    const recorded = readPause(pauseId);
    const own = seen.current?.scope === scope ? seen.current : null;
    const pause = [recorded, own].find(made);
    if (!pause) {
      return;
    }
    const { actionId } = pause;
    seen.current = null;
    if (made(recorded)) {
      setDraft({ id: pauseId, value: '' });
    }

    const answerId = getAskAnswerDraftId(actionId);
    const answers = store.get(askAnswerTextAtom);
    const moved = store.get(expandedAskActionsAtom).includes(actionId);
    const saved = saveDrafts ? getDraft(answerId) : '';
    /** The card's text is this tab's own, while the saved draft is shared by every tab on the
     *  chat. A question moved to the composer is typed into the draft alone, and autosave writes
     *  the composer there once more as the card closes, so there the draft holds even when empty. */
    /** With drafts off, a question moved to the composer left its answer there already. */
    const answer = (moved ? saved : (answers[actionId] ?? saved)) ?? '';
    setDraft({ id: answerId, value: '' });
    if (answers[actionId] != null) {
      const { [actionId]: _taken, ...others } = answers;
      store.set(askAnswerTextAtom, others);
    }

    const kept = [answer, takePauseCardText(store, actionId)]
      .filter((text) => text.trim().length > 0)
      .join('\n\n');
    const current = formContext?.getValues('text') ?? '';
    if (!kept || holds(current, kept)) {
      return;
    }
    const text = [current, kept].filter(Boolean).join('\n\n');
    formContext?.setValue('text', text);
    /* Written to the chat's own draft rather than left to autosave: the run is still ending here,
     * so autosave listens under its temporary key and a reload would find nothing. */
    if (saveDrafts && !temporary) {
      setDraft({ id: scope, value: text });
    }
    if (textAreaRef?.current) {
      forceResize(textAreaRef.current);
    }
  }, [scope, expired, drawn, pending, saveDrafts, temporary, formContext, store, textAreaRef]);
}
