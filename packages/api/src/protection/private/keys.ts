import { logger } from '@librechat/data-schemas';
import type { UserTextKeyMethods } from '@librechat/data-schemas';
import { createCipher, createTextKey, deriveKey, isTextKey } from './crypto';

export interface UserTextKeyOptions {
  store: UserTextKeyMethods;
  /** The deployment credential key, which seals the stored keys. */
  getKey(): string;
}

/** The stored key of one person does not open. It stays as it is, and trying again changes nothing. */
export class BrokenTextKey extends Error {
  constructor() {
    super('Private message encryption is unavailable.');
    this.name = 'BrokenTextKey';
  }
}

/** Each person's own key for their private text, sealed in the database. */
export interface UserTextKeys {
  /** For sending: makes the key with the first text that needs it. Throws rather than replace one. */
  ensure(userId: string): Promise<Buffer>;
  /** For reading: `undefined` where there is none, or none that opens. */
  find(userId: string): Promise<Buffer | undefined>;
}

export function createUserTextKeys({ store, getKey }: UserTextKeyOptions): UserTextKeys {
  /**
   * A record names the deployment key that seals it by a digest. Under a changed deployment key
   * people get a new record, and the old one opens again if the old value returns.
   */
  const readSeal = () => {
    const deployment = getKey();
    return {
      sealedWith: deriveKey(deployment, 'librechat-user-text-key-id-v1', 8).toString('hex'),
      cipher: createCipher(
        deriveKey(deployment, 'librechat-user-text-key-v1'),
        'user-text-key',
        'v1',
      ),
    };
  };
  const unseal = (
    userId: string,
    sealedKey: string,
    { cipher, sealedWith }: ReturnType<typeof readSeal>,
  ): Buffer | undefined => {
    try {
      const key = Buffer.from(cipher.open(sealedKey, [sealedWith]), 'base64');
      if (isTextKey(key)) return key;
    } catch {
      /* Reported below, like a key of the wrong length. */
    }
    logger.warn(
      '[private text] A stored text key does not open. Its user cannot send messages with private details, and their originals stay hidden.',
      { userId, sealedWith },
    );
    return undefined;
  };
  return {
    async ensure(userId) {
      const seal = readSeal();
      const { cipher, sealedWith } = seal;
      const sealedKey =
        (await store.getUserTextKey(userId, sealedWith)) ??
        (await store.addUserTextKey({
          userId,
          sealedWith,
          sealedKey: cipher.seal(createTextKey().toString('base64'), [sealedWith]),
        }));
      const key = unseal(userId, sealedKey, seal);
      if (key == null) throw new BrokenTextKey();
      return key;
    },
    async find(userId) {
      const seal = readSeal();
      const sealedKey = await store.getUserTextKey(userId, seal.sealedWith);
      return sealedKey == null ? undefined : unseal(userId, sealedKey, seal);
    },
  };
}

/**
 * What a key made from a person's own opens: what the Responses API stores for later turns, or the
 * references to a paused schedule.
 */
export const textPurposes = ['responses', 'schedules'] as const;
export type TextPurpose = (typeof textPurposes)[number];

/** Such a key opens no original of a message, so a run may have it. */
export const derivePurposeKey = (key: Buffer, purpose: TextPurpose): Buffer =>
  deriveKey(key, `librechat-user-text-${purpose}-v1`);
