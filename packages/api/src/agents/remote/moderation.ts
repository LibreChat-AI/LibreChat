import { logger } from '@librechat/data-schemas';
import type { Request, RequestHandler } from 'express';
import type { ModerationEnv } from '~/middleware/moderation';
import type { AgentRunEnvelope } from '../envelope';
import type { InputItem } from '../responses/types';
import type { ChatMessage } from '../openai/types';
import type { ServerRequest } from '~/types/http';
import { convertInputToMessages, sendResponsesErrorResponse } from '../responses/service';
import { isModerationEnabled, isTextFlagged } from '~/middleware/moderation';
import { getBackgroundResponseWorkerRecord } from '../responses/worker';
import { extractMessageContent } from '~/protection/adapters/messages';
import { inspectContentWithTraversal } from '~/protection/runtime';
import { sendErrorResponse } from '../openai/service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getMessageFilterPii } from '../policy';

type Submitted = { role?: string; type?: string; content?: unknown };

/** The last user turn of a request: its texts, and the messages the run makes of it. */
interface UserTurn {
  texts: string[];
  messages: Parameters<typeof extractMessageContent>[0];
}

const PROMPT_ROLES = new Set<string | undefined>(['system', 'developer']);
/** Responses items that are no message, and end the user turn before them. */
const MODEL_ITEMS = new Set<string | undefined>([
  'function_call_output',
  'function_call',
  'reasoning',
]);

/** Each protocol decides by what its run makes of the message: Chat Completions by the role alone,
 *  Responses by the type first, where any role it does not know speaks for the user. */
const isFromChatModel = ({ role }: Submitted): boolean => role === 'assistant' || role === 'tool';
const isFromResponsesModel = ({ role, type }: Submitted): boolean =>
  MODEL_ITEMS.has(type) || role === 'assistant';

const isObject = (value: unknown): value is object => value != null && typeof value === 'object';

/** The text of one message, its parts joined, so that text split over parts is read as a whole. */
function textOf({ content }: Submitted): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const texts: string[] = [];
  for (const part of content) {
    for (const text of [part?.text, part?.refusal]) {
      if (typeof text === 'string') texts.push(text);
    }
  }
  return texts.join('\n');
}

/**
 * The messages of the last user turn among `submitted`. The turns before it were checked by the
 * requests that brought them. Takes the list as it arrived, before it is validated, so that no text
 * the run accepts is passed over.
 */
function lastUserTurn<T extends Submitted>(
  submitted: readonly T[] | undefined,
  isFromModel: (item: Submitted) => boolean,
): T[] {
  if (!Array.isArray(submitted)) return [];
  const turn: T[] = [];
  for (let index = submitted.length - 1; index >= 0; index--) {
    const item: T = submitted[index];
    if (!isObject(item) || PROMPT_ROLES.has(item.role)) continue;
    if (isFromModel(item)) {
      if (turn.length > 0) break;
      continue;
    }
    if (textOf(item).trim()) turn.push(item);
  }
  return turn.reverse();
}

function readChatTurn({ body }: Request): UserTurn {
  const messages = lastUserTurn<ChatMessage>(body?.messages, isFromChatModel);
  return { texts: messages.map(textOf), messages };
}

function readResponsesTurn({ body }: Request): UserTurn {
  const input = body?.input;
  const turn = lastUserTurn<InputItem>(
    typeof input === 'string' ? [{ type: 'message', role: 'user', content: input }] : input,
    isFromResponsesModel,
  );
  return { texts: turn.map(textOf), messages: convertInputToMessages(turn) };
}

/**
 * Checks what the user of a remote agent run says with the moderation service, as the web chat does
 * for a message. Install it once the caller may use the agent and before a run takes a slot.
 *
 * A background response is checked when it is accepted, not again by its worker. Text that a content
 * filter blocks must not reach the moderation service. It goes on to the run, which reads it in the
 * same way and refuses it before any model call.
 */
export function createRemoteModeration(
  protocol: AgentRunEnvelope['protocol'],
  env: ModerationEnv,
  helpers: { isTextFlagged: typeof isTextFlagged } = { isTextFlagged },
): RequestHandler {
  const isChat = protocol === 'chat.completions';
  const readTurn = isChat ? readChatTurn : readResponsesTurn;
  const refuse = isChat ? sendErrorResponse : sendResponsesErrorResponse;
  return async (req, res, next) => {
    if (!isModerationEnabled(env) || getBackgroundResponseWorkerRecord(req)) return next();
    const { texts, messages } = readTurn(req);
    if (texts.length === 0) return next();

    const { config } = req as ServerRequest;
    const blocked = inspectContentWithTraversal(() => extractMessageContent(messages), {
      filters: config?.filters,
      legacyPii: getMessageFilterPii(config),
      roles: ['user'],
    });
    if (blocked.finding != null || blocked.traversalError != null) return next();

    let flagged: boolean;
    try {
      flagged = await helpers.isTextFlagged({ texts, env, config });
    } catch (error) {
      // The service's answer can repeat the text or the key it was sent.
      logger.error('[Agents API] Moderation check failed', getSafeErrorMetadata(error));
      return refuse(
        res,
        503,
        'The moderation check is unavailable. Try again later.',
        'server_error',
        'moderation_unavailable',
      );
    }
    if (!flagged) return next();
    refuse(
      res,
      400,
      'This request was refused by the moderation check.',
      isChat ? 'invalid_request_error' : 'invalid_request',
      'content_policy_violation',
    );
  };
}
