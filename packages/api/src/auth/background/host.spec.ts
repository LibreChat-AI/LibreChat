import express from 'express';
import request from 'supertest';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AgentApiKeyBinding, AppConfig, IRole, IUser } from '@librechat/data-schemas';
import type { BackgroundSignInHostDependencies } from './host';
import { createBackgroundSignInHost, resolveBackgroundSignInOffer } from './host';
import { createOpenIDRefreshFlightService } from '~/auth/openid/flight';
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
      async (): Promise<{ credentialMode?: string } | null> => ({ credentialMode: 'per_user' }),
    ),
  };
  const getAppConfig = jest.fn<
    ReturnType<BackgroundSignInHostDependencies['getAppConfig']>,
    Parameters<BackgroundSignInHostDependencies['getAppConfig']>
  >(async () => ({ backgroundSignIn: section }) as AppConfig);
  const host = createBackgroundSignInHost({
    methods,
    getAppConfig,
    flights,
    provider: {
      issuer: () => issuer,
      authorizationUrl: jest.fn(),
      exchange: jest.fn(),
      refresh: jest.fn(),
      revoke: jest.fn(),
    },
    flowSecret: 'secret',
    redirectUri: 'https://chat.example.test/oauth/openid/callback',
    clientUrl: 'https://chat.example.test',
  });
  return { host, methods, getAppConfig };
}

const on = { enabled: true, maxAgeDays: 30, idleDays: 7, runs: ['channels' as const] };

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

  it.each([
    ['per_user', 401],
    ['shared', 200],
    ['deleted', 200],
    ['expired key', 200],
  ])('looks for the sign-in of a %s channel only when it is per_user', async (mode, status) => {
    const { host, methods } = setup({ ...on, runs: ['channels', 'apiKeys'] });
    methods.getAgentChannelMetadata.mockResolvedValue(
      mode === 'deleted' ? null : { credentialMode: mode },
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
        getAppConfig: async () => ({}) as AppConfig,
        provider: {
          issuer: () => undefined,
          authorizationUrl: jest.fn(),
          exchange: jest.fn(),
          refresh: jest.fn(),
          revoke: jest.fn(),
        },
        flowSecret: 'secret',
        redirectUri: 'chat.example.test/oauth/openid/callback',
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

    it('neither waits for the store nor fails with it while this is off', async () => {
      const { host, methods } = setup();
      const down = new Error('store unavailable');
      methods.deleteTokens
        .mockReturnValueOnce(new Promise(() => undefined))
        .mockRejectedValue(down);
      methods.getUserById.mockRejectedValue(down);

      expect(await host.signOut(user, async () => ended)).toBe(ended);
      expect(await host.signOut(user, async () => ended)).toBe(ended);
      await expect(host.revokeById('user-1', 'unlinked')).resolves.toBeUndefined();
      await expect(host.recheck('user-1')).resolves.toBeUndefined();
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
