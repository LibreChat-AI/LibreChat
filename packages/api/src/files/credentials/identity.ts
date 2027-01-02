import { promises as fs } from 'node:fs';
import { logger } from '@librechat/data-schemas';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { SigningAlgorithm } from './cose';
import type { UnsignedCode } from './codes';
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
  | 'chain_too_long'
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
  chain_too_long:
    'the certificates do not fit in a signature; keep only the signing certificate and its intermediate certificates in the certificate file',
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

/** Trial results that another try with the same files cannot change. */
const REFUSALS: Partial<Record<UnsignedCode, IdentityProblem>> = {
  certificate_refused: 'unsuitable_certificate',
  chain_too_long: 'chain_too_long',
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

/** `true` when the pair can sign, or why the trial did not sign. */
export type TrySigning = (identity: SigningIdentity) => Promise<true | UnsignedCode>;

/**
 * Reads the signing key and certificate from the paths the caller names. Both files are checked again on
 * every call and read only when they changed, so a renewed pair applies without a restart. While a
 * replacement is unusable, the last good pair stays in use until it expires. Each problem is
 * logged once for the same files, without paths or file contents.
 *
 * A new pair is tried with `trySigning` until it signs or is refused. Until then the previous pair
 * stays in use, or the new one when there is no other, and that is logged once for the same files.
 */
export function createIdentityStore(
  getPaths: () => IdentityPaths,
  trySigning: TrySigning,
): IdentityStore {
  let version = '';
  let problem: IdentityProblem | undefined;
  /** The files last looked at, and what was last logged, so that changed files are reported again. */
  let seen = '';
  let reported = '';
  let unchecked = '';
  let identity: SigningIdentity | null = null;
  let warnedAt = 0;
  let tried: { key: string; chain: string; refusal?: IdentityProblem } | undefined;
  let queue: Promise<void> = Promise.resolve();

  /** Keeps a pair in use while the new one has no answer from its trial. */
  const postpone = (next: SigningIdentity, code: UnsignedCode): void => {
    const previous = identity && identity.notAfter > Date.now() ? identity : next;
    const replaced = previous.key !== next.key || previous.chain !== next.chain;
    identity = previous;
    version = '';
    const report = `${replaced}|${seen}`;
    if (report === unchecked) {
      return;
    }
    unchecked = report;
    const state = replaced
      ? 'Keeping the previous certificate'
      : 'Signing with an unchecked certificate';
    logger.error(
      `[imageCredentials] ${state}: the key and certificate could not be checked (${code}). The check runs again with the next image; if this continues, check the server load and memory, or raise fileConfig.imageGeneration.contentCredentials.timeoutMs and restart`,
    );
  };

  const refresh = async (): Promise<void> => {
    const { key: keyPath, chain: chainPath } = getPaths();
    if (!keyPath || !chainPath) {
      identity = null;
      throw new IdentityError('not_configured');
    }
    const files = await Promise.all([inspect(keyPath), inspect(chainPath)]);
    const current = files.map((file) => file.version).join('|');
    seen = current;
    if (current === version && !problem) {
      return;
    }
    const [key, chain] = await Promise.all([
      fs.readFile(keyPath, 'utf8'),
      fs.readFile(chainPath, 'utf8'),
    ]);
    const next = parseIdentity(key, chain);
    if (tried?.key !== key || tried.chain !== chain) {
      const answer = await trySigning(next);
      const refusal = answer === true ? undefined : REFUSALS[answer];
      if (answer !== true && !refusal) {
        tried = undefined;
        postpone(next, answer);
        return;
      }
      tried = { key, chain, refusal };
    }
    if (tried.refusal) {
      /* It may be in use already, when its first trial had no answer. */
      if (identity?.key === key && identity.chain === chain) {
        identity = null;
      }
      throw new IdentityError(tried.refusal);
    }
    identity = next;
    version = files.every((file) => file.settled) ? current : '';
  };

  const loadOnce = async (): Promise<SigningIdentity | null> => {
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
    const report = `${failure}|${seen}`;
    if (failure && report !== reported) {
      reported = report;
      logger.error(
        `[imageCredentials] ${identity ? 'Keeping the previous certificate' : 'Images are not signed'}: ${PROBLEMS[failure]} (${failure})`,
      );
    }
    problem = failure;
    if (!failure) {
      reported = '';
    }
    if (identity && identity.notAfter - now < EXPIRY_WARNING_MS && now - warnedAt > DAY_MS) {
      warnedAt = now;
      const days = Math.ceil((identity.notAfter - now) / DAY_MS);
      logger.warn(`[imageCredentials] The signing certificate expires in ${days} day(s)`);
    }
    return identity;
  };

  return {
    load: () => {
      const next = queue.then(loadOnce, loadOnce);
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}
