import { createVerify, generateKeyPairSync } from 'node:crypto';
import type { EventConfig } from './settings';
import {
  renewSettings,
  redeliverSettings,
  MAX_BODY_BYTES,
  eventSettings,
  windowSettings,
  WINDOW_DEFAULTS,
  windowOf,
} from './settings';
import { createApp } from './github/app';
import { LIMITS } from './catalog';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

const env = {
  GITHUB_APP_ID: '123456',
  GITHUB_APP_PRIVATE_KEY: PEM,
  GITHUB_APP_WEBHOOK_SECRET: 'whsec-example-0123456789abcdef',
};

const github = {
  appId: '${GITHUB_APP_ID}',
  privateKey: '${GITHUB_APP_PRIVATE_KEY}',
  webhookSecret: '${GITHUB_APP_WEBHOOK_SECRET}',
};

describe('eventSettings', () => {
  it.each([
    ['no section', undefined],
    ['a null section', null],
    ['an empty section', {}],
    ['a section turned off', { enabled: false, github }],
    ['a section that leaves the switch out', { github }],
  ])('is null for %s', (_name, config) => {
    expect(eventSettings(config, env)).toBeNull();
  });

  it('resolves the OAuth client only when both of its references resolve', () => {
    const client = {
      clientId: '${GITHUB_APP_CLIENT_ID}',
      clientSecret: '${GITHUB_APP_CLIENT_SECRET}',
    };
    const withClient = {
      ...env,
      GITHUB_APP_CLIENT_ID: 'Iv23.client',
      GITHUB_APP_CLIENT_SECRET: 'cs',
    };
    expect(
      eventSettings({ enabled: true, github: { ...github, ...client } }, withClient)?.github?.app
        ?.client,
    ).toEqual({ id: 'Iv23.client', secret: 'cs' });
    // Deliveries are verified without the client; only binding needs it.
    const partial = eventSettings(
      { enabled: true, github: { ...github, ...client } },
      { ...env, GITHUB_APP_CLIENT_ID: 'Iv23.client' },
    );
    expect(partial?.github?.secret).toBe(env.GITHUB_APP_WEBHOOK_SECRET);
    expect(partial?.github?.app).not.toHaveProperty('client');
    expect(eventSettings({ enabled: true, github }, withClient)?.github?.app).not.toHaveProperty(
      'client',
    );
  });

  it('uses the catalog bounds and the body limit when none are set', () => {
    expect(eventSettings({ enabled: true }, env)).toEqual({
      limits: LIMITS,
      maxBodyBytes: MAX_BODY_BYTES,
      // With no app, GitHub still serves token connections; new ones are not offered.
      github: {
        accessTtlMs: 300_000,
        host: 'github.com',
        timeoutMs: 10_000,
        tokens: false,
        hookPages: 10,
      },
      // Webhook sources hold their own secrets, so their block resolves with events on.
      webhook: { toleranceMs: 300_000, maxBodyBytes: 262_144, maxSources: 50 },
      linear: null,
      window: { defaultMs: 0, maxMs: 300_000 },
      // How long a group's conversation holds its claim, as a watch from a chat lasts.
      watch: { max: 5, ttlMs: 14 * 24 * 60 * 60 * 1000 },
      // How long the log keeps what each event did: 30 days.
      keepMs: 30 * 24 * 60 * 60 * 1000,
    });
  });

  it('takes the webhook bounds that are set and keeps the default for the others', () => {
    expect(
      eventSettings({ enabled: true, webhook: { toleranceSeconds: 60, maxSources: 3 } }, env)
        ?.webhook,
    ).toEqual({ toleranceMs: 60_000, maxBodyBytes: 262_144, maxSources: 3 });
    expect(
      eventSettings({ enabled: true, webhook: { maxBodyBytes: 4096 } }, env)?.webhook?.maxBodyBytes,
    ).toBe(4096);
  });

  it('takes the body limit that is set', () => {
    expect(eventSettings({ enabled: true, maxBodyBytes: 65_536 }, env)?.maxBodyBytes).toBe(65_536);
  });

  it('honors the general excerpt limit unless the Linear session limit is set separately', () => {
    const config = { enabled: true, limits: { excerpt: 500 } };
    expect(eventSettings(config, env)?.limits).toEqual({
      ...LIMITS,
      excerpt: 500,
      linearSessionPrompt: 500,
    });
    expect(
      eventSettings({ ...config, limits: { ...config.limits, linearSessionPrompt: 7500 } }, env)
        ?.limits,
    ).toEqual({ ...LIMITS, excerpt: 500, linearSessionPrompt: 7500 });
    expect(eventSettings({ enabled: true, limits: { fanout: 3 } }, env)?.limits).toEqual({
      ...LIMITS,
      fanout: 3,
    });
  });

  it('resolves the app from the environment, on github.com with a ten second timeout', () => {
    expect(eventSettings({ enabled: true, github }, env)?.github).toEqual({
      app: { id: '123456', key: PEM.trim(), host: 'github.com', timeoutMs: 10_000 },
      secret: 'whsec-example-0123456789abcdef',
      accessTtlMs: 300_000,
      host: 'github.com',
      timeoutMs: 10_000,
      tokens: false,
      hookPages: 10,
    });
  });

  it('resolves no app, only token connections, offered where the deployment lists the kind', () => {
    // Taking the kind off the list keeps existing token connections working.
    expect(eventSettings({ enabled: true }, env)?.github).toEqual({
      accessTtlMs: 300_000,
      host: 'github.com',
      timeoutMs: 10_000,
      tokens: false,
      hookPages: 10,
    });
    expect(
      eventSettings({ enabled: true, connections: { kinds: ['github_token'] } }, env)?.github,
    ).toEqual({
      accessTtlMs: 300_000,
      host: 'github.com',
      timeoutMs: 10_000,
      tokens: true,
      hookPages: 10,
    });
    expect(
      eventSettings({ enabled: true, github, connections: { kinds: ['github_token'] } }, env)
        ?.github?.tokens,
    ).toBe(true);
  });

  it('reads as many pages of webhooks per target as the deployment sets, with or without an app', () => {
    const connections = { kinds: ['github_token' as const], hookPages: 25 };
    expect(eventSettings({ enabled: true, connections }, env)?.github?.hookPages).toBe(25);
    expect(eventSettings({ enabled: true, github, connections }, env)?.github?.hookPages).toBe(25);
  });

  it.each([
    [0, 0],
    [60, 60_000],
  ])('reuses access answers for the %s seconds that are set', (seconds, ms) => {
    const config = { enabled: true, github: { ...github, accessTtlSeconds: seconds } };
    expect(eventSettings(config, env)?.github?.accessTtlMs).toBe(ms);
  });

  it('takes the host and the request timeout that are set', () => {
    const config: Partial<EventConfig> = {
      enabled: true,
      github: { ...github, host: 'GitHub.Example.com:443', requestTimeoutSeconds: 3 },
    };
    expect(eventSettings(config, env)?.github?.app).toMatchObject({
      host: 'github.example.com',
      timeoutMs: 3_000,
    });
  });

  it.each(['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_WEBHOOK_SECRET'] as const)(
    'has no app while %s is unset or blank',
    (name) => {
      const { [name]: _unset, ...rest } = env;
      expect(eventSettings({ enabled: true, github }, rest)?.github).toBeNull();
      expect(eventSettings({ enabled: true, github }, { ...env, [name]: '  ' })?.github).toBeNull();
    },
  );

  it.each(['appId', 'privateKey', 'webhookSecret'] as const)(
    'has no app when %s holds a value instead of a reference',
    (field) => {
      const config = { enabled: true, github: { ...github, [field]: 'GITHUB_APP_ID' } };
      expect(eventSettings(config, env)?.github).toBeNull();
    },
  );

  it('has no app for a host that is not a host name', () => {
    const config = { enabled: true, github: { ...github, host: 'https://github.example.com/' } };
    expect(eventSettings(config, env)?.github).toBeNull();
  });

  it('reads a private key kept on one line into one the app can sign with', async () => {
    const escaped = PEM.trim().replace(/\n/g, '\\n');
    expect(escaped).not.toContain('\n');
    const settings = eventSettings(
      { enabled: true, github },
      { ...env, GITHUB_APP_PRIVATE_KEY: escaped },
    );
    expect(settings?.github?.app?.key).toBe(PEM.trim());
    if (settings?.github?.app == null) {
      throw new Error('expected a resolved app');
    }
    let token = '';
    const app = createApp(settings.github.app, {
      fetch: async (_input, init) => {
        token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
        return new Response('{}', { status: 500 });
      },
    });
    await expect(app.access(4400, 'example-org/widgets', 'example-author')).rejects.toThrow(
      'GitHub app request failed: upstream',
    );
    const [head, claims, signature] = token.split('.');
    expect(
      createVerify('RSA-SHA256')
        .update(`${head}.${claims}`)
        .verify(rsa.publicKey, signature, 'base64url'),
    ).toBe(true);
  });
});

