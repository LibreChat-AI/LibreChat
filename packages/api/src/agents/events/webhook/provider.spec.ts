import { createHmac } from 'node:crypto';
import { AGENT_EVENT_TYPES } from 'librechat-data-provider';
import type { Connection } from 'librechat-data-provider';
import type { Held } from '@librechat/data-schemas';
import type { Admission, Inbound, Source } from '../provider';
import type { PullRequestFetch } from '~/pulls/shared';
import { resolveWebhook, WEBHOOK_DEFAULTS } from './settings';
import { entries as listed, providers } from '../providers';
import { PREFIX, mint } from './secret';
import { identity } from './delivery';
import { webhook } from './provider';

const SECRET = mint();
const OTHER = mint();
const ID = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
const AT = 1_795_000_000;
const NOW = AT * 1000;
const ADDRESS = 'conn_0b7c1a52-6d1e-4f7a-9a51-2f3c4d5e6f70';
const BODY = '{"type":"invoice.paid","data":{"id":"in_1"}}';
const encoder = new TextEncoder();

const fetch: PullRequestFetch = async () => {
  throw new Error('a webhook source asks nothing of anyone');
};

function signed(secret: string, body = BODY, at = AT, id = ID): Inbound {
  const raw = encoder.encode(body);
  const key = Buffer.from(secret.slice(PREFIX.length), 'base64');
  const mac = createHmac('sha256', key).update(`${id}.${at}.`).update(raw).digest('base64');
  return {
    body: raw,
    headers: {
      'webhook-id': id,
      'webhook-timestamp': String(at),
      'webhook-signature': `v1,${mac}`,
    },
    address: ADDRESS,
  };
}

const source = (status: Connection['status'] = 'active', id = ADDRESS): Connection => ({
  id,
  tenantId: 'tenant_a',
  provider: 'webhook',
  installation: id,
  account: { id, name: 'Billing alerts' },
  name: 'Billing alerts',
  status,
  createdBy: 'user_owner',
});

function opened(held: Held | null, settings = WEBHOOK_DEFAULTS, now = NOW) {
  const secrets = jest.fn(async (_id: string) => held);
  const opened: Source = webhook.open(settings, { fetch, now: () => now, secrets });
  return { secrets, opened };
}

async function admitted(opened: Source, inbound: Inbound): Promise<Admission> {
  const admission = await opened.admit(inbound);
  if (admission == null) throw new Error('the fixture was not admitted');
  return admission;
}

describe('the webhook provider', () => {
  it('is listed under its stored name, with the one event a source sends', () => {
    expect(providers.webhook).toBe(webhook);
    expect(webhook.entries).toEqual({
      'webhook.received': { provider: 'webhook', event: 'webhook', action: 'received' },
    });
    expect(Object.keys(listed).sort()).toEqual([...AGENT_EVENT_TYPES].sort());
  });

  it('answers a delivery it takes with a 200, names nobody and is about no item', () => {
    expect(webhook.accepted).toBe(200);
    expect(webhook.actorless).toEqual(['webhook.received']);
    expect(webhook.itemless).toEqual(['webhook.received']);
    expect(webhook.installs).toBeUndefined();
    expect(webhook.lifecycle).toBeUndefined();
    expect(webhook.callback).toBeUndefined();
    expect(webhook.reference).toBeUndefined();
  });

  it('reads nothing from a body handed to it without the id its signature covers', () => {
    expect(webhook.read('webhook', { type: 'invoice.paid' })).toEqual({
      ok: false,
      error: { code: 'ignored', reason: 'item' },
    });
  });

  it('parses what it verified into one event about the delivery itself', () => {
    const verdict = webhook.verify(signed(SECRET, BODY, Math.floor(Date.now() / 1000)), SECRET);
    if (!verdict.ok) throw new Error('the fixture did not verify');
    const outcome = webhook.parse(verdict.value);
    expect(outcome).toEqual({
      ok: true,
      value: [
        {
          type: 'webhook.received',
          item: { provider: 'webhook', kind: 'delivery', id: identity(null, ID) },
          occurredAt: expect.any(Number),
          kind: 'invoice.paid',
          text: BODY,
          bytes: BODY.length,
        },
      ],
    });
    expect(() =>
      webhook.parse({ provider: 'webhook', digest: 'f'.repeat(64), key: 'k' }),
    ).toThrow();
  });

  it('refuses a body that is not UTF-8 text as malformed, after it verified', async () => {
    const { opened: hooks } = opened({ connection: source(), secrets: [SECRET] });
    const raw = new Uint8Array([0xff, 0xfe, 0xfd]);
    const key = Buffer.from(SECRET.slice(PREFIX.length), 'base64');
    const mac = createHmac('sha256', key).update(`${ID}.${AT}.`).update(raw).digest('base64');
    const inbound: Inbound = {
      body: raw,
      headers: {
        'webhook-id': ID,
        'webhook-timestamp': String(AT),
        'webhook-signature': `v1,${mac}`,
      },
      address: ADDRESS,
    };
    const verdict = hooks.verify?.(inbound, await admitted(hooks, inbound));
    if (!verdict?.ok) throw new Error('the fixture did not verify');
    expect(webhook.parse(verdict.value)).toEqual({
      ok: false,
      error: { code: 'malformed', field: 'body' },
    });
  });
});

