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
const MAX_NAME_LENGTH = 120;
/** A file this fresh may change again without its size or time showing it, so it is read again. */
const SETTLE_MS = 2_000;

interface CertificateLabel {
  /** 1-based position in the PEM certificate file. */
  place: number;
  name?: string;
}

interface LoadedIdentity {
  identity: SigningIdentity;
  /** The certificate in the signing chain with the earliest `notAfter`. */
  expiring: CertificateLabel;
}

interface IdentityFailure {
  code: IdentityProblem;
  certificate?: CertificateLabel;
}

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
  constructor(
    readonly code: IdentityProblem,
    readonly certificate?: CertificateLabel,
  ) {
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

function sanitizeName(value: string): string | undefined {
  let clean = '';
  let spaced = false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      if (!spaced) {
        clean += ' ';
        spaced = true;
      }
      continue;
    }
    clean += char;
    spaced = false;
  }
  clean = clean.trim();
  if (!clean) {
    return undefined;
  }
  return clean.length > MAX_NAME_LENGTH ? `${clean.slice(0, MAX_NAME_LENGTH - 3)}...` : clean;
}

function certificateName(certificate: X509Certificate): string | undefined {
  const fields = certificate.subject
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (const prefix of ['CN=', 'O=', 'OU=']) {
    for (const line of fields) {
      if (line.startsWith(prefix)) {
        const value = sanitizeName(line.slice(prefix.length));
        if (value) {
          return value;
        }
      }
    }
  }
  for (const field of fields) {
    const eq = field.indexOf('=');
    const value = sanitizeName(eq === -1 ? field : field.slice(eq + 1));
    if (value) {
      return value;
    }
  }
  return undefined;
}

function describeCertificate({ place, name }: CertificateLabel): string {
  return name ? `certificate ${place} ("${name}")` : `certificate ${place}`;
}

function describeProblem({ code, certificate }: IdentityFailure): string {
  if (certificate && code === 'not_yet_valid') {
    return `${describeCertificate(certificate)} in the certificate file is not valid yet`;
  }
  if (certificate && code === 'expired') {
    return `${describeCertificate(certificate)} in the certificate file has expired`;
  }
  return PROBLEMS[code];
}

