import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  sign,
  X509Certificate,
} from 'node:crypto';
import type { KeyObject, KeyPairKeyObjectResult } from 'node:crypto';
import { splitChain } from './cose';

const DAY_MS = 86_400_000;

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length;
  if (size < 128) {
    return Buffer.concat([Buffer.from([tag, size]), body]);
  }
  const length = size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'));
const seq = (...parts: Uint8Array[]) => der(0x30, ...parts);
const bits = (...bytes: number[]) => der(0x03, Buffer.from(bytes));
const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'));
const SHA256 = seq(oid('608648016503040201'));
const AUTHORITY = 'Test Authority';
const EMAIL = '2b06010505070304';
export const SERVER_AUTH = '2b06010505070301';
const TIME_STAMPING = '2b06010505070308';

const name = (value: string) =>
  seq(
    ...['55040a', '550403'].map((type) => der(0x31, seq(oid(type), der(0x0c, Buffer.from(value))))),
  );

const time = (ms: number) =>
  der(0x18, Buffer.from(new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, '')));

const extension = (id: string, critical: boolean, value: Buffer) =>
  seq(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));

const keyId = (key: KeyObject) =>
  createHash('sha1')
    .update(key.export({ type: 'spki', format: 'der' }))
    .digest();

function certify(options: {
  subject: string;
  key: KeyObject;
  issuer: { name: string; publicKey: KeyObject; privateKey: KeyObject };
  from: number;
  to: number;
  ca: boolean;
  usage?: string;
  address?: Uint8Array;
  host?: string;
}): string {
  const { issuer, ca, usage = EMAIL, address, host } = options;
  const extensions = [
    extension('551d13', true, ca ? seq(der(0x01, Buffer.from([0xff]))) : seq()),
    extension('551d0f', true, ca ? bits(1, 0x06) : bits(7, 0x80)),
    extension('551d0e', false, der(0x04, keyId(options.key))),
    extension('551d23', false, seq(der(0x80, keyId(issuer.publicKey)))),
    ...(ca ? [] : [extension('551d25', usage === TIME_STAMPING, seq(oid(usage)))]),
    ...(address ? [extension('551d11', false, seq(der(0x87, address)))] : []),
    ...(host ? [extension('551d11', false, seq(der(0x82, Buffer.from(host))))] : []),
  ];
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([ca ? 1 : 2])),
    ECDSA_SHA256,
    name(issuer.name),
    seq(time(options.from), time(options.to)),
    name(options.subject),
    options.key.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(...extensions)),
  );
  const signature = sign('sha256', body, issuer.privateKey);
  const certificate = seq(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature));
  const lines = certificate.toString('base64').match(/.{1,64}/g) ?? [];
  return ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----', ''].join('\n');
}

/** A throwaway key and certificate chain for tests, valid from and until the given days from now. */
export function createTestIdentity(
  fromDays = -1,
  toDays = 90,
  options: {
    leaf?: KeyPairKeyObjectResult;
    usage?: string;
    address?: Uint8Array;
    host?: string;
  } = {},
): { key: string; chain: string } {
  const pair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ca = pair();
  const { leaf = pair(), usage, address, host } = options;
  const issuer = { name: AUTHORITY, ...ca };
  const now = Date.now();
  const certificate = certify({
    issuer,
    usage,
    address,
    host,
    ca: false,
    subject: 'Test Signer',
    key: leaf.publicKey,
    from: now + fromDays * DAY_MS,
    to: now + toDays * DAY_MS,
  });
  const authority = certify({
    issuer,
    ca: true,
    subject: issuer.name,
    key: ca.publicKey,
    from: now - 1000 * DAY_MS,
    to: now + 1000 * DAY_MS,
  });
  return {
    key: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    chain: certificate + authority,
  };
}

/** Answers an RFC 3161 query the way a time stamp server does, with `at` as the time it states. */
export function createTestStamp(query: Buffer, at: number): Buffer {
  const { key, chain } = createTestIdentity(-1, 90, { usage: TIME_STAMPING });
  const certificate = new X509Certificate(splitChain(chain)[0]).raw;
  const int = (value: number) => der(0x02, Buffer.from([value]));
  const set = (...parts: Uint8Array[]) => der(0x31, ...parts);
  const sha256 = (data: Uint8Array) => der(0x04, createHash('sha256').update(data).digest());
  const attribute = (id: string, value: Buffer) => seq(oid(id), set(value));

  /* The query holds a version, the hashed data and a nonce; the last two are repeated as sent. */
  const nonceStart = 7 + query[6];
  const hashed = query.subarray(5, nonceStart);
  const nonce = query.subarray(nonceStart, nonceStart + 2 + query[nonceStart + 1]);
  const info = seq(int(1), oid('2a0304'), hashed, int(1), time(at), nonce);

  const infoType = '2a864886f70d0109100104';
  const attributes = [
    attribute('2a864886f70d010903', oid(infoType)),
    attribute('2a864886f70d010904', sha256(info)),
    attribute('2a864886f70d010910022f', seq(seq(seq(sha256(certificate))))),
  ];
  const signer = seq(
    int(1),
    seq(name(AUTHORITY), int(2)),
    SHA256,
    der(0xa0, ...attributes),
    ECDSA_SHA256,
    der(0x04, sign('sha256', set(...attributes), createPrivateKey(key))),
  );
  const signed = seq(
    int(3),
    set(SHA256),
    seq(oid(infoType), der(0xa0, der(0x04, info))),
    der(0xa0, certificate),
    set(signer),
  );
  return seq(seq(int(0)), seq(oid('2a864886f70d010702'), der(0xa0, signed)));
}
