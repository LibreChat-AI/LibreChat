import { PassThrough } from 'node:stream';
import { createHash, createHmac, generateKeyPairSync, timingSafeEqual } from 'node:crypto';
import type {
  AgentEventProvider,
  AgentEventType,
  Subscription,
  Connection,
} from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { AgentTriggerEnqueueOptions } from '~/agents/triggers/delivery';
import type { AgentTriggerDeliveryReceipt } from '~/agents/triggers/service';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { Inbound, Provider, Verdict, Verified } from './provider';
import type { ReceiveDeps, Received } from './receive';
import type { PullRequestFetch } from '~/pulls/shared';
import type { EventSettings } from './settings';
import { createProviders, describe as described, openProviders, providers } from './providers';
import { MAX_BODY_BYTES, WATCH_DEFAULTS, WINDOW_DEFAULTS } from './settings';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { createIngressHandler, createReceive } from './receive';
import { reviewSubmitted } from './fixtures.helper';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const GITHUB_SECRET = 'whsec-test-only-not-real';
const NAME: string = 'hook';
const HOOK = NAME as AgentEventProvider;
/** The fake provider's two events; the second reports on nobody's action. */
const [FIRED, MISSED] = ['hook.alert.fired', 'hook.heartbeat.missed'].map(
  (type: string) => type as AgentEventType,
);

/** What a source of the fake provider is posted to and signed with. */
interface Sources {
  [address: string]: { secrets: string[]; connection: Connection };
}

const connection = (id: string): Connection => ({
  id,
  provider: HOOK,
  installation: id,
  account: { id, name: 'Example alerts' },
  status: 'active',
  createdBy: 'user_example',
});

const bodies = new WeakMap<Verified, Uint8Array>();
const hmac = (secret: string, body: Uint8Array) =>
  createHmac('sha256', secret).update(body).digest();

/**
 * A provider unlike GitHub in each way the contract leaves open: no app and no installs, a
 * secret per connection found by the delivery's address, an identity it signs, its own
 * acknowledgement status, and nobody to ask about an actor. It exists only in this file.
 */
function hookProvider(): Provider<Sources> & { verify: jest.Mock; opened: jest.Mock } {
  const verify = jest.fn((inbound: Inbound, secret: string): Verdict => {
    const sent = inbound.headers['x-hook-signature'];
    const id = inbound.headers['x-hook-id'];
    if (typeof sent !== 'string') {
      return { ok: false, error: { code: 'signature', reason: 'missing' } };
    }
    const body = new Uint8Array(inbound.body);
    const given = Buffer.from(sent, 'hex');
    const expected = hmac(secret, body);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return { ok: false, error: { code: 'signature', reason: 'mismatch' } };
    }
    const verified: Verified = {
      provider: HOOK,
      digest: createHash('sha256').update(body).digest('hex'),
      ...(typeof id === 'string' && { key: id }),
    };
    bodies.set(verified, body);
    return { ok: true, value: verified };
  });
  const opened = jest.fn();
  return {
    name: HOOK,
    title: 'Hook',
    accepted: 200,
    entries: {},
    actorless: [MISSED],
    verify,
    opened,
    read: () => ({ ok: true, value: [] }),
    /** One event about the alert the body names: an item with an id of the provider's own. */
    parse(verified) {
      const body = bodies.get(verified);
      if (body == null) throw new Error('parse takes only a delivery that verify passed');
      const { alert, missed, bot } = JSON.parse(Buffer.from(body).toString('utf8')) as {
        alert: string;
        missed?: boolean;
        bot?: boolean;
      };
      return {
        ok: true,
        value: [
          {
            type: missed ? MISSED : FIRED,
            item: { provider: HOOK, kind: 'alert', id: alert },
            actor: { id: 1, login: 'pager', bot: bot === true },
            repo: { id: 1, name: 'ops/alerts' },
            occurredAt: 1_795_000_000_000,
          },
        ],
      };
    },
    settings: () => null,
    key: (sources) => JSON.stringify(sources),
    open(sources) {
      opened();
      return {
        admit: ({ address }) => {
          const source = address == null ? undefined : sources[address];
          return source == null ? null : source;
        },
      };
    },
  };
}

