import { readFile } from 'node:fs/promises';
import { createPrivateKey } from 'node:crypto';
import type { TGroundmarkIdentity } from 'librechat-data-provider';
import type { KeyObject } from 'node:crypto';

export type GroundmarkKeyErrorCode = 'key_unavailable' | 'key_invalid';

export type GroundmarkKeyResult =
  | { ok: true; value: KeyObject }
  | { ok: false; error: { code: GroundmarkKeyErrorCode; message: string } };

export type GroundmarkKeySources = {
  env?: Record<string, string | undefined>;
  readKeyFile?: (path: string) => Promise<string>;
};

/**
 * Loads an identity's private key from the environment variable or file librechat.yaml names.
 * Messages name the source but never carry key material, so they are safe to log.
 */
export async function loadGroundmarkKey(
  identity: Pick<TGroundmarkIdentity, 'id' | 'keyEnv' | 'keyFile'>,
  sources: GroundmarkKeySources = {},
): Promise<GroundmarkKeyResult> {
  const env = sources.env ?? process.env;
  const read = sources.readKeyFile ?? ((path: string) => readFile(path, 'utf8'));
  let pem: string | undefined;
  let source: string;
  if (identity.keyEnv) {
    source = `environment variable ${identity.keyEnv}`;
    pem = env[identity.keyEnv];
  } else if (identity.keyFile) {
    source = `key file ${identity.keyFile}`;
    try {
      pem = await read(identity.keyFile);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? 'read failed';
      return {
        ok: false,
        error: {
          code: 'key_unavailable',
          message: `${identity.id}: cannot read ${source} (${code})`,
        },
      };
    }
  } else {
    return {
      ok: false,
      error: { code: 'key_unavailable', message: `${identity.id}: no key source configured` },
    };
  }
  if (!pem || !pem.trim()) {
    return {
      ok: false,
      error: { code: 'key_unavailable', message: `${identity.id}: ${source} is empty or unset` },
    };
  }
  let key: KeyObject;
  try {
    /** Environment variables often carry PEM with escaped newlines. */
    key = createPrivateKey(pem.includes('\\n') ? pem.replace(/\\n/g, '\n') : pem);
  } catch {
    return {
      ok: false,
      error: { code: 'key_invalid', message: `${identity.id}: ${source} is not a PEM private key` },
    };
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    return {
      ok: false,
      error: {
        code: 'key_invalid',
        message: `${identity.id}: ${source} holds a ${key.asymmetricKeyType} key, not Ed25519`,
      },
    };
  }
  return { ok: true, value: key };
}
