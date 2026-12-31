import type { Model } from 'mongoose';
import type { IAgentQueuedTurn, IConversation, IMessage, IMongoFile } from '~/types';
import type { FileReferences } from './fileReferences';
import { referencedFileIds } from './fileReferences';
import { BATCH, scan } from './retentionFiles';
import { UNHELD_CONTEXTS } from './fileHolds';
import { TOOL_RESOURCE_KEYS } from './agent';

/**
 * The references retention has no reason to read: the saved versions an agent can be reverted to,
 * file search citations, direct tool calls, queued turns, presets, skill files and project
 * contributions. A prompt stores text only, so it cannot name a file.
 */
const PATHS: ReadonlyArray<readonly [model: string, paths: string[]]> = [
  [
    'Agent',
    TOOL_RESOURCE_KEYS.flatMap((key) => [
      `tool_resources.${key}.files.file_id`,
      `versions.tool_resources.${key}.file_ids`,
      `versions.tool_resources.${key}.files.file_id`,
    ]),
  ],
  ['Message', ['attachments.file_search.sources.fileId']],
  ['Conversation', ['file_ids']],
  ['ToolCall', ['attachments.file_id', 'attachments.file_search.sources.fileId']],
  ['AgentQueuedTurn', ['files.file_id']],
  ['Preset', ['file_ids']],
  ['SkillFile', ['file_id']],
  ['ChatProject', ['contributed.file_id']],
];

/**
 * Most file ids one lookup carries. Messages have no index on file ids, so each lookup reads all of
 * the tenant's, in about the same time for one id as for thousands: a larger batch than the
 * holders' own `BATCH` means fewer full reads when many chats are deleted at once.
 */
const LOOKUP = 2048;

/** Every value at a dot path, through any arrays on the way. */
function values(node: unknown, path: string[]): unknown[] {
  if (Array.isArray(node)) return node.flatMap((item) => values(item, path));
  if (path.length === 0) return [node];
  if (node == null || typeof node !== 'object') return [];
  return values((node as Record<string, unknown>)[path[0]], path.slice(1));
}

/**
 * The ids among `ids` that anything in the tenant still references. A record counts whatever its
 * own deadline, apart from the chats and shared links retention already treats as gone.
 */
export async function findUsedFileIds(
  mongoose: typeof import('mongoose'),
  ids: string[],
  tenantId: string | null,
): Promise<string[]> {
  const wanted = new Set(ids);
  const used = new Set<string>();
  const visit = (found: unknown[]) => {
    for (const id of found) {
      if (typeof id === 'string' && wanted.has(id)) used.add(id);
    }
  };
  const read = async (batch: string[], name: string, paths: string[]) => {
    const model = mongoose.models[name] as Model<unknown> | undefined;
    const cursor = model
      ?.find({ tenantId, $or: paths.map((path) => ({ [path]: { $in: batch } })) })
      .select(paths.join(' '))
      .lean()
      .cursor();
    for await (const row of cursor ?? []) {
      for (const path of paths) visit(values(row, path.split('.')));
    }
  };

  for (let start = 0; start < ids.length; start += LOOKUP) {
    const batch = ids.slice(start, start + LOOKUP);
    await Promise.all([
      scan(mongoose, batch, { tenantId, after: new Date() }, visit),
      ...PATHS.map(([name, paths]) => read(batch, name, paths)),
    ]);
  }
  return [...used];
}

/** Where a message names a file it carries; `referencedFileIds` reads the same places. */
const CARRIED = [
  'files.file_id',
  'attachments.file_id',
  'content.file.file_id',
  'content.image_file.file_id',
  'content.file_id',
  'content.files.file_id',
];

const CHAT_FILES: ReadonlyArray<readonly [string, string[]]> = [
  ['Message', [...CARRIED, 'attachments.file_search.sources.fileId']],
  ['Conversation', ['files', 'file_ids']],
  ['ToolCall', ['attachments.file_id', 'attachments.file_search.sources.fileId']],
];

type Candidate = {
  file_id: string;
  user: string;
  trashedAt?: Date;
  trashUsage?: number;
  trashUsageAt?: Date;
};
type Holder = Pick<IMongoFile, '_id'> & {
  createdAt?: Date;
  conversationId?: string;
  trashAware?: boolean;
};