function verifySignature(certificate: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return certificate.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

function isIssuedBy(certificate: X509Certificate, issuer: X509Certificate): boolean {
  return certificate.checkIssued(issuer) && verifySignature(certificate, issuer);
}

function isSelfSignedRoot(certificate: X509Certificate): boolean {
  return certificate.ca && isIssuedBy(certificate, certificate);
}

/**
 * Walks from the signing certificate (place 1) up through its issuers in the file, regardless of
 * their order. Stops before any self-signed root, because readers anchor against their own trust
 * store and an expired root in the file must not stop signing. Exact duplicates and unrelated
 * certificates outside the signing chain are ignored.
 */
function collectChain(
  certificates: X509Certificate[],
): { certificate: X509Certificate; label: CertificateLabel }[] {
  const unique: { certificate: X509Certificate; place: number }[] = [];
  const fingerprints = new Set<string>();
  for (let i = 0; i < certificates.length; i++) {
    const certificate = certificates[i];
    const fingerprint = certificate.fingerprint256;
    if (i > 0 && fingerprints.has(fingerprint)) {
      continue;
    }
    fingerprints.add(fingerprint);
    unique.push({ certificate, place: i + 1 });
  }

  const leaf = unique[0].certificate;
  const chain = [{ certificate: leaf, label: { place: 1, name: certificateName(leaf) } }];
  if (isSelfSignedRoot(leaf)) {
    return chain;
  }

  const visited = new Set<number>([0]);
  let current = leaf;
  while (true) {
    const candidates: number[] = [];
    for (let i = 1; i < unique.length; i++) {
      if (!visited.has(i) && isIssuedBy(current, unique[i].certificate)) {
        candidates.push(i);
      }
    }
    if (
      candidates.length === 0 ||
      candidates.some((i) => isSelfSignedRoot(unique[i].certificate))
    ) {
      break;
    }
    const nextIndex = candidates[0];
    visited.add(nextIndex);
    const next = unique[nextIndex];
    current = next.certificate;
    chain.push({
      certificate: current,
      label: { place: next.place, name: certificateName(current) },
    });
  }
  return chain;
}

function parseTime(certificate: X509Certificate, field: 'validFromDate' | 'validToDate'): number {
  const time = certificate[field].getTime();
  if (!Number.isFinite(time)) {
    throw new IdentityError('invalid_certificate');
  }
  return time;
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

function parseIdentity(key: string, chain: string, now: number): LoadedIdentity {
  const certificates = attempt('invalid_certificate', () => {
    const parsed = splitChain(chain).map((pem) => new X509Certificate(pem));
    if (parsed.length === 0) {
      throw new Error('No certificate');
    }
    return parsed;
  });
  const privateKey = attempt('invalid_key', () => createPrivateKey(key));
  const alg = resolveAlgorithm(privateKey);
  if (!certificates[0].checkPrivateKey(privateKey)) {
    throw new IdentityError('mismatch');
  }
  const entries = collectChain(certificates);
  let notAfter = Infinity;
  let expiring = entries[0].label;
  for (const { certificate, label } of entries) {
    if (parseTime(certificate, 'validFromDate') > now) {
      throw new IdentityError('not_yet_valid', label);
    }
    const validTo = parseTime(certificate, 'validToDate');
    if (validTo <= now) {
      throw new IdentityError('expired', label);
    }
    if (validTo < notAfter) {
      notAfter = validTo;
      expiring = label;
    }
  }
  return { identity: { alg, key, chain, notAfter }, expiring };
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
  let loaded: LoadedIdentity | null = null;
  let warnedAt = 0;
  let tried: { key: string; chain: string; refusal?: IdentityProblem } | undefined;
  let queue: Promise<void> = Promise.resolve();

  const replaceLoaded = (next: LoadedIdentity | null): void => {
    if (
      loaded?.identity.key !== next?.identity.key ||
      loaded?.identity.chain !== next?.identity.chain
    ) {
      warnedAt = 0;
    }
    loaded = next;
  };

  /** Keeps a pair in use while the new one has no answer from its trial. */
  const postpone = (next: LoadedIdentity, code: UnsignedCode, now: number): void => {
    const previous = loaded && loaded.identity.notAfter > now ? loaded : next;
    const replaced =
      previous.identity.key !== next.identity.key ||
      previous.identity.chain !== next.identity.chain;
    replaceLoaded(previous);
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
      replaceLoaded(null);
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
    const next = parseIdentity(key, chain, Date.now());
    if (tried?.key !== key || tried.chain !== chain) {
      const answer = await trySigning(next.identity);
      const refusal = answer === true ? undefined : REFUSALS[answer];
      if (answer !== true && !refusal) {
        tried = undefined;
        postpone(next, answer, Date.now());
        return;
      }
      tried = { key, chain, refusal };
    }
    if (tried.refusal) {
      /* It may be in use already, when its first trial had no answer. */
      if (loaded?.identity.key === key && loaded.identity.chain === chain) {
        replaceLoaded(null);
      }
      throw new IdentityError(tried.refusal);
    }
    replaceLoaded(next);
    version = files.every((file) => file.settled) ? current : '';
  };

  const loadOnce = async (): Promise<SigningIdentity | null> => {
    let failure: IdentityFailure | undefined;
    try {
      await refresh();
    } catch (error) {
      failure =
        error instanceof IdentityError
          ? { code: error.code, certificate: error.certificate }
          : { code: 'unreadable' };
    }
    const now = Date.now();
    if (loaded && loaded.identity.notAfter <= now) {
      const expired = loaded.expiring;
      replaceLoaded(null);
      failure ??= { code: 'expired', certificate: expired };
    }
    const certificateKey = failure?.certificate
      ? `${failure.certificate.place}:${failure.certificate.name ?? ''}`
      : '';
    const report = `${Boolean(loaded)}|${failure?.code ?? ''}|${certificateKey}|${seen}`;
    if (failure && report !== reported) {
      reported = report;
      logger.error(
        `[imageCredentials] ${loaded ? 'Keeping the previous certificate' : 'Images are not signed'}: ${describeProblem(failure)} (${failure.code})`,
      );
    }
    problem = failure?.code;
    if (!failure) {
      reported = '';
    }
    if (
      loaded &&
      loaded.identity.notAfter - now <= EXPIRY_WARNING_MS &&
      (warnedAt === 0 || now - warnedAt >= DAY_MS)
    ) {
      warnedAt = now;
      const days = Math.ceil((loaded.identity.notAfter - now) / DAY_MS);
      const subject = describeCertificate(loaded.expiring);
      const label = `${subject[0].toUpperCase()}${subject.slice(1)}`;
      logger.warn(`[imageCredentials] ${label} in the certificate file expires in ${days} day(s)`);
    }
    return loaded?.identity ?? null;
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
