import {
  constants,
  createHash,
  createPrivateKey,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export type SigningAlgorithm = 'es256' | 'es384' | 'es512' | 'ps256' | 'ed25519';

/** The PEM certificates in `pem`, in file order. */
export function splitChain(pem: string): string[] {
  const end = '-----END CERTIFICATE-----';
  return pem
    .split('-----BEGIN CERTIFICATE-----')
    .slice(1)
    .map((part) => `-----BEGIN CERTIFICATE-----${part.split(end, 1)[0]}${end}`);
}

/** COSE algorithm ids (RFC 9053) and the digest Node signs with. */
const ALGORITHMS: Record<SigningAlgorithm, { id: number; digest: string | null }> = {
  es256: { id: -7, digest: 'sha256' },
  es384: { id: -35, digest: 'sha384' },
  es512: { id: -36, digest: 'sha512' },
  ps256: { id: -37, digest: 'sha256' },
  ed25519: { id: -8, digest: null },
};

const X5CHAIN_HEADER = 33;
const CBOR_NULL = Buffer.from([0xf6]);
const COSE_SIGN1_TAG = Buffer.from([0xd2]);
/** Space kept for the signature, the certificates and the time stamp. */
const RESERVED_BYTES = 20_000;
export const DOES_NOT_FIT = 'Signature does not fit the reserved size';
/** Padding this long always has a three-byte CBOR length, which keeps the total exact. */
const MIN_PADDING = 300;

function cborHead(major: number, value: number): Buffer {
  const type = major << 5;
  if (value < 24) {
    return Buffer.from([type | value]);
  }
  if (value < 0x100) {
    return Buffer.from([type | 24, value]);
  }
  if (value < 0x10000) {
    return Buffer.from([type | 25, value >> 8, value & 0xff]);
  }
  const head = Buffer.alloc(5);
  head[0] = type | 26;
  head.writeUInt32BE(value, 1);
  return head;
}

const cborBytes = (value: Uint8Array): Buffer => Buffer.concat([cborHead(2, value.length), value]);

const cborText = (value: string): Buffer => {
  const bytes = Buffer.from(value);
  return Buffer.concat([cborHead(3, bytes.length), bytes]);
};

const cborArray = (...items: Buffer[]): Buffer =>
  Buffer.concat([cborHead(4, items.length), ...items]);

const cborMap = (...entries: [Buffer, Buffer][]): Buffer =>
  Buffer.concat([cborHead(5, entries.length), ...entries.flat()]);

/** Largest reply read from a time stamp server. */
const MAX_STAMP_BYTES = 64 * 1024;
const SHA256_IDENTIFIER = Buffer.from('300d06096086480165030402010500', 'hex');

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  if (body.length > 127) {
    throw new Error('Time stamp query is too long');
  }
  return Buffer.concat([Buffer.from([tag, body.length]), body]);
}

/** Where the DER value at `offset` has its content and its end; throws when it does not fit. */
function readDer(data: Buffer, offset: number): { start: number; end: number } {
  let length = data.readUInt8(offset + 1);
  let start = offset + 2;
  if (length & 0x80) {
    const size = length & 0x7f;
    length = data.readUIntBE(start, size);
    start += size;
  }
  const end = start + length;
  if (end > data.length) {
    throw new Error('Time stamp reply is cut off');
  }
  return { start, end };
}

export interface StampReply {
  ok: boolean;
  body: AsyncIterable<Uint8Array> | null;
}

/** Posts a query to the time stamp server; the caller supplies the only network access. */
export type StampRequest = (query: Buffer) => Promise<StampReply>;

/** Asks for an RFC 3161 time stamp over `data` and returns the token. */
async function requestStamp(data: Buffer, request: StampRequest): Promise<Buffer> {
  const nonce = randomBytes(8);
  nonce[0] = (nonce[0] & 0x7f) | 1;
  const digest = createHash('sha256').update(data).digest();
  const reply = await request(
    der(
      0x30,
      der(0x02, Buffer.from([1])),
      der(0x30, SHA256_IDENTIFIER, der(0x04, digest)),
      der(0x02, nonce),
      der(0x01, Buffer.from([0xff])),
    ),
  );
  if (!reply.ok || !reply.body) {
    throw new Error('Time stamp server refused the request');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of reply.body) {
    size += chunk.length;
    if (size > MAX_STAMP_BYTES) {
      throw new Error('Time stamp reply is too large');
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const outer = readDer(body, 0);
  const status = readDer(body, outer.start);
  const code = readDer(body, status.start);
  /** 0 is granted, 1 is granted with changes; anything else carries no token. */
  if (body[code.start] > 1 || status.end >= outer.end) {
    throw new Error('Time stamp server refused the request');
  }
  return body.subarray(status.end, readDer(body, status.end).end);
}

export interface CoseSigner {
  alg: string;
  reserveSize: number;
  sign: (claim: Uint8Array) => Promise<Uint8Array<ArrayBuffer>>;
}

function signingOptions(alg: SigningAlgorithm, key: KeyObject) {
  return alg === 'ps256'
    ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }
    : { key, dsaEncoding: 'ieee-p1363' as const };
}

/**
 * Builds the signer the C2PA module calls: it returns a complete COSE_Sign1 structure, padded to
 * the reserved size. With `stamp`, the signature carries a time stamp (`sigTst2`, C2PA 2.4
 * section 10.3.2.5); a stamp that cannot be had is reported and left out.
 */
export function createCoseSigner(options: {
  alg: SigningAlgorithm;
  key: string;
  chain: string;
  stamp?: StampRequest;
  onStamp?: (ok: boolean) => void;
}): CoseSigner {
  const { id, digest } = ALGORITHMS[options.alg];
  const signing = signingOptions(options.alg, createPrivateKey(options.key));
  const chain = splitChain(options.chain).map((pem) => cborBytes(new X509Certificate(pem).raw));
  const header = cborBytes(
    cborMap(
      [cborHead(0, 1), cborHead(1, -1 - id)],
      [cborHead(0, X5CHAIN_HEADER), chain.length > 1 ? cborArray(...chain) : chain[0]],
    ),
  );
  const toBeSigned = (context: string, payload: Uint8Array): Buffer =>
    cborArray(cborText(context), header, cborBytes(Buffer.alloc(0)), cborBytes(payload));

  return {
    alg: options.alg,
    reserveSize: RESERVED_BYTES,
    sign: async (claim) => {
      const signature = cborBytes(sign(digest, toBeSigned('Signature1', claim), signing));
      const unprotected: [Buffer, Buffer][] = [];
      if (options.stamp) {
        try {
          const token = await requestStamp(
            toBeSigned('CounterSignature', signature),
            options.stamp,
          );
          const tokens = cborArray(cborMap([cborText('val'), cborBytes(token)]));
          unprotected.push([cborText('sigTst2'), cborMap([cborText('tstTokens'), tokens])]);
          options.onStamp?.(true);
        } catch {
          options.onStamp?.(false);
        }
      }
      const build = (padding: number): Buffer =>
        Buffer.concat([
          COSE_SIGN1_TAG,
          cborHead(4, 4),
          header,
          cborMap(...unprotected, [cborText('pad'), cborBytes(Buffer.alloc(padding))]),
          CBOR_NULL,
          signature,
        ]);
      const padding = RESERVED_BYTES - build(0).length - 2;
      if (padding < MIN_PADDING) {
        throw new Error(DOES_NOT_FIT);
      }
      return new Uint8Array(build(padding));
    },
  };
}
