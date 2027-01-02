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
  v1?: boolean;
  serial?: number;
  usage?: string;
  address?: Uint8Array;
  host?: string;
}): string {
  const { issuer, ca, v1 = false, serial = ca ? 1 : 2, usage = EMAIL, address, host } = options;
  const extensions = [
    extension('551d13', true, ca ? seq(der(0x01, Buffer.from([0xff]))) : seq()),
    extension('551d0f', true, ca ? bits(1, 0x06) : bits(7, 0x80)),
    extension('551d0e', false, der(0x04, keyId(options.key))),
    extension('551d23', false, seq(der(0x80, keyId(issuer.publicKey)))),
    ...(ca ? [] : [extension('551d25', usage === TIME_STAMPING, seq(oid(usage)))]),
    ...(address ? [extension('551d11', false, seq(der(0x87, address)))] : []),
    ...(host ? [extension('551d11', false, seq(der(0x82, Buffer.from(host))))] : []),
  ];
  const body = v1
    ? seq(
        der(0x02, Buffer.from([serial])),
        ECDSA_SHA256,
        name(issuer.name),
        seq(time(options.from), time(options.to)),
        name(options.subject),
        options.key.export({ type: 'spki', format: 'der' }),
      )
    : seq(
        der(0xa0, der(0x02, Buffer.from([2]))),
        der(0x02, Buffer.from([serial])),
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

export interface TestCertificateDates {
  subject?: string;
  fromDays?: number;
  toDays?: number;
  from?: number;
  to?: number;
  v1?: boolean;
  keyPair?: KeyPairKeyObjectResult;
  /** Extra certificates issued for this same key and subject (e.g., renewed or cross-signed copies). */
  copies?: {
    fromDays?: number;
    toDays?: number;
    from?: number;
    to?: number;
    issuer?: { name: string; publicKey: KeyObject; privateKey: KeyObject };
  }[];
}

export interface TestIssuer {
  name: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
}

/**
 * Builds a throwaway signing key, leaf, intermediates (in file order: leaf's direct issuer first)
 * and self-signed root for chain tests.
 */
export function createTestChain(
  options: {
    leaf?: TestCertificateDates;
    intermediates?: TestCertificateDates[];
    root?: TestCertificateDates;
    now?: number;
  } = {},
): {
  key: string;
  leaf: string;
  intermediates: string[];
  copies: string[][];
  root: string;
  rootIssuer: TestIssuer;
  chain: string;
} {
  const pair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const now = options.now ?? Date.now();
  const bounds = (
    spec: { fromDays?: number; toDays?: number; from?: number; to?: number } | undefined,
    defaultFrom: number,
    defaultTo: number,
  ) => ({
    from: spec?.from ?? now + (spec?.fromDays ?? defaultFrom) * DAY_MS,
    to: spec?.to ?? now + (spec?.toDays ?? defaultTo) * DAY_MS,
  });

  let serial = 1;
  const rootPair = options.root?.keyPair ?? pair();
  const rootSubject = options.root?.subject ?? AUTHORITY;
  const rootIssuer: TestIssuer = { name: rootSubject, ...rootPair };
  const root = certify({
    issuer: rootIssuer,
    ca: true,
    v1: options.root?.v1,
    serial: serial++,
    subject: rootSubject,
    key: rootPair.publicKey,
    ...bounds(options.root, -1000, 1000),
  });

  const specs = options.intermediates ?? [];
  let issuer = rootIssuer;
  const intermediates: string[] = [];
  const copies: string[][] = [];
  for (let i = specs.length - 1; i >= 0; i--) {
    const spec = specs[i];
    const subject = spec.subject ?? `Intermediate ${i + 1}`;
    const keyPair = spec.keyPair ?? pair();
    const certIssuer = issuer;
    intermediates.unshift(
      certify({
        issuer: certIssuer,
        ca: true,
        v1: spec.v1,
        serial: serial++,
        subject,
        key: keyPair.publicKey,
        ...bounds(spec, -30, 365),
      }),
    );
    copies.unshift(
      (spec.copies ?? []).map((copy) =>
        certify({
          issuer: copy.issuer ?? certIssuer,
          ca: true,
          serial: serial++,
          subject,
          key: keyPair.publicKey,
          ...bounds(copy, -30, 365),
        }),
      ),
    );
    issuer = { name: subject, ...keyPair };
  }

  const leafPair = options.leaf?.keyPair ?? pair();
  const leaf = certify({
    issuer,
    ca: false,
    serial: serial++,
    subject: options.leaf?.subject ?? 'Test Signer',
    key: leafPair.publicKey,
    ...bounds(options.leaf, -1, 90),
  });

  return {
    key: leafPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    leaf,
    intermediates,
    copies,
    root,
    rootIssuer,
    chain: [leaf, ...intermediates].join(''),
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
