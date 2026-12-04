import { createHash, createPublicKey, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/**
 * HTTP Message Signatures (RFC 9421), signing side only, and the Groundmark profile of it
 * (draft-noss-jeftovic-groundmark-core §5): Ed25519, `@method`, `@authority` and `@target-uri`
 * always covered, `content-digest` covered whenever there is a body, and `created`, `expires`,
 * `keyid` and `alg` always present.
 */

/** The longest validity window the draft lets a verifier accept. */
export const GROUNDMARK_MAX_TTL_SECONDS = 300;
const DEFAULT_TTL_SECONDS = 60;
const LABEL = 'sig1';

/** Headers the signer writes itself, which a caller may therefore not ask it to cover. */
const RESERVED_HEADERS = new Set(['signature', 'signature-input', 'content-digest']);

export type SignableRequest = {
  method: string;
  /** The absolute URL exactly as it will be sent, query string included. */
  url: string;
  /** Header values exactly as they will be sent. Names are matched case-insensitively. */
  headers?: Record<string, string>;
};

/** Signature parameters in the order they are serialized. */
export type SignatureParam = [name: string, value: string | number];

function lowerHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(headers)) {
    out[name.toLowerCase()] = value;
  }
  return out;
}

/** An RFC 8941 sf-string: printable ASCII with `\` and `"` escaped. */
function sfString(value: string): string {
  if (!/^[\x20-\x7e]*$/.test(value)) {
    throw new Error('signature parameter strings must be printable ASCII');
  }
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

function serializeParams(components: string[], params: SignatureParam[]): string {
  const list = `(${components.map((c) => sfString(c)).join(' ')})`;
  return (
    list +
    params
      .map(([name, value]) => {
        if (!/^[a-z*][a-z0-9_\-.*]*$/.test(name)) {
          throw new Error(`invalid signature parameter name ${name}`);
        }
        if (typeof value === 'number') {
          if (!Number.isSafeInteger(value)) {
            throw new Error(`signature parameter ${name} must be an integer`);
          }
          return `;${name}=${value}`;
        }
        return `;${name}=${sfString(value)}`;
      })
      .join('')
  );
}

function componentValue(
  name: string,
  url: URL,
  method: string,
  headers: Record<string, string>,
): string {
  switch (name) {
    case '@method':
      return method.toUpperCase();
    case '@authority':
      /** `URL.host` is already lowercase and omits the scheme's default port. */
      return url.host;
    case '@target-uri':
      /** The URI the request is sent to: no fragment, which never leaves the client, and no
       * userinfo. `URL.href` would keep both, and the receiver would rebuild a different URI. */
      return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
    case '@path':
      return url.pathname;
    case '@query':
      return url.search || '?';
    case '@scheme':
      return url.protocol.slice(0, -1);
    default: {
      if (name.startsWith('@')) {
        throw new Error(`unsupported derived component ${name}`);
      }
      const value = headers[name];
      if (value === undefined) {
        throw new Error(`covered header ${name} is not on the request`);
      }
      return value.trim();
    }
  }
}

/** The RFC 9421 signature base for the covered components, ending in `@signature-params`. */
export function buildSignatureBase(
  request: SignableRequest,
  components: string[],
  params: SignatureParam[],
): { base: string; paramsValue: string } {
  const url = new URL(request.url);
  const headers = lowerHeaders(request.headers);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const component of components) {
    if (component !== component.toLowerCase()) {
      throw new Error(`component ${component} must be lowercase`);
    }
    if (seen.has(component)) {
      throw new Error(`component ${component} is covered twice`);
    }
    seen.add(component);
    lines.push(`"${component}": ${componentValue(component, url, request.method, headers)}`);
  }
  const paramsValue = serializeParams(components, params);
  lines.push(`"@signature-params": ${paramsValue}`);
  return { base: lines.join('\n'), paramsValue };
}

/** Signs with Ed25519 and returns the `Signature-Input` and `Signature` field values. */
export function signMessage(options: {
  key: KeyObject;
  request: SignableRequest;
  components: string[];
  params: SignatureParam[];
  label?: string;
}): { signatureInput: string; signature: string } {
  const label = options.label ?? LABEL;
  const { base, paramsValue } = buildSignatureBase(
    options.request,
    options.components,
    options.params,
  );
  const signature = sign(null, Buffer.from(base, 'utf8'), options.key).toString('base64');
  return {
    signatureInput: `${label}=${paramsValue}`,
    signature: `${label}=:${signature}:`,
  };
}

