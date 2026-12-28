import express from 'express';
import request from 'supertest';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AgentApiKeyBinding, AppConfig, IRole, IUser } from '@librechat/data-schemas';
import type { BackgroundSignInRun } from 'librechat-data-provider';
import type { BackgroundSignInHostDependencies } from './host';
import { createBackgroundSignInHost, resolveBackgroundSignInOffer } from './host';
import { createTriggerExecutionContext } from '~/agents/authority/context';
import { createOpenIDRefreshFlightService } from '~/auth/openid/flight';
import { captureChatTurnOrigin } from '~/agents/chat/origin';
import { captureTrigger } from '~/agents/authority/trigger';
import { BackgroundSignInRequiredError } from './errors';

/** Stored records are not read here, and the real cipher needs a key when its module loads. */
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: async (value: string) => value,
}));

const issuer = 'https://issuer.example.test';
const user = {
  _id: 'user-1',
  provider: 'openid',
  openidId: 'subject',
  openidIssuer: issuer,
  role: 'USER',
} as unknown as IUser;

type Channel = NonNullable<
  Awaited<ReturnType<BackgroundSignInHostDependencies['methods']['getAgentChannelMetadata']>>
>;
const channelOf = (credentialMode: Channel['credentialMode']): Channel => ({
  channelId: 'channel',
  revision: 'r',
  credentialMode,
});

const flights = createOpenIDRefreshFlightService({
  db: {
    acquireOpenIDRefreshFlight: jest.fn(),
    claimOpenIDRefreshFlightDelivery: jest.fn(),
    completeOpenIDRefreshFlight: jest.fn(),
    failOpenIDRefreshFlight: jest.fn(),
    findOpenIDRefreshFlight: jest.fn(),
    releaseOpenIDRefreshFlightDelivery: jest.fn(),
    renewOpenIDRefreshFlight: jest.fn(),
    revokeOpenIDRefreshFlight: jest.fn(),
  },
  logger: { warn: jest.fn() },
  encrypt: jest.fn(),
  decrypt: jest.fn(),
});

function setup(section?: AppConfig['backgroundSignIn']) {
  const methods = {
    findToken: jest.fn(async () => null),
    deleteTokens: jest.fn(async () => ({ deletedCount: 0 })),
    replaceTokenIfCurrent: jest.fn(),
    getUserById: jest.fn(async (): Promise<IUser | null> => user),
    isAgentTriggerPrincipalActive: jest.fn(async () => true),
    getRoleByName: jest.fn(
      async () =>
        ({
          permissions: { [PermissionTypes.SCHEDULES]: { [Permissions.USE]: true } },
        }) as unknown as IRole,
    ),
    getAgentApiKeyById: jest.fn(
      async (): Promise<{ binding?: AgentApiKeyBinding } | null> => ({
        binding: { kind: 'channel_run', id: 'channel/run' },
      }),
    ),
    getAgentChannelMetadata: jest.fn(
      async (_channelId: string): Promise<Channel | null> => channelOf('per_user'),
    ),
  };
  const getAppConfig = jest.fn<
    ReturnType<BackgroundSignInHostDependencies['getAppConfig']>,
    Parameters<BackgroundSignInHostDependencies['getAppConfig']>
  >(async () => ({ backgroundSignIn: section }) as AppConfig);
  const readSlackProfile = jest.fn(async () => ({}));
  const revoke = jest.fn();
  const host = createBackgroundSignInHost({
    methods,
    getAppConfig,
    flights,
    readChannelRun: async () => null,
    readSlackProfile,
    provider: {
      issuer: () => issuer,
      authorizationUrl: jest.fn(),
      exchange: jest.fn(),
      refresh: jest.fn(),
      revoke,
    },
    flowSecret: 'secret',
    getLogin: () => ({ redirectUri: 'https://chat.example.test/oauth/openid/callback' }),
    clientUrl: 'https://chat.example.test',
  });
  return { host, methods, getAppConfig, readSlackProfile, revoke };
}

/** What work keeps of the run a `discord.ask` event from this source started. */
function keptFrom(source: { type: string; id: string }) {
  const event = { id: 'event', type: 'discord.ask', occurredAt: 1, source };
  const req = { user: { id: 'user-1' }, body: { agent_id: 'agent', agentTrigger: { event } } };
  captureChatTurnOrigin(req, { triggered: true, body: req.body });
  return captureTrigger(createTriggerExecutionContext(req));
}

