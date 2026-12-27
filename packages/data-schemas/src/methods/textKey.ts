import type { UserTextKeyRecord } from '~/models/textKey';
import { isDuplicateKeyError } from '~/utils/seed';
import { createIndexGate } from '~/utils/gate';

export interface UserTextKeyMethods {
  /** The user's sealed key, or `null` where none was made under this deployment key. */
  getUserTextKey(userId: string, sealedWith: string): Promise<string | null>;
  /** Stores a key where the user has none, and returns the stored one: the first to arrive stays. */
  addUserTextKey(record: UserTextKeyRecord): Promise<string>;
}

export function createUserTextKeyMethods(mongoose: typeof import('mongoose')): UserTextKeyMethods {
  /** The unique index decides between two first messages, also with `MONGO_AUTO_INDEX=false`. */
  const ready = createIndexGate(() => mongoose.models.UserTextKey);

  async function getUserTextKey(userId: string, sealedWith: string): Promise<string | null> {
    const found = await mongoose.models.UserTextKey.findOne({ userId, sealedWith })
      .select('sealedKey -_id')
      .lean<Pick<UserTextKeyRecord, 'sealedKey'>>();
    return found?.sealedKey ?? null;
  }

  async function addUserTextKey({
    userId,
    sealedWith,
    sealedKey,
  }: UserTextKeyRecord): Promise<string> {
    await ready();
    const add = () =>
      mongoose.models.UserTextKey.findOneAndUpdate(
        { userId, sealedWith },
        { $setOnInsert: { sealedKey } },
        { upsert: true, returnDocument: 'after' },
      ).lean<Pick<UserTextKeyRecord, 'sealedKey'>>();
    /** An upsert that loses the race can fail instead of finding the winner's record. */
    const stored = await add().catch((error: unknown) => {
      if (!isDuplicateKeyError(error)) throw error;
      return add();
    });
    if (!stored) throw new Error('A text key was not stored');
    return stored.sealedKey;
  }

  return { getUserTextKey, addUserTextKey };
}
