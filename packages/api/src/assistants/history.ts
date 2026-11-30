import { logger } from '@librechat/data-schemas';
import {
  Constants,
  EModelEndpoint,
  checkOpenAIStorage,
  retrievalMimeTypes,
} from 'librechat-data-provider';
import type { ConversationMethods } from '@librechat/data-schemas';
import type { preflightAssistantUserMessageContent } from './protection';
import { hasActiveFilePolicy, resolveCanonicalFileReferenceUnits } from '../protection/files';
import { assertModelBoundContent } from '../middleware/modelBoundContent';
import { ATTACHMENT_ONLY_TEXT } from '../files/context';
import { getSafeErrorMetadata } from '../utils/errors';
import { getThreadData } from '../utils/message';

type Stored = NonNullable<Parameters<typeof assertModelBoundContent>[0]['storedMessages']>[number];
type Row = Pick<
  NonNullable<Stored>,
  'isUserSubmitted' | 'userSubmittedPaths' | 'userSubmittedMessageFieldPaths'
> & {
  messageId: string;
  parentMessageId?: string | null;
  isCreatedByUser?: boolean;
  text?: string;
  error?: boolean;
  unfinished?: boolean;
  files?: { file_id?: string }[];
  attachments?: { file_id?: string }[];
};
type Protection = Omit<Parameters<typeof preflightAssistantUserMessageContent>[0], 'message'>;
type Replay = {
  role: 'assistant' | 'user';
  content:
    | string
    | Array<
        { type: 'text'; text: string } | { type: 'image_file'; image_file: { file_id: string } }
      >;
  metadata: { messageId: string };
  attachments?: { file_id: string; tools: { type: 'code_interpreter' | 'file_search' }[] }[];
  file_ids?: string[];
};

export function resolveAssistantThread(
  conversationId: string | undefined,
  reset: string | undefined,
  thread: string | undefined,
  missing?: () => void,
): string | undefined {
  if (reset != null) return undefined;
  if (conversationId && !thread) {
    missing?.();
    throw new Error('Missing thread_id for existing conversation');
  }
  return thread;
}

/** Consuming a rebuilt tip once prevents two branches from appending to the same remote transcript. */
export async function prepareAssistantHistory(
  input: {
    user: string;
    conversationId: string;
    requestedConversation?: string;
    parentMessageId: string;
    thread?: string;
    epoch?: string;
    tip?: { messageId: string; thread: string };
  },
  update: ConversationMethods['updateAssistantHistoryTip'],
  missing?: () => void,
): Promise<{
  thread?: string;
  replay?: string;
  finish: (messageId: string, thread: string) => Promise<void>;
}> {
  const { user, conversationId, requestedConversation, parentMessageId, thread, epoch, tip } =
    input;
  const reuse = !!(
    epoch &&
    tip &&
    thread &&
    tip.thread === thread &&
    tip.messageId === parentMessageId &&
    (await update({
      user,
      conversationId,
      epoch,
      thread,
      messageId: parentMessageId,
      action: 'claim',
    }))
  );
  return {
    thread: reuse ? thread : resolveAssistantThread(requestedConversation, epoch, thread, missing),
    replay: reuse ? undefined : epoch,
    async finish(messageId: string, currentThread: string) {
      if (epoch)
        await update({
          user,
          conversationId,
          epoch,
          messageId,
          thread: currentThread,
          action: 'publish',
        }).catch((error) =>
          logger.warn('Could not remember rebuilt Assistants thread', getSafeErrorMetadata(error)),
        );
    },
  };
}

