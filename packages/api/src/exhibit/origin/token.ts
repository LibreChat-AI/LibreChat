import {
  hkdfSync,
  createHmac,
  createCipheriv,
  timingSafeEqual,
  createDecipheriv,
} from 'node:crypto';

const HOUR_MS = 3_600_000;
const MAX_TOKEN = 1024;
const SECRET = /^[a-f0-9]{64}$/i;
const SHAPE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
const CIPHER = 'aes-256-ctr';
const IV_BYTES = 16;
const KEY_LABEL = 'librechat:exhibit:view:v2';

/** What a view address allows: one person reads one version of one artifact. */
export interface ViewGrant {
  /** Who the address was made for. Whether that person may still read it is asked again. */
  userId: string;
  /** What `credentialsOf` said for that person. A new password ends the address. */
  credentials: number;
  artifactId: string;
  version: number;
  tenantId?: string;
}

export interface SignedView {
  token: string;
  expiresAt: Date;
}

export interface ViewTokens {
  sign: (grant: ViewGrant, now?: number) => SignedView;
  /** The grant, or nothing when the token is forged, damaged or expired. */
  verify: (token: string, now?: number) => ViewGrant | undefined;
}

interface Keys {
  cipher: Buffer;
  mac: Buffer;
}

function parseGrant(payload: Buffer): (ViewGrant & { expires: number }) | undefined {
  const value: unknown = JSON.parse(payload.toString('utf8'));
  if (!Array.isArray(value)) {
    return undefined;
  }
  const [artifactId, version, expires, tenantId, userId, credentials]: unknown[] = value;
  if (
    typeof artifactId !== 'string' ||
    typeof version !== 'number' ||
    typeof expires !== 'number' ||
    typeof userId !== 'string' ||
    typeof credentials !== 'number' ||
    (tenantId !== null && typeof tenantId !== 'string')
  ) {
    return undefined;
  }
  return {
    userId,
    credentials,
    artifactId,
    version,
    expires,
    ...(tenantId !== null && { tenantId }),
  };
}

/**
 * Signs the addresses that artifact content is loaded from. The frame that loads it has no
 * session, so the address says who it was made for. Nothing is stored: every replica derives the
 * same keys.
 *
 * The artifact can read its own address and must not learn who looks at it, so the content is
 * encrypted. The signature of the plain text is also the start value of the encryption (as in
 * SIV, RFC 5297): the same content gives the same address and no start value is used for two.
 *
 * The expiry is rounded up to an hour and one more is added. Addresses handed out within the
 * same hour are therefore identical, which lets the browser reuse what it has cached.
 */
export function createViewTokens(secrets: {
  current?: string;
  /** Still accepted after a rotation, never used to sign. */
  previous?: string;
}): ViewTokens | undefined {
  const { current, previous } = secrets;
  if (!current || !SECRET.test(current)) {
    return undefined;
  }
  const derive = (secret: string): Keys => {
    const bytes = Buffer.from(
      hkdfSync('sha256', Buffer.from(secret, 'hex'), Buffer.alloc(32), KEY_LABEL, 64),
    );
    return { cipher: bytes.subarray(0, 32), mac: bytes.subarray(32) };
  };
  const signer = derive(current);
  const keys = previous && SECRET.test(previous) ? [signer, derive(previous)] : [signer];
  const sealOf = ({ mac }: Keys, payload: Buffer): Buffer =>
    createHmac('sha256', mac).update(payload).digest();
  const open = ({ cipher }: Keys, sealed: Buffer, seal: Buffer): Buffer => {
    const decipher = createDecipheriv(CIPHER, cipher, seal.subarray(0, IV_BYTES));
    return Buffer.concat([decipher.update(sealed), decipher.final()]);
  };

  return {
    sign({ userId, credentials, artifactId, version, tenantId }, now = Date.now()) {
      const expires = (Math.ceil(now / HOUR_MS) + 1) * HOUR_MS;
      const payload = Buffer.from(
        JSON.stringify([artifactId, version, expires, tenantId ?? null, userId, credentials]),
      );
      const seal = sealOf(signer, payload);
      const cipher = createCipheriv(CIPHER, signer.cipher, seal.subarray(0, IV_BYTES));
      const sealed = Buffer.concat([cipher.update(payload), cipher.final()]);
      return {
        token: `${sealed.toString('base64url')}.${seal.toString('base64url')}`,
        expiresAt: new Date(expires),
      };
    },
    verify(token, now = Date.now()) {
      const match = token.length <= MAX_TOKEN ? SHAPE.exec(token) : null;
      if (!match) {
        return undefined;
      }
      const [sealed, seal] = [match[1], match[2]].map((part) => Buffer.from(part, 'base64url'));
      /** Nothing is made of the text before its signature is known to be ours. */
      const payload = keys
        .map((key) => ({ key, text: open(key, sealed, seal) }))
        .find(({ key, text }) => timingSafeEqual(sealOf(key, text), seal))?.text;
      const grant = payload && parseGrant(payload);
      if (!grant || grant.expires <= now) {
        return undefined;
      }
      const { expires: _expires, ...rest } = grant;
      return rest;
    },
  };
}