const SOURCES: Sources = {
  conn_a: { secrets: ['hook-secret-a'], connection: connection('conn_a') },
  conn_b: { secrets: ['hook-secret-b-new', 'hook-secret-b-old'], connection: connection('conn_b') },
};

const fetch: PullRequestFetch = async () => {
  throw new Error('the fake provider asks nothing of GitHub');
};

function settings(
  overrides: Partial<EventSettings> & { hook?: Sources | null } = {},
): EventSettings & { hook: Sources | null } {
  return {
    limits: { excerpt: 2000, fanout: 10 },
    maxBodyBytes: MAX_BODY_BYTES,
    webhook: null,
    github: {
      app: { id: '12345', key: KEY, host: 'github.com', timeoutMs: 10_000 },
      secret: GITHUB_SECRET,
      accessTtlMs: 300_000,
      host: 'github.com',
      timeoutMs: 10_000,
      tokens: false,
      hookPages: 10,
    },
    linear: null,
    window: WINDOW_DEFAULTS,
    watch: WATCH_DEFAULTS,
    hook: SOURCES,
    ...overrides,
  };
}

const subscription = (overrides: Partial<Subscription> = {}): Subscription => ({
  id: 'sub_alerts',
  user: 'user_example',
  connection: 'conn_a',
  agentId: 'agent_oncall',
  events: [FIRED, MISSED],
  target: 'new',
  prompt: 'Look at this alert.',
  actors: 'any',
  bots: false,
  enabled: true,
  watch: false,
  revision: 3,
  ...overrides,
});

function setup(listening: Subscription[] = []) {
  const hook = hookProvider();
  const resolve = jest.fn(async () => null);
  const record = jest.fn();
  const match = jest.fn(async () => listening);
  const enqueue = jest.fn(
    async (
      envelope: AgentTriggerEnvelope,
      _options: AgentTriggerEnqueueOptions,
    ): Promise<AgentTriggerDeliveryReceipt> => ({
      id: envelope.deliveryId,
      deliveryKey: envelope.deliveryId,
      status: 'pending',
      availableAt: new Date(0),
      replayed: false,
    }),
  );
  const deps: ReceiveDeps = {
    connections: { resolve, record },
    match,
    enqueue,
    providers: openProviders({ ...providers, hook }, { fetch }),
  };
  return { hook, resolve, match, enqueue, deps, receive: createReceive(deps) };
}

function posted(
  address: string | undefined,
  secret: string,
  id?: string,
  alert: Record<string, unknown> = {},
): Inbound {
  const body = Buffer.from(JSON.stringify({ alert: 'disk-full-01', ...alert }));
  return {
    body,
    headers: {
      'x-hook-signature': hmac(secret, body).toString('hex'),
      ...(id != null && { 'x-hook-id': id }),
    },
    ...(address != null && { address }),
  };
}

function gitHubReview(secret = GITHUB_SECRET): Inbound {
  const body = Buffer.from(JSON.stringify(reviewSubmitted()));
  return {
    body,
    headers: {
      'x-hub-signature-256': `sha256=${hmac(secret, body).toString('hex')}`,
      'x-github-event': 'pull_request_review',
      'x-github-delivery': '0f0e0d0c-0b0a-4908-8706-050403020100',
    },
  };
}