describe('windowSettings', () => {
  it('gathers nothing unless a window is set', () => {
    expect(WINDOW_DEFAULTS).toEqual({ defaultMs: 0, maxMs: 300_000 });
    expect(windowSettings(undefined)).toEqual(WINDOW_DEFAULTS);
    expect(windowSettings({ window: {} })).toEqual(WINDOW_DEFAULTS);
  });

  it('takes what is set, and holds the default to the longest window', () => {
    expect(windowSettings({ window: { defaultMs: 15_000 } })).toEqual({
      defaultMs: 15_000,
      maxMs: 300_000,
    });
    expect(windowSettings({ window: { defaultMs: 60_000, maxMs: 20_000 } })).toEqual({
      defaultMs: 20_000,
      maxMs: 20_000,
    });
    expect(windowSettings({ window: { defaultMs: 60_000, maxMs: 0 } })).toEqual({
      defaultMs: 0,
      maxMs: 0,
    });
  });
});

describe('windowOf', () => {
  const settings = { defaultMs: 10_000, maxMs: 60_000 };

  it("uses the owner's window, and the deployment's where the owner set none", () => {
    expect(windowOf({}, settings)).toBe(10_000);
    expect(windowOf({ window: { ms: 30_000 } }, settings)).toBe(30_000);
    expect(windowOf({ window: { ms: 0 } }, settings)).toBe(0);
  });

  it("holds a longer window to the deployment's longest", () => {
    expect(windowOf({ window: { ms: 3_600_000 } }, settings)).toBe(60_000);
    expect(windowOf({ window: { ms: 30_000 } }, { defaultMs: 0, maxMs: 0 })).toBe(0);
  });
});

