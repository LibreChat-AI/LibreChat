import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AppConfig, IRole, IUser } from '@librechat/data-schemas';
import type { BackgroundSignInHostDependencies } from './host';
import { createOpenIDRefreshFlightService } from '~/auth/openid/flight';
import { BackgroundSignInRequiredError } from './errors';
import { createBackgroundSignInHost } from './host';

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
    getAgentApiKeyById: jest.fn(async () => null),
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
    },
    redirectUri: 'https://chat.example.test/oauth/openid/callback',
    clientUrl: 'https://chat.example.test',
  });
  return { host, methods, getAppConfig };
}

const on = { enabled: true, maxAgeDays: 30, idleDays: 7, runs: ['channels' as const] };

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
        },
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

  it('passes an outage on instead of answering', async () => {
    const { host, methods } = setup(on);
    methods.findToken.mockRejectedValue(new Error('store unavailable'));

    await expect(host.isBlocked('channels', 'user-1')).rejects.toMatchObject({ statusCode: 503 });
  });
});