describe('the provider registry', () => {
  it('lists GitHub, Linear and webhook sources, and nothing that is not a provider', () => {
    expect(Object.keys(providers)).toEqual(['github', 'linear', 'webhook']);
    expect(described('github')?.title).toBe('GitHub');
    expect(described('linear')?.title).toBe('Linear');
    expect(described('webhook')?.title).toBe('Webhook');
    expect(described('hook')).toBeUndefined();
    expect(described('toString')).toBeUndefined();
    expect(described('__proto__')).toBeUndefined();
  });

  it('keeps one opened provider while its settings stay the same, and opens another when they change', () => {
    const hook = hookProvider();
    const registry = openProviders({ ...providers, hook }, { fetch });
    const first = registry.get('hook', settings());
    expect(registry.get('hook', settings())).toBe(first);
    expect(hook.opened).toHaveBeenCalledTimes(1);
    const changed = registry.get('hook', settings({ hook: { conn_c: SOURCES.conn_a } }));
    expect(changed).not.toBe(first);
    expect(hook.opened).toHaveBeenCalledTimes(2);
  });

  it('answers undefined for a name nobody has, and null for a provider whose settings do not resolve', () => {
    const registry = openProviders({ ...providers, hook: hookProvider() }, { fetch });
    expect(registry.get('nobody', settings())).toBeUndefined();
    expect(registry.get('hook', settings({ hook: null }))).toBeNull();
    expect(registry.get('github', settings({ github: null }))).toBeNull();
    expect(registry.list(settings({ github: null })).map(({ provider }) => provider.name)).toEqual([
      HOOK,
    ]);
  });

  it('opens only the providers whose settings resolve', () => {
    const registry = createProviders({ fetch });
    expect(registry.describe('hook')).toBeUndefined();
    expect(registry.list(settings()).map(({ provider }) => provider.name)).toEqual(['github']);
  });
});

describe('reading what an agent wrote as an item to follow', () => {
  it('reads a pull request by the host GitHub is configured on, with the means to follow it', () => {
    const registry = createProviders({ fetch });
    const referred = registry.refer('https://github.com/example-org/widgets/pull/42', settings());
    expect(referred?.reference).toBe('example-org/widgets#42');
    expect(referred?.watch?.find).toEqual(expect.any(Function));
    const enterprise = settings();
    const onHost = {
      ...enterprise,
      github:
        enterprise.github?.app == null
          ? null
          : {
              ...enterprise.github,
              host: 'ghe.example.com',
              app: { ...enterprise.github.app, host: 'ghe.example.com' },
            },
    };
    expect(registry.refer('https://ghe.example.com/a/b/pull/3', onHost)?.reference).toBe('a/b#3');
    expect(registry.refer('https://github.com/a/b/pull/3', onHost)).toBeNull();
  });

  it('still reads one while GitHub is not configured, without the means to follow it', () => {
    const registry = createProviders({ fetch });
    const referred = registry.refer('example-org/widgets#42', settings({ github: null }));
    expect(referred).toEqual({ reference: 'example-org/widgets#42', provider: 'github' });
  });

  it('reads nothing that no provider takes, and asks nothing of a provider that follows nothing', () => {
    const hook = hookProvider();
    const registry = openProviders({ hook, ...providers }, { fetch });
    expect(registry.refer('not a pull request', settings())).toBeNull();
    // The fake provider is listed first and follows nothing; GitHub still reads its own.
    expect(registry.refer('example-org/widgets#42', settings())?.reference).toBe(
      'example-org/widgets#42',
    );
  });
});

