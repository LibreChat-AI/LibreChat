import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/** `v1`: under the deployment's text key. `v2`: under the key of the person who wrote the text. */
export type TextVersion = 'v1' | 'v2';

export interface PrivateTextCipher {
  readonly version: TextVersion;
  seal(text: string, binding: readonly string[]): string;
  open(envelope: string, binding: readonly string[]): string;
  revision(value: readonly string[]): string;
}

/** The deployment credential key, or the key already derived from it (`deriveTextKey`). */
export type TextKey = string | Buffer;

const KEY_BYTES = 32;

export const isTextKey = (key: TextKey | undefined): key is TextKey =>
  typeof key === 'string' ? /^[a-fA-F0-9]{64}$/.test(key) : key?.length === KEY_BYTES;

/** Domain-separated from credential encryption, so a derived key opens only what its label names. */
export function deriveKey(source: TextKey, label: string, bytes: number = KEY_BYTES): Buffer {
  if (!isTextKey(source)) {
    throw new Error('Private message encryption is unavailable.');
  }
  const secret = typeof source === 'string' ? Buffer.from(source, 'hex') : source;
  return Buffer.from(hkdfSync('sha256', secret, '', label, bytes));
}

export const deriveTextKey = (hexKey: string): Buffer =>
  deriveKey(hexKey, 'librechat-owner-text-v1');

export const createTextKey = (): Buffer => randomBytes(KEY_BYTES);

/** The domain and the version are part of what is authenticated. */
export function createCipher(key: Buffer, domain: string, version: TextVersion): PrivateTextCipher {
  if (!isTextKey(key)) {
    throw new Error('Private message encryption is unavailable.');
  }
  const aad = (binding: readonly string[]) =>
    Buffer.from(JSON.stringify([`${domain}-${version}`, ...binding]));
  return {
    version,
    revision(value) {
      return createHmac('sha256', key).update(aad(value)).digest('hex').slice(0, 32);
    },
    seal(text, binding) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
      cipher.setAAD(aad(binding));
      const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return [
        version,
        nonce.toString('base64'),
        cipher.getAuthTag().toString('base64'),
        ciphertext.toString('base64'),
      ].join(':');
    },
    open(envelope, binding) {
      try {
        const [sealed, nonce, tag, ciphertext, extra] = envelope.split(':');
        if (sealed !== version || extra != null || !nonce || !tag || ciphertext == null) {
          throw new Error();
        }
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), {
          authTagLength: 16,
        });
        decipher.setAAD(aad(binding));
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([
          decipher.update(Buffer.from(ciphertext, 'base64')),
          decipher.final(),
        ]).toString('utf8');
      } catch {
        throw new Error('Private message text is unavailable.');
      }
    },
  };
}

export function createPrivateTextCipher(textKey: TextKey): PrivateTextCipher {
  const key = typeof textKey === 'string' ? deriveTextKey(textKey) : textKey;
  return createCipher(key, 'owner-text', 'v1');
}

/** For text under its writer's own key (`createUserTextKeys`). */
export const createUserTextCipher = (key: Buffer): PrivateTextCipher =>
  createCipher(key, 'owner-text', 'v2');

/** Whether a stored original needs its writer's own key to open. */
export const isUserText = (envelope: string): boolean => envelope.startsWith('v2:');
