import { BSON, ObjectId } from 'mongodb';
import type { Document } from 'mongodb';
import type { SafeErrorMetadata } from '~/utils/errors';
import { getSafeErrorMetadata } from '~/utils/errors';

export const MAX_CONVERSATION_IMPORT_BSON_BYTES: number = 16 * 1024 * 1024;
export const CONVERSATION_IMPORT_BSON_HEADROOM_BYTES: number = 64 * 1024;
export const MAX_CONVERSATION_IMPORT_DOCUMENT_BYTES: number =
  MAX_CONVERSATION_IMPORT_BSON_BYTES - CONVERSATION_IMPORT_BSON_HEADROOM_BYTES;

export interface ImportSummary {
  imported: number;
  failed: number;
}

export interface IsolatedImportBatch {
  conversations: unknown[];
  messages: unknown[];
}

/** Coerces an exported timestamp into a valid Date, falling back to now when unparseable. */
export function toImportedDate(value: unknown): Date {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : new Date();
  }
  if (typeof value === 'number' || typeof value === 'string') {
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) {
      return date;
    }
  }
  return new Date();
}

/** Returns a non-empty string title, dropping non-string values that would fail schema casting. */
export function normalizeImportedTitle(title: unknown): string | undefined {
  return typeof title === 'string' && title.length > 0 ? title : undefined;
}

/** Human-readable identifier for logging a skipped conversation safely. */
export function describeImportedConversation(conv: unknown): string {
  if (typeof conv === 'object' && conv !== null && !Array.isArray(conv)) {
    const row = conv as Record<string, unknown>;
    for (const key of ['title', 'name', 'conversation_id', 'uuid']) {
      if (typeof row[key] === 'string' && row[key].length > 0) {
        return row[key];
      }
    }
  }
  return 'Untitled';
}

/**
 * Identifies the export format of an array payload by scanning past malformed leading entries
 * instead of failing solely because index 0 is unreadable.
 */
export function detectArrayImportFormat(items: readonly unknown[]): 'claude' | 'chatgpt' | null {
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const row = item as Record<string, unknown>;
    if (Array.isArray(row.chat_messages)) {
      return 'claude';
    }
    if (typeof row.mapping === 'object' && row.mapping !== null && !Array.isArray(row.mapping)) {
      return 'chatgpt';
    }
  }
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const row = item as Record<string, unknown>;
    if (row.chat_messages) {
      return 'claude';
    }
    if (row.mapping) {
      return 'chatgpt';
    }
  }
  return items.length === 0 ? 'chatgpt' : null;
}

/**
 * Stages each conversation in isolation with checkpoint/rollback so one corrupt or empty entry
 * does not discard valid siblings. Throws a 400 ConversationImportError when nothing could be imported.
 */
export function runIsolatedConversationImports<T>({
  conversations,
  batch,
  requestUserId,
  stage,
  onSkip,
}: {
  conversations: readonly T[];
  batch: IsolatedImportBatch;
  requestUserId: string;
  stage: (conv: T) => void;
  onSkip?: (message: string, meta?: SafeErrorMetadata) => void;
}): ImportSummary {
  let imported = 0;
  let failed = 0;

  for (const conv of conversations) {
    const conversationCount = batch.conversations.length;
    const messageCount = batch.messages.length;
    try {
      stage(conv);
      if (batch.conversations.length > conversationCount) {
        imported++;
      } else {
        batch.conversations.length = conversationCount;
        batch.messages.length = messageCount;
        failed++;
        onSkip?.(
          `user: ${requestUserId} | Skipped conversation "${describeImportedConversation(conv)}" with no visible messages`,
        );
      }
    } catch (error) {
      batch.conversations.length = conversationCount;
      batch.messages.length = messageCount;
      failed++;
      onSkip?.(
        `user: ${requestUserId} | Skipped unreadable conversation "${describeImportedConversation(conv)}"`,
        getSafeErrorMetadata(error),
      );
    }
  }

  if (imported === 0) {
    throw new ConversationImportError(
      failed > 0
        ? `None of the ${failed} conversation(s) in this file could be imported`
        : 'No conversations found in this file',
      400,
    );
  }

  return { imported, failed };
}

function fromSeconds(value?: number): Date | undefined {
  if (typeof value !== 'number') {
    return;
  }
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

/** Use source dates before lineage repair assigns missing timestamps or shifts replies. */
export function importDates(
  messages: readonly { createdAt?: Date | string | number | null }[],
  source?: { create_time?: number; update_time?: number },
): { createdAt: Date; updatedAt: Date } {
  let createdAt = fromSeconds(source?.create_time);
  const updated = fromSeconds(source?.update_time);
  if (createdAt && updated && updated >= createdAt) {
    return { createdAt, updatedAt: updated };
  }

  let latest = createdAt;
  for (const { createdAt: value } of messages) {
    if (!(value instanceof Date) && typeof value !== 'string' && typeof value !== 'number') {
      continue;
    }
    if (value === '' || value === 0) {
      continue;
    }
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) {
      continue;
    }
    createdAt ??= date;
    if (!latest || date > latest) {
      latest = date;
    }
  }
  createdAt ??= updated ?? new Date();
  return {
    createdAt,
    updatedAt: updated && updated >= createdAt ? updated : (latest ?? createdAt),
  };
}

