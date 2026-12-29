import type { TextKey, TextVersion } from './crypto';
import { createPrivateTextCipher, createUserTextCipher, isTextKey, isUserText } from './crypto';

/**
 * What a sealed value belongs to, so that it opens nowhere else. A person's own key says already
 * whose value it is, so `v2` names neither the person nor their tenant.
 */
export type TextBinding = (version: TextVersion) => readonly string[];

export type Seal = (text: string, binding: TextBinding) => string;

/** Texts of one person and one purpose, for one request. */
export interface OwnerText {
  /**
   * Seals under the person's own key, which is made with their first text. Fails, rather than seal
   * under the deployment's key, where there is none to be had.
   */
  sealer(): Promise<Seal>;
  /** Reads the person's key if one of `sealed` needs it, and fails if it cannot be read now. */
  unlock(sealed: readonly string[]): Promise<UnlockedText>;
}

export interface UnlockedText extends Pick<OwnerText, 'sealer'> {
  /** Throws where the value does not open. */
  open(sealed: string, binding: TextBinding): string;
}

/** A person's own key for one purpose. */
export interface OwnerTextKeys {
  /** Nothing where they have none that opens. */
  find(): Promise<Buffer | undefined>;
  /** Nothing where the process that keeps the keys does not know yet how to make one for a run. */
  make(): Promise<Buffer | undefined>;
}

/** Nothing where this process has no key to seal with. */
export type OwnerTextFactory = (userId: string) => OwnerText | undefined;

export function createOwnerText(
  sharedKey: TextKey | undefined,
  keys: OwnerTextKeys,
): OwnerText | undefined {
  if (!isTextKey(sharedKey)) return undefined;
  const shared = createPrivateTextCipher(sharedKey);
  let made: ReturnType<OwnerTextKeys['make']> | undefined;
  let found: ReturnType<OwnerTextKeys['find']> | undefined;
  /** One read serves a request that opens and seals. What failed for one is tried by the other. */
  const none = () => undefined;
  const make = async () => (await found?.catch(none)) ?? keys.make();
  const find = async () => (await made?.catch(none)) ?? (found ??= keys.find());
  const sealer = async (): Promise<Seal> => {
    const key = await (made ??= make());
    const cipher = key ? createUserTextCipher(key) : shared;
    return (text, binding) => cipher.seal(text, binding(cipher.version));
  };
  return {
    sealer,
    async unlock(sealed) {
      const key = sealed.some(isUserText) ? await find() : undefined;
      const own = key && createUserTextCipher(key);
      return {
        sealer,
        open(value, binding) {
          const cipher = isUserText(value) ? own : shared;
          if (!cipher) throw new Error('Private message text is unavailable.');
          return cipher.open(value, binding(cipher.version));
        },
      };
    },
  };
}
