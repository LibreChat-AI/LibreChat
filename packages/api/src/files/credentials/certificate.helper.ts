import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

const DAY_MS = 86_400_000;

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length;
  if (size < 128) {
    return Buffer.concat([Buffer.from([tag, size]), body]);
  }
  return Buffer.concat([Buffer.from([tag, 0x82, size >> 8, size & 0xff]), body]);
}

const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'));
const seq = (...parts: Uint8Array[]) => der(0x30, ...parts);
const bits = (...bytes: number[]) => der(0x03, Buffer.from(bytes));
const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'));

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
}): string {
  const { issuer, ca } = options;
  const extensions = [
    extension('551d13', true, ca ? seq(der(0x01, Buffer.from([0xff]))) : seq()),
    extension('551d0f', true, ca ? bits(1, 0x06) : bits(7, 0x80)),
    extension('551d0e', false, der(0x04, keyId(options.key))),
    extension('551d23', false, seq(der(0x80, keyId(issuer.publicKey)))),
    ...(ca ? [] : [extension('551d25', false, seq(oid('2b06010505070304')))]),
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
export function createTestIdentity(fromDays = -1, toDays = 90): { key: string; chain: string } {
  const pair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ca = pair();
  const leaf = pair();
  const issuer = { name: 'Test Authority', ...ca };
  const now = Date.now();
  const certificate = certify({
    issuer,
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
