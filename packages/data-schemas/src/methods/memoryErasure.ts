import type { Model } from 'mongoose';
import type { IContextEntry, IConversation, IMemoryErasure, IMessage, IUser } from '~/types';
import { startStorageRepair } from '~/utils/storageRepair';
import { cutStoredMemory } from '~/checkpoints/memory';
import { runAsSystem } from '~/config/tenantContext';
import logger from '~/config/winston';

type Mongoose = typeof import('mongoose');
type UserId = string | { toString(): string };

/** How far the clocks of two servers may be apart. */
const SKEW_MS = 1_000;
/** The least time between two cleanings of one person that nobody asked for. */
const REST_MS = 60_000;
const BATCH = 32;

const marksOf = (mongoose: Mongoose): Model<IMemoryErasure> | undefined =>
  mongoose.models.MemoryErasure;

/** When a memory of the person last changed: what was read before then may hold the old text. */
export async function getMemoryCutoff(mongoose: Mongoose, userId: UserId): Promise<Date | null> {
  const mark = await marksOf(mongoose)?.findById(String(userId)).lean<IMemoryErasure>();
  return mark?.until ?? null;
}

/**
 * Called by whoever has just stored text of memories read at `readAt`: if one changed since, the
 * next cleaning removes it. Storing first and asking then leaves no gap between the two.
 */
export async function recheckMemory(
  mongoose: Mongoose,
  userId: UserId,
  readAt: Date | string | null | undefined,
): Promise<void> {
  if (readAt == null) return;
  try {
    await marksOf(mongoose)?.updateOne(
      { _id: String(userId), until: { $gt: new Date(readAt) } },
      { $set: { since: new Date() } },
    );
  } catch (error) {
    logger.error('[memory] Could not check whether a stored memory is still current', error);
  }
}

export const recheckEntries = (
  mongoose: Mongoose,
  userId: UserId,
  entries: readonly IContextEntry[] | undefined,
): Promise<void> =>
  recheckMemory(mongoose, userId, entries?.find(({ readAt }) => readAt != null)?.readAt);

export interface MemoryErasureDeps {
  /** Takes memories read before `until` out of the person's paused runs. */
  cleanPausedMemory?: (userId: string, tenantId: string | undefined, until: Date) => Promise<void>;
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

  function touch() {
    const now = Date.now();
    return { $max: { until: new Date(now + SKEW_MS) }, $min: { since: new Date(now) } };
  }
  const rested = () => ({
    $or: [{ at: { $exists: false } }, { at: { $lt: new Date(Date.now() - REST_MS) } }],
  });

  /** Call before the memory goes: a server that stops afterwards leaves the work to the next one. */
  async function mark(userId: UserId): Promise<void> {
    await marks().updateOne({ _id: String(userId) }, touch(), { upsert: true });
  }

  async function clean(user: string): Promise<void> {
    const found = await marks().findById(user).lean<IMemoryErasure>();
    if (!found?.since) return;
    const { until, since } = found;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const Message = mongoose.models.Message as Model<IMessage>;
    const User = mongoose.models.User as Model<IUser>;
    const old = { key: 'memory', readAt: { $not: { $gte: until } } };
    const holds = { $elemMatch: old };
    /** Stored text only: neither the order of the chats nor the search index changes. */
    await Conversation.updateMany(
      { user, contextAnchor: holds },
      { $pull: { contextAnchor: old } },
      { timestamps: false },
    );
    await Message.updateMany(
      { user, $or: [{ contextUpdates: holds }, { contextAnchor: holds }] },
      { $pull: { contextUpdates: old, contextAnchor: old } },
      { timestamps: false },
    );
    const owner = await User.findById(user).select('tenantId').lean<Pick<IUser, 'tenantId'>>();
    await cutStoredMemory(user, owner?.tenantId, until);
    await cleanPausedMemory?.(user, owner?.tenantId, until);
    await marks().updateOne({ _id: user, until, since }, { $unset: { since: 1 } });
  }

  /** One cleaning of a person at a time. One that waited for another often finds nothing left. */
  function run(user: string): Promise<void> {
    const next = (running.get(user) ?? Promise.resolve())
      .then(() => runAsSystem(() => clean(user)))
      .catch((error) => {
        logger.error('[memory] Cleaning what chats keep will be retried', error);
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
      const claimed = await marks().updateOne(
        { _id, ...(bundled && rested()) },
        { ...touch(), $set: { at: new Date() } },
      );
      await (claimed.matchedCount > 0 ? run(_id) : mark(_id));
    };
    void begin().catch((error) =>
      logger.error('[memory] Cleaning what chats keep will be retried', error),
    );
  }

  /** Cleans for the people who were left waiting, by a full minute or by a server that stopped. */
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