describe('redeliverSettings', () => {
  it("is on, every fifteen minutes, over GitHub's three days, unless set otherwise", () => {
    const defaults = {
      enabled: true,
      intervalMs: 900_000,
      lookbackMs: 259_200_000,
      perPass: 100,
      attempts: 3,
    };
    expect(redeliverSettings(undefined)).toEqual(defaults);
    expect(redeliverSettings(null)).toEqual(defaults);
    expect(redeliverSettings({ enabled: true, redeliver: {} })).toEqual(defaults);
  });

  it('reads what the operator set, in the units the job uses', () => {
    expect(
      redeliverSettings({
        redeliver: {
          enabled: false,
          intervalMinutes: 60,
          lookbackHours: 168,
          maxPerPass: 5,
          maxAttempts: 1,
        },
      }),
    ).toEqual({
      enabled: false,
      intervalMs: 3_600_000,
      lookbackMs: 604_800_000,
      perPass: 5,
      attempts: 1,
    });
  });
});

describe('renewSettings', () => {
  it('renews up to 50 installs every 15 minutes unless the deployment sets otherwise', () => {
    expect(renewSettings(undefined)).toEqual({ intervalMs: 900_000, perPass: 50 });
    expect(renewSettings({ renew: {} })).toEqual({ intervalMs: 900_000, perPass: 50 });
    expect(renewSettings({ renew: { intervalMinutes: 30, maxPerPass: 5 } })).toEqual({
      intervalMs: 1_800_000,
      perPass: 5,
    });
  });
});
