import type { ClientSession, Model } from 'mongoose';
import type { IUser, IContextEntry, IMemoryErasure, IMemoryEntryLean } from '~/types';
import { cutStoredMemory, digest, isStored } from '~/checkpoints/memory';
import { startStorageRepair } from '~/utils/storageRepair';
import { runAsSystem } from '~/config/tenantContext';
import { isUnauthorizedError } from '~/utils/seed';
import logger from '~/config/winston';

type Mongoose = typeof import('mongoose');
type UserId = string | { toString(): string };

/** The least time between two cleanings of one person that nobody asked for. */
const REST_MS = 60_000;
const BATCH = 32;

/**
 * Names one version of a memory. Text is kept only while every version it was made from is still
 * stored. No times are compared, so clocks that differ cannot leave old text behind: where the
 * order of a change and a read is unclear, too much is removed and the chat is read in full again.
 */
export const memorySource = ({ _id, key, value }: IMemoryEntryLean): string =>
  digest(JSON.stringify([String(_id), key, value]));

export async function getMemorySources(mongoose: Mongoose, userId: UserId): Promise<string[]> {
  /** Workers ask as well, outside the tenant of a request. */
  const memories = await runAsSystem(async () =>
    mongoose.models.MemoryEntry.find({ userId: String(userId) })
      .select('key value')
      .read('primary')
      .lean<IMemoryEntryLean[]>(),
  );
  return memories.map(memorySource);
}

/** Whose memories a text tells of, and their versions. */
type Told = { userId: UserId; sources: string[] };

export async function isCurrent(mongoose: Mongoose, told: Told | undefined): Promise<boolean> {
  if (!told?.sources.length) return true;
  return isStored(told.sources, new Set(await getMemorySources(mongoose, told.userId)));
}

/** True as well for a login that may not see it: then chats may have been cleaned. */
export async function hadMemoryErased(mongoose: Mongoose, userId: UserId): Promise<boolean> {
  try {
    return (await mongoose.models.MemoryErasure.exists({ _id: String(userId) })) != null;
  } catch (error) {
    if (!isUnauthorizedError(error)) throw error;
    return true;
  }
}

const touch = (fields?: { at: Date }) => ({
  $inc: { revision: 1 },
  $set: { since: new Date(), ...fields },
});

const writeMark = (mongoose: Mongoose, userId: UserId) =>
  mongoose.models.MemoryErasure.updateOne({ _id: String(userId) }, touch(), { upsert: true });

/** Something was stored, and neither could it be checked for changed memories nor a mark be left. */
export class MemoryCheckError extends Error {
  readonly code = 'MEMORY_CHECK_FAILED';
  constructor(readonly cause: unknown) {
    super('Could not check whether a stored memory is still current');
    this.name = 'MemoryCheckError';
  }
}

/**
 * Call after text about memories was stored: `takeOut` removes it again if one of them has changed
 * before that. Storing first and asking then leaves no gap, as a later change cleans what is
 * stored. A check that fails leaves a mark instead.
 */
export async function recheckMemory(
  mongoose: Mongoose,
  told: Told | undefined,
  takeOut: () => Promise<unknown>,
): Promise<void> {
  if (!told?.sources.length) return;
  try {
    if (!(await isCurrent(mongoose, told))) await takeOut();
  } catch (error) {
    logger.warn('[memory] A stored memory could not be checked and is left to cleaning', error);
    await writeMark(mongoose, told.userId).catch((cause) => {
      throw new MemoryCheckError(cause);
    });
  }
}

type Row = Record<'contextAnchor' | 'contextUpdates', IContextEntry[] | undefined>;
const FIELDS = ['contextAnchor', 'contextUpdates'] as const;
const memory = { key: 'memory' };

/** Stored text only: neither the order of the chats nor the search index changes. */
const pullMemory = (model: Model<unknown>, filter: object, session?: ClientSession) =>
  model.updateMany(
    filter,
    { $pull: { contextAnchor: memory, contextUpdates: memory } },
    { timestamps: false, session },
  );

export async function recheckEntries(
  mongoose: Mongoose,
  name: 'Message' | 'Conversation',
  row: { user: string } & ({ _id: unknown } | { messageId: string } | { conversationId: string }),
  entries: readonly IContextEntry[] | undefined,
  session?: ClientSession,
): Promise<void> {
  const sources = entries?.find(({ key }) => key === memory.key)?.sources ?? [];
  await recheckMemory(mongoose, { userId: row.user, sources }, () =>
    pullMemory(mongoose.models[name], row, session),
  );
}

export interface MemoryErasureDeps {
  /** Takes memories that are not among `live` out of the person's paused runs. */
  cleanPausedMemory?: (
    userId: string,
    tenantId: string | undefined,
    live: string[],
  ) => Promise<void>;
}