describe('a delivery from a provider that is not GitHub', () => {
  it('is checked with the secret of the connection it was addressed to, and answered as the provider asks', async () => {
    const { receive, hook, resolve } = setup();
    const result = await receive(settings(), NAME, posted('conn_a', 'hook-secret-a'));
    expect(result).toEqual<Received>({
      status: 200,
      body: { code: 'routed', enqueued: 0, duplicates: 0, skipped: {} },
    });
    expect(hook.verify).toHaveBeenCalledTimes(1);
    // The address named the connection, so nothing in the body had to.
    expect(resolve).not.toHaveBeenCalled();
  });

  it('takes a delivery signed with the secret being replaced', async () => {
    const { receive, hook } = setup();
    const result = await receive(settings(), NAME, posted('conn_b', 'hook-secret-b-old'));
    expect(result.status).toBe(200);
    expect(result.body.code).toBe('routed');
    // Every secret is tried, whatever the first one gave.
    expect(hook.verify).toHaveBeenCalledTimes(2);
  });

  it("refuses a delivery signed with another connection's secret", async () => {
    const { receive } = setup();
    const result = await receive(settings(), NAME, posted('conn_a', 'hook-secret-b-new'));
    expect(result).toEqual<Received>({ status: 401, body: { code: 'signature' } });
  });

  it('refuses a delivery addressed to nothing it knows, before its body is looked at', async () => {
    const { receive, hook, resolve } = setup();
    for (const address of ['conn_unknown', undefined]) {
      const result = await receive(settings(), NAME, posted(address, 'hook-secret-a'));
      expect(result).toEqual<Received>({ status: 401, body: { code: 'signature' } });
    }
    expect(hook.verify).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('is not held up by GitHub being unconfigured', async () => {
    const { receive } = setup();
    const result = await receive(
      settings({ github: null }),
      NAME,
      posted('conn_a', 'hook-secret-a'),
    );
    expect(result.status).toBe(200);
  });

  it('says it is unconfigured for that provider alone', async () => {
    const { receive } = setup();
    const unset = settings({ hook: null });
    expect(await receive(unset, NAME, posted('conn_a', 'hook-secret-a'))).toEqual<Received>({
      status: 503,
      body: { code: 'unconfigured' },
    });
    // GitHub's own deliveries are still verified and read: this one names no bound install.
    expect(await receive(unset, 'github', gitHubReview())).toEqual<Received>({
      status: 202,
      body: { code: 'unbound' },
    });
  });

  it('leaves GitHub answering 202, and checking with its one secret', async () => {
    const { receive, resolve } = setup();
    expect((await receive(settings(), 'github', gitHubReview())).status).toBe(202);
    expect(resolve).toHaveBeenCalledWith({ provider: 'github', installation: expect.any(String) });
    expect(await receive(settings(), 'github', gitHubReview('another-secret'))).toEqual<Received>({
      status: 401,
      body: { code: 'signature' },
    });
  });

  it('answers as if the route did not exist for a name no provider has', async () => {
    const { receive } = setup();
    for (const name of ['nobody', 'toString', '__proto__', '']) {
      expect(await receive(settings(), name, posted('conn_a', 'hook-secret-a'))).toEqual<Received>({
        status: 404,
        body: { code: 'not_found' },
      });
    }
  });
});

describe('an event of a provider that is not GitHub', () => {
  it('starts a run through the same router, under an id and an item key of its own', async () => {
    const { receive, enqueue, match } = setup([subscription()]);
    const result = await receive(settings(), NAME, posted('conn_a', 'hook-secret-a'));
    expect(result).toEqual<Received>({
      status: 200,
      body: { code: 'routed', enqueued: 1, duplicates: 0, skipped: {} },
    });
    expect(match).toHaveBeenCalledWith(expect.objectContaining({ id: 'conn_a' }), FIRED);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [envelope, options] = enqueue.mock.calls[0];
    expect(envelope.mode).toBe('fire');
    expect(envelope.deliveryId).toMatch(/^hook_[0-9a-f]{64}$/);
    expect(envelope.principal).toEqual(expect.objectContaining({ userId: 'user_example' }));
    expect(envelope.event).toEqual(
      expect.objectContaining({
        id: envelope.deliveryId,
        type: FIRED,
        source: { type: SUBSCRIPTION_SOURCE, id: 'sub_alerts' },
        payload: expect.objectContaining({
          provider: HOOK,
          item: {
            provider: HOOK,
            kind: 'alert',
            id: 'disk-full-01',
            key: 'hook:alert:disk-full-01',
          },
        }),
      }),
    );
    expect(options.orderingKey).toMatch(/^event_[0-9a-f]{64}$/);
  });

  it('is not held to an install: the provider has none, so the connection is all there is', async () => {
    // GitHub reads a connection's stored install as a number and drops what is not one. This
    // connection's is not a number, and its events name no install.
    const { receive } = setup([subscription()]);
    const result = await receive(settings(), NAME, posted('conn_a', 'hook-secret-a'));
    expect(result.body.skipped).toEqual({});
    expect(result.body.enqueued).toBe(1);
  });

  it('starts nothing for a subscription that asks for write access: there is nobody to ask', async () => {
    const { receive, enqueue } = setup([subscription({ actors: 'write' })]);
    const result = await receive(settings(), NAME, posted('conn_a', 'hook-secret-a'));
    expect(result.body).toEqual({
      code: 'routed',
      enqueued: 0,
      duplicates: 0,
      skipped: { unknown: 1 },
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("applies no actor rule to the events it says report on nobody's action", async () => {
    const strict = [subscription({ actors: 'write' })];
    const fired = setup(strict);
    const bot = await fired.receive(
      settings(),
      NAME,
      posted('conn_a', 'hook-secret-a', undefined, { bot: true }),
    );
    expect(bot.body.skipped).toEqual({ bot: 1 });

    const missed = setup(strict);
    const result = await missed.receive(
      settings(),
      NAME,
      posted('conn_a', 'hook-secret-a', undefined, { bot: true, missed: true }),
    );
    expect(result.body).toEqual({ code: 'routed', enqueued: 1, duplicates: 0, skipped: {} });
    expect(missed.enqueue.mock.calls[0][0].event.type).toBe(MISSED);
  });

  it('tells deliveries apart by the id the provider signs, where it signs one', async () => {
    const { receive, enqueue } = setup([subscription()]);
    const ids = async (inbound: Inbound) => {
      await receive(settings(), NAME, inbound);
      return enqueue.mock.calls[enqueue.mock.calls.length - 1][0].deliveryId;
    };
    // The same signed id over two different bodies is one delivery, sent again.
    const first = await ids(posted('conn_a', 'hook-secret-a', 'msg_1', { attempt: 1 }));
    const again = await ids(posted('conn_a', 'hook-secret-a', 'msg_1', { attempt: 2 }));
    expect(again).toBe(first);
    expect(await ids(posted('conn_a', 'hook-secret-a', 'msg_2', { attempt: 1 }))).not.toBe(first);
    // Without one, the body is the identity, as it is for GitHub.
    const bare = await ids(posted('conn_a', 'hook-secret-a', undefined, { attempt: 1 }));
    expect(await ids(posted('conn_a', 'hook-secret-a', undefined, { attempt: 1 }))).toBe(bare);
    expect(await ids(posted('conn_a', 'hook-secret-a', undefined, { attempt: 2 }))).not.toBe(bare);
  });
});

describe('the ingress handler', () => {
  function request(params: Record<string, string>, inbound: Inbound): Request {
    const stream = new PassThrough();
    stream.end(Buffer.from(inbound.body));
    return Object.assign(stream, { params, headers: inbound.headers }) as unknown as Request;
  }

  function response() {
    const sent: { status?: number; body?: unknown } = {};
    const res = {
      status(code: number) {
        sent.status = code;
        return res;
      },
      json(body: unknown) {
        sent.body = body;
        return res;
      },
      set: jest.fn(),
      once: jest.fn(),
    };
    return { res: res as unknown as Response, sent };
  }

  it('hands a provider the rest of the path a delivery was posted to, when the route carries one', async () => {
    const { deps, hook } = setup();
    const admit = jest.fn(({ address }: Inbound) => (address === 'conn_a' ? SOURCES.conn_a : null));
    // A registry of the caller's own making: the receiver asks it for nothing but these two.
    const registry: ReceiveDeps['providers'] = {
      describe: (name) => (name === NAME ? hook : undefined),
      get: (name) => (name === NAME ? { admit } : undefined),
    };
    const handler = createIngressHandler({
      ...deps,
      providers: registry,
      env: {},
      getAppConfig: async () => ({ endpoints: { agents: { events: { enabled: true } } } }),
    });
    const addressed = response();
    await handler(
      request({ provider: NAME, address: 'conn_a' }, posted(undefined, 'hook-secret-a')),
      addressed.res,
    );
    expect(addressed.sent.status).toBe(200);
    expect(admit).toHaveBeenLastCalledWith(expect.objectContaining({ address: 'conn_a' }));

    const bare = response();
    await handler(request({ provider: NAME }, posted(undefined, 'hook-secret-a')), bare.res);
    expect(bare.sent).toEqual({ status: 401, body: { code: 'signature' } });
    expect(admit).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ address: expect.anything() }),
    );
  });
});