export const DEFAULT_TRASH_RETENTION_DAYS = 30;
export const DAY_MS = 86_400_000;

/** Returns the usage baseline only when it was recorded for this exact Trash move. */
export function getTrashUsageBaseline(file: {
  trashedAt?: Date | null;
  trashUsage?: number | null;
  trashUsageAt?: Date | null;
}): number | undefined {
  if (
    file.trashedAt == null ||
    file.trashUsage == null ||
    file.trashUsageAt == null ||
    file.trashUsageAt.getTime() !== file.trashedAt.getTime()
  ) {
    return undefined;
  }
  return file.trashUsage;
}

/** Whether file usage grew after the Trash move that recorded its baseline. */
export function hasUsageIncreasedSinceTrash(file: {
  trashedAt?: Date | null;
  usage?: number | null;
  trashUsage?: number | null;
  trashUsageAt?: Date | null;
}): boolean {
  const baseline = getTrashUsageBaseline(file);
  return baseline !== undefined && (file.usage ?? 0) > baseline;
}

/** Whether `purgeIntact` belongs to the file's current purge claim (`purgeStartedAt`). */
export function isPurgeIntact(file: {
  purgeStartedAt?: Date | null;
  purgeIntact?: boolean | null;
  purgeIntactAt?: Date | null;
}): boolean {
  return (
    file.purgeIntact === true &&
    file.purgeStartedAt != null &&
    file.purgeIntactAt != null &&
    file.purgeIntactAt.getTime() === file.purgeStartedAt.getTime()
  );
}

export type ReusedFiles<T> = {
  /** Reuse that cannot come from a Trash-aware server (for example a new unmarked attachment). */
  certain: Set<T>;
  /** Newest unmarked turn in a conversation that already carried the file; may be v0.8.9 or v0.9.0. */
  unmarkedTurnAt: Map<T, Date>;
};

/** Computes the extended Trash deadline for an unmarked conversation turn, bounded by file expiry. */
export function getExtendedPurgeAfter(
  file: { expiredAt?: Date | null; trashUploadExpiry?: Date | null },
  turnAt: Date | undefined,
  retentionMs: number = DEFAULT_TRASH_RETENTION_DAYS * DAY_MS,
): Date | null {
  if (!turnAt) return null;
  return new Date(
    Math.min(
      turnAt.getTime() + retentionMs,
      file.expiredAt?.getTime() ?? Infinity,
      file.trashUploadExpiry?.getTime() ?? Infinity,
    ),
  );
}

/** Whether reuse should stop a scheduled purge at `now`: certain reuse or an unexpired turn grace. */
export function isPurgeDeferredByReuse<
  T extends Candidate & { expiredAt?: Date | null; trashUploadExpiry?: Date | null },
>(file: T, reused: ReusedFiles<T>, now: Date, retentionMs?: number): boolean {
  if (reused.certain.has(file)) return true;
  const extended = getExtendedPurgeAfter(file, reused.unmarkedTurnAt.get(file), retentionMs);
  return extended != null && extended > now;
}

/** A chat can carry another person's file. Only an explicit attachment owner
 * can rule out a same-id candidate in that tenant. */
function references(row: Holder, model: string, path: string) {
  const parts = path.split('.');
  if (model === 'Message' && parts.length > 1 && path.endsWith('.file_id')) {
    return values(row, parts.slice(0, -1)).flatMap((item) => {
      if (!item || typeof item !== 'object' || !('file_id' in item)) return [];
      const user = 'user' in item ? item.user : undefined;
      return [{ id: item.file_id, user: user == null ? undefined : String(user) }];
    });
  }
  return values(row, parts).map((id) => ({ id, user: undefined }));
}

export type FindReusedFilesOptions = {
  signal?: AbortSignal;
  maxTimeMS?: number;
};

type CloseableCursor<R> = AsyncIterable<R> & {
  close?: () => Promise<unknown>;
};

