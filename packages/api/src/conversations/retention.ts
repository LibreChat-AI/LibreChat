import { isAllDataRetention, isForcedTemporaryRetention } from 'librechat-data-provider';
import type { ConversationMethods } from '@librechat/data-schemas';
import type { ConversationWriteContext, TurnConversationRequest } from './save';
import type { GenerationJobMetadata } from '~/types';
import { getConversationWriteContext } from './save';

export type ForcedRetentionStore = Pick<ConversationMethods, 'stampForcedRetention'>;

export interface ForcedRetentionWrite {
  ctx: ConversationWriteContext;
  /** The stored owner of the written message; a write with none has nothing to re-stamp. */
  conversationId?: string | null;
  /** Identifies the message written by the caller. */
  messageId?: string;
  /** Stored messages belonging to a resumed turn. */
  messageIds?: string[];
  /** The deadline to give a chat that stores none; one it already has wins. */
  proposed?: Date;
}

/**
 * Restores forced-temporary retention after a write that bypasses it.
 *
 * `updateMessage`, feedback, and the artifact and branch routes touch rows without going through
 * the retention-aware save path, so under `retentionMode: "ephemeral"` a write inside a chat that
 * predates the setting would leave the message expiring while the conversation holding it stayed
 * permanent and visible. The store's retention-only write reuses a stored deadline, never upserts,
 * and never rewrites the conversation's message list.
 */
export async function applyForcedRetention(
  { stampForcedRetention }: ForcedRetentionStore,
  { ctx, conversationId, messageId, messageIds = [], proposed }: ForcedRetentionWrite,
): Promise<Date | undefined> {
  if (!conversationId || !isForcedTemporaryRetention(ctx.interfaceConfig?.retentionMode)) {
    return;
  }

  const owner = { userId: ctx.userId, interfaceConfig: ctx.interfaceConfig };
  const target = {
    conversationId,
    messageIds: messageId == null ? messageIds : [...messageIds, messageId],
  };
  return proposed == null
    ? stampForcedRetention(owner, target)
    : stampForcedRetention(owner, target, proposed);
}

export interface ForcedTemporaryRequest {
  body?: { isTemporary?: boolean | string | null } | null;
  config?: { interfaceConfig?: ConversationWriteContext['interfaceConfig'] } | null;
}

/**
 * Marks a request temporary when the administrator forces it, so every reader of the request's
 * own flag (title eligibility, the title generators, resumable job state) treats a chat the
 * server will hide exactly like a temporary chat the user chose, whatever the client sent.
 */
export function applyForcedTemporaryRequest(
  req: ForcedTemporaryRequest,
  metadata?: Pick<GenerationJobMetadata, 'isTemporary'>,
): void {
  if (req.body == null || !isForcedTemporaryRetention(req.config?.interfaceConfig?.retentionMode)) {
    return;
  }
  req.body.isTemporary = true;
  if (metadata != null) {
    metadata.isTemporary = true;
  }
}

/** Effective visibility of a job admitted before the administrator enabled ephemeral mode. */
export function isTemporaryGeneration(
  req: ForcedTemporaryRequest,
  metadata?: Pick<GenerationJobMetadata, 'isTemporary'>,
): boolean {
  return (
    metadata?.isTemporary === true ||
    isForcedTemporaryRetention(req.config?.interfaceConfig?.retentionMode)
  );
}

/** Makes a converted resume's policy survive a later pause, reload, or configuration change. */
export async function persistForcedTemporaryMetadata(
  req: ForcedTemporaryRequest,
  {
    streamId,
    createdAt,
    deadline,
    metadata,
  }: {
    streamId: string;
    createdAt: number;
    deadline?: Date;
    metadata?: Pick<GenerationJobMetadata, 'isTemporary' | 'retentionExpiresAt'>;
  },
  store: {
    updateMetadata: (
      streamId: string,
      metadata: Pick<GenerationJobMetadata, 'isTemporary' | 'retentionExpiresAt'>,
      expectedCreatedAt: number,
    ) => Promise<void>;
  },
): Promise<void> {
  if (!isForcedTemporaryRetention(req.config?.interfaceConfig?.retentionMode)) {
    return;
  }
  const update = {
    isTemporary: true,
    ...(deadline && { retentionExpiresAt: deadline.toISOString() }),
  };
  await store.updateMetadata(streamId, update, createdAt);
  if (metadata) {
    Object.assign(metadata, update);
  }
}

/** Applies the conversation deadline to the stored messages and the resumed generation. */
export async function applyResumeRetention(
  req: ForcedTemporaryRequest & { user: { id: string } },
  conversationId: string,
  streamId: string,
  job: { createdAt: number; metadata: GenerationJobMetadata },
  store: ForcedRetentionStore,
  generations: Parameters<typeof persistForcedTemporaryMetadata>[2],
): Promise<void> {
  const { metadata, createdAt } = job;
  const messageIds = [metadata.userMessage?.messageId, metadata.responseMessageId].filter(
    (id): id is string => Boolean(id),
  );
  const deadline = await applyForcedRetention(store, {
    ctx: { userId: req.user.id, interfaceConfig: req.config?.interfaceConfig },
    conversationId,
    messageIds,
  });
  await persistForcedTemporaryMetadata(
    req,
    { streamId, createdAt, metadata, deadline },
    generations,
  );
}

