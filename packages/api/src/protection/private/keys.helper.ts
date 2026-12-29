import type { UserTextKeyMethods } from '@librechat/data-schemas';
import type { OwnerText, UnlockedText } from './owner';
import type { TextPurpose } from './keys';
import type { TextKey } from './crypto';
import { createPrivateTextCipher } from './crypto';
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

/** For tests: text under the deployment's key only, ready at once. */
export function openSharedText(key: TextKey): UnlockedText {
  const cipher = createPrivateTextCipher(key);
  return {
    seal: (text, binding) => cipher.seal(text, binding(cipher.version)),
    open: (sealed, binding) => cipher.open(sealed, binding(cipher.version)),
  };
}

/** For tests: a deployment's key, and what the same person's own key opens for one purpose. */
export const sharedKey = 'ab'.repeat(32);
export function createTestText(
  purpose: TextPurpose,
  own: Buffer | undefined = Buffer.alloc(32, 0x5c),
): OwnerText {
  const text = createOwnerText(sharedKey, async () => own && derivePurposeKey(own, purpose));
  if (!text) throw new Error('Expected a usable key');
  return text;
}

/** For tests: where the person has no key of their own. */
export const createKeylessText = (): OwnerText => {
  const text = createOwnerText(sharedKey, async () => undefined);
  if (!text) throw new Error('Expected a usable key');
  return text;
};