/** Removes changed and deleted memories from what the chats of their person keep. */
export function createMemoryErasure(
  mongoose: Mongoose,
  { cleanPausedMemory }: MemoryErasureDeps = {},
): {
  mark: (userId: UserId) => Promise<void>;
  settle: (userId: UserId, bundled?: boolean) => void;
  repair: (limit?: number) => Promise<void>;
  start: () => () => Promise<void>;
} {
  const marks = () => mongoose.models.MemoryErasure as Model<IMemoryErasure>;
  const running = new Map<string, Promise<void>>();

  /** Set once the login turned out to have no right to marks. */
  let refused = false;

  const rested = () => ({
    $or: [{ at: { $exists: false } }, { at: { $lt: new Date(Date.now() - REST_MS) } }],
  });

  /** Call before the memory goes: a server that stops afterwards leaves the work to the next one. */
  async function mark(userId: UserId): Promise<void> {
    if (refused) return;
    try {
      await writeMark(mongoose, userId);
    } catch (error) {
      if (!isUnauthorizedError(error)) throw error;
      refused = true;
      logger.warn(
        '[memory] This database login has no right to `memoryerasures`, so chats are cleaned right after each change and not again if that fails. `npm run --silent agent-host:rights -- <database>` prints the rights for its role.',
      );
    }
  }

  /**
   * A mark goes only with a cleaning that begins a minute after the last change was marked. Until
   * then another server may still be at work on a memory it has marked, or a turn on storing one.
   */
  async function clean(user: string): Promise<void> {
    const start = Date.now();
    const found = refused ? null : await marks().findById(user).lean<IMemoryErasure>();
    if (!refused && !found?.since) return;
    const models = [mongoose.models.Conversation, mongoose.models.Message];
    const kept = await Promise.all(
      models.map((model) =>
        model
          .find({ user, $or: FIELDS.map((field) => ({ [`${field}.key`]: memory.key })) })
          .select(FIELDS.flatMap((field) => [`${field}.key`, `${field}.sources`]).join(' '))
          .read('primary')
          .lean<(Row & { _id: unknown })[]>(),
      ),
    );
    /** Read after the rows, so that a memory they tell of already counts as stored. */
    const live = await getMemorySources(mongoose, user);
    const stored = new Set(live);
    for (const [index, rows] of kept.entries()) {
      const ids = rows
        .filter((row) =>
          FIELDS.flatMap((field) => row[field] ?? []).some(
            ({ key, sources }) => key === memory.key && !isStored(sources, stored),
          ),
        )
        .map(({ _id }) => _id);
      if (ids.length > 0) await pullMemory(models[index], { user, _id: { $in: ids } });
    }
    const User = mongoose.models.User as Model<IUser>;
    const owner = await User.findById(user).select('tenantId').lean<Pick<IUser, 'tenantId'>>();
    await cutStoredMemory(user, owner?.tenantId, stored);
    await cleanPausedMemory?.(user, owner?.tenantId, live);
    if (!found?.since || found.since.getTime() > start - REST_MS) return;
    await marks().updateOne({ _id: user, revision: found.revision }, { $unset: { since: 1 } });
  }

  /** One cleaning of a person at a time. One that waited for another often finds nothing left. */
  function run(user: string): Promise<void> {
    const next = (running.get(user) ?? Promise.resolve())
      .then(() => runAsSystem(() => clean(user)))
      .catch((error) => {
        logger.error('[memory] Cleaning what chats keep failed', error);
      })
      .finally(() => {
        if (running.get(user) === next) running.delete(user);
      });
    running.set(user, next);
    return next;
  }

  /**
   * Call once the memory is gone; it returns at once and never fails the caller. With `bundled`, a
   * person who was cleaned for within the last minute is left to `repair`.
   */
  function settle(userId: UserId, bundled = false): void {
    const _id = String(userId);
    const begin = async () => {
      if (refused) return run(_id);
      const claimed = await marks().updateOne(
        { _id, ...(bundled && rested()) },
        touch({ at: new Date() }),
      );
      await (claimed.matchedCount > 0 ? run(_id) : mark(_id));
    };
    void begin().catch((error) =>
      logger.error('[memory] Cleaning what chats keep will be retried', error),
    );
  }

  /** Cleans for everyone whose last mark is a minute old, which also clears it. */
  async function repair(limit = BATCH): Promise<void> {
    for (let count = 0; count < limit; count++) {
      const waiting = await marks()
        .findOneAndUpdate(
          { since: { $lt: new Date(Date.now() - REST_MS) }, ...rested() },
          { $set: { at: new Date() } },
        )
        .lean<IMemoryErasure>();
      if (!waiting) return;
      await run(waiting._id);
    }
  }

  return {
    mark,
    settle,
    repair,
    start: () =>
      startStorageRepair(
        repair,
        () => logger.warn('[memory] Cleaning what chats keep will be retried'),
        REST_MS,
        BATCH,
      ),
  };
}
