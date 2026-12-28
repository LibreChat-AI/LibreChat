import type { UserTextKeyMethods } from '@librechat/data-schemas';

type Row = Parameters<UserTextKeyMethods['addUserTextKey']>[0];

/** For tests: keeps text keys as the database does, where the first one to arrive stays. */
export function createMemoryTextKeys(rows: Row[] = []): UserTextKeyMethods {
  const find = (userId: string, sealedWith: string) =>
    rows.find((row) => row.userId === userId && row.sealedWith === sealedWith);
  return {
    getUserTextKey: async (userId, sealedWith) => find(userId, sealedWith)?.sealedKey ?? null,
    addUserTextKey: async (row) => {
      const kept = find(row.userId, row.sealedWith);
      if (!kept) rows.push(row);
      return (kept ?? row).sealedKey;
    },
  };
}