describe('a webhook source as a deployment opens it', () => {
  it('admits a delivery by the connection its address names, with the secrets it holds', async () => {
    const { opened: hooks, secrets } = opened({
      connection: source(),
      secrets: [SECRET, OTHER],
    });
    expect(await hooks.admit(signed(SECRET))).toEqual({
      secrets: [SECRET, OTHER],
      connection: source(),
    });
    expect(secrets).toHaveBeenCalledTimes(1);
    expect(secrets).toHaveBeenCalledWith(ADDRESS);
    expect(hooks.maxBodyBytes).toBe(WEBHOOK_DEFAULTS.maxBodyBytes);
  });

  it('admits nothing for an address that is not a connection id, without looking it up', async () => {
    const { opened: hooks, secrets } = opened({ connection: source(), secrets: [SECRET] });
    for (const address of [undefined, '', 'conn_unknown', `${ADDRESS}x`, '../github', 'CONN_X']) {
      expect(await hooks.admit({ ...signed(SECRET), address })).toBeNull();
    }
    expect(secrets).not.toHaveBeenCalled();
  });

  it('admits nothing for a source that is gone, held, or holds no secret', async () => {
    for (const held of [
      null,
      { connection: source('suspended'), secrets: [SECRET] },
      { connection: source(), secrets: [] },
    ]) {
      const { opened: hooks, secrets } = opened(held);
      expect(await hooks.admit(signed(SECRET))).toBeNull();
      expect(secrets).toHaveBeenCalledTimes(1);
    }
  });

  it('admits nothing where no store of secrets was handed to it', async () => {
    const hooks = webhook.open(WEBHOOK_DEFAULTS, { fetch });
    expect(await hooks.admit(signed(SECRET))).toBeNull();
  });

  it('verifies with either secret it holds while one is replaced', async () => {
    const { opened: hooks } = opened({ connection: source(), secrets: [SECRET, OTHER] });
    for (const secret of [SECRET, OTHER]) {
      const inbound = signed(secret);
      expect(hooks.verify?.(inbound, await admitted(hooks, inbound)).ok).toBe(true);
    }
    const stranger = signed(mint());
    expect(hooks.verify?.(stranger, await admitted(hooks, stranger))).toEqual({
      ok: false,
      error: { code: 'signature', reason: 'mismatch' },
    });
  });

  it('holds the signed time to the tolerance the deployment set, either way', async () => {
    const settings = resolveWebhook({ webhook: { toleranceSeconds: 60 } });
    const { opened: hooks } = opened({ connection: source(), secrets: [SECRET] }, settings);
    const at = async (seconds: number) => {
      const inbound = signed(SECRET, BODY, AT + seconds);
      return hooks.verify?.(inbound, await admitted(hooks, inbound));
    };
    expect((await at(-60))?.ok).toBe(true);
    expect((await at(60))?.ok).toBe(true);
    expect(await at(-61)).toEqual({ ok: false, error: { code: 'signature', reason: 'stale' } });
    expect(await at(61)).toEqual({ ok: false, error: { code: 'signature', reason: 'early' } });
  });

  it("scopes a delivery's identity to the source, so two senders' ids never meet", async () => {
    const other = 'conn_9f8e7d6c-5b4a-4321-8fed-cba987654321';
    const first = opened({ connection: source(), secrets: [SECRET] }).opened;
    const second = opened({ connection: source('active', other), secrets: [SECRET] }).opened;
    const inbound = signed(SECRET);
    const a = first.verify?.(inbound, await admitted(first, inbound));
    const b = second.verify?.(inbound, await admitted(second, inbound));
    if (!a?.ok || !b?.ok) throw new Error('the fixture did not verify');
    expect(a.value.key).toBe(identity(ADDRESS, ID));
    expect(b.value.key).toBe(identity(other, ID));
    expect(a.value.key).not.toBe(b.value.key);
    // The sender's id is kept as the delivery's label: a plain token, safe to log.
    expect(a.value.delivery).toBe(ID);
    // A retry of one delivery, signed again later, is the same delivery.
    const retry = signed(SECRET, BODY, AT + 30);
    const again = first.verify?.(retry, await admitted(first, retry));
    expect(again?.ok && again.value.key).toBe(a.value.key);
  });

  it('keeps a sender id that is not a plain token out of the log label', async () => {
    const { opened: hooks } = opened({ connection: source(), secrets: [SECRET] });
    const inbound = signed(SECRET, BODY, AT, 'msg<script>');
    const verdict = hooks.verify?.(inbound, await admitted(hooks, inbound));
    expect(verdict?.ok && verdict.value.delivery).toBeUndefined();
    expect(verdict?.ok && verdict.value.key).toBe(identity(ADDRESS, 'msg<script>'));
  });
});

describe('the webhook settings', () => {
  it('resolves with nothing set, since a source holds its own secret', () => {
    expect(resolveWebhook({})).toEqual(WEBHOOK_DEFAULTS);
    expect(WEBHOOK_DEFAULTS).toEqual({
      toleranceMs: 300_000,
      maxBodyBytes: 262_144,
      maxSources: 50,
    });
  });

  it('takes each bound that is set', () => {
    expect(
      resolveWebhook({ webhook: { toleranceSeconds: 30, maxBodyBytes: 2048, maxSources: 0 } }),
    ).toEqual({ toleranceMs: 30_000, maxBodyBytes: 2048, maxSources: 0 });
  });

  it('is told apart by its bounds, so a source is opened again when one changes', () => {
    const key = webhook.key(WEBHOOK_DEFAULTS);
    expect(webhook.key({ ...WEBHOOK_DEFAULTS })).toBe(key);
    expect(webhook.key({ ...WEBHOOK_DEFAULTS, toleranceMs: 1000 })).not.toBe(key);
  });
});
