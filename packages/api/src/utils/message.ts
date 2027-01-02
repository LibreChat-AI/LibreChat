import { Constants, MAX_FILE_TEXT_PREVIEW_LENGTH } from 'librechat-data-provider';
import type { PluginNote, TFile, TMessage } from 'librechat-data-provider';
import type { SentFiles } from '../files/encode/sent';
import { sentPdfNotices } from '../files/encode/sent';
import { withoutTraceRefs } from '../langfuse/trace';

/** Shared wire bounds, not deployment settings. */
export const MAX_MESSAGE_ID_LENGTH: number = Constants.MAX_MESSAGE_ID_LENGTH;
export const MAX_RESPONSE_MESSAGE_ID_LENGTH: number = Constants.MAX_RESPONSE_MESSAGE_ID_LENGTH;

export function isValidMessageId(
  messageId: unknown,
  maxLength: number = MAX_MESSAGE_ID_LENGTH,
): messageId is string {
  return (
    typeof messageId === 'string' &&
    messageId.length > 0 &&
    messageId.length <= maxLength &&
    !/[^A-Za-z0-9_:.-]/.test(messageId)
  );
}

export function getPreliminaryResponseMessageId({
  compact,
  messageId,
  responseMessageId,
  liveResponseMessageId,
}: {
  messageId?: unknown;
  responseMessageId?: unknown;
  compact?: boolean;
  liveResponseMessageId?: unknown;
}): string | null {
  if (responseMessageId != null) {
    return isValidMessageId(responseMessageId, MAX_RESPONSE_MESSAGE_ID_LENGTH)
      ? responseMessageId
      : null;
  }
  /** Compaction uses a persisted response, not a fresh user identity. */
  const maxLength = compact === true ? MAX_RESPONSE_MESSAGE_ID_LENGTH : MAX_MESSAGE_ID_LENGTH;
  if (!isValidMessageId(messageId, maxLength)) {
    return null;
  }

  let end = messageId.length;
  while (end > 0 && messageId.charCodeAt(end - 1) === 95) {
    end--;
  }
  /** A full-length compaction anchor leaves no room for the suffix. */
  if (end >= MAX_RESPONSE_MESSAGE_ID_LENGTH) {
    return isValidMessageId(liveResponseMessageId, MAX_RESPONSE_MESSAGE_ID_LENGTH) &&
      liveResponseMessageId !== messageId
      ? liveResponseMessageId
      : null;
  }
  return `${messageId.slice(0, end)}_`;
}

/** Minimal shape for request file entries (from `req.body.files`) */
type RequestFile = { file_id?: string };

type GetMessagesByParentId = (
  filter: { user: string; messageId: string; conversationId?: string },
  select: '_id',
) => Promise<unknown[]>;

/** Fields to strip before deriving the display-only preview. */
const FILE_STRIP_FIELDS = ['text', 'textPreview', '_id', '__v'] as const;

type FilePreviewSource = Partial<
  Pick<TFile, 'file_id' | 'filename' | 'type' | 'text' | 'textFormat' | 'textPreview' | 'pdfGaps'>
>;

type SanitizedFile<T extends FilePreviewSource> = Omit<T, (typeof FILE_STRIP_FIELDS)[number]> &
  Pick<TFile, 'textPreview'>;

/** Fields to strip from messages before client transmission.
 * These are prompt-building inputs: extracted text and provider-encoded
 * images, documents, videos and audio. Terminal events are
 * additionally projected centrally by `projectTerminalEvent`; this stays as
 * defense in depth for the non-terminal senders (`error.js`,
 * `abortMiddleware.js`). */
const MESSAGE_STRIP_FIELDS = [
  'fileContext',
  'image_urls',
  'documents',
  'videos',
  'audios',
] as const;

