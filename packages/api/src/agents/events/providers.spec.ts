import { PassThrough } from 'node:stream';
import { createHash, createHmac, generateKeyPairSync, timingSafeEqual } from 'node:crypto';
import type { AgentEventProvider, Connection } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { Inbound, Provider, Verdict, Verified } from './provider';
import type { ReceiveDeps, Received } from './receive';
import type { PullRequestFetch } from '~/pulls/shared';
import type { EventSettings } from './settings';
import type { Providers } from './providers';
import { createProviders, describe as described, openProviders, providers } from './providers';
import { createIngressHandler, createReceive } from './receive';
import { MAX_BODY_BYTES, WINDOW_DEFAULTS } from './settings';
import { reviewSubmitted } from './fixtures.helper';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const GITHUB_SECRET = 'whsec-test-only-not-real';
const NAME: string = 'hook';
const HOOK = NAME as AgentEventProvider;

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
    verify,
    opened,
    read: () => ({ ok: true, value: [] }),
    parse(verified) {
      if (!bodies.has(verified)) throw new Error('parse takes only a delivery that verify passed');
      return { ok: true, value: [] };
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
    github: {
      app: { id: '12345', key: KEY, host: 'github.com', timeoutMs: 10_000 },
      secret: GITHUB_SECRET,
      accessTtlMs: 300_000,
    },
    window: WINDOW_DEFAULTS,
    hook: SOURCES,
    ...overrides,
  };
}

function setup() {
  const hook = hookProvider();
  const resolve = jest.fn(async () => null);
  const record = jest.fn();
  const match = jest.fn(async () => []);
  const enqueue = jest.fn();
  const deps: ReceiveDeps = {
    connections: { resolve, record },
    match,
    enqueue,
    providers: openProviders({ ...providers, hook }, { fetch }),
  };
  return { hook, resolve, match, enqueue, deps, receive: createReceive(deps) };
}

function posted(address: string | undefined, secret: string, id?: string): Inbound {
  const body = Buffer.from(JSON.stringify({ alert: 'disk full' }));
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
  it('lists GitHub, and nothing that is not a provider', () => {
    expect(Object.keys(providers)).toEqual(['github']);
    expect(described('github')?.title).toBe('GitHub');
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

  it('opens GitHub alone when nothing else is listed', () => {
    const registry = createProviders({ fetch });
    expect(registry.describe('hook')).toBeUndefined();
    expect(registry.list(settings()).map(({ provider }) => provider.name)).toEqual(['github']);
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
    // A registry of the caller's own making: the handler asks it for nothing but these three.
    const registry: Providers = {
      describe: (name) => (name === NAME ? hook : undefined),
      get: (name) => (name === NAME ? { admit } : undefined),
      list: () => [],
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
