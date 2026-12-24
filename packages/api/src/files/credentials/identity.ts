import { promises as fs } from 'node:fs';
import { logger } from '@librechat/data-schemas';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { SigningAlgorithm } from './cose';
import { splitChain } from './cose';

export interface SigningIdentity {
  alg: SigningAlgorithm;
  /** PEM private key. Only handed to the signing worker. */
  key: string;
  /** PEM certificates, the signing certificate first. */
  chain: string;
  notAfter: number;
}

export type IdentityProblem =
  | 'not_configured'
  | 'unreadable'
  | 'invalid_certificate'
  | 'invalid_key'
  | 'unsupported_key'
  | 'mismatch'
  | 'unsuitable_certificate'
  | 'not_yet_valid'
  | 'expired';

const PROBLEMS: Record<IdentityProblem, string> = {
  not_configured: 'IMAGE_SIGNING_KEY_PATH and IMAGE_SIGNING_CERT_PATH must both be set',
  unreadable: 'the key or certificate file cannot be read',
  invalid_certificate: 'the certificate file is not a PEM certificate',
  invalid_key: 'the key file is not an unencrypted PEM private key',
  unsupported_key: 'the key must be EC P-256, P-384 or P-521, Ed25519, or RSA of 2048 bits or more',
  mismatch: 'the key does not belong to the first certificate in the certificate file',
  unsuitable_certificate:
    'the certificate is not allowed to sign images; it must not be a certificate authority, and it needs an authority key identifier, the digital signature key usage and the email protection or document signing extended key usage',
  not_yet_valid: 'the certificate is not valid yet',
  expired: 'the certificate has expired',
};

const DAY_MS = 86_400_000;
const EXPIRY_WARNING_MS = 30 * DAY_MS;
const MAX_FILE_BYTES = 64 * 1024;
/** A file this fresh may change again without its size or time showing it, so it is read again. */
const SETTLE_MS = 2_000;

const CURVES: Record<string, SigningAlgorithm | undefined> = {
  prime256v1: 'es256',
  secp384r1: 'es384',
  secp521r1: 'es512',
};

class IdentityError extends Error {
  constructor(readonly code: IdentityProblem) {
    super(code);
  }
}

function attempt<T>(code: IdentityProblem, read: () => T): T {
  try {
    return read();
  } catch {
    throw new IdentityError(code);
  }
}

function resolveAlgorithm(key: KeyObject): SigningAlgorithm {
  const { asymmetricKeyType: type, asymmetricKeyDetails: details } = key;
  if (type === 'ed25519') {
    return 'ed25519';
  }
  if (type === 'rsa' && (details?.modulusLength ?? 0) >= 2048) {
    return 'ps256';
  }
  const curve = type === 'ec' ? CURVES[details?.namedCurve ?? ''] : undefined;
  if (!curve) {
    throw new IdentityError('unsupported_key');
  }
  return curve;
}

function parseIdentity(key: string, chain: string): SigningIdentity {
  const [certificate] = attempt('invalid_certificate', () => {
    const certificates = splitChain(chain).map((pem) => new X509Certificate(pem));
    if (certificates.length === 0) {
      throw new Error('No certificate');
    }
    return certificates;
  });
  const privateKey = attempt('invalid_key', () => createPrivateKey(key));
  const alg = resolveAlgorithm(privateKey);
  if (!certificate.checkPrivateKey(privateKey)) {
    throw new IdentityError('mismatch');
  }
  if (Date.parse(certificate.validFrom) > Date.now()) {
    throw new IdentityError('not_yet_valid');
  }
  const notAfter = Date.parse(certificate.validTo);
  if (notAfter <= Date.now()) {
    throw new IdentityError('expired');
  }
  return { alg, key, chain, notAfter };
}

async function inspect(file: string): Promise<{ version: string; settled: boolean }> {
  const stats = await fs.stat(file);
  if (!stats.isFile() || stats.size > MAX_FILE_BYTES) {
    throw new IdentityError('unreadable');
  }
  return {
    version: `${file}:${stats.ino}:${stats.size}:${stats.mtimeMs}`,
    settled: Date.now() - stats.mtimeMs > SETTLE_MS,
  };
}

export interface IdentityStore {
  /** The current key and certificate, or `null` when images cannot be signed. */
  load: () => Promise<SigningIdentity | null>;
}

/** Where the PEM files are; asked for on every load. */
export interface IdentityPaths {
  key?: string;
  chain?: string;
}

/** Whether the pair can sign, or `undefined` when there was no answer this time. */
export type TrySigning = (identity: SigningIdentity) => Promise<boolean | undefined>;

/**
 * Reads the signing key and certificate from the paths the caller names. Both files are checked again on
 * every call and read only when they changed, so a renewed pair applies without a restart. While a
 * replacement is unusable, the last good pair stays in use until it expires. Each distinct problem
 * is logged once, without paths or file contents.
 *
 * A new pair is tried once with `trySigning`. Without an answer it is asked again on the next call;
 * until then the previous pair stays in use, or the new one when there is no other.
 */
export function createIdentityStore(
  getPaths: () => IdentityPaths,
  trySigning: TrySigning,
): IdentityStore {
  let version = '';
  let problem: IdentityProblem | undefined;
  let identity: SigningIdentity | null = null;
  let warnedAt = 0;
  let tried: { key: string; chain: string; signs: boolean } | undefined;

  const refresh = async (): Promise<void> => {
    const { key: keyPath, chain: chainPath } = getPaths();
    if (!keyPath || !chainPath) {
      identity = null;
      throw new IdentityError('not_configured');
    }
    const files = await Promise.all([inspect(keyPath), inspect(chainPath)]);
    const current = files.map((file) => file.version).join('|');
    if (current === version && !problem) {
      return;
    }
    const [key, chain] = await Promise.all([
      fs.readFile(keyPath, 'utf8'),
      fs.readFile(chainPath, 'utf8'),
    ]);
    const next = parseIdentity(key, chain);
    if (tried?.key !== key || tried.chain !== chain) {
      const signs = await trySigning(next);
      tried = signs === undefined ? undefined : { key, chain, signs };
    }
    if (!tried) {
      identity = identity && identity.notAfter > Date.now() ? identity : next;
      version = '';
      return;
    }
    if (!tried.signs) {
      /* It may be in use already, when its first trial had no answer. */
      if (identity?.key === key && identity.chain === chain) {
        identity = null;
      }
      throw new IdentityError('unsuitable_certificate');
    }
    identity = next;
    version = files.every((file) => file.settled) ? current : '';
  };

  return {
    load: async () => {
      let failure: IdentityProblem | undefined;
      try {
        await refresh();
      } catch (error) {
        failure = error instanceof IdentityError ? error.code : 'unreadable';
      }
      const now = Date.now();
      if (identity && identity.notAfter <= now) {
        identity = null;
        failure ??= 'expired';
      }
      if (failure && failure !== problem) {
        logger.error(
          `[imageCredentials] ${identity ? 'Keeping the previous certificate' : 'Images are not signed'}: ${PROBLEMS[failure]} (${failure})`,
        );
      }
      problem = failure;
      if (identity && identity.notAfter - now < EXPIRY_WARNING_MS && now - warnedAt > DAY_MS) {
        warnedAt = now;
        const days = Math.ceil((identity.notAfter - now) / DAY_MS);
        logger.warn(`[imageCredentials] The signing certificate expires in ${days} day(s)`);
      }
      return identity;
    },
  };
}