/**
 * Strips large/unnecessary fields from a file object before transmitting to client.
 * Use this within existing loops when building file arrays to avoid extra iterations.
 *
 * @param file - A server-authorized attachment or persisted message file
 * @returns A new file object without the stripped fields
 *
 * @example
 * // Use in existing file processing loop:
 * for (const attachment of client.options.attachments) {
 *   if (messageFiles.has(attachment.file_id)) {
 *     userMessage.files.push(sanitizeFileForTransmit(attachment));
 *   }
 * }
 */
export function sanitizeFileForTransmit<T extends FilePreviewSource>(file: T): SanitizedFile<T> {
  const sanitized = { ...file };
  for (const field of FILE_STRIP_FIELDS) {
    delete sanitized[field as keyof typeof sanitized];
  }
  if (file.type === 'text/plain' && file.textFormat !== 'html') {
    const text = typeof file.text === 'string' ? file.text : file.textPreview;
    if (typeof text === 'string') {
      sanitized.textPreview = text.slice(0, MAX_FILE_TEXT_PREVIEW_LENGTH);
    }
  }
  return sanitized;
}

/** Filters server-authorized attachments by request file IDs; request metadata is never copied. */
export function buildMessageFiles<T extends FilePreviewSource>(
  requestFiles: RequestFile[],
  attachments: T[],
  branchRows?: readonly SentFiles[],
): SanitizedFile<T>[] {
  // The current attachments go on the last prompt row, even when continuing an answer.
  const notices = branchRows?.[branchRows.length - 1]?.[sentPdfNotices];
  const requestFileIds = new Set<string>();
  for (const f of requestFiles) {
    if (f.file_id) {
      requestFileIds.add(f.file_id);
    }
  }

  const files: SanitizedFile<T>[] = [];
  for (const attachment of attachments) {
    if (attachment.file_id != null && requestFileIds.has(attachment.file_id)) {
      const file = sanitizeFileForTransmit(attachment);
      if (file.pdfGaps && !notices?.has(attachment.file_id)) delete file.pdfGaps;
      files.push(file);
    }
  }
  return files;
}

/**
 * Sanitizes a message object before transmitting to client.
 * Removes extracted text and provider-encoded attachment inputs, and strips
 * `text` from embedded files.
 *
 * @param message - The message object to sanitize
 * @returns A new message object safe for client transmission
 *
 * @example
 * sendEvent(res, {
 *   final: true,
 *   requestMessage: sanitizeMessageForTransmit(userMessage),
 *   responseMessage: response,
 * });
 */
export function sanitizeMessageForTransmit<T extends Partial<TMessage>>(
  message: T,
): Omit<T, (typeof MESSAGE_STRIP_FIELDS)[number]> {
  if (!message) {
    return message as Omit<T, (typeof MESSAGE_STRIP_FIELDS)[number]>;
  }

  const sanitized = { ...message };

  if (sanitized.metadata && 'thoughtSignatures' in sanitized.metadata) {
    const { thoughtSignatures: _signatures, ...metadata } = sanitized.metadata;
    sanitized.metadata = metadata;
  }

  for (const field of MESSAGE_STRIP_FIELDS) {
    delete sanitized[field as keyof typeof sanitized];
  }

  // Always create a new array when files exist to maintain full immutability
  if (Array.isArray(sanitized.files)) {
    sanitized.files = sanitized.files.map((file) => sanitizeFileForTransmit(file));
  }

  return sanitized;
}

/**
 * Provider output items the agents SDK reports for a finished response, so the next turn
 * replays it as it was sent: `tool_call.providerItems` (OpenAI Responses ids, status and
 * encrypted reasoning of a tool round) and `think.provider_replay` (signed Anthropic / Bedrock
 * reasoning blocks). They live in the run's content while it is live; `saveMessage` moves them
 * into a field of their own, so a stored message never carries them in `content`. They are
 * server state: never sent to a client, never accepted from one.
 */
const PROVIDER_ITEMS_FIELD = 'providerItems';
export const THINK_REPLAY_FIELD = 'provider_replay';