/**
 * Whether a turn runs in a temporary chat, counting one the administrator forces temporary
 * and a legacy conversation that stores only a deadline.
 */
export function isTemporaryTurn(req?: TurnConversationRequest): boolean {
  const { isTemporary, expiredAt, interfaceConfig } = getConversationWriteContext(req);
  return (
    isTemporaryRecord({ isTemporary, expiredAt }) ||
    isForcedTemporaryRetention(interfaceConfig?.retentionMode)
  );
}

/** Captures the effective retention policy for a paused turn without re-reading its records. */
export function resolveResumableRetention(
  req: TurnConversationRequest,
  createChatExpirationDate: ImportRetentionDependencies['createChatExpirationDate'],
): Pick<GenerationJobMetadata, 'isTemporary' | 'retentionExpiresAt'> {
  const { isTemporary, expiredAt, interfaceConfig } = getConversationWriteContext(req);
  const retention: Pick<GenerationJobMetadata, 'isTemporary' | 'retentionExpiresAt'> = {
    isTemporary: isForcedTemporaryRetention(interfaceConfig?.retentionMode) || isTemporary,
  };
  if (expiredAt != null) {
    retention.retentionExpiresAt = new Date(expiredAt).toISOString();
  } else if (isAllDataRetention(interfaceConfig?.retentionMode)) {
    retention.retentionExpiresAt = createChatExpirationDate(
      interfaceConfig,
      req.resolvedConversation?.isTemporary ?? req.body?.isTemporary,
    ).toISOString();
  }
  return retention;
}

/** Resolves the file hold deadline for a turn's retention metadata. Skips holding only when a
 *  temporary chat has no deadline yet and no fallback temporary deadline was provided. */
export function resolveHoldExpiredAt(
  retention?: { isTemporary?: boolean; retentionExpiresAt?: string },
  temporaryExpiredAt?: Date | (() => Date),
): { expiredAt?: Date; skip?: boolean } {
  if (retention?.retentionExpiresAt != null) {
    const parsed = new Date(retention.retentionExpiresAt);
    if (!Number.isNaN(parsed.getTime())) {
      return { expiredAt: parsed };
    }
  }
  if (retention?.isTemporary === true) {
    const fallback =
      typeof temporaryExpiredAt === 'function' ? temporaryExpiredAt() : temporaryExpiredAt;
    return fallback != null ? { expiredAt: fallback } : { skip: true };
  }
  return {};
}

/** Whether a stored conversation is temporary, counting legacy rows that carry only a deadline. */
export function isTemporaryRecord(record: {
  isTemporary?: boolean | null;
  expiredAt?: Date | string | null;
}): boolean {
  return record.isTemporary === true || (record.isTemporary == null && record.expiredAt != null);
}

export interface ImportRetentionFields {
  isTemporary?: boolean;
  expiredAt?: Date;
}

export interface ImportRetentionDependencies {
  createChatExpirationDate: (
    interfaceConfig?: ConversationWriteContext['interfaceConfig'],
    isTemporary?: boolean,
  ) => Date;
  createFallbackRetentionDate: () => Date;
  logger?: { error: (message: string, error?: unknown) => void };
}

/**
 * The retention fields an imported, forked or duplicated record is stored with.
 *
 * Empty unless the mode expires all data. Under `ephemeral` the records are additionally
 * marked temporary, which is what keeps an imported chat out of history and out of the
 * bookmark counts; a deadline that cannot be computed falls back rather than storing a
 * record with no expiration at all.
 *
 * A fork or duplicate passes `sourceIsTemporary` so a copy of a chat the user marked
 * temporary keeps that classification under `all` instead of being published into history
 * with the longer general deadline. A fresh import has no source and stays visible.
 */
export function resolveImportRetentionFields(
  interfaceConfig: ConversationWriteContext['interfaceConfig'],
  { createChatExpirationDate, createFallbackRetentionDate, logger }: ImportRetentionDependencies,
  { sourceIsTemporary }: { sourceIsTemporary?: boolean } = {},
): ImportRetentionFields {
  if (!isAllDataRetention(interfaceConfig?.retentionMode)) {
    return {};
  }

  const isTemporary =
    isForcedTemporaryRetention(interfaceConfig?.retentionMode) || sourceIsTemporary === true;
  try {
    return { isTemporary, expiredAt: createChatExpirationDate(interfaceConfig, isTemporary) };
  } catch (error) {
    logger?.error('[resolveImportRetentionFields] Error creating import expiration date:', error);
    return { isTemporary, expiredAt: createFallbackRetentionDate() };
  }
}

/**
 * The bookmark tags an import should store and count.
 *
 * Forced-temporary records are excluded from every bookmark-filtered conversation query and
 * are removed by TTL without a matching decrement, so counting their tags would leave
 * permanent phantom totals behind chats a user can never reach. They store none either, so an
 * explicit delete never decrements tags the copy did not count.
 */
export function resolveImportTagCounts(
  retention: ImportRetentionFields,
  tags: readonly string[],
): string[] {
  if (retention.isTemporary === true || !Array.isArray(tags)) {
    return [];
  }
  return tags.filter((tag): tag is string => typeof tag === 'string');
}