/** RFC 9530 `Content-Digest` value, sha-256. */
export function contentDigest(body: Uint8Array | string): string {
  return `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
}

/** RFC 7638 JWK thumbprint of an Ed25519 public key, as Groundmark relying parties record it. */
export function ed25519Thumbprint(key: KeyObject): string {
  const publicKey = key.type === 'public' ? key : createPublicKey(key);
  const { x } = publicKey.export({ format: 'jwk' });
  const jwk = `{"crv":"Ed25519","kty":"OKP","x":"${x}"}`;
  return createHash('sha256').update(jwk).digest('base64url');
}

export type GroundmarkRequest = SignableRequest & {
  /** The request body exactly as it will be sent; empty or absent means no body. */
  body?: Uint8Array | string;
  /** Further headers to cover, such as any header an Action's spec lets the model set. */
  coverHeaders?: string[];
  /** Nonce the relying party issued, for the state-changing profile. */
  nonce?: string;
  /** Validity window; defaults to 60 s, at most 300 s. */
  ttlSeconds?: number;
  /** Signing time in UNIX seconds; defaults to now. */
  now?: number;
};

/** Headers to add to the outgoing request: `content-digest` when there is a body, and the
 * signature fields. */
export type GroundmarkSignatureHeaders = Record<string, string>;

/** Signs requests as one Groundmark agent identity. A key held in a KMS or HSM is another
 * implementation of this interface. */
export interface GroundmarkSigner {
  readonly domain: string;
  readonly kid?: string;
  /** RFC 7638 thumbprint of the public key, which a relying party records on account links. */
  readonly thumbprint: string;
  sign(request: GroundmarkRequest): Promise<GroundmarkSignatureHeaders>;
}

/** A signer holding an Ed25519 private key in process. */
export function createEd25519Signer(options: {
  domain: string;
  kid?: string;
  privateKey: KeyObject;
}): GroundmarkSigner {
  const { privateKey } = options;
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Groundmark signing keys must be Ed25519 private keys');
  }
  const domain = options.domain.toLowerCase().replace(/\.$/, '');
  const keyid = options.kid ? `${domain}#${options.kid}` : domain;
  return {
    domain,
    kid: options.kid,
    thumbprint: ed25519Thumbprint(privateKey),
    async sign(request) {
      const target = new URL(request.url);
      if (target.username || target.password) {
        /** HTTP clients turn URL credentials into an Authorization header the signature does
         * not cover; a signed request has no use for them. */
        throw new Error('a signed request URL must not carry credentials');
      }
      const headers = lowerHeaders(request.headers);
      for (const name of RESERVED_HEADERS) {
        if (headers[name] !== undefined) {
          throw new Error(`the request already carries a ${name} header`);
        }
      }
      const components = ['@method', '@authority', '@target-uri'];
      const added: GroundmarkSignatureHeaders = {};
      const body = request.body;
      if (body != null && body.length > 0) {
        added['content-digest'] = contentDigest(body);
        headers['content-digest'] = added['content-digest'];
        components.push('content-digest');
      }
      for (const name of request.coverHeaders ?? []) {
        const lower = name.toLowerCase();
        if (RESERVED_HEADERS.has(lower)) {
          throw new Error(`${lower} is written by the signer and cannot be supplied`);
        }
        if (!components.includes(lower)) {
          components.push(lower);
        }
      }
      const ttl = request.ttlSeconds ?? DEFAULT_TTL_SECONDS;
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > GROUNDMARK_MAX_TTL_SECONDS) {
        throw new Error(`ttlSeconds must be an integer from 1 to ${GROUNDMARK_MAX_TTL_SECONDS}`);
      }
      const created = request.now ?? Math.floor(Date.now() / 1000);
      const params: SignatureParam[] = [
        ['created', created],
        ['expires', created + ttl],
      ];
      /** A state-changing request is signed without a nonce on its first attempt, by design: core
       * §5.5.2 has the relying party issue the nonce in `Accept-Signature` on a 401, and that first
       * attempt is how the client receives it. A compliant verifier refuses it; one that skips
       * nonce checks could see it replayed until `expires`, which is why the TTL is short. */
      if (request.nonce !== undefined) {
        params.push(['nonce', request.nonce]);
      }
      params.push(['keyid', keyid], ['alg', 'ed25519']);
      const { signatureInput, signature } = signMessage({
        key: privateKey,
        request: { method: request.method, url: request.url, headers },
        components,
        params,
      });
      return { ...added, 'signature-input': signatureInput, signature };
    },
  };
}
