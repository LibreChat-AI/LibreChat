import crypto, { createHmac } from 'node:crypto';
import type { Inbound } from '../provider';
import type { Bounds } from './verify';
import { BODY_BYTES, TOLERANCE, bodyOf, check } from './verify';
import { PREFIX, bytesOf, keyOf, mint } from './secret';

/**
 * Known answers from the Standard Webhooks reference libraries' own tests
 * (libraries/javascript/src/webhook.test.ts): the signature each must produce for this secret,
 * id, time and payload. The binary one is the Go library's for every byte value in order.
 */
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const ID = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
const AT = 1614265330;
const PAYLOAD = '{"test": 2432232314}';
const SIGNATURE = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';
const BINARY = Uint8Array.from({ length: 256 }, (_, index) => index);
const BINARY_SIGNATURE = 'v1,sEcZ042G8Crqgxbybb3y0eDxQR3TcfYsk11I1XULhSI=';
/** A well-formed signature of something else, as the reference tests pad a list with. */
const DECOY = 'Ceo5qEr07ixe2NLpvHk3FH9bwy/WavXrAFQ/9tdO6mc=';

const NOW = AT * 1000;
const encoder = new TextEncoder();

function sign(secret: string, id: string, timestamp: string | number, body: string | Uint8Array) {
  const key = Buffer.from(secret.slice(PREFIX.length), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64')}`;
}

function delivery(
  overrides: Partial<Record<'id' | 'timestamp' | 'signature', string | string[] | undefined>> = {},
  body: string | Uint8Array = PAYLOAD,
): Inbound {
  const headers: Record<string, string | string[] | undefined> = {
    'webhook-id': ID,
    'webhook-timestamp': String(AT),
    'webhook-signature': SIGNATURE,
  };
  for (const [name, value] of Object.entries(overrides)) {
    headers[`webhook-${name}`] = value;
  }
  return { body: typeof body === 'string' ? encoder.encode(body) : body, headers };
}

const reasonOf = (
  inbound: Inbound,
  secrets: string[] = [SECRET],
  bounds: Bounds = { now: NOW },
) => {
  const result = check(inbound, secrets, bounds);
  if (result.ok) {
    return 'passed';
  }
  return 'reason' in result.error ? result.error.reason : result.error.code;
};

describe('a Standard Webhooks delivery', () => {
  it("passes with the reference libraries' known signature", () => {
    const result = check(delivery(), [SECRET], { now: NOW });
    expect(result).toEqual({
      ok: true,
      value: {
        provider: 'webhook',
        digest: crypto.createHash('sha256').update(PAYLOAD).digest('hex'),
        key: ID,
        at: NOW,
      },
    });
    expect(result.ok && Object.isFrozen(result.value)).toBe(true);
  });

  it('signs the body byte for byte, text or not', () => {
    expect(reasonOf(delivery({ signature: BINARY_SIGNATURE }, BINARY))).toBe('passed');
    const changed = Uint8Array.from(BINARY);
    changed[200] = 0;
    expect(reasonOf(delivery({ signature: BINARY_SIGNATURE }, changed))).toBe('mismatch');
  });

  it('reads the clock when no time is given', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW + 1000);
    try {
      expect(check(delivery(), [SECRET]).ok).toBe(true);
      clock.mockReturnValue(NOW + (TOLERANCE + 1) * 1000);
      expect(check(delivery(), [SECRET])).toEqual({
        ok: false,
        error: { code: 'signature', reason: 'stale' },
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the bytes it checked, whatever the caller does with its buffer afterwards', () => {
    const inbound = delivery();
    const result = check(inbound, [SECRET], { now: NOW });
    (inbound.body as Uint8Array).fill(0);
    expect(result.ok && Buffer.from(bodyOf(result.value) ?? []).toString()).toBe(PAYLOAD);
  });
});

describe('the three headers', () => {
  it.each(['id', 'timestamp', 'signature'] as const)('needs webhook-%s', (name) => {
    expect(reasonOf(delivery({ [name]: undefined }))).toBe('missing');
  });

  it.each(['id', 'timestamp', 'signature'] as const)(
    'does not choose between two webhook-%s headers',
    (name) => {
      const sent = delivery().headers[`webhook-${name}`] as string;
      expect(reasonOf(delivery({ [name]: [sent, sent] }))).toBe('malformed');
    },
  );

  it.each([
    ['empty', ''],
    ['one with a space', 'msg 1'],
    ['one with a line break', 'msg\n1'],
    ['one outside ASCII', 'msg_é'],
    ['one over 256 characters', 'm'.repeat(257)],
  ])('refuses an id that is %s, even correctly signed', (_, id) => {
    const signature = sign(SECRET, id, AT, PAYLOAD);
    expect(reasonOf(delivery({ id, signature }))).toBe('malformed');
  });

  it('takes an id of 256 plain characters', () => {
    const id = 'm'.repeat(256);
    expect(reasonOf(delivery({ id, signature: sign(SECRET, id, AT, PAYLOAD) }))).toBe('passed');
  });

  it('refuses an id with a full stop, which would let one signature date another delivery', () => {
    // The sender signed id `msg`, time AT - 10000, and a body that begins with a later time.
    const later = AT;
    const signature = sign(SECRET, 'msg', AT - 10_000, `${later}.rest`);
    // The same signed text, split so the later time is read as when it was sent.
    const replayed = delivery(
      { id: `msg.${AT - 10_000}`, timestamp: String(later), signature },
      'rest',
    );
    expect(reasonOf(replayed)).toBe('malformed');
  });

  it.each([
    ['empty', ''],
    ['not a number', 'now'],
    ['negative', `-${AT}`],
    ['a fraction', `${AT}.5`],
    ['in exponent form', '1e9'],
    ['padded with a zero', `0${AT}`],
    ['padded with a space', ` ${AT}`],
    ['thirteen digits', '1614265330000'],
  ])('refuses a time that is %s, even correctly signed', (_, timestamp) => {
    const signature = sign(SECRET, ID, timestamp, PAYLOAD);
    expect(reasonOf(delivery({ timestamp, signature }))).toBe('malformed');
  });
});

describe('the signature list', () => {
  it('passes when any listed v1 signature is right, wherever it stands', () => {
    const list = [`v1,${DECOY}`, `v2,${DECOY}`, SIGNATURE, `v1,${DECOY}`].join(' ');
    expect(reasonOf(delivery({ signature: list }))).toBe('passed');
  });

  it('passes over entries that do not read', () => {
    const list = ['v1', 'v1,not-base64!', ',', '', SIGNATURE].join(' ');
    expect(reasonOf(delivery({ signature: list }))).toBe('passed');
  });

  it('does not take a right signature under another scheme', () => {
    const bytes = SIGNATURE.slice('v1,'.length);
    expect(reasonOf(delivery({ signature: `v2,${bytes}` }))).toBe('version');
    expect(reasonOf(delivery({ signature: `v1a,${bytes} v2a,${bytes}` }))).toBe('version');
  });

  it.each([
    ['nothing', ''],
    ['no scheme', SIGNATURE.slice('v1,'.length)],
    ['a comma alone', ','],
    ['a signature and no scheme', `,${DECOY}`],
    ['a scheme and no signature', 'v1,'],
    ['text that is not base64', 'v1,not-base64!'],
    ['31 bytes', `v1,${Buffer.alloc(31, 7).toString('base64')}`],
    ['33 bytes', `v1,${Buffer.alloc(33, 7).toString('base64')}`],
  ])('refuses a list holding %s as malformed', (_, signature) => {
    expect(reasonOf(delivery({ signature }))).toBe('malformed');
  });

  it('takes only the one spelling of a signature', () => {
    const bytes = SIGNATURE.slice('v1,'.length);
    expect(reasonOf(delivery({ signature: `v1,${bytes.replace(/=+$/, '')}` }))).toBe('malformed');
    const urlSafe = Buffer.from(bytes, 'base64').toString('base64url');
    expect(urlSafe).not.toBe(bytes);
    expect(reasonOf(delivery({ signature: `v1,${urlSafe}` }))).toBe('malformed');
    expect(reasonOf(delivery({ signature: `V1,${bytes}` }))).toBe('version');
  });

  it.each([
    ['another secret', delivery(), [mint()]],
    ['another body', delivery({}, '{"test": 2432232315}'), [SECRET]],
    ['another id', delivery({ id: 'msg_other' }), [SECRET]],
    ['another time', delivery({ timestamp: String(AT + 1) }), [SECRET]],
  ])('refuses a signature made for %s', (_, inbound, secrets) => {
    expect(reasonOf(inbound, secrets)).toBe('mismatch');
  });

  it('compares every listed signature with every secret, in constant time, with no early exit', () => {
    const next = mint();
    const list = [SIGNATURE, `v1,${DECOY}`, `v1,${DECOY}`].join(' ');
    const compare = jest.spyOn(crypto, 'timingSafeEqual');
    try {
      expect(reasonOf(delivery({ signature: list }), [SECRET, next])).toBe('passed');
      expect(compare).toHaveBeenCalledTimes(6);
    } finally {
      compare.mockRestore();
    }
  });
});

describe('a source that is replacing its secret', () => {
  const next = mint();

  it('passes a delivery signed with either secret it holds', () => {
    expect(reasonOf(delivery(), [next, SECRET])).toBe('passed');
    expect(reasonOf(delivery({ signature: sign(next, ID, AT, PAYLOAD) }), [SECRET, next])).toBe(
      'passed',
    );
  });

  it('passes a delivery the sender signed with both, holding only the new one', () => {
    const both = `${SIGNATURE} ${sign(next, ID, AT, PAYLOAD)}`;
    expect(reasonOf(delivery({ signature: both }), [next])).toBe('passed');
  });

  it('refuses a delivery signed with a secret it has retired', () => {
    expect(reasonOf(delivery(), [next, mint()])).toBe('mismatch');
  });
});

describe('the signed time', () => {
  const at = (seconds: number, bounds: { tolerance?: number } = {}) =>
    reasonOf(delivery(), [SECRET], { now: seconds * 1000, ...bounds });

  it('allows five minutes either way by default, to the second', () => {
    expect(TOLERANCE).toBe(300);
    expect(at(AT + 300)).toBe('passed');
    expect(at(AT + 301)).toBe('stale');
    expect(at(AT - 300)).toBe('passed');
    expect(at(AT - 301)).toBe('early');
  });

  it('uses the tolerance it is given', () => {
    expect(at(AT + 61, { tolerance: 60 })).toBe('stale');
    expect(at(AT + 60, { tolerance: 60 })).toBe('passed');
    expect(at(AT - 61, { tolerance: 60 })).toBe('early');
    expect(at(AT + 3600, { tolerance: 3600 })).toBe('passed');
  });

  it('judges the time only of a delivery whose signature holds', () => {
    const old = { now: (AT + 86_400) * 1000 };
    expect(reasonOf(delivery(), [SECRET], old)).toBe('stale');
    expect(reasonOf(delivery(), [mint()], old)).toBe('mismatch');
    expect(reasonOf(delivery({ signature: `v1,${DECOY}` }), [SECRET], old)).toBe('mismatch');
  });
});

describe('the body bound', () => {
  it('refuses a body over the bound before reading any header', () => {
    const body = new Uint8Array(BODY_BYTES + 1);
    expect(check({ body, headers: {} }, [SECRET], { now: NOW })).toEqual({
      ok: false,
      error: { code: 'oversize', limit: 262_144 },
    });
  });

  it('checks a body exactly at the bound it is given', () => {
    const body = 'x'.repeat(64);
    const signature = sign(SECRET, ID, AT, body);
    expect(reasonOf(delivery({ signature }, body), [SECRET], { now: NOW, bytes: 64 })).toBe(
      'passed',
    );
    expect(check(delivery({ signature }, body), [SECRET], { now: NOW, bytes: 63 })).toEqual({
      ok: false,
      error: { code: 'oversize', limit: 63 },
    });
  });
});

describe('the secrets a caller hands over', () => {
  it.each([
    ['none', []],
    ['three', [SECRET, mint(), mint()]],
    ['one without the prefix', [SECRET.slice(PREFIX.length)]],
    ['one that is not base64', ['whsec_not base64 at all, but long enough']],
    ['one of 23 bytes', [`whsec_${Buffer.alloc(23, 1).toString('base64')}`]],
    ['one of 65 bytes', [`whsec_${Buffer.alloc(65, 1).toString('base64')}`]],
    ['a good one beside a bad one', [SECRET, 'whsec_']],
  ])('throws for %s', (_, secrets) => {
    expect(() => check(delivery(), secrets, { now: NOW })).toThrow(/webhook/);
  });

  it('never puts a secret or the signature it expected in an error or a refusal', () => {
    const secret = mint();
    const expected = sign(secret, ID, AT, PAYLOAD).slice('v1,'.length);
    const refusals = [
      check(delivery(), [secret], { now: NOW }),
      check(delivery({ signature: `v2,${DECOY}` }), [secret], { now: NOW }),
      check(delivery({ id: undefined }), [secret], { now: NOW }),
      check(delivery({ signature: sign(secret, ID, AT, PAYLOAD) }), [secret], { now: 0 }),
    ];
    for (const refusal of refusals) {
      expect(refusal.ok).toBe(false);
      const text = JSON.stringify(refusal);
      expect(text).not.toContain(secret.slice(PREFIX.length));
      expect(text).not.toContain(expected);
    }
    const bad = `whsec_${Buffer.alloc(23, 9).toString('base64')}`;
    let message = '';
    try {
      check(delivery(), [bad], { now: NOW });
    } catch (error) {
      message = String((error as Error).message) + String((error as Error).stack);
    }
    expect(message).toContain('whsec_ followed by');
    expect(message).not.toContain(bad.slice(PREFIX.length));
  });
});

describe('a whsec_ secret', () => {
  it('holds the bytes after its prefix', () => {
    expect(keyOf(SECRET)).toEqual(Buffer.from('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'base64'));
    expect(keyOf(SECRET)?.length).toBe(24);
  });

  it.each([
    ['no prefix', 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'],
    ['another prefix', 'whsk_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'],
    ['six other characters before a whole key', `secret${Buffer.alloc(32, 1).toString('base64')}`],
    ['nothing after the prefix', 'whsec_'],
    ['23 bytes', `whsec_${Buffer.alloc(23, 1).toString('base64')}`],
    ['65 bytes', `whsec_${Buffer.alloc(65, 1).toString('base64')}`],
    ['URL-safe base64', `whsec_${Buffer.alloc(32, 0xfb).toString('base64url')}`],
    ['unpadded base64', `whsec_${Buffer.alloc(25, 1).toString('base64').replace(/=+$/, '')}`],
    ['a line break in it', 'whsec_MfKQ9r8GKYqrTwjU\nPD8ILPZIo2LaLaSw'],
  ])('is not one with %s', (_, secret) => {
    expect(keyOf(secret)).toBeNull();
  });

  it('accepts 24 and 64 bytes, the two ends the specification gives', () => {
    expect(keyOf(`whsec_${Buffer.alloc(24, 1).toString('base64')}`)?.length).toBe(24);
    expect(keyOf(`whsec_${Buffer.alloc(64, 1).toString('base64')}`)?.length).toBe(64);
  });

  it('reads base64 only in its one canonical spelling', () => {
    expect(bytesOf('AAAA')).toEqual(Buffer.alloc(3));
    // `AB==` and `AA==` decode to the same byte in a lenient reader; only one is canonical.
    expect(bytesOf('AA==')).toEqual(Buffer.alloc(1));
    expect(bytesOf('AB==')).toBeNull();
    expect(bytesOf('AAA')).toBeNull();
    expect(bytesOf('AAAA\n')).toBeNull();
    expect(bytesOf('-_-_')).toBeNull();
    expect(bytesOf('+/+/')).toEqual(Buffer.from([0xfb, 0xff, 0xbf]));
  });

  it('is minted random, 32 bytes unless asked, and reads back as a key', () => {
    const first = mint();
    const second = mint();
    expect(first).not.toBe(second);
    expect(first.startsWith('whsec_')).toBe(true);
    expect(keyOf(first)?.length).toBe(32);
    expect(keyOf(mint(24))?.length).toBe(24);
    expect(keyOf(mint(64))?.length).toBe(64);
  });

  it.each([23, 65, 0, 32.5, Number.NaN])('is not minted with %s bytes', (bytes) => {
    expect(() => mint(bytes)).toThrow('24 to 64 bytes');
  });
});
