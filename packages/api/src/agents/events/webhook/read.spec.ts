import { createHmac } from 'node:crypto';
import type { Signed } from './verify';
import { RECEIVED, read } from './read';
import { PREFIX, mint } from './secret';
import { webhook } from './provider';
import { check } from './verify';

const SECRET = mint();
const ID = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
const AT = 1674087231;
const NOW = AT * 1000;
const encoder = new TextEncoder();

function signature(secret: string, body: Uint8Array): string {
  const key = Buffer.from(secret.slice(PREFIX.length), 'base64');
  return `v1,${createHmac('sha256', key).update(`${ID}.${AT}.`).update(body).digest('base64')}`;
}

/** A delivery of `body` that the verifier passed. */
function passed(body: string | Uint8Array, bytes?: number): Signed {
  const raw = typeof body === 'string' ? encoder.encode(body) : body;
  const result = check(
    {
      body: raw,
      headers: {
        'webhook-id': ID,
        'webhook-timestamp': String(AT),
        'webhook-signature': signature(SECRET, raw),
      },
    },
    [SECRET],
    { now: NOW, ...(bytes != null && { bytes }) },
  );
  if (!result.ok) {
    throw new Error(`the fixture did not verify: ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

/** The specification's own example payload. */
const EXAMPLE =
  '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}';

describe('reading a verified delivery', () => {
  it("takes the payload's type and time, and shows the body as it was sent", () => {
    expect(read(passed(EXAMPLE))).toEqual({
      ok: true,
      value: {
        type: 'webhook.received',
        kind: 'contact.created',
        occurredAt: Date.parse('2022-11-03T20:26:10.344Z'),
        text: EXAMPLE,
        bytes: EXAMPLE.length,
      },
    });
    expect(RECEIVED).toBe('webhook.received');
  });

  it('dates an event by its signed attempt when the payload gives no time that reads', () => {
    for (const timestamp of [
      undefined,
      1667507170,
      '2022-11-03',
      'yesterday',
      '2022-13-45T99:99:99Z',
    ]) {
      const result = read(passed(JSON.stringify({ type: 'a.b', timestamp })));
      expect(result.ok && result.value.occurredAt).toBe(NOW);
    }
    const offset = read(passed('{"timestamp":"2022-11-03T20:26:10+02:00"}'));
    expect(offset.ok && offset.value.occurredAt).toBe(Date.parse('2022-11-03T18:26:10Z'));
  });

  it.each([
    ['absent', {}],
    ['not text', { type: 7 }],
    ['an object', { type: { name: 'a.b' } }],
    ['empty', { type: '' }],
    ['more than one word', { type: 'invoice paid' }],
    ['over 128 characters', { type: 'a'.repeat(129) }],
    ['markup', { type: '<b>paid</b>' }],
    ['led by a full stop', { type: '.paid' }],
  ])('leaves out a type that is %s', (_, payload) => {
    const result = read(passed(JSON.stringify(payload)));
    expect(result.ok && 'kind' in result.value).toBe(false);
  });

  it.each(['invoice.paid', 'a', 'deploy/prod:failed', 'ALERT_FIRING-2', 'a'.repeat(128)])(
    'takes the type %s',
    (type) => {
      const result = read(passed(JSON.stringify({ type })));
      expect(result.ok && result.value.kind).toBe(type);
    },
  );

  it.each([
    ['plain text', 'disk /dev/sda1 is 91% full'],
    ['a JSON array', '[{"type":"a.b"}]'],
    ['a JSON string', '"type"'],
    ['JSON null', 'null'],
    ['JSON cut short', '{"type":"a.b"'],
  ])('reads %s as an event with no type of its own', (_, body) => {
    expect(read(passed(body))).toEqual({
      ok: true,
      value: { type: 'webhook.received', occurredAt: NOW, text: body, bytes: body.length },
    });
  });

  it('reads an empty body as an event with nothing to show', () => {
    expect(read(passed(''))).toEqual({
      ok: true,
      value: { type: 'webhook.received', occurredAt: NOW, bytes: 0 },
    });
  });

  it('does not read a body that is not UTF-8 text', () => {
    const binary = Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d]);
    expect(read(passed(binary))).toEqual({
      ok: false,
      error: { code: 'malformed', field: 'body' },
    });
  });

  it('cuts the shown body to the excerpt limit and cleans it', () => {
    const long = read(passed(JSON.stringify({ type: 'a.b', note: 'n'.repeat(5000) })), {
      excerpt: 100,
      fanout: 10,
    });
    expect(long.ok && long.value.text?.length).toBe(100);
    expect(long.ok && long.value.text?.endsWith('…')).toBe(true);
    expect(long.ok && long.value.kind).toBe('a.b');

    const dirty = read(
      passed(
        '{"note":"token ghp_0123456789abcdefghij0123456789abcdef and\\u0000 Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"}',
      ),
    );
    const text = dirty.ok ? (dirty.value.text ?? '') : '';
    expect(text).toContain('[redacted]');
    expect(text).not.toContain('ghp_0123456789');
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz012345');

    const control = read(passed('line one\r\nline\u0007 two‮'));
    expect(control.ok && control.value.text).toBe('line one\nline two');
  });

  it('uses the default excerpt limit of 2000 characters', () => {
    const result = read(passed('x'.repeat(3000)));
    expect(result.ok && result.value.text?.length).toBe(2000);
  });

  it('leaves out the text of a body too long to clean whole, and still says how large it was', () => {
    const body = JSON.stringify({ type: 'big.one', data: 'd'.repeat(140_000) });
    expect(read(passed(body, 200_000))).toEqual({
      ok: true,
      value: { type: 'webhook.received', kind: 'big.one', occurredAt: NOW, bytes: body.length },
    });
  });

  it('reads the bytes that were verified, not what the buffer holds later', () => {
    const raw = encoder.encode(EXAMPLE);
    const result = check(
      {
        body: raw,
        headers: {
          'webhook-id': ID,
          'webhook-timestamp': String(AT),
          'webhook-signature': signature(SECRET, raw),
        },
      },
      [SECRET],
      { now: NOW },
    );
    raw.fill(0x20);
    expect(result.ok && read(result.value)).toMatchObject({
      ok: true,
      value: { kind: 'contact.created', text: EXAMPLE },
    });
  });

  it('takes nothing the verifier did not pass', () => {
    const real = passed(EXAMPLE);
    expect(() => read({ ...real })).toThrow('only a delivery that check passed');
    expect(() => read({ provider: 'webhook', digest: '', key: ID, at: NOW })).toThrow();
  });
});

describe('the webhook source', () => {
  const raw = encoder.encode(EXAMPLE);
  const inbound = {
    body: raw,
    headers: {
      'webhook-id': ID,
      'webhook-timestamp': String(AT),
      'webhook-signature': signature(SECRET, raw),
    },
  };

  it('has the three steps of a provider under its own name', () => {
    expect(webhook.name).toBe('webhook');
    expect(Object.keys(webhook).sort()).toEqual(['lifecycle', 'name', 'parse', 'verify']);
  });

  it('verifies with one secret or with the two a source holds', () => {
    const one = webhook.verify(inbound, SECRET, { now: NOW });
    expect(one.ok && one.value.key).toBe(ID);
    expect(webhook.verify(inbound, [mint(), SECRET], { now: NOW }).ok).toBe(true);
    expect(webhook.verify(inbound, mint(), { now: NOW })).toEqual({
      ok: false,
      error: { code: 'signature', reason: 'mismatch' },
    });
    expect(() => webhook.verify(inbound, '', { now: NOW })).toThrow();
    expect(() => webhook.verify(inbound, [], { now: NOW })).toThrow();
  });

  it('parses what it verified and has no install to report on', () => {
    const verified = webhook.verify(inbound, SECRET, { now: NOW });
    if (!verified.ok) {
      throw new Error('the fixture did not verify');
    }
    expect(webhook.parse(verified.value)).toMatchObject({
      ok: true,
      value: { type: 'webhook.received', kind: 'contact.created' },
    });
    expect(webhook.lifecycle(verified.value)).toBeNull();
  });
});
