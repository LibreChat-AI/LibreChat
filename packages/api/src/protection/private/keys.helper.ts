import type { UserTextKeyMethods } from '@librechat/data-schemas';
import type { OwnerText, UnlockedText } from './owner';
import type { TextPurpose } from './keys';
import type { TextKey } from './crypto';
import { createPrivateTextCipher, createUserTextCipher, isUserText } from './crypto';
import { createOwnerText } from './owner';
import { derivePurposeKey } from './keys';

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

/** For tests: a deployment's key, and a person's own as it was made. */
export const sharedKey = 'ab'.repeat(32);
const personalKey = Buffer.alloc(32, 0x5c);

/** For tests: texts of a person whose own key is known. */
export function createTestText(
  purpose: TextPurpose,
  { own = personalKey, shared = sharedKey }: { own?: Buffer; shared?: TextKey } = {},
): OwnerText {
  const key = async () => derivePurposeKey(own, purpose);
  const text = createOwnerText(shared, { find: key, make: key });
  if (!text) throw new Error('Expected a usable key');
  return text;
}

/** For tests: where the person has no key of their own, and none can be made. */
export function createKeylessText(shared: TextKey = sharedKey): OwnerText {
  const text = createOwnerText(shared, {
    find: async () => undefined,
    make: () => Promise.reject(new Error('no key')),
  });
  if (!text) throw new Error('Expected a usable key');
  return text;
}

/** For tests: ready at once. */
export function openTestText(shared: TextKey = sharedKey, person = personalKey): UnlockedText {
  const old = createPrivateTextCipher(shared);
  const own = createUserTextCipher(derivePurposeKey(person, 'responses'));
  return {
    sealer: createTestText('responses', { shared, own: person }).sealer,
    open(value, binding) {
      const cipher = isUserText(value) ? own : old;
      return cipher.open(value, binding(cipher.version));
    },
  };
}
