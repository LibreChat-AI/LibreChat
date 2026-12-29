import { ContentTypes } from 'librechat-data-provider';
import type { TMessage, TSubmission, TConversation } from 'librechat-data-provider';
import type { QueuedMessageContext } from '../steer/types';
import type { PluginRefusal } from '../errors/plugin';
import type { RegenerateTarget } from './types';
import { getPreliminaryRegenerateResponseMessageId } from '../regenerate';

/** A message that did not go out, on its way back to where it was written. */
export interface ReturnedDraft extends QueuedMessageContext {
  interrupted?: boolean;
  messageId?: string;
  text: string;
  files?: TMessage['files'];
}

/** Puts returned words ahead of anything typed meanwhile without overwriting or duplicating. */
export function mergeReturnedDraftText(returned: string, typed: string): string {
  if (typed.trim() === '' || typed === returned) return returned;
  return returned.trim() === '' ? typed : `${returned}\n\n${typed}`;
}

/** How a turn that a plugin kept back can be asked for again. */
export type HeldRetry =
  /** Written in the box, which has its text again. */
  | { kind: 'send' }
  /** Written in the editor of an earlier message, which opens again. */
  | { kind: 'edit'; messageId: string; draft: ReturnedDraft; partIndex?: number }
  /** A request for an area of a picture, which the box could not send again as it was. */
  | {
      kind: 'area';
      draft: ReturnedDraft;
      imageEdit: NonNullable<TMessage['imageEdit']>;
      parentMessageId?: string;
    }
  /** An answer to write again. The earlier one stays. */
  | { kind: 'regenerate'; target: RegenerateTarget; addedConvo?: TConversation };

/** Why a turn was held back before the answer started: a plugin refusal or a start error. */
export type HeldReason =
  | { refusal: PluginRefusal; error?: undefined; plain?: undefined }
  | { refusal?: undefined; error: string; plain?: boolean };

export type HeldSend = HeldReason & { retry: HeldRetry; failedTurn?: TMessage };

export interface RefusedTurn {
  /** The chat as it was before the turn was asked for. */
  messages: TMessage[];
  /** Absent for a turn the queue sent: its row takes the message back. */
  retry?: HeldRetry;
  /** What goes back into the box. */
  draft?: ReturnedDraft;
}

/** Undoes a turn that a plugin kept back before it began: nothing of it stays in the chat. */
export function undoRefusedTurn({
  editOf,
  compact,
  messages,
  addedConvo,
  userMessage,
  isRegenerate,
  manualSkills,
  editedContent,
  initialResponse,
  regenerateMessages,
  queuedMessageOrigin,
}: TSubmission): RefusedTurn {
  if (compact === true) {
    return { messages: regenerateMessages ?? messages };
  }
  if (isRegenerate === true) {
    const before = regenerateMessages ?? messages;
    // An assistant edit reruns the parent, but the unsent change belongs to
    // one part of the original answer, whose id the submission keeps.
    if (editedContent != null && initialResponse != null) {
      const text =
        editedContent.type === ContentTypes.THINK ? editedContent.think : editedContent.text;
      return {
        messages: before,
        retry: {
          kind: 'edit',
          messageId: initialResponse.messageId,
          partIndex: editedContent.index,
          draft: { text },
        },
      };
    }
    const answer = before.find(
      ({ messageId }) =>
        messageId === initialResponse?.messageId ||
        getPreliminaryRegenerateResponseMessageId(messageId) === initialResponse?.messageId,
    );
    const { messageId } = userMessage;
    const target: RegenerateTarget =
      answer != null
        ? { messageId: answer.messageId, parentMessageId: answer.parentMessageId }
        : { messageId: initialResponse?.parentMessageId ?? messageId, isCreatedByUser: true };
    return { messages: before, retry: { kind: 'regenerate', target, addedConvo } };
  }
  if (queuedMessageOrigin != null) {
    return { messages };
  }
  const { text, files, quotes, imageEdit, reasoningOverride } = userMessage;
  const draft: ReturnedDraft = { text, files, quotes, manualSkills, reasoningOverride };
  if (editOf != null) {
    return { messages, retry: { kind: 'edit', messageId: editOf, draft } };
  }
  if (imageEdit != null) {
    const parentMessageId = userMessage.parentMessageId ?? undefined;
    return { messages, retry: { kind: 'area', draft, imageEdit, parentMessageId } };
  }
  return { messages, draft, retry: { kind: 'send' } };
}
