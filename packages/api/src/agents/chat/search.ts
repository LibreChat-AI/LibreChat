import { logger } from '@librechat/data-schemas';
import { isAgentsEndpoint } from 'librechat-data-provider';
import type { createRagContextHandlers } from '~/files/rag/context';
import type { TurnCaller } from '../scope';
import { getSafeErrorMetadata } from '~/utils/errors';

type RagHandlers = NonNullable<ReturnType<typeof createRagContextHandlers>>;
type SearchFile = Parameters<RagHandlers['processFile']>[0];

/** What the text found in a turn's files is read from again, once the turn goes on after a pause. */
export interface ResumeSearch {
  /** The turn's options, resolved again for this run. */
  turn: { endpoint?: string | null; resendFiles?: boolean; excludedFiles?: readonly string[] };
  /** The files the turn sends, read again for the person: one they lost access to is not here. */
  files: readonly SearchFile[];
  /** Those of earlier messages, sent again unless the turn leaves them out. */
  earlier: readonly SearchFile[];
  messages: readonly { messageId?: string; text?: string | null }[];
  /** The user message the paused turn answers. */
  messageId?: string | null;
  createHandlers: (req: TurnCaller, query: string) => RagHandlers | undefined;
}

/**
 * The text found in the turn's files, which chats without a saved agent get in their prompt (a
 * saved agent has its file search tool). A pause does not store it, so it is searched again with
 * the same message. A failed search leaves it out, so an approved run still goes on.
 */
export async function readResumeSearch(
  req: TurnCaller,
  { turn, files, earlier, messages, messageId, createHandlers }: ResumeSearch,
  conversationId?: string,
): Promise<string | undefined> {
  if (isAgentsEndpoint(turn.endpoint)) return undefined;
  const excluded = new Set(turn.excludedFiles);
  const resent =
    turn.resendFiles === false ? [] : earlier.filter((file) => !excluded.has(file.file_id));
  const embedded = [...resent, ...files].filter((file) => file.embedded === true);
  if (embedded.length === 0) return undefined;
  try {
    const query = messages.find((message) => message.messageId === messageId)?.text ?? '';
    const handlers = createHandlers(req, query);
    if (handlers == null) return undefined;
    embedded.forEach((file) => void handlers.processFile(file));
    return (await handlers.createContext()) || undefined;
  } catch (error) {
    logger.error('[resume] The run goes on without the text of its files: the search failed', {
      conversationId,
      files: new Set(embedded.map((file) => file.file_id)).size,
      ...getSafeErrorMetadata(error),
    });
    return undefined;
  }
}