const on = {
  enabled: true,
  maxAgeDays: 30,
  idleDays: 7,
  runs: ['channels' as const],
  requireEmailMatch: false,
};

describe('resolveBackgroundSignInOffer', () => {
  it('offers the sign-in only while an operator has it on', () => {
    expect(resolveBackgroundSignInOffer({ backgroundSignIn: on })).toBe(true);
    expect(resolveBackgroundSignInOffer({ backgroundSignIn: { ...on, enabled: false } })).toBe(
      undefined,
    );
    expect(resolveBackgroundSignInOffer({})).toBe(undefined);
    expect(resolveBackgroundSignInOffer()).toBe(undefined);
  });
});

describe('createBackgroundSignInHost', () => {
  it('needs nothing and reads no stored sign-in until an operator turns it on', async () => {
    const { host, methods } = setup();

    expect(await host.isBlocked('channels', 'user-1')).toBe(false);
    expect(await host.isBlocked('automations', 'user-1')).toBe(false);
    expect(methods.findToken).not.toHaveBeenCalled();
    expect(methods.getUserById).not.toHaveBeenCalled();
  });

  it('reads the setting from the operator file only', async () => {
    const { host, getAppConfig } = setup(on);
    await host.isBlocked('channels', 'user-1');

    expect(getAppConfig.mock.calls.every(([options]) => options.baseOnly === true)).toBe(true);
  });

  it('blocks only the listed runs of a user who has not signed in', async () => {
    const { host } = setup(on);

    expect(await host.isBlocked('channels', 'user-1')).toBe(true);
    expect(await host.isBlocked('automations', 'user-1')).toBe(false);
    await expect(host.require('channels', 'user-1')).rejects.toBeInstanceOf(
      BackgroundSignInRequiredError,
    );
  });

  it.each<[Channel['credentialMode'] | 'deleted' | 'expired key', number]>([
    ['per_user', 401],
    ['shared', 200],
    ['deleted', 200],
    ['expired key', 200],
  ])('looks for the sign-in of a %s channel only when it is per_user', async (mode, status) => {
    const { host, methods } = setup({ ...on, runs: ['channels', 'apiKeys'] });
    methods.getAgentChannelMetadata.mockResolvedValue(
      mode === 'deleted' || mode === 'expired key' ? null : channelOf(mode),
    );
    if (mode === 'expired key') methods.getAgentApiKeyById.mockResolvedValue(null);
    const app = express();
    app.post(
      '/run',
      (req, res, next) => {
        void host.attach(
          Object.assign(req, { user, apiKeyId: 'key', apiKeyBound: true }),
          res,
          next,
        );
      },
      (_req, res) => {
        res.json({ ran: true });
      },
    );

    await request(app).post('/run').expect(status);
    if (mode !== 'expired key')
      expect(methods.getAgentChannelMetadata).toHaveBeenCalledWith('channel');
    expect(methods.findToken).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  });

  it('asks no sign-in of a shared channel, whose runs would not carry it', async () => {
    const { host } = setup(on);
    const ask = (mode: Channel['credentialMode']) =>
      host.requireInChannel(channelOf(mode), 'U1', 'user-1');

    await expect(ask('shared')).resolves.toBeUndefined();
    await expect(ask('per_user')).rejects.toMatchObject({ reason: 'missing' });
  });

  it.each([
    ['looks for', false, 403],
    ['never looks for', true, 200],
  ])('%s the sign-in of a Discord run (emails must match: %s)', async (_name, match, status) => {
    const { host, methods } = setup({
      ...on,
      runs: ['channels', 'automations'],
      requireEmailMatch: match,
    });
    const asked = { agentTrigger: { event: { source: { type: 'discord' } } } };
    const trigger = keptFrom({ type: 'discord', id: 'message' });
    const app = express();
    app.use(express.json());
    app.post(
      '/run',
      (req, res, next) => {
        captureChatTurnOrigin(req, { triggered: true, body: req.body });
        void host.attach(Object.assign(req, { user }), res, next);
      },
      (_req, res) => {
        res.json({ ran: true });
      },
    );

    await request(app).post('/run').send(asked).expect(status);
    /** Work such a run sent to the background comes back as a turn of its own. */
    await request(app).post('/run').send({ agentCompletion: { trigger } });
    await request(app).post('/run').send({ agentEventDelivery: { trigger } });
    expect(methods.findToken).toHaveBeenCalledTimes(match ? 0 : 3);
  });

  it.each(['remote_api_key', 'subscription'])(
    'gives a %s event that calls itself a Discord message no sign-in meant for channels',
    async (type) => {
      const { host, methods } = setup(on);
      const trigger = keptFrom({ type, id: 'outside' });
      const event = { type: 'discord.ask', source: { type, id: 'outside' } };
      const app = express();
      app.use(express.json());
      app.post(
        '/run',
        (req, res, next) => {
          captureChatTurnOrigin(req, { triggered: true, body: req.body });
          void host.attach(Object.assign(req, { user }), res, next);
        },
        (_req, res) => {
          res.json({ ran: true });
        },
      );

      for (const body of [
        { agentTrigger: { event } },
        { agentCompletion: { trigger } },
        { agentEventDelivery: { trigger } },
      ])
        await request(app).post('/run').send(body).expect(200);
      expect(methods.findToken).not.toHaveBeenCalled();
    },
  );

  describe('for a run that executes in another process', () => {
    const everywhere = { ...on, runs: ['channels', 'apiKeys'] as BackgroundSignInRun[] };

    it('looks for the sign-in only where the run may carry one', async () => {
      const { host, methods } = setup(everywhere);
      await expect(host.issue({ kind: 'apiKey' }, user, {})).rejects.toMatchObject({
        reason: 'missing',
      });
      expect(methods.getAgentApiKeyById).not.toHaveBeenCalled();

      methods.getAgentChannelMetadata.mockResolvedValue(channelOf('shared'));
      methods.findToken.mockClear();
      const key = { kind: 'key', keyId: 'key' } as const;
      expect(await host.issue(key, user, {})).toBeNull();
      expect(methods.getAgentApiKeyById).toHaveBeenCalledWith('key', 'user-1');
      await expect(host.issue(key, user, { issued: 'before' })).rejects.toMatchObject({
        reason: 'not_eligible',
      });
      expect(methods.findToken).not.toHaveBeenCalled();
    });

    it('looks for it for a turn that nobody sent themselves, as an operator allows', async () => {
      const all = { ...everywhere, runs: ['channels', 'automations'] as BackgroundSignInRun[] };
      const { host } = setup(all);
      for (const kind of ['automations', 'channels'] as const) {
        await expect(host.issue({ kind }, user, {})).rejects.toMatchObject({ reason: 'missing' });
      }
      const strict = setup({ ...all, requireEmailMatch: true });
      expect(await strict.host.issue({ kind: 'channels' }, user, {})).toBeNull();
    });

    it('has none while an operator has it off', async () => {
      const { host, methods } = setup();
      expect(await host.issue({ kind: 'key', keyId: 'key' }, user, {})).toBeNull();
      expect(methods.getAgentApiKeyById).not.toHaveBeenCalled();
    });
  });

  it('never blocks a user who does not sign in with OpenID', async () => {
    const { host, methods } = setup(on);
    methods.getUserById.mockResolvedValue({ ...user, provider: 'local' } as IUser);

    expect(await host.isBlocked('channels', 'user-1')).toBe(false);
  });

  it('blocks an account that is being deleted', async () => {
    const { host, methods } = setup(on);
    methods.isAgentTriggerPrincipalActive.mockResolvedValue(false);

    expect(await host.isBlocked('channels', 'user-1')).toBe(true);
  });

  it('turns on without a usable callback address while nobody signs in', async () => {
    expect(() =>
      createBackgroundSignInHost({
        flights,
        methods: setup().methods,
        readChannelRun: jest.fn(),
        readSlackProfile: jest.fn(),
        getAppConfig: async () => ({}) as AppConfig,
        provider: {
          issuer: () => undefined,
          authorizationUrl: jest.fn(),
          exchange: jest.fn(),
          refresh: jest.fn(),
          revoke: jest.fn(),
        },
        flowSecret: 'secret',
        getLogin: () => ({ redirectUri: 'chat.example.test/oauth/openid/callback' }),
        clientUrl: '',
      }),
    ).not.toThrow();
  });

  it('gives the readiness check the source the run will use, for automations only', async () => {
    const automations = setup({ ...on, runs: ['automations'] });
    const source = await automations.host.getUpstreamTokens(user);
    await expect(source?.()).rejects.toBeInstanceOf(BackgroundSignInRequiredError);

    expect(await setup(on).host.getUpstreamTokens(user)).toBeNull();
    expect(await setup().host.getUpstreamTokens(user)).toBeNull();
  });

  it('accepts a user who may only use event triggers', async () => {
    const { host, methods } = setup(on);
    const role = { permissions: { [PermissionTypes.AGENT_EVENTS]: { [Permissions.USE]: true } } };
    methods.getRoleByName.mockResolvedValue(role as unknown as IRole);

    await expect(host.require('channels', 'user-1')).rejects.toMatchObject({ reason: 'missing' });
  });

  describe('signing out', () => {
    const ended = { status: 200 };

    it('removes the sign-in after the session, and fails when it cannot', async () => {
      const { host, methods } = setup(on);
      methods.replaceTokenIfCurrent.mockResolvedValue(true);
      const endSession = jest.fn(async () => {
        expect(methods.deleteTokens).not.toHaveBeenCalled();
        return ended;
      });
      expect(await host.signOut(user, endSession)).toBe(ended);
      expect(methods.deleteTokens).toHaveBeenCalledTimes(1);

      methods.deleteTokens.mockRejectedValue(new Error('store unavailable'));
      await expect(host.signOut(user, async () => ended)).rejects.toMatchObject({
        statusCode: 503,
      });
    });

    it('removes it too when the session did not end, and reports that failure', async () => {
      const { host, methods } = setup(on);
      methods.replaceTokenIfCurrent.mockResolvedValue(true);
      const failure = new Error('session store unavailable');
      const endSession = () => Promise.reject(failure);

      await expect(host.signOut(user, endSession)).rejects.toBe(failure);
      expect(methods.deleteTokens).toHaveBeenCalledTimes(1);
      methods.deleteTokens.mockRejectedValue(new Error('store unavailable'));
      await expect(host.signOut(user, endSession)).rejects.toBe(failure);
    });

    it('still removes the sign-in while this is off, and never fails over it', async () => {
      const { host, methods, revoke } = setup();
      expect(await host.signOut(user, async () => ended)).toBe(ended);
      await host.revokeById('user-1', 'unlinked');
      expect(methods.deleteTokens).toHaveBeenCalledTimes(2);

      methods.deleteTokens.mockRejectedValue(new Error('store unavailable'));
      expect(await host.signOut(user, async () => ended)).toBe(ended);
      await expect(host.revokeById('user-1', 'unlinked')).resolves.toBeUndefined();
      methods.getUserById.mockRejectedValue(new Error('store unavailable'));
      await expect(host.revokeById('user-1', 'unlinked')).resolves.toBeUndefined();
      const failure = new Error('session store unavailable');
      await expect(host.signOut(user, () => Promise.reject(failure))).rejects.toBe(failure);

      expect(methods.findToken).not.toHaveBeenCalled();
      expect(methods.replaceTokenIfCurrent).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
    });

    it('checks nothing else while this is off', async () => {
      const { host, methods, readSlackProfile } = setup();
      await host.recheck('user-1');
      await host.requireInChannel(channelOf('per_user'), 'U1', 'user-1');
      for (const method of Object.values(methods)) expect(method).not.toHaveBeenCalled();
      expect(readSlackProfile).not.toHaveBeenCalled();
    });

    it('only ends the session of a user with no OpenID sign-in', async () => {
      const { host, methods } = setup(on);
      const local = { ...user, provider: 'local' } as IUser;

      expect(await host.signOut(local, async () => ended)).toBe(ended);
      expect(await host.signOut(undefined, async () => ended)).toBe(ended);
      expect(methods.deleteTokens).not.toHaveBeenCalled();
    });
  });

  it('passes an outage on instead of answering', async () => {
    const { host, methods } = setup(on);
    methods.findToken.mockRejectedValue(new Error('store unavailable'));

    await expect(host.isBlocked('channels', 'user-1')).rejects.toMatchObject({ statusCode: 503 });
  });
});