export interface ConversationImportWriteBatch {
  conversations: readonly Document[];
  messages: readonly Document[];
  tenantId?: string;
}

export interface ConversationImportWriteOperations {
  importDigest?: string;
  importFence?: () => Promise<void>;
  completeImport?: (digest: string) => Promise<void>;
  saveConversations: (digest?: string) => Promise<void>;
  saveMessages: () => Promise<void>;
  updateTagCounts: () => Promise<void>;
  deleteMessages: () => Promise<void>;
  deleteConversations: () => Promise<void>;
  onTagCountError?: (error: Error) => void;
  onCleanupError?: (error: Error, resource: 'messages' | 'conversations') => void;
}

export class ConversationImportError extends Error {
  readonly code = 'invalid_request';
  readonly statusCode: number;
  readonly body: { error: 'invalid_request'; message: string };

  constructor(message: string, statusCode: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConversationImportError';
    this.statusCode = statusCode;
    this.body = { error: 'invalid_request', message };
  }
}

function importWriteError(
  message: string,
  statusCode: number,
  cause?: unknown,
): ConversationImportError {
  return new ConversationImportError(
    message,
    statusCode,
    cause === undefined ? undefined : { cause },
  );
}

export function isConversationImportError(error: unknown): error is ConversationImportError {
  return error instanceof ConversationImportError;
}

/**
 * Drops source-only conversation metadata that must not carry onto a fork, duplicate, or import:
 * database identity (`_id`), subagent parent-child lineage (`subagentThread`), sidebar pin state
 * (`pinned`), and unread/catch-up state (`lastResponseAt`, `lastResponseMessageId`,
 * `lastResponseIsManual`, `isMarkedUnread`, `lastSeenAt`).
 */
export function stripCopiedConversationFields<T extends Record<string, unknown>>(
  conversation: T,
): Omit<
  T,
  | '_id'
  | 'subagentThread'
  | 'pinned'
  | 'titleDue'
  | 'lastResponseAt'
  | 'lastResponseMessageId'
  | 'lastResponseIsManual'
  | 'isMarkedUnread'
  | 'lastSeenAt'
> {
  const {
    _id: _droppedId,
    subagentThread: _subagentThread,
    pinned: _pinned,
    titleDue: _titleDue,
    lastResponseAt: _lastResponseAt,
    lastResponseMessageId: _lastResponseMessageId,
    lastResponseIsManual: _lastResponseIsManual,
    isMarkedUnread: _isMarkedUnread,
    lastSeenAt: _lastSeenAt,
    ...kept
  } = conversation;
  return kept;
}

export function assertConversationImportWriteSize(batch: ConversationImportWriteBatch): void {
  const assertDocumentSize = (document: Document): void => {
    let size: number;
    try {
      size = BSON.calculateObjectSize({
        ...document,
        _id: new ObjectId(),
        __v: 0,
        ...(batch.tenantId == null ? {} : { tenantId: batch.tenantId }),
      });
    } catch (error) {
      throw importWriteError('An imported conversation or message cannot be stored', 400, error);
    }
    if (size > MAX_CONVERSATION_IMPORT_DOCUMENT_BYTES) {
      throw importWriteError(
        `Each imported conversation or message must be at most ${MAX_CONVERSATION_IMPORT_DOCUMENT_BYTES} bytes`,
        413,
      );
    }
  };
  for (const conversation of batch.conversations) {
    assertDocumentSize(conversation);
  }
  for (const message of batch.messages) {
    assertDocumentSize(message);
  }
}

function isSchemaValidationError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current != null && typeof current === 'object'; depth++) {
    const record = current as { name?: unknown; cause?: unknown };
    if (record.name === 'CastError' || record.name === 'ValidationError') {
      return true;
    }
    current = record.cause;
  }
  return false;
}

export async function executeConversationImportWrites(
  operations: ConversationImportWriteOperations,
): Promise<void> {
  try {
    // A hard stop must leave a parent for every message. The digest stays pending
    // until the whole batch lands, so a retry can recover a partial write.
    if (operations.importDigest) {
      if (!operations.completeImport) {
        throw new Error('Missing import completion handler');
      }
      await operations.importFence?.();
      await operations.saveConversations(operations.importDigest);
      await operations.importFence?.();
      await operations.saveMessages();
      await operations.importFence?.();
      await operations.completeImport(operations.importDigest);
    } else {
      await operations.saveConversations();
      await operations.saveMessages();
    }
  } catch (error) {
    const mappedError = isSchemaValidationError(error)
      ? new ConversationImportError('Invalid conversation export data', 400)
      : error;
    try {
      await operations.deleteMessages();
    } catch (cleanupError) {
      operations.onCleanupError?.(
        cleanupError instanceof Error
          ? cleanupError
          : new Error('Failed to clean imported messages'),
        'messages',
      );
      throw mappedError;
    }

    try {
      await operations.deleteConversations();
    } catch (cleanupError) {
      operations.onCleanupError?.(
        cleanupError instanceof Error
          ? cleanupError
          : new Error('Failed to clean imported conversations'),
        'conversations',
      );
    }
    throw mappedError;
  }

  try {
    await operations.updateTagCounts();
  } catch (error) {
    operations.onTagCountError?.(
      error instanceof Error ? error : new Error('Failed to update imported tag counts'),
    );
  }
}
