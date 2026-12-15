import { hkdfSync, createHmac, timingSafeEqual } from 'node:crypto';

const HOUR_MS = 3_600_000;
const MAX_TOKEN = 1024;
const SECRET = /^[a-f0-9]{64}$/i;
const SHAPE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
const KEY_LABEL = 'librechat:exhibit:view:v1';

/** What a view address allows: reading one version of one artifact. */
export interface ViewGrant {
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

function parseGrant(payload: string): (ViewGrant & { expires: number }) | undefined {
  const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (!Array.isArray(value)) {
    return undefined;
  }
  const [artifactId, version, expires, tenantId]: unknown[] = value;
  if (
    typeof artifactId !== 'string' ||
    typeof version !== 'number' ||
    typeof expires !== 'number' ||
    (tenantId !== null && typeof tenantId !== 'string')
  ) {
    return undefined;
  }
  return { artifactId, version, expires, ...(tenantId !== null && { tenantId }) };
}

/**
 * Signs the addresses that artifact content is loaded from. The frame that loads it has no
 * session, so the address itself is the permission. Nothing is stored: every replica derives
 * the same key.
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
  const derive = (secret: string): Buffer =>
    Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'hex'), Buffer.alloc(32), KEY_LABEL, 32));
  const signer = derive(current);
  const keys = previous && SECRET.test(previous) ? [signer, derive(previous)] : [signer];
  const mac = (key: Buffer, payload: string): Buffer =>
    createHmac('sha256', key).update(payload).digest();

  return {
    sign({ artifactId, version, tenantId }, now = Date.now()) {
      const expires = (Math.ceil(now / HOUR_MS) + 1) * HOUR_MS;
      const payload = Buffer.from(
        JSON.stringify([artifactId, version, expires, tenantId ?? null]),
      ).toString('base64url');
      return {
        token: `${payload}.${mac(signer, payload).toString('base64url')}`,
        expiresAt: new Date(expires),
      };
    },
    verify(token, now = Date.now()) {
      const match = token.length <= MAX_TOKEN ? SHAPE.exec(token) : null;
      if (!match) {
        return undefined;
      }
      const [, payload, signature] = match;
      const given = Buffer.from(signature, 'base64url');
      if (!keys.some((key) => timingSafeEqual(mac(key, payload), given))) {
        return undefined;
      }
      const grant = parseGrant(payload);
      if (!grant || grant.expires <= now) {
        return undefined;
      }
      const { artifactId, version, tenantId } = grant;
      return { artifactId, version, ...(tenantId !== undefined && { tenantId }) };
    },
  };
}
