import type { TextKey, TextVersion } from './crypto';
import { createPrivateTextCipher, createUserTextCipher, isTextKey, isUserText } from './crypto';

/**
 * What a sealed value belongs to, so that it opens nowhere else. A person's own key says already
 * whose value it is, so `v2` names neither the person nor their tenant.
 */
export type TextBinding = (version: TextVersion) => readonly string[];

/** Seals and opens at once: a key that it needs has been read. */
export interface UnlockedText {
  seal(text: string, binding: TextBinding): string;
  /** Throws where the value does not open. */
  open(sealed: string, binding: TextBinding): string;
}

/** Texts of one person and one purpose, under the deployment's key or under their own. */
export interface OwnerText extends Pick<UnlockedText, 'seal'> {
  /** Reads the person's key if one of `sealed` needs it, and fails if it cannot be read now. */
  unlock(sealed: readonly string[]): Promise<UnlockedText>;
}

/** Nothing where this process has no key to seal with. */
export type OwnerTextFactory = (userId: string) => OwnerText | undefined;

export function createOwnerText(
  sharedKey: TextKey | undefined,
  /** Nothing where the person has no key that opens. */
  findKey: () => Promise<Buffer | undefined>,
): OwnerText | undefined {
  if (!isTextKey(sharedKey)) return undefined;
  const shared = createPrivateTextCipher(sharedKey);
  const seal: UnlockedText['seal'] = (text, binding) => shared.seal(text, binding(shared.version));
  return {
    seal,
    async unlock(sealed) {
      const key = sealed.some(isUserText) ? await findKey() : undefined;
      const own = key && createUserTextCipher(key);
      return {
        seal,
        open(value, binding) {
          const cipher = isUserText(value) ? own : shared;
          if (!cipher) throw new Error('Private message text is unavailable.');
          return cipher.open(value, binding(cipher.version));
        },
      };
    },
  };
}
