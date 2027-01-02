import { Types } from 'mongoose';
import type { MemoryErasureDeps } from './memoryErasure';
import type * as t from '~/types';
import {
  memorySource,
  recheckMemory,
  hadMemoryErased,
  getMemorySources,
  createMemoryErasure,
} from './memoryErasure';
import logger from '~/config/winston';

/**
 * Formats a date in YYYY-MM-DD format
 */
const formatDate = (date: Date): string => {
  return date.toISOString().split('T')[0];
};

/** Partition filter: `agentId: null` matches both null and missing fields,
 *  so pre-partition entries remain part of the shared personal pool. */
const partitionFilter = (agentId?: string) => ({ agentId: agentId ?? null });

// Factory function that takes mongoose instance and returns the methods
export function createMemoryMethods(
  mongoose: typeof import('mongoose'),
  deps: MemoryErasureDeps = {},
): {
  setMemory: ({
    userId,
    key,
    value,
    tokenCount,
    agentId,
    bundled,
  }: t.SetMemoryParams) => Promise<t.MemoryResult>;
  createMemory: ({
    userId,
    key,
    value,
    tokenCount,
    agentId,
  }: t.SetMemoryParams) => Promise<t.MemoryResult>;
  deleteMemory: (params: t.DeleteMemoryParams) => Promise<t.MemoryResult>;
  setMemoryById: (params: t.SetMemoryByIdParams) => Promise<t.SetMemoryByIdResult>;
  deleteMemoryById: (params: t.MemoryByIdParams) => Promise<t.MemoryResult>;
  getAllUserMemories: (userId: string | Types.ObjectId) => Promise<t.IMemoryEntryLean[]>;
  getUserMemories: ({ userId, agentId }: t.GetUserMemoriesParams) => Promise<t.IMemoryEntryLean[]>;
  getFormattedMemories: ({
    userId,
    agentId,
  }: t.GetFormattedMemoriesParams) => Promise<t.FormattedMemoriesResult>;
  deleteAllUserMemories: (userId: string | Types.ObjectId) => Promise<number>;
  /** The versions of all memories of a person. */
  getMemorySources: (userId: string) => Promise<string[]>;
  /** See `recheckMemory`. */
  recheckMemory: (
    told: { userId: string; sources: string[] } | undefined,
    takeOut: () => Promise<unknown>,
  ) => Promise<void>;
  /** Whether a memory of the person was ever changed or deleted. */
  hadMemoryErased: (userId: string) => Promise<boolean>;
  /** Cleans the chats that still wait for it; `startMemoryErasure` does so every minute. */
  eraseStoredMemories: (limit?: number) => Promise<void>;
  startMemoryErasure: () => () => Promise<void>;
} {
  const erasure = createMemoryErasure(mongoose, deps);

  /**
   * Creates a new memory entry for a user
   * Throws an error if a memory with the same key already exists
   */
  async function createMemory({
    userId,
    key,
    value,
    tokenCount = 0,
    agentId,
  }: t.SetMemoryParams): Promise<t.MemoryResult> {
    try {
      if (key?.toLowerCase() === 'nothing') {
        return { ok: false };
      }

      const MemoryEntry = mongoose.models.MemoryEntry;
      /** Insert-only upsert: one round trip decides existence, unlike a find-then-create. */
      const result = await MemoryEntry.updateOne(
        { userId, key, ...partitionFilter(agentId) },
        {
          $setOnInsert: {
            value,
            tokenCount,
            ...(agentId ? { agentId } : {}),
            updated_at: new Date(),
          },
        },
        { upsert: true },
      );
      if (!result.upsertedCount) {
        throw new Error('Memory with this key already exists');
      }

      return { ok: true };
    } catch (error) {
      throw new Error(
        `Failed to create memory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Sets or updates a memory entry for a user
   */
  async function setMemory({
    userId,
    key,
    value,
    tokenCount = 0,
    agentId,
    bundled,
  }: t.SetMemoryParams): Promise<t.MemoryResult> {
    try {
      if (key?.toLowerCase() === 'nothing') {
        return { ok: false };
      }

      const MemoryEntry = mongoose.models.MemoryEntry;
      const filter = { userId, key, ...partitionFilter(agentId) };
      const fields = { tokenCount, ...(agentId ? { agentId } : {}), updated_at: new Date() };
      /** Only a write that leaves another value alone goes without a mark. */
      const added = await MemoryEntry.updateOne(
        filter,
        { $setOnInsert: { value, ...fields } },
        { upsert: true },
      );
      if (added.upsertedCount > 0) return { ok: true };
      const same = await MemoryEntry.updateOne({ ...filter, value }, { $set: fields });
      if (same.matchedCount > 0) return { ok: true };

      await erasure.mark(userId);
      await MemoryEntry.updateOne(filter, { $set: { value, ...fields } }, { upsert: true });
      erasure.settle(userId, bundled);

      return { ok: true };
    } catch (error) {
      throw new Error(
        `Failed to set memory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Deletes every stored copy of a memory key within one partition of a user
   */
  async function deleteMemory({
    userId,
    key,
    agentId,
    bundled,
  }: t.DeleteMemoryParams): Promise<t.MemoryResult> {
    try {
      const MemoryEntry = mongoose.models.MemoryEntry;
      const filter = { userId, key, ...partitionFilter(agentId) };
      if (!(await MemoryEntry.exists(filter))) return { ok: false };
      await erasure.mark(userId);
      const result = await MemoryEntry.deleteMany(filter);
      erasure.settle(userId, bundled);
      return { ok: result.deletedCount > 0 };
    } catch (error) {
      throw new Error(
        `Failed to delete memory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /** Updates an existing memory without requiring its authored key. */
  async function setMemoryById({
    userId,
    id,
    key,
    value,
    tokenCount = 0,
    agentId,
  }: t.SetMemoryByIdParams): Promise<t.SetMemoryByIdResult> {
    try {
      if (!mongoose.Types.ObjectId.isValid(id) || key?.toLowerCase() === 'nothing') {
        return { ok: false };
      }

      const MemoryEntry = mongoose.models.MemoryEntry;
      const recordFilter = { _id: id, userId, ...partitionFilter(agentId) };
      const existingMemory = (await MemoryEntry.findOne(
        recordFilter,
      ).lean()) as t.IMemoryEntryLean | null;
      if (!existingMemory) {
        return { ok: false };
      }

      let extraCopyIds: Types.ObjectId[] = [];
      if (key != null && key !== existingMemory.key) {
        const duplicate = await MemoryEntry.exists({
          userId,
          key,
          ...partitionFilter(agentId),
          _id: { $ne: existingMemory._id },
        });
        if (duplicate) {
          return { ok: false, conflict: true };
        }

        const extraCopies = (await MemoryEntry.find(
          {
            userId,
            key: existingMemory.key,
            ...partitionFilter(agentId),
            _id: { $ne: existingMemory._id },
          },
          { _id: 1 },
        ).lean()) as Pick<t.IMemoryEntryLean, '_id'>[];
        extraCopyIds = extraCopies.map(({ _id }) => _id);
      }

      const write = (match?: { key: string; value: string }) =>
        MemoryEntry.findOneAndUpdate(
          { ...recordFilter, ...match },
          {
            ...(key != null ? { key } : {}),
            value,
            tokenCount,
            updated_at: new Date(),
          },
          { returnDocument: 'after', runValidators: true },
        ).lean<t.IMemoryEntryLean>();
      /** Only a write that leaves another value alone goes without a mark. */
      let updatedMemory = await write({ key: key ?? existingMemory.key, value });
      const replaces = updatedMemory == null;
      if (replaces) {
        await erasure.mark(userId);
        updatedMemory = await write();
      }

      if (updatedMemory && extraCopyIds.length > 0) {
        try {
          await MemoryEntry.deleteMany({
            userId,
            key: existingMemory.key,
            ...partitionFilter(agentId),
            _id: { $in: extraCopyIds },
          });
        } catch (cleanupError) {
          logger.warn(
            '[setMemoryById] Extra legacy memory copies could not be removed after rename',
            cleanupError,
          );
        }
      }

      if (replaces) erasure.settle(userId);
      return updatedMemory ? { ok: true, memory: updatedMemory } : { ok: false };
    } catch (error) {
      throw new Error(
        `Failed to update memory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /** Deletes an existing memory, with every stored copy of it, without requiring its authored key. */
  async function deleteMemoryById({
    userId,
    id,
    agentId,
  }: t.MemoryByIdParams): Promise<t.MemoryResult> {
    try {
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return { ok: false };
      }

      const MemoryEntry = mongoose.models.MemoryEntry;
      const partition = { userId, ...partitionFilter(agentId) };
      const entry = (await MemoryEntry.findOne(
        { ...partition, _id: id },
        { key: 1 },
      ).lean()) as Pick<t.IMemoryEntryLean, '_id' | 'key'> | null;
      if (!entry) {
        return { ok: false };
      }

      const copies = (await MemoryEntry.find(
        { ...partition, key: entry.key },
        { _id: 1 },
      ).lean()) as Pick<t.IMemoryEntryLean, '_id'>[];
      const ids = copies.map(({ _id }) => _id);
      if (!ids.some((copy) => copy.equals(entry._id))) {
        return { ok: false };
      }
      await erasure.mark(userId);
      /** Only the copies just read are removed, never an entry written since. */
      const result = await MemoryEntry.deleteMany({ ...partition, _id: { $in: ids } });
      erasure.settle(userId);
      return { ok: result.deletedCount > 0 };
    } catch (error) {
      throw new Error(
        `Failed to delete memory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Gets all memory entries for a user across every partition
   */
  async function getAllUserMemories(
    userId: string | Types.ObjectId,
  ): Promise<t.IMemoryEntryLean[]> {
    try {
      const MemoryEntry = mongoose.models.MemoryEntry;
      return (await MemoryEntry.find({ userId }).lean()) as t.IMemoryEntryLean[];
    } catch (error) {
      throw new Error(
        `Failed to get all memories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Gets a user's memory entries for a single partition
   * (the shared personal pool when `agentId` is omitted)
   */
  async function getUserMemories({
    userId,
    agentId,
  }: t.GetUserMemoriesParams): Promise<t.IMemoryEntryLean[]> {
    try {
      const MemoryEntry = mongoose.models.MemoryEntry;
      return (await MemoryEntry.find({
        userId,
        ...partitionFilter(agentId),
      }).lean()) as t.IMemoryEntryLean[];
    } catch (error) {
      throw new Error(
        `Failed to get memories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Gets and formats a partition's memories for a user in two different formats
   */
  async function getFormattedMemories({
    userId,
    agentId,
  }: t.GetFormattedMemoriesParams): Promise<t.FormattedMemoriesResult> {
    try {
      const memories = await getUserMemories({ userId, agentId });

      if (!memories || memories.length === 0) {
        return {
          withKeys: '',
          withoutKeys: '',
          sources: [],
          totalTokens: 0,
          tokenCountsByKey: new Map<string, number>(),
        };
      }

      const sortedMemories = memories.sort(
        (a, b) => new Date(a.updated_at!).getTime() - new Date(b.updated_at!).getTime(),
      );

      const { totalTokens, tokenCountsByKey } = sortedMemories.reduce(
        (counts, memory) => {
          const tokenCount = memory.tokenCount || 0;
          counts.totalTokens += tokenCount;
          counts.tokenCountsByKey.set(memory.key, tokenCount);
          return counts;
        },
        { totalTokens: 0, tokenCountsByKey: new Map<string, number>() },
      );

      const withKeys = sortedMemories
        .map((memory, index) => {
          const date = formatDate(new Date(memory.updated_at!));
          const tokenInfo = memory.tokenCount ? ` [${memory.tokenCount} tokens]` : '';
          return `${index + 1}. [${date}]. ["key": "${memory.key}"]${tokenInfo}. ["value": "${memory.value}"]`;
        })
        .join('\n\n');

      const withoutKeys = sortedMemories
        .map((memory, index) => {
          const date = formatDate(new Date(memory.updated_at!));
          return `${index + 1}. [${date}]. ${memory.value}`;
        })
        .join('\n\n');

      const sources = memories.map(memorySource);
      return { withKeys, withoutKeys, sources, totalTokens, tokenCountsByKey };
    } catch (error) {
      logger.error('Failed to get formatted memories:', error);
      /** Keep the current error handling without presenting a read failure
       *  as an eligible, empty memory partition to prompt consumers. */
      return {
        withKeys: undefined,
        withoutKeys: undefined,
        totalTokens: 0,
        tokenCountsByKey: new Map<string, number>(),
        readFailed: true,
      };
    }
  }

  /**
   * Deletes all memory entries for a user. Only the deletion of an account calls this, after the
   * chats of the person are gone.
   */
  async function deleteAllUserMemories(userId: string | Types.ObjectId): Promise<number> {
    try {
      const MemoryEntry = mongoose.models.MemoryEntry;
      const result = await MemoryEntry.deleteMany({ userId });
      await mongoose.models.MemoryErasure?.deleteOne({ _id: String(userId) });
      return result.deletedCount;
    } catch (error) {
      throw new Error(
        `Failed to delete all user memories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  return {
    setMemory,
    createMemory,
    deleteMemory,
    setMemoryById,
    deleteMemoryById,
    getAllUserMemories,
    getUserMemories,
    getFormattedMemories,
    deleteAllUserMemories,
    getMemorySources: (userId) => getMemorySources(mongoose, userId),
    recheckMemory: (told, takeOut) => recheckMemory(mongoose, told, takeOut),
    hadMemoryErased: (userId) => hadMemoryErased(mongoose, userId),
    eraseStoredMemories: erasure.repair,
    startMemoryErasure: erasure.start,
  };
}

export type MemoryMethods = ReturnType<typeof createMemoryMethods>;