/** Stored ids select the owner's surviving branch. Provider history is never imported. */
export async function assistantReplay(
  input: {
    reset?: string;
    conversationId: string;
    parentMessageId: string;
    user: { id: string; tenantId?: string };
    legacy: boolean;
  },
  deps: Protection & {
    getMessages: (
      filter: { user: string; conversationId: string },
      select: string,
    ) => Promise<Row[]>;
  },
): Promise<Replay[]> {
  if (!input.reset || input.parentMessageId === Constants.NO_PARENT) return [];
  const rows = await deps.getMessages(
    { user: input.user.id, conversationId: input.conversationId },
    'messageId parentMessageId isCreatedByUser isUserSubmitted userSubmittedPaths userSubmittedMessageFieldPaths text error unfinished files attachments',
  );
  const { messageIds, fileIds } = getThreadData(rows, input.parentMessageId);
  if (!messageIds.length) throw new Error('The selected branch is unavailable');
  const byId = new Map(rows.map((row) => [row.messageId, row]));
  const root = byId.get(messageIds[messageIds.length - 1]);
  if (root?.parentMessageId && root.parentMessageId !== Constants.NO_PARENT) {
    throw new Error('The selected branch is incomplete');
  }
  const files = fileIds.length
    ? await deps.getFiles(
        {
          user: input.user.id,
          file_id: { $in: fileIds },
          tenantId: input.user.tenantId,
        },
        {},
        { file_id: 1, source: 1, type: 1 },
      )
    : [];
  const allowed = new Map(
    files
      ?.filter((file) => file.source && checkOpenAIStorage(file.source))
      .map((file) => [file.file_id, file.type] as const),
  );
  const history: Replay[] = [];
  const stored: Array<NonNullable<Stored>> = [];
  for (const id of messageIds.reverse()) {
    const row = byId.get(id);
    if (!row || row.error || row.unfinished) continue;
    const ids = [
      ...new Set(
        [...(row.files ?? []), ...(row.attachments ?? [])].flatMap((file) =>
          file.file_id && allowed.has(file.file_id) ? [file.file_id] : [],
        ),
      ),
    ];
    if (!row.text && !ids.length) continue;
    const message: Replay = {
      role: row.isCreatedByUser ? 'user' : 'assistant',
      content: row.text || ATTACHMENT_ONLY_TEXT,
      metadata: { messageId: id },
    };
    if (!input.legacy && row.isCreatedByUser) {
      const images = ids.filter((id) => allowed.get(id)?.startsWith('image/'));
      if (images.length) {
        message.content = [
          { type: 'text', text: row.text || ATTACHMENT_ONLY_TEXT },
          ...images.map((file_id) => ({ type: 'image_file' as const, image_file: { file_id } })),
        ];
      }
    }
    if (ids.length) {
      if (input.legacy) message.file_ids = ids;
      else
        message.attachments = ids.map((file_id) => ({
          file_id,
          tools: retrievalMimeTypes.some((pattern) => pattern.test(allowed.get(file_id) ?? ''))
            ? [{ type: 'code_interpreter' }, { type: 'file_search' }]
            : [{ type: 'code_interpreter' }],
        }));
    }
    stored.push({
      messageId: id,
      role: message.role,
      text: row.text,
      isCreatedByUser: row.isCreatedByUser,
      isUserSubmitted: row.isUserSubmitted,
      userSubmittedPaths: row.userSubmittedPaths,
      userSubmittedMessageFieldPaths: row.userSubmittedMessageFieldPaths,
      files: ids.map((file_id) => ({ file_id })),
    });
    history.push(message);
  }
  const inspection = hasActiveFilePolicy(deps.config?.filters)
    ? await resolveCanonicalFileReferenceUnits({
        input: stored,
        filters: deps.config?.filters,
        user: input.user,
        getFiles: deps.getFiles,
        onTraversalFailure: deps.onTraversalFailure,
      })
    : undefined;
  assertModelBoundContent({
    filters: deps.config?.filters,
    legacyPii: deps.config?.messageFilter?.pii,
    storedMessages: inspection?.sanitizedInput ?? stored,
    resolvedFiles: inspection?.hydratedFiles,
    onTraversalFailure: deps.onTraversalFailure,
  });
  return history;
}

export function assistantHistoryFiles(
  conversation?: { file_ids?: string[]; assistantHistoryRevision?: string } | null,
): string[] {
  return conversation?.assistantHistoryRevision ? [] : (conversation?.file_ids ?? []);
}

export async function assistantThreadMessages(
  endpoint: string,
  version: 1 | 2,
  input: Omit<Parameters<typeof assistantReplay>[0], 'legacy'>,
  deps: Parameters<typeof assistantReplay>[1],
): Promise<Replay[]> {
  const legacy = version === 1 && endpoint !== EModelEndpoint.azureAssistants;
  return assistantReplay({ ...input, legacy }, deps);
}

type ThreadInput<Client, Message> = {
  openai: Client;
  thread_id?: string;
  body: { messages: Message[]; metadata: { user: string; conversationId: string } };
};

/** Provider-compatible append order for rebuilt branches of any length. */
export async function initializeAssistantHistory<
  Client,
  Message,
  Thread extends { thread_id: string },
>(
  init: (params: ThreadInput<Client, Message>) => Promise<Thread>,
  input: ThreadInput<Client, Message>,
  lifecycle: {
    replay?: string;
    closed: () => boolean;
    discard: (thread: string) => Promise<unknown>;
  },
): Promise<Thread> {
  const [first, ...rest] = input.body.messages;
  if (input.thread_id || (!rest.length && !lifecycle.replay)) return init(input);
  const ensureConnected = () => {
    if (lifecycle.closed()) throw new Error('Request closed');
  };
  ensureConnected();
  const thread = await init({ ...input, body: { ...input.body, messages: [first] } });
  try {
    for (const message of rest) {
      ensureConnected();
      await init({
        ...input,
        thread_id: thread.thread_id,
        body: { ...input.body, messages: [message] },
      });
    }
    ensureConnected();
    return thread;
  } catch (error) {
    await lifecycle
      .discard(thread.thread_id)
      .catch((failure) =>
        logger.warn('Could not remove incomplete Assistants thread', getSafeErrorMetadata(failure)),
      );
    throw error;
  }
}

/** Check the balance before creating a replacement thread. Existing threads keep parallel startup. */
export async function startAssistantHistory(
  replay: string | undefined,
  initialize: () => Promise<unknown>,
  reserve: () => Promise<unknown>,
): Promise<void> {
  if (replay) {
    await reserve();
    await initialize();
  } else {
    await Promise.all([initialize(), reserve()]);
  }
}
