import { Constants, EModelEndpoint } from 'librechat-data-provider';
import type { TMessage, TPayload } from 'librechat-data-provider';
import type { SubmittedTurn } from '../../core/turns/prepare';
import type { ReplyAuthor } from '../../core/apply';
import { getPreliminaryRegenerateResponseMessageId } from '../../core/regenerate';
import { buildTurn, shownTurnMessages } from '../../core/turns/build';
import { findRerunParent } from '../../core/parts/rerunParent';

/** The fields of a turn the server reads from its prompt beside the text. */
export type Carried = Pick<
  TMessage,
  'files' | 'manualSkills' | 'quotes' | 'reasoningOverride' | 'imageEdit'
>;

/** What a turn takes over from the prompt it replays or replaces: its files, skills, quoted
 *  excerpts and reasoning choice, so the new turn is sent the same context as the first. */
export function carry(prompt: Carried): Carried {
  return {
    files: prompt.files,
    manualSkills: prompt.manualSkills,
    quotes: prompt.quotes,
    reasoningOverride: prompt.reasoningOverride,
    imageEdit: prompt.imageEdit,
  };
}

/** A turn that answers a stored prompt again: what it replays, and what its request says of it. */
export type Replay = { prompt: TMessage; reply?: TMessage; fields: Partial<TPayload> };

/**
 * The fields of a regeneration, as LibreChat's chat view sends one: the prompt the reply answers
 * is replayed under its own id, and the reply being regenerated is named so the server stores the
 * new one beside it. `undefined` when no prompt is behind the message.
 */
export function regeneration(
  messages: TMessage[],
  messageId: string | undefined,
): Replay | undefined {
  const target = messages.find((message) => message.messageId === messageId);
  if (!target) {
    return undefined;
  }
  const prompt =
    target.isCreatedByUser === true ? target : findRerunParent(messages, target.parentMessageId);
  if (!prompt) {
    return undefined;
  }
  const reply = target.isCreatedByUser === true ? undefined : target;
  return {
    prompt,
    reply,
    fields: {
      ...carry(prompt),
      text: prompt.text,
      parentMessageId: prompt.parentMessageId ?? Constants.NO_PARENT,
      isRegenerate: true,
      overrideParentMessageId: prompt.messageId,
      responseMessageId: getPreliminaryRegenerateResponseMessageId(reply?.messageId),
    },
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
): Replay | undefined {
  const rerun = regeneration(messages, messageId);
  return rerun && { ...rerun, fields: { ...rerun.fields, isEdited: true, isContinued: true } };
}

/**
 * A turn that branches off, with the list to show for it from the click on, both as LibreChat's
 * chat view builds them. `reply` is written again, or the prompt's latest reply when it names none;
 * without a `promptId`, `text` is a new message under `parentMessageId`.
 *
 * Only what the turn shows is taken from here. The panel writes its own request.
 */
export function branchTurn({
  text,
  reply,
  author,
  source,
  promptId,
  messages,
  continued = false,
  conversationId,
  parentMessageId,
}: {
  text: string;
  author: ReplyAuthor;
  source: Carried;
  messages: TMessage[];
  conversationId: string;
  parentMessageId: string;
  promptId?: string;
  reply?: TMessage;
  continued?: boolean;
}): SubmittedTurn {
  const endpoint = EModelEndpoint.agents;
  const built = buildTurn({
    text,
    params: { text, parentMessageId, messageId: promptId },
    options: {
      isContinued: continued,
      isEdited: continued,
      isRegenerate: promptId != null,
      overrideFiles: source.files,
      overrideImageEdit: source.imageEdit,
      targetResponseMessageId: reply?.messageId,
    },
    conversationId,
    conversation: { conversationId, endpoint, title: null, createdAt: '', updatedAt: '' },
    latestMessage: reply ?? null,
    cachedMessages: messages,
    canClearFiles: true,
    routeProjectId: null,
    isTemporary: false,
    ephemeralAgent: null,
    getSender: () => author.sender ?? '',
    userKey: undefined,
    manualSkills: source.manualSkills ?? [],
    quotes: source.quotes ?? [],
    reasoningOverride: source.reasoningOverride,
    code: { approvalMode: undefined, environmentMode: undefined, workspaces: undefined },
  });
  const initialResponse: TMessage = { ...built.initialResponse, ...author };
  return {
    submission: { ...built.submission, initialResponse },
    messages: shownTurnMessages({ ...built, initialResponse }),
  };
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