async function iterateCursor<R>(
  cursor: CloseableCursor<R> | undefined,
  signal: AbortSignal | undefined,
  onRow: (row: R) => void,
): Promise<void> {
  if (!cursor) return;
  const close = () => {
    void cursor.close?.().catch(() => undefined);
  };
  if (signal?.aborted) {
    close();
    throw signal.reason ?? new Error('[findReusedFiles] Aborted');
  }
  signal?.addEventListener('abort', close, { once: true });
  try {
    for await (const row of cursor) {
      if (signal?.aborted) break;
      onRow(row);
    }
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error('[findReusedFiles] Aborted');
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', close);
    await cursor.close?.().catch(() => undefined);
  }
  if (signal?.aborted) {
    throw signal.reason ?? new Error('[findReusedFiles] Aborted');
  }
}

/** Servers that respect Trash can copy attachment ids without sending the file.
 * Newly created unmarked messages carrying the file are certain reuse. Unmarked
 * turns in an existing chat may come from v0.8.9 or v0.9.0, so callers extend
 * Trash from the newest such turn rather than restoring automatically. Standing
 * references and edits to an old message do not undo a deliberate move to Trash. */
export async function findReusedFiles<T extends Candidate>(
  mongoose: typeof import('mongoose'),
  files: T[],
  tenantId: string | null,
  options?: FindReusedFilesOptions,
): Promise<ReusedFiles<T>> {
  const callerSignal = options?.signal;
  const scanController = new AbortController();
  const onCallerAbort = () => scanController.abort(callerSignal?.reason);
  if (callerSignal?.aborted) {
    scanController.abort(callerSignal.reason);
  } else {
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  }
  const signal = scanController.signal;
  const deadline = options?.maxTimeMS != null ? Date.now() + options.maxTimeMS : undefined;
  const remainingMs = () => {
    if (signal.aborted) {
      throw signal.reason ?? new Error('[findReusedFiles] Aborted');
    }
    if (deadline == null) return undefined;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('[findReusedFiles] Deadline exceeded');
    }
    return remaining;
  };
  const candidates = new Map<string, T[]>();
  for (const file of files) {
    const group = candidates.get(file.file_id) ?? [];
    group.push(file);
    candidates.set(file.file_id, group);
  }
  const ids = [...candidates.keys()];
  const certain = new Set<T>();
  const unmarkedTurnAt = new Map<T, Date>();
  const chats = new Map<string, Set<T>>();
  const now = new Date();
  try {
    await Promise.all(
      CHAT_FILES.map(async ([name, paths]) => {
        try {
          const budgetMs = remainingMs();
          const model = mongoose.models[name] as Model<Holder> | undefined;
          const dated = name === 'Conversation' || name === 'Message';
          const fields =
            name === 'Message'
              ? [
                  'trashAware',
                  'files.user',
                  'attachments.user',
                  'content.files.user',
                  'content.file.user',
                  'content.image_file.user',
                ]
              : [];
          const query = model
            ?.find({
              tenantId,
              $or: paths.map((path) => ({ [path]: { $in: ids } })),
              ...(dated && {
                $and: [{ $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }] }],
              }),
            })
            .select(['createdAt', 'conversationId', ...fields, ...paths].join(' '))
            .lean<Holder[]>();
          if (budgetMs != null) {
            query?.maxTimeMS?.(budgetMs);
          }
          const cursor = query?.cursor();
          await iterateCursor(cursor, signal, (row) => {
            for (const path of paths) {
              for (const { id, user } of references(row, name, path)) {
                if (typeof id !== 'string') continue;
                for (const file of candidates.get(id) ?? []) {
                  if (user && file.user !== user) continue;
                  if (!file.trashedAt) continue;
                  if (
                    name === 'Message' &&
                    !row.trashAware &&
                    // A fork can retain the original date. Its ObjectId dates the copy
                    // only to a second, so count it only when clearly newer.
                    ((row.createdAt && row.createdAt >= file.trashedAt) ||
                      row._id.getTimestamp() > file.trashedAt)
                  ) {
                    certain.add(file);
                  } else if (file.trashUsage != null && row.conversationId) {
                    // Keep turn-grace discovery whenever a Trash-aware server has ever stamped the row;
                    // usage-based auto-restore still requires `trashUsageAt === trashedAt`.
                    const chat = chats.get(row.conversationId) ?? new Set<T>();
                    chat.add(file);
                    chats.set(row.conversationId, chat);
                  }
                }
              }
            }
          });
        } catch (error) {
          scanController.abort(error);
          throw error;
        }
      }),
    );
    // Continuing an old chat on v0.8.9 can resend its attachments without copying them
    // to the new message or incrementing usage, while v0.9.0 writes the same unmarked
    // turn without reading trashed files. Record the newest unmarked turn timestamp so
    // callers can keep the file restorable in Trash without restoring it automatically.
    // Only moves with a usage baseline postdate the marker.
    if (chats.size) {
      const budgetMs = remainingMs();
      const query = mongoose.models.Message.find({
        tenantId,
        conversationId: { $in: [...chats.keys()] },
        trashAware: { $ne: true },
        $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }],
      })
        .select('conversationId createdAt')
        .lean<Holder[]>();
      if (budgetMs != null) {
        query.maxTimeMS?.(budgetMs);
      }
      await iterateCursor(query.cursor(), signal, (turn) => {
        if (!turn.conversationId || !turn.createdAt) return;
        for (const file of chats.get(turn.conversationId) ?? []) {
          if (!file.trashedAt || turn.createdAt < file.trashedAt) continue;
          const previous = unmarkedTurnAt.get(file);
          if (!previous || turn.createdAt > previous) {
            unmarkedTurnAt.set(file, turn.createdAt);
          }
        }
      });
    }
    return { certain, unmarkedTurnAt };
  } finally {
    callerSignal?.removeEventListener('abort', onCallerAbort);
    scanController.abort();
  }
}

