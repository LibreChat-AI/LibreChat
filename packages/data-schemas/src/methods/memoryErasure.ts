import { createHash } from 'crypto';
import type { ClientSession, Model } from 'mongoose';
import type {
  IUser,
  IMessage,
  IContextEntry,
  IConversation,
  IMemoryErasure,
  IMemoryEntryLean,
} from '~/types';
import { startStorageRepair } from '~/utils/storageRepair';
import { cutStoredMemory } from '~/checkpoints/memory';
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
  createHash('sha256')
    .update(JSON.stringify([String(_id), key, value]))
    .digest('base64url')
    .slice(0, 12);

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

export async function isCurrent(
  mongoose: Mongoose,
  told: { userId: UserId; sources: string[] } | undefined,
): Promise<boolean> {
  if (!told?.sources.length) return true;
  const live = new Set(await getMemorySources(mongoose, told.userId));
  return told.sources.every((source) => live.has(source));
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

/** Entries that tell of a memory which is not stored any more, or do not say which they tell of. */
const goneEntries = (live: string[]) => ({
  key: 'memory',
  $or: [{ sources: { $exists: false } }, { sources: { $elemMatch: { $nin: live } } }],
});

/**
 * Call after entries were stored: takes the memory out again if it changed before that. Storing
 * first and asking then leaves no gap, as a later change cleans what is stored.
 */
export async function recheckEntries(
  mongoose: Mongoose,
  name: 'Message' | 'Conversation',
  row: { user: string } & ({ _id: unknown } | { messageId: string } | { conversationId: string }),
  entries: readonly IContextEntry[] | undefined,
  session?: ClientSession,
): Promise<void> {
  const sources = entries?.find(({ key }) => key === 'memory')?.sources;
  if (!sources?.length) return;
  try {
    const live = await getMemorySources(mongoose, row.user);
    if (sources.every((source) => live.includes(source))) return;
    const gone = goneEntries(live);
    const $pull = { contextAnchor: gone, ...(name === 'Message' && { contextUpdates: gone }) };
    await mongoose.models[name].updateMany(row, { $pull }, { timestamps: false, session });
  } catch (error) {
    logger.error('[memory] Could not check whether a stored memory is still current', error);
  }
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

  const touch = () => ({ $inc: { revision: 1 }, $min: { since: new Date() } });
  const rested = () => ({
    $or: [{ at: { $exists: false } }, { at: { $lt: new Date(Date.now() - REST_MS) } }],
  });

  /** Call before the memory goes: a server that stops afterwards leaves the work to the next one. */
  async function mark(userId: UserId): Promise<void> {
    if (refused) return;
    try {
      await marks().updateOne({ _id: String(userId) }, touch(), { upsert: true });
    } catch (error) {
      if (!isUnauthorizedError(error)) throw error;
      refused = true;
      logger.warn(
        '[memory] This database login has no right to `memoryerasures`, so chats are cleaned right after each change and not again if that fails. `npm run --silent agent-host:rights -- <database>` prints the rights for its role.',
      );
    }
  }

  async function clean(user: string): Promise<void> {
    const found = refused ? null : await marks().findById(user).lean<IMemoryErasure>();
    if (!refused && !found?.since) return;
    const live = await getMemorySources(mongoose, user);
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const Message = mongoose.models.Message as Model<IMessage>;
    const User = mongoose.models.User as Model<IUser>;
    const gone = goneEntries(live);
    const holds = { $elemMatch: gone };
    /** Stored text only: neither the order of the chats nor the search index changes. */
    await Conversation.updateMany(
      { user, contextAnchor: holds },
      { $pull: { contextAnchor: gone } },
      { timestamps: false },
    );
    await Message.updateMany(
      { user, $or: [{ contextUpdates: holds }, { contextAnchor: holds }] },
      { $pull: { contextUpdates: gone, contextAnchor: gone } },
      { timestamps: false },
    );
    const owner = await User.findById(user).select('tenantId').lean<Pick<IUser, 'tenantId'>>();
    await cutStoredMemory(user, owner?.tenantId, live);
    await cleanPausedMemory?.(user, owner?.tenantId, live);
    if (!found) return;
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
