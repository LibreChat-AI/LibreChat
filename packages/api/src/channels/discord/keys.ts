import {
  hkdfSync,
  createHmac,
  randomBytes,
  createCipheriv,
  timingSafeEqual,
  createDecipheriv,
} from 'node:crypto';
import { decryptCredential } from '~/crypto/credentials';

export type DiscordSealPurpose = 'cred' | 'inbox';
export type DiscordMacPurpose = 'route' | 'component';
export type DiscordKeyErrorCode = 'key_unavailable' | 'unknown_key' | 'malformed' | 'tampered';

/** Carries a stable code only; key material and ciphertext never reach the message. */
export class DiscordKeyError extends Error {
  constructor(readonly code: DiscordKeyErrorCode) {
    super('Discord key operation failed: ' + code);
    this.name = 'DiscordKeyError';
  }
}

export interface DiscordKeyring {
  seal(purpose: DiscordSealPurpose, plaintext: string, aad: string): string;
  open(purpose: DiscordSealPurpose, value: string, aad: string): Promise<string>;
  /** Whether a stored value was sealed with the current key, so a save can keep it as is. */
  fresh(value: string): boolean;
  mac(purpose: DiscordMacPurpose, data: string): Buffer;
  /** The MAC under every live key, current first, for values a user may still hold. */
  macs(purpose: DiscordMacPurpose, data: string): Buffer[];
  verify(purpose: DiscordMacPurpose, data: string, mac: Buffer): boolean;
}

interface Master {
  kid: string;
  subkey(purpose: DiscordSealPurpose | DiscordMacPurpose): Buffer;
}

const envelope =
  /^v4:([A-Za-z0-9_-]{11}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]*)$/;
const salt = Buffer.alloc(32);
const label = (purpose: string) => 'librechat:discord:' + purpose + ':v1';

function derive(secret: string): Master {
  const ikm = Buffer.from(secret, 'hex');
  const expand = (purpose: string) =>
    Buffer.from(hkdfSync('sha256', ikm, salt, label(purpose), 32));
  const subkeys = new Map<string, Buffer>();
  return {
    kid: expand('kid').subarray(0, 8).toString('base64url'),
    subkey(purpose) {
      let key = subkeys.get(purpose);
      if (!key) {
        key = expand(purpose);
        subkeys.set(purpose, key);
      }
      return key;
    },
  };
}

/** Unambiguous additional data for credentials of one application generation. */
export function discordCredentialScope(
  tenantId: string | undefined,
  applicationId: string,
  generation: string,
): string {
  return JSON.stringify([tenantId ?? '', applicationId, generation]);
}

/** Unambiguous additional data for the stored payload and reply of one interaction. */
export function discordInboxScope(applicationId: string, eventId: string): string {
  return JSON.stringify([applicationId, eventId]);
}

/**
 * Domain-separated subkeys of the deployment credential key. Sealed values are
 * `v4:<kid>:<iv>:<tag>:<ciphertext>` and are bound to their purpose, key and record, so a
 * ciphertext copied to another record, purpose or deployment fails to open. Values without the
 * `v4:` prefix predate this format and are read through `legacy` when the caller supplies it.
 */
export function createDiscordKeyring(deps: {
  current: () => string | undefined;
  previous?: () => string | undefined;
  legacy?: (value: string) => Promise<string>;
}): DiscordKeyring {
  const masters = new Map<string, Master>();
  function master(secret: string | undefined): Master | null {
    if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) return null;
    const id = secret.toLowerCase();
    let value = masters.get(id);
    if (!value) {
      // Only the current and the previous key are ever live.
      if (masters.size > 1) masters.clear();
      value = derive(id);
      masters.set(id, value);
    }
    return value;
  }
  function current(): Master {
    const value = master(deps.current());
    if (!value) throw new DiscordKeyError('key_unavailable');
    return value;
  }
  function readers(): Master[] {
    const previous = master(deps.previous?.());
    return previous ? [current(), previous] : [current()];
  }
  const bound = (purpose: string, kid: string, aad: string) =>
    Buffer.from('v4|' + purpose + '|' + kid + '|' + aad);
  const sign = (key: Buffer, data: string) => createHmac('sha256', key).update(data).digest();
  return {
    seal(purpose, plaintext, aad) {
      const key = current();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key.subkey(purpose), iv);
      cipher.setAAD(bound(purpose, key.kid, aad));
      const text = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const parts = [iv, cipher.getAuthTag(), text].map((part) => part.toString('base64url'));
      return 'v4:' + key.kid + ':' + parts.join(':');
    },
    async open(purpose, value, aad) {
      if (!value.startsWith('v4:')) {
        if (!deps.legacy) throw new DiscordKeyError('malformed');
        return deps.legacy(value);
      }
      const parts = envelope.exec(value);
      if (!parts) throw new DiscordKeyError('malformed');
      const [, kid, iv, tag, text] = parts;
      const key = readers().find((candidate) => candidate.kid === kid);
      if (!key) throw new DiscordKeyError('unknown_key');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key.subkey(purpose),
        Buffer.from(iv, 'base64url'),
      );
      decipher.setAAD(bound(purpose, kid, aad));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      try {
        return Buffer.concat([
          decipher.update(Buffer.from(text, 'base64url')),
          decipher.final(),
        ]).toString('utf8');
      } catch {
        throw new DiscordKeyError('tampered');
      }
    },
    fresh(value) {
      return value.startsWith('v4:' + current().kid + ':');
    },
    mac(purpose, data) {
      return sign(current().subkey(purpose), data);
    },
    macs(purpose, data) {
      return readers().map((key) => sign(key.subkey(purpose), data));
    },
    verify(purpose, data, mac) {
      if (mac.length !== 32) return false;
      // Evaluate every live key so the comparison time does not reveal which one matched.
      let valid = false;
      for (const key of readers())
        if (timingSafeEqual(sign(key.subkey(purpose), data), mac)) valid = true;
      return valid;
    },
  };
}

const earlier = /^v3:([a-f0-9]{32}):((?:[a-f0-9]{2})*)$/;

/**
 * The deployment keyring: `CREDS_KEY`, an optional `CREDS_KEY_PREVIOUS` and earlier formats.
 * A `v3:` value carries no key id and no tag, and only releases before `v4:` wrote it, so while
 * a previous key is configured it is the key that wrote every remaining `v3:` value.
 */
export function createDiscordDeploymentKeys(
  env: Record<string, string | undefined>,
): DiscordKeyring {
  return createDiscordKeyring({
    current: () => env.CREDS_KEY,
    previous: () => env.CREDS_KEY_PREVIOUS,
    legacy: async (value) => {
      const previous = env.CREDS_KEY_PREVIOUS;
      const parts = earlier.exec(value);
      if (!parts || !previous || !/^[a-f0-9]{64}$/i.test(previous)) return decryptCredential(value);
      const decipher = createDecipheriv(
        'aes-256-ctr',
        Buffer.from(previous, 'hex'),
        Buffer.from(parts[1], 'hex'),
      );
      return Buffer.concat([
        decipher.update(Buffer.from(parts[2], 'hex')),
        decipher.final(),
      ]).toString('utf8');
    },
  });
}