export type ReplayCarrierPart = {
  type?: string;
  think?: unknown;
  tool_call?: Record<string, unknown>;
  [THINK_REPLAY_FIELD]?: unknown;
} | null;

/**
 * Message content without provider output items. Returns the same array when
 * no part carries them.
 */
export function stripProviderItems<T>(content: T): T {
  if (!Array.isArray(content)) {
    return content;
  }
  let stripped: unknown[] | undefined;
  content.forEach((part: ReplayCarrierPart, index) => {
    if (part == null || typeof part !== 'object') {
      return;
    }
    if (part.type === 'think' && THINK_REPLAY_FIELD in part) {
      const { [THINK_REPLAY_FIELD]: _replay, ...rest } = part;
      stripped ??= [...content];
      stripped[index] = rest;
      return;
    }
    if (
      part.tool_call == null ||
      typeof part.tool_call !== 'object' ||
      !(PROVIDER_ITEMS_FIELD in part.tool_call)
    ) {
      return;
    }
    const { [PROVIDER_ITEMS_FIELD]: _items, ...toolCall } = part.tool_call;
    stripped ??= [...content];
    stripped[index] = { ...part, tool_call: toolCall };
  });
  return (stripped ?? content) as T;
}

/** Message content from outside, without what only the server writes into its parts. */
export function withoutServerParts<T>(content: T): T {
  const stripped = stripProviderItems(content);
  if (!Array.isArray(stripped) || !stripped.some(hasPluginNotes)) {
    return stripped;
  }
  return stripped.map((part) => {
    if (!hasPluginNotes(part)) return part;
    const { pluginContext: _notes, ...rest } = part;
    return rest;
  }) as T;
}

const hasPluginNotes = (part: unknown): part is { pluginContext: unknown } =>
  part != null && typeof part === 'object' && 'pluginContext' in part;

/**
 * A reasoning delta without the signed blocks of the reasoning parts it carries, for the
 * client stream. The same object when it carries none.
 */
export function omitReasoningReplayFromDelta<T>(data: T): T {
  const delta = (data as { delta?: { content?: unknown } } | null)?.delta;
  const parts = delta?.content;
  const stripped = stripProviderItems(parts);
  return stripped === parts ? data : ({ ...data, delta: { ...delta, content: stripped } } as T);
}

type ContentCarrier = {
  content?: unknown;
  aggregatedContent?: unknown;
  providerItems?: unknown;
};

function withoutProviderItems<T extends ContentCarrier>(
  carrier: T,
  key: 'content' | 'aggregatedContent',
): T {
  const stripped = stripProviderItems(carrier[key]);
  const hasTopLevel = PROVIDER_ITEMS_FIELD in carrier;
  if (stripped === carrier[key] && !hasTopLevel) {
    return carrier;
  }
  const { [PROVIDER_ITEMS_FIELD]: _items, ...rest } = carrier;
  return (stripped === carrier[key] ? rest : { ...rest, [key]: stripped }) as T;
}

/** A job's resume state as a client reads it: its content without provider items. */
export function toClientResumeState<T extends ContentCarrier>(
  state: T | null | undefined,
): T | null | undefined {
  return state != null ? withoutProviderItems(state, 'aggregatedContent') : state;
}

/**
 * A stream event without the provider items of live tool calls, on the two shapes that carry the
 * run's content: a sync event (`resumeState.aggregatedContent`) and a final one
 * (`responseMessage.content`). The event is returned as is when it has none.
 */
export function omitProviderItemsFromEvent<T>(event: T): T {
  const carrier = event as {
    responseMessage?: ContentCarrier;
    resumeState?: ContentCarrier;
  } | null;
  if (carrier == null || typeof carrier !== 'object') {
    return event;
  }
  const responseMessage =
    carrier.responseMessage != null
      ? withoutProviderItems(carrier.responseMessage, 'content')
      : undefined;
  const resumeState = toClientResumeState(carrier.resumeState) ?? undefined;
  if (responseMessage === carrier.responseMessage && resumeState === carrier.resumeState) {
    return event;
  }
  return {
    ...carrier,
    ...(responseMessage != null && { responseMessage }),
    ...(resumeState != null && { resumeState }),
  } as T;
}

