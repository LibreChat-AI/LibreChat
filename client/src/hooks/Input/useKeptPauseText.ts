import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { useAtomValue, useStore } from 'jotai';
import { findPauseActionId } from '@librechat/chat';
import { APPROVAL_EXPIRED_ERROR, Constants, ContentTypes } from 'librechat-data-provider';
import {
  useAskAnswerHost,
  takePauseCardText,
  bindPauseCardText,
  askAnswerTextAtom,
  expandedAskActionsAtom,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { RefObject } from 'react';
import {
  getDraft,
  setDraft,
  keepDraft,
  forceResize,
  getPauseDraftId,
  getCardDraftId,
  getAskAnswerDraftId,
} from '~/utils';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { canWriteAccountStorage } from '~/utils/storageOwner';
import { useOptionalChatFormContext } from '~/Providers';
import { useCachedMessages } from '~/data-provider';

const cards = z.object({
  questions: z.record(z.string(), z.string()),
  notes: z.record(z.string(), z.string()),
});

function readCards(saved: string | null) {
  if (!canWriteAccountStorage()) return;
  try {
    return saved ? cards.parse(JSON.parse(saved)) : undefined;
  } catch {
    return undefined;
  }
}

type Cards = z.infer<typeof cards>;

function cardText(values?: Cards): string {
  if (!values) return '';
  return [...Object.values(values.questions), ...Object.values(values.notes)]
    .filter((value) => value.trim())
    .join('\n\n');
}

/** A pause by the request it made and the reply it was made on. */
type Pause = { actionId: string; reply: string };

/**
 * The replies that end by saying that what they waited on expired. Only the last part counts: an
 * edited rerun carries the notice of an older pause along, ahead of its own parts. Any of them,
 * since a rerun of an older reply stays in its place in the list.
 */
const expiredReplies = (messages: TMessage[] | null | undefined): string[] =>
  (messages ?? [])
    .filter((message) => {
      const last = message.content?.[message.content.length - 1];
      return (
        last?.type === ContentTypes.ERROR && last[ContentTypes.ERROR] === APPROVAL_EXPIRED_ERROR
      );
    })
    .map((message) => message.messageId);

/**
 * The newest pause drawn in the chat. A side chat keeps no pending record beside its list, so
 * the list is what says it is waiting.
 */
const drawnPause = (messages: TMessage[] | null | undefined): Pause | null => {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const reply = messages?.[i];
    const actionId = findPauseActionId(reply?.content);
    if (reply && actionId) {
      return { actionId, reply: reply.messageId };
    }
  }
  return null;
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
  const { data: expired } = useCachedMessages(scope, expiredReplies);
  const { data: drawn } = useCachedMessages(scope, drawnPause);
  const formContext = useOptionalChatFormContext();
  const saveDrafts = useAskAnswerHost();
  const { isTemporary } = useChatSettings();
  /** As in autosave: the setting describes main chat alone, not a side chat. */
  const temporary = index === 0 && isTemporary;
  const store = useStore();
  /** The saved record is shared by every tab on this chat; each tab keeps its own as well, so
   *  the first one to take the text does not leave the others holding theirs. */
  const lastCard = useRef<{
    id: string;
    value?: Cards;
    displaced: Map<string, string>;
  } | null>(null);
  const seen = useRef<(Pause & { scope: string }) | null>(null);

  useEffect(() => {
    if (!scope) {
      return;
    }
    const pauseId = getPauseDraftId(scope);
    /** Only main chat keeps a pending record; one it left behind says nothing about a side pane. */
    const held = index === 0 ? pending : null;
    const waiting = held
      ? { actionId: held.actionId, reply: held.responseMessageId ?? drawn?.reply ?? '' }
      : drawn;
    if (waiting && !expired?.includes(waiting.reply)) {
      seen.current = { scope, ...waiting };
      setDraft({ id: pauseId, value: `${waiting.actionId}\n${waiting.reply}` });
      if (saveDrafts && !temporary) {
        const id = getCardDraftId(scope, waiting.actionId);
        if (lastCard.current?.id !== id)
          lastCard.current = { id, value: readCards(getDraft(id)), displaced: new Map() };
        const previous = lastCard.current;
        return bindPauseCardText(store, waiting.actionId, previous.value, (text) => {
          // Merge only fields edited here. Erasing a conflicting edit gives the
          // other tab its words back, even after several more keystrokes.
          const before = previous.value;
          const saved = readCards(getDraft(id)) ?? { questions: {}, notes: {} };
          for (const group of ['questions', 'notes'] as const) {
            for (const [key, value] of Object.entries(text[group])) {
              const old = before?.[group][key] ?? '';
              if (value === old) continue;
              const field = group + ':' + key;
              const current = saved[group][key] ?? '';
              if (current !== old) previous.displaced.set(field, current);
              saved[group][key] = value || previous.displaced.get(field) || '';
              if (!value) previous.displaced.delete(field);
            }
          }
          previous.value = text;
          const filled = [...Object.values(saved.questions), ...Object.values(saved.notes)].some(
            Boolean,
          );
          if (filled) keepDraft({ id, value: JSON.stringify(saved) });
          else setDraft({ id, value: '' });
        });
      }
      return;
    }
    /** The notice can be drawn a render before the pause is cleared. Acting then would write into
     *  a composer autosave is still about to take back from the question. */
    if (held != null) {
      return;
    }
    /** A tab can still show an older expiry while another has paused on a later reply, so only a
     *  pause of the reply that expired is taken. The saved record is the newest pause; this tab's
     *  own is for when another tab took it. */
    const made = (pause: Pause | null) => pause != null && expired?.includes(pause.reply) === true;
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

    const cardId = getCardDraftId(scope, actionId);
    const stored = saveDrafts && !temporary ? getDraft(cardId) : null;
    const previous =
      saveDrafts && !temporary && lastCard.current?.id === cardId
        ? lastCard.current.value
        : undefined;
    lastCard.current = null;
    const typed = takePauseCardText(store, actionId);
    const newer = cardText(readCards(stored));
    // A stale tab takes the newer saved words. If another tab already consumed the
    // pause on expiry, this tab still has its own copy to hand to its composer.
    let recovered = typed || newer;
    if (typed && newer && typed !== newer) {
      recovered = typed === cardText(previous) ? newer : [typed, newer].join('\n\n');
    }
    if (stored && getDraft(cardId) === stored) setDraft({ id: cardId, value: '' });
    const kept = [answer, recovered].filter((text) => text.trim().length > 0).join('\n\n');
    const current = formContext?.getValues('text') ?? '';
    if (!kept || holds(current, kept)) {
      return;
    }
    const text = [current, kept].filter(Boolean).join('\n\n');
    formContext?.setValue('text', text);
    /* Written to the chat's own draft rather than left to autosave: the run is still ending here,
     * so autosave listens under its temporary key and a reload would find nothing. */
    if (saveDrafts && !temporary) {
      keepDraft({ id: scope, value: text });
    }
    if (textAreaRef?.current) {
      /** A value set from code raises no event. This has autosave store it under the key it
       *  holds, which is not the chat's own while another tab has attachments there. */
      textAreaRef.current.dispatchEvent(new Event('input', { bubbles: true }));
      forceResize(textAreaRef.current);
    }
  }, [
    scope,
    index,
    expired,
    drawn,
    pending,
    saveDrafts,
    temporary,
    formContext,
    store,
    textAreaRef,
  ]);
}
