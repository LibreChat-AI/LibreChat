import { Constants, EModelEndpoint } from 'librechat-data-provider';
import type { TMessage, TPayload } from 'librechat-data-provider';
import { getPreliminaryRegenerateResponseMessageId } from '../../core/regenerate';
import { findRerunParent } from '../../core/parts/rerunParent';

/** The fields of a turn the server reads from its prompt beside the text. */
export type Carried = Pick<TMessage, 'files' | 'manualSkills' | 'quotes' | 'reasoningOverride'>;

/** What a turn takes over from the prompt it replays or replaces: its files, skills, quoted
 *  excerpts and reasoning choice, so the new turn is sent the same context as the first. */
export function carry(prompt: Carried): Carried {
  return {
    files: prompt.files,
    manualSkills: prompt.manualSkills,
    quotes: prompt.quotes,
    reasoningOverride: prompt.reasoningOverride,
  };
}

/**
 * The fields of a regeneration, as LibreChat's chat view sends one: the prompt the reply answers
 * is replayed under its own id, and the reply being regenerated is named so the server stores the
 * new one beside it. `undefined` when no prompt is behind the message.
 */
export function regeneration(
  messages: TMessage[],
  messageId: string | undefined,
): Partial<TPayload> | undefined {
  const target = messages.find((message) => message.messageId === messageId);
  if (!target) {
    return undefined;
  }
  const prompt =
    target.isCreatedByUser === true ? target : findRerunParent(messages, target.parentMessageId);
  if (!prompt) {
    return undefined;
  }
  const reply = target.isCreatedByUser === true ? undefined : target.messageId;
  return {
    ...carry(prompt),
    text: prompt.text,
    parentMessageId: prompt.parentMessageId ?? Constants.NO_PARENT,
    isRegenerate: true,
    overrideParentMessageId: prompt.messageId,
    responseMessageId: getPreliminaryRegenerateResponseMessageId(reply),
  };
}

/**
 * The fields of a continued reply, as LibreChat's chat view sends one: its regeneration, marked as
 * continuing the reply it names. The server answers the replayed prompt again and stores the
 * answer beside the reply that was cut off. `undefined` when no prompt is behind the message.
 */
export function continuation(
  messages: TMessage[],
  messageId: string | undefined,
): Partial<TPayload> | undefined {
  const rerun = regeneration(messages, messageId);
  return rerun && { ...rerun, isEdited: true, isContinued: true };
}

/** The agent that wrote a reply; nothing for a prompt, or a reply that names another endpoint. */
export const agentOf = (message: TMessage | undefined): string | undefined =>
  message != null &&
  message.isCreatedByUser !== true &&
  message.endpoint === EModelEndpoint.agents &&
  message.model
    ? message.model
    : undefined;

/**
 * The agent a turn goes to when the reader picked none: the one that wrote the reply `messageId`
 * names, else the one that wrote the conversation's latest reply.
 */
export function replyAgent(messages: TMessage[], messageId?: string): string | undefined {
  const named = agentOf(messages.find((message) => message.messageId === messageId));
  if (named) {
    return named;
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const agent = agentOf(messages[index]);
    if (agent) {
      return agent;
    }
  }
  return undefined;
}

/** The name the latest reply by `author` was stored under, for its next one until that is stored
 *  too. */
export function replySender(
  messages: TMessage[],
  author: { endpoint: string; model: string },
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (
      message.isCreatedByUser !== true &&
      message.endpoint === author.endpoint &&
      message.model === author.model &&
      message.sender
    ) {
      return message.sender;
    }
  }
  return undefined;
}