export function isPreliminaryMessageId(messageId: unknown): messageId is string {
  return typeof messageId === 'string' && messageId.endsWith('_');
}

export async function isUnpersistedPreliminaryParent({
  userId,
  conversationId,
  parentMessageId,
  getMessages,
}: {
  userId: string;
  conversationId?: string | null;
  parentMessageId?: string | null;
  getMessages: GetMessagesByParentId;
}): Promise<boolean> {
  if (!isPreliminaryMessageId(parentMessageId)) {
    return false;
  }

  const filter: { user: string; messageId: string; conversationId?: string } = {
    user: userId,
    messageId: parentMessageId,
  };
  if (conversationId && conversationId !== Constants.NEW_CONVO) {
    filter.conversationId = conversationId;
  }

  const messages = await getMessages(filter, '_id');
  return messages.length === 0;
}

/** Minimal message shape for thread traversal.
 *
 * Both `files` and `attachments` carry `file_id` references, but they
 * land on different roles by convention: user-uploaded files live on
 * `messages.files` (set when the user attaches a file in chat), while
 * code-execution outputs live on `messages.attachments` (set by
 * `processCodeOutput` when a tool call produces a file). The thread
 * walk must visit both so the next turn's `tool_resources.execute_code.file_ids`
 * picks up files the assistant generated, not just files the user
 * uploaded. */
export type ThreadMessage = {
  messageId: string;
  parentMessageId?: string | null;
  files?: Array<{ file_id?: string }>;
  attachments?: Array<{ file_id?: string }>;
};

/** Result of thread data extraction */
export type ThreadData = {
  messageIds: string[];
  fileIds: string[];
};

/**
 * Extracts thread message IDs and file IDs in a single O(n) pass.
 * Builds a Map for O(1) lookups, then traverses the thread collecting both IDs.
 *
 * @param messages - All messages in the conversation (should be queried with select for efficiency)
 * @param parentMessageId - The ID of the parent message to start traversal from
 * @returns Object containing messageIds and fileIds arrays
 */
export function getThreadData(
  messages: ThreadMessage[],
  parentMessageId: string | null | undefined,
): ThreadData {
  const result: ThreadData = { messageIds: [], fileIds: [] };

  if (!messages || messages.length === 0 || !parentMessageId) {
    return result;
  }

  /** Build Map for O(1) lookups instead of O(n) .find() calls */
  const messageMap = new Map<string, ThreadMessage>();
  for (const msg of messages) {
    messageMap.set(msg.messageId, msg);
  }

  const fileIdSet = new Set<string>();
  const visitedIds = new Set<string>();
  let currentId: string | null | undefined = parentMessageId;

  /** Single traversal: collect message IDs and file IDs together */
  while (currentId) {
    if (visitedIds.has(currentId)) {
      break;
    }
    visitedIds.add(currentId);

    const message = messageMap.get(currentId);
    if (!message) {
      break;
    }

    result.messageIds.push(message.messageId);

    /** Collect file IDs from BOTH `files` (user uploads) and
     *  `attachments` (code-execution outputs from `processCodeOutput`).
     *  Walking only one half drops half the relevant refs — see
     *  the type doc on `ThreadMessage` for the role split. */
    if (message.files) {
      for (const file of message.files) {
        if (file.file_id) {
          fileIdSet.add(file.file_id);
        }
      }
    }
    if (message.attachments) {
      for (const attachment of message.attachments) {
        if (attachment.file_id) {
          fileIdSet.add(attachment.file_id);
        }
      }
    }

    currentId = message.parentMessageId === Constants.NO_PARENT ? null : message.parentMessageId;
  }

  result.fileIds = Array.from(fileIdSet);
  return result;
}

