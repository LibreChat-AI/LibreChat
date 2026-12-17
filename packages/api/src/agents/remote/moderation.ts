import { logger } from '@librechat/data-schemas';
import type { Request, RequestHandler } from 'express';
import type { ModerationEnv } from '~/middleware/moderation';
import type { AgentRunEnvelope } from '../envelope';
import type { ServerRequest } from '~/types/http';
import { isModerationEnabled, isTextFlagged } from '~/middleware/moderation';
import { getBackgroundResponseWorkerRecord } from '../responses/worker';
import { extractMessageContent } from '~/protection/adapters/messages';
import { inspectContentWithTraversal } from '~/protection/runtime';
import { sendResponsesErrorResponse } from '../responses/service';
import { sendErrorResponse } from '../openai/service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getMessageFilterPii } from '../policy';

type Submitted = { role?: string; type?: string; content?: unknown };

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

const MEDIA_PARTS = new Set(['image_url', 'input_image', 'file', 'input_file', 'input_audio']);

const isObject = (value: unknown): value is object => value != null && typeof value === 'object';

function textsOf({ content }: Submitted): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const part of content) {
    for (const text of [part?.text, part?.refusal]) {
      if (typeof text === 'string') texts.push(text);
    }
  }
  return texts;
}

/** The text of one message, its parts joined, so that text split over parts is read as a whole. */
const textOf = (item: Submitted): string => textsOf(item).join('\n');

/** Whether a message brings something to read, be it only an image or a file. */
function saysSomething(item: Submitted): boolean {
  if (textOf(item).trim()) return true;
  const { content } = item;
  return Array.isArray(content) && content.some((part) => MEDIA_PARTS.has(part?.type));
}

/**
 * The messages of the last user turn among `submitted`. The turns before it were checked by the
 * requests that brought them. Takes the list as it arrived, before it is validated, so that no text
 * the run accepts is passed over.
 */
function lastUserTurn(submitted: unknown, isFromModel: (item: Submitted) => boolean): Submitted[] {
  if (!Array.isArray(submitted)) return [];
  const turn: Submitted[] = [];
  for (let index = submitted.length - 1; index >= 0; index--) {
    const item: Submitted = submitted[index];
    if (!isObject(item) || PROMPT_ROLES.has(item.role)) continue;
    if (isFromModel(item)) {
      if (turn.length > 0) break;
      continue;
    }
    if (saysSomething(item)) turn.push(item);
  }
  return turn.reverse();
}

function readTurn({ body }: Request, isChat: boolean): Submitted[] {
  if (isChat) return lastUserTurn(body?.messages, isFromChatModel);
  const input = body?.input;
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  return lastUserTurn(input, isFromResponsesModel);
}

/** Whether the content filter keeps the text of `item` from leaving. Asked of exactly what would be
 *  sent, since a run does not read every field this does. A rule can be for plain text or for
 *  content parts alone, so the text is shown to it as both. */
function isBlocked(item: Submitted, config: ServerRequest['config']): boolean {
  const parts = textsOf(item).map((text) => ({ type: 'text', text }));
  const { finding, traversalError } = inspectContentWithTraversal(
    () =>
      extractMessageContent([
        { role: 'user', content: textOf(item) },
        { role: 'user', content: parts },
      ]),
    { filters: config?.filters, legacyPii: getMessageFilterPii(config), roles: ['user'] },
  );
  return finding != null || traversalError != null;
}

/**
 * Checks what the user of a remote agent run says with the moderation service, as the web chat does
 * for a message. Install it once the caller may use the agent and before a run takes a slot.
 *
 * A background response is checked when it is accepted, not again by its worker. Text that a content
 * filter blocks must not reach the moderation service. It is left to the run, which refuses it before
 * any model call.
 */
export function createRemoteModeration(
  protocol: AgentRunEnvelope['protocol'],
  env: ModerationEnv,
  helpers: { isTextFlagged: typeof isTextFlagged } = { isTextFlagged },
): RequestHandler {
  const isChat = protocol === 'chat.completions';
  const refuse = isChat ? sendErrorResponse : sendResponsesErrorResponse;
  return async (req, res, next) => {
    if (!isModerationEnabled(env) || getBackgroundResponseWorkerRecord(req)) return next();
    const { config } = req as ServerRequest;
    const texts = readTurn(req, isChat)
      .filter((item) => textOf(item).trim() && !isBlocked(item, config))
      .map(textOf);
    if (texts.length === 0) return next();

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