/**
 * The ids of the files these chats carry that `user` owns: uploads, those of turns still queued
 * included, tool and code output and generated images. A file search citation only points at a
 * file, so it is not one of them, and an upload made for an agent, a skill or an avatar follows its
 * own rules.
 */
export async function findChatFileIds(
  mongoose: typeof import('mongoose'),
  conversationIds: string[],
  { user, tenantId }: { user: string; tenantId: string | null },
): Promise<string[]> {
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const Message = mongoose.models.Message as Model<IMessage>;
  const File = mongoose.models.File as Model<IMongoFile>;
  const QueuedTurn = mongoose.models.AgentQueuedTurn as Model<IAgentQueuedTurn> | undefined;
  const owned = new Set<string>();
  const own = async (filter: object) => {
    const files = await File.find({
      ...filter,
      user,
      tenantId,
      trashedAt: null,
      context: { $nin: UNHELD_CONTEXTS },
    })
      .select('file_id')
      .lean<Pick<IMongoFile, 'file_id'>[]>();
    for (const file of files) owned.add(file.file_id);
  };

  for (let start = 0; start < conversationIds.length; start += BATCH) {
    const chats = { user, conversationId: { $in: conversationIds.slice(start, start + BATCH) } };
    const carried = new Set<string>();
    const readMessages = async () => {
      const messages = Message.find({
        ...chats,
        $or: CARRIED.map((path) => ({ [path]: { $exists: true } })),
      })
        .select(CARRIED.join(' '))
        .lean<FileReferences[]>()
        .cursor();
      for await (const message of messages) {
        for (const id of referencedFileIds(message)) carried.add(id);
      }
    };
    const [rows, turns] = await Promise.all([
      Conversation.find({ ...chats, 'files.0': { $exists: true } })
        .select('files')
        .lean<Pick<IConversation, 'files'>[]>(),
      QueuedTurn?.find({ ...chats, tenantId, 'files.0': { $exists: true } })
        .select('files.file_id')
        .lean<Pick<IAgentQueuedTurn, 'files'>[]>(),
      readMessages(),
      own({ conversationId: chats.conversationId }),
    ]);
    for (const row of rows) for (const id of row.files ?? []) carried.add(id);
    for (const turn of turns ?? []) for (const file of turn.files ?? []) carried.add(file.file_id);
    const ids = [...carried].filter((id) => !owned.has(id));
    for (let from = 0; from < ids.length; from += BATCH) {
      await own({ file_id: { $in: ids.slice(from, from + BATCH) } });
    }
  }
  return [...owned];
}