/** The records only the server writes about a stored message. */
type ServerRecords =
  | 'trigger'
  | 'providerItems'
  | 'imageEdit'
  | 'pluginContext'
  | 'langfuseSampled'
  | 'langfuseRunId'
  | 'langfuseDestinationIds'
  | 'langfuseCentralTraceExportEnabled';

/**
 * A message a client posted or an import carried, without the records only the server
 * writes about a row: its trace sampling, what started its turn, and the provider items the
 * next turn replays as the model's own output. An area selection goes too: the server stores
 * one only for a turn it checked. Saved as it came, such a row would claim a
 * trace no run produced, a trigger that never fired, or output the model never sent.
 */
export function withoutServerRecords<T extends object>(
  message: T,
): Omit<T, ServerRecords> & { langfuseSampled: false } {
  const {
    trigger: _trigger,
    providerItems: _items,
    imageEdit: _area,
    pluginContext: _notes,
    ...rest
  } = message as T & {
    trigger?: unknown;
    providerItems?: unknown;
    imageEdit?: unknown;
    pluginContext?: unknown;
    content?: unknown;
    metadata?: unknown;
  };
  if (Array.isArray(rest.content)) {
    rest.content = withoutServerParts(rest.content);
  }
  if (
    rest.metadata != null &&
    typeof rest.metadata === 'object' &&
    !Array.isArray(rest.metadata) &&
    Object.prototype.hasOwnProperty.call(rest.metadata, 'responseClientToolOrigin')
  ) {
    const { responseClientToolOrigin: _origin, ...metadata } = rest.metadata as Record<
      string,
      unknown
    >;
    if (Object.keys(metadata).length > 0) {
      Object.assign(rest, { metadata });
    } else {
      delete rest.metadata;
    }
  }
  return withoutTraceRefs(rest as Parameters<typeof withoutTraceRefs>[0]) as Omit<
    T,
    ServerRecords
  > & { langfuseSampled: false };
}

type ForkPrivateFields =
  | 'providerBlock'
  | 'privateText'
  | 'privacyRevision'
  | 'privateTextTokens'
  | 'providerItems';

/**
 * Removes server-private provenance, trace refs, and provider items from a cloned message
 * before saving a conversation fork. A remote agent's context stays with the original too: two
 * chats that shared it would read each other's later messages. The API key that received an answer
 * stays there as well: it received none in the copy. So does what plugins said as the chat started,
 * because the copy starts on its own.
 */
export function withoutForkPrivateFields<T extends object>(
  message: T,
): Omit<T, ForkPrivateFields> & { langfuseSampled: false } {
  const {
    privateText: _privateText,
    providerBlock: _providerBlock,
    privacyRevision: _privacyRevision,
    privateTextTokens: _privateTextTokens,
    providerItems: _providerItems,
    contextMeta,
    pluginContext,
    ...rest
  } = message as T &
    Partial<Record<ForkPrivateFields, unknown>> & {
      content?: unknown;
      pluginContext?: PluginNote[] | null;
      contextMeta?: { a2a?: unknown } | null;
      metadata?: { responseReceipt?: { keyId?: string } } | null;
    };
  if (Array.isArray(rest.content)) {
    rest.content = stripProviderItems(rest.content);
  }
  if (rest.metadata?.responseReceipt?.keyId != null) {
    const { keyId: _keyId, ...responseReceipt } = rest.metadata.responseReceipt;
    rest.metadata = { ...rest.metadata, responseReceipt };
  }
  const { a2a: _a2a, ...calibration } = contextMeta ?? {};
  const notes = pluginContext?.filter((note) => note.isStart !== true) ?? [];
  return {
    ...withoutTraceRefs(rest as Parameters<typeof withoutTraceRefs>[0]),
    ...(contextMeta != null && { contextMeta: calibration }),
    ...(notes.length > 0 && { pluginContext: notes }),
  } as Omit<T, ForkPrivateFields> & { langfuseSampled: false };
}
