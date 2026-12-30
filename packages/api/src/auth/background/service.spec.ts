import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
  BackgroundSignInGrant,
  BackgroundSignInSettings,
  BackgroundSignInPrincipal,
  BackgroundSignInDependencies,
} from './service';
import type { OpenIDRefreshFlightDeps } from '~/auth/openid/flight';

process.env.CREDS_KEY =
  process.env.CREDS_KEY || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

// Loaded in beforeAll: encryption reads CREDS_KEY once, when its module loads.
let logger: typeof import('@librechat/data-schemas').logger;
let createBackgroundSignIn: typeof import('./service').createBackgroundSignIn;
let createFlights: typeof import('~/auth/openid/flight').createOpenIDRefreshFlightService;
let encryptV2: OpenIDRefreshFlightDeps['encrypt'];
let decryptV2: OpenIDRefreshFlightDeps['decrypt'];
let BackgroundSignInError: typeof import('./errors').BackgroundSignInError;
let BackgroundSignInRefusedError: typeof import('./errors').BackgroundSignInRefusedError;
let BackgroundSignInRequiredError: typeof import('./errors').BackgroundSignInRequiredError;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const issuer = 'https://issuer.example.test';

let mongo: MongoMemoryServer;
let methods: BackgroundSignInDependencies['store'] & OpenIDRefreshFlightDeps['db'];

beforeAll(async () => {
  const schemas = await import('@librechat/data-schemas');
  ({ logger, encryptV2, decryptV2 } = schemas);
  ({ createBackgroundSignIn } = await import('./service'));
  ({ createOpenIDRefreshFlightService: createFlights } = await import('~/auth/openid/flight'));
  ({ BackgroundSignInError, BackgroundSignInRefusedError, BackgroundSignInRequiredError } =
    await import('./errors'));
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  schemas.createModels(mongoose);
  methods = schemas.createMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const logged: string[] = [];
beforeEach(async () => {
  await mongoose.models.Token.collection.deleteMany({});
  await mongoose.models.OpenIDRefreshFlight.collection.deleteMany({});
  logged.length = 0;
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
      logged.push(JSON.stringify(args));
      return logger;
    });
  }
});

afterEach(() => jest.restoreAllMocks());

function setup() {
  let clock = Date.now();
  let issued = 0;
  const user: BackgroundSignInPrincipal = {
    id: String(new mongoose.Types.ObjectId()),
    provider: 'openid',
    openidId: 'subject-1',
    openidIssuer: issuer,
    tenantId: 'tenant-a',
    role: 'USER',
  };
  const grant = (extra: Partial<BackgroundSignInGrant> = {}): BackgroundSignInGrant => {
    issued += 1;
    return {
      accessToken: `access-secret-${issued}`,
      refreshToken: `refresh-secret-${issued}`,
      expiresAt: clock + HOUR,
      subject: 'subject-1',
      issuer,
      ...extra,
    };
  };
  const states: string[] = [];
  const provider = {
    issuer: () => issuer,
    authorizationUrl: jest.fn(async ({ state }: { state: string }) => {
      states.push(state);
      return `${issuer}/authorize`;
    }),
    exchange: jest.fn(async () => grant()),
    refresh: jest.fn(async (_refreshToken: string) => grant()),
    revoke: jest.fn(async (_refreshToken: string) => undefined),
  };
  const settings: BackgroundSignInSettings = {
    enabled: true,
    maxAgeMs: 30 * DAY,
    idleMs: 7 * DAY,
    runs: ['channels'],
    require: 'always',
  };
  const isPermitted = jest.fn(async () => true);
  const getPrincipal = jest.fn(async (): Promise<BackgroundSignInPrincipal | null> => user);
  const store = {
    findToken: methods.findToken,
    deleteTokens: methods.deleteTokens,
    replaceTokenIfCurrent: methods.replaceTokenIfCurrent,
  };
  const flights = createFlights({
    db: methods,
    logger,
    encrypt: encryptV2,
    decrypt: decryptV2,
  });
  const create = (flowSecret: string | undefined = 'secret') =>
    createBackgroundSignIn({
      store,
      flights,
      provider,
      isPermitted,
      getPrincipal,
      flowSecret,
      getSettings: async () => settings,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
        await new Promise((resolve) => setTimeout(resolve, 2));
      },
    });
  const service = create();
  const callback = (state: string) =>
    new URL(`https://chat.example.test/oauth/openid/callback?code=c&state=${state}`);
  const start = async () => {
    const { flow } = await service.begin(user, '/settings');
    return { flow, url: callback(states[states.length - 1]) };
  };
  const connect = async () => {
    const { flow, url } = await start();
    return service.complete(flow, url);
  };
  return {
    user,
    grant,
    store,
    start,
    create,
    service,
    connect,
    callback,
    flights,
    settings,
    provider,
    isPermitted,
    getPrincipal,
    leases: () => mongoose.models.OpenIDRefreshFlight.collection.find({}).toArray(),
    rows: () => mongoose.models.Token.collection.find({}).toArray(),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const required = (reason: string) => ({
  reason,
  statusCode: 401,
  code: 'background_sign_in_required',
});

describe('capturing a sign-in', () => {
  it('stores one encrypted record that a run can use', async () => {
    const { connect, service, user, rows } = setup();
    await connect();

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-1' });
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ tenantId: 'tenant-a', type: 'background_sign_in' });
    expect(JSON.stringify(stored)).not.toMatch(/secret|subject-1/);
  });

  it('hands the run no refresh token', async () => {
    const { connect, service, user } = setup();
    await connect();

    expect(JSON.stringify(await service.resolve(user))).not.toContain('refresh-secret');
  });

  it('replaces the record when the same user signs in again', async () => {
    const { connect, service, user, rows } = setup();
    await connect();
    await connect();

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(await rows()).toHaveLength(1);
  });

  it.each<[string, Partial<BackgroundSignInGrant>, string]>([
    ['another account', { subject: 'subject-2' }, 'identity_mismatch'],
    ['another issuer', { issuer: 'https://other.example.test' }, 'identity_mismatch'],
    ['no identity', { subject: undefined }, 'identity_mismatch'],
    ['no refresh token', { refreshToken: undefined }, 'offline_access_unavailable'],
  ])('stores nothing for %s', async (_name, extra, code) => {
    const { connect, provider, grant, rows } = setup();
    provider.exchange.mockResolvedValueOnce(grant(extra));

    await expect(connect()).rejects.toMatchObject({ code });
    expect(await rows()).toHaveLength(0);
  });

  it('refuses a callback whose state is not the one it issued', async () => {
    const { start, service, provider, callback } = setup();
    const { flow } = await start();

    expect(await service.recognize(flow, 'other')).toBeNull();
    expect(await service.recognize('not-a-flow', 'other')).toBeNull();
    await expect(service.complete(flow, callback('other'))).rejects.toMatchObject({
      code: 'flow_invalid',
    });
    expect(provider.exchange).not.toHaveBeenCalled();
  });

  it('does not open a flow the browser changed', async () => {
    const { start, service } = setup();
    const { flow, url } = await start();
    const flipped = flow.replace(/^./, (digit) => (digit === '0' ? '1' : '0'));
    const state = url.searchParams.get('state') ?? '';

    expect(await service.recognize(flipped, state)).toBeNull();
    expect(await service.recognize(flow.slice(0, flow.lastIndexOf('.')), state)).toBeNull();
    await expect(service.complete(flipped, url)).rejects.toMatchObject({ code: 'flow_invalid' });
  });

  it('seals and opens no flow without the secret of the deployment', async () => {
    const { start, create, user } = setup();
    const { flow, url } = await start();
    const without = create('');

    await expect(without.begin(user, '/')).rejects.toMatchObject({ code: 'unavailable' });
    expect(await without.recognize(flow, url.searchParams.get('state') ?? '')).toBeNull();
  });

  it('refuses a flow that lapsed while the provider answered', async () => {
    const { start, service, provider, grant, advance, rows } = setup();
    const { flow, url } = await start();
    provider.exchange.mockImplementationOnce(async () => {
      advance(11 * 60 * 1000);
      return grant();
    });

    await expect(service.complete(flow, url)).rejects.toMatchObject({ code: 'flow_invalid' });
    expect(await rows()).toEqual([]);
  });

  it('refuses a flow that took too long', async () => {
    const { start, service, advance } = setup();
    const { flow, url } = await start();
    expect(await service.recognize(flow, url.searchParams.get('state') ?? '')).toBe('/settings');
    advance(11 * 60 * 1000);

    await expect(service.complete(flow, url)).rejects.toMatchObject({ code: 'flow_invalid' });
  });

  it.each(['before', 'during'])('stores nothing when revoked %s the exchange', async (when) => {
    const { start, service, user, provider, grant } = setup();
    const { flow, url } = await start();
    if (when === 'before') await service.revoke(user, 'signed_out');
    else
      provider.exchange.mockImplementationOnce(async () => {
        await service.revoke(user, 'signed_out');
        return grant();
      });

    await expect(service.complete(flow, url)).rejects.toMatchObject({ code: 'flow_invalid' });
    await expect(service.resolve(user)).rejects.toMatchObject(required('missing'));
  });

  it('accepts a sign-in started after a revocation', async () => {
    const { connect, service, user, advance } = setup();
    await service.revoke(user, 'signed_out');
    advance(1);
    await connect();

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-1' });
  });

  it.each([
    ['before storing', 0],
    ['while storing', 1],
  ])('keeps nothing for an account gone %s', async (_name, lookups) => {
    const { start, service, user, getPrincipal, rows } = setup();
    const { flow, url } = await start();
    getPrincipal.mockResolvedValue(null);
    for (let i = 0; i < lookups; i++) getPrincipal.mockResolvedValueOnce(user);

    await expect(service.complete(flow, url)).rejects.toBeInstanceOf(BackgroundSignInError);
    expect(await rows()).toHaveLength(0);
  });

  it.each([
    ['is off', 'disabled'],
    ['is not permitted', 'forbidden'],
  ])('offers no sign-in when it %s', async (_name, code) => {
    const { service, user, settings, isPermitted } = setup();
    if (code === 'disabled') settings.enabled = false;
    else isPermitted.mockResolvedValue(false);

    await expect(service.begin(user, '/')).rejects.toMatchObject({ code });
  });
});

describe('which runs need a sign-in', () => {
  it('refuses a listed run and leaves the others alone', async () => {
    const { service, user, settings, connect } = setup();

    await expect(service.provide('channels', user)).rejects.toMatchObject(required('missing'));
    expect(await service.provide('apiKeys', user)).toBeNull();
    expect(await service.provide('channels', { ...user, provider: 'local' })).toBeNull();
    await connect();
    expect(await service.provide('channels', user)).toMatchObject({
      access_token: 'access-secret-1',
    });
    settings.enabled = false;
    expect(await service.provide('channels', user)).toBeNull();
  });

  it('clears a record left from before it was turned off', async () => {
    const { service, user, settings, connect, rows } = setup();
    await connect();
    settings.enabled = false;
    await service.revoke(user, 'signed_out');

    expect(await rows()).toHaveLength(0);
  });
});

describe('using a sign-in', () => {
  it('refuses a run with no record', async () => {
    const { service, user } = setup();
    const failure = service.resolve(user);

    await expect(failure).rejects.toBeInstanceOf(BackgroundSignInRequiredError);
    await expect(failure).rejects.toMatchObject(required('missing'));
  });

  it('removes the record at the maximum age, however often it was used', async () => {
    const { connect, service, user, advance, rows } = setup();
    await connect();
    for (let day = 0; day < 29; day++) {
      advance(DAY);
      await service.resolve(user);
    }
    advance(DAY);

    await expect(service.resolve(user)).rejects.toMatchObject(required('expired'));
    expect(await rows()).toHaveLength(0);
  });

  it('removes the record once it was idle too long', async () => {
    const { connect, service, user, provider, advance, rows } = setup();
    await connect();
    advance(7 * DAY);

    await expect(service.resolve(user)).rejects.toMatchObject(required('idle'));
    expect(await rows()).toHaveLength(0);
    expect(provider.revoke).toHaveBeenCalledWith('refresh-secret-1');
  });

  it('applies a shortened limit to a record stored under the longer one', async () => {
    const { connect, service, user, provider, settings, advance } = setup();
    await connect();
    advance(2 * DAY);
    settings.maxAgeMs = DAY;
    provider.revoke.mockRejectedValueOnce(new Error('provider unavailable'));

    await expect(service.resolve(user)).rejects.toMatchObject(required('expired'));
    expect(provider.revoke).toHaveBeenCalledWith('refresh-secret-1');
  });

  it.each<[string, Partial<BackgroundSignInPrincipal>]>([
    ['user', { id: String(new mongoose.Types.ObjectId()) }],
    ['tenant', { tenantId: 'tenant-b' }],
    ['issuer', { openidIssuer: 'https://other.example.test' }],
  ])('never answers for another %s', async (_name, other) => {
    const { connect, service, user } = setup();
    await connect();

    await expect(service.resolve({ ...user, ...other })).rejects.toMatchObject(required('missing'));
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-1' });
  });

  it('refuses and removes a record whose subject is no longer the same', async () => {
    const { connect, service, user, provider, rows } = setup();
    await connect();

    await expect(service.resolve({ ...user, openidId: 'subject-2' })).rejects.toMatchObject(
      required('identity_mismatch'),
    );
    expect(await rows()).toHaveLength(0);
    expect(provider.revoke).toHaveBeenCalledWith('refresh-secret-1');
  });

  it('revokes the record when the user lost the permission', async () => {
    const { connect, service, user, isPermitted } = setup();
    await connect();
    isPermitted.mockResolvedValue(false);
    await expect(service.resolve(user)).rejects.toMatchObject(required('permission_lost'));
    isPermitted.mockResolvedValue(true);

    await expect(service.resolve(user)).rejects.toMatchObject(required('missing'));
  });

  it('only reads when the user looks, and removes it on a recheck of the permission', async () => {
    const { connect, service, user, isPermitted, rows } = setup();
    await connect();
    const stored = await rows();
    await service.recheck(user);
    isPermitted.mockResolvedValue(false);
    expect(await service.status(user)).toEqual({ enabled: false, connected: false });
    expect(await rows()).toEqual(stored);

    await service.recheck(user);
    isPermitted.mockResolvedValue(true);
    expect(await service.status(user)).toMatchObject({ enabled: true, connected: false });
  });

  it('never sends a token to a provider configured after it was issued', async () => {
    const { connect, service, user, provider, advance, rows } = setup();
    await connect();
    advance(HOUR);
    provider.issuer = () => 'https://other.example.test';

    await expect(service.resolve(user)).rejects.toMatchObject(required('identity_mismatch'));
    expect(provider.refresh).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it.each([true, false])(
    'removes one stored under an earlier issuer of the account (on: %s)',
    async (enabled) => {
      const { connect, service, user, settings, rows } = setup();
      await connect();
      settings.enabled = enabled;
      await service.revoke({ ...user, openidIssuer: 'https://other.example.test' }, 'signed_out');

      /** Only the marker that voids unfinished sign-ins may remain. */
      expect(await rows()).toHaveLength(enabled ? 1 : 0);
      settings.enabled = true;
      await expect(service.resolve(user)).rejects.toMatchObject(required('missing'));
    },
  );

  it('refuses a record it cannot read, which a new sign-in replaces', async () => {
    const { connect, service, user, rows } = setup();
    await connect();
    await mongoose.models.Token.collection.updateMany({}, { $set: { token: 'not-ours' } });

    await expect(service.resolve(user)).rejects.toMatchObject(required('unreadable'));
    expect(await rows()).toHaveLength(1);
    await connect();
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
  });
});

describe('refreshing', () => {
  it('spends the stored refresh token and saves the rotated one', async () => {
    const { connect, service, user, provider, advance } = setup();
    await connect();
    advance(HOUR);
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    advance(HOUR);
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-3' });

    expect(provider.refresh.mock.calls.map(([token]) => token)).toEqual([
      'refresh-secret-1',
      'refresh-secret-2',
    ]);
  });

  it('keeps the refresh token of a provider that does not rotate it', async () => {
    const { connect, service, user, provider, grant, advance } = setup();
    await connect();
    provider.refresh.mockImplementation(async () => grant({ refreshToken: undefined }));
    advance(HOUR);
    await service.resolve(user);
    advance(HOUR);
    await service.resolve(user);

    expect(provider.refresh).toHaveBeenLastCalledWith('refresh-secret-1');
  });

  it('spends it once when several replicas need it together', async () => {
    const { connect, create, user, provider, grant, advance } = setup();
    await connect();
    advance(HOUR);
    provider.refresh.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return grant();
    });

    const replicas = [create(), create(), create()];
    const results = await Promise.all(replicas.map((replica) => replica.resolve(user)));
    expect(provider.refresh).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.access_token)).toEqual([
      'access-secret-2',
      'access-secret-2',
      'access-secret-2',
    ]);
  });

  it('ends the record when the provider refuses it, and does not ask again', async () => {
    const { connect, service, user, provider, advance, rows } = setup();
    await connect();
    advance(HOUR);
    provider.refresh.mockRejectedValueOnce(new BackgroundSignInRefusedError());

    await expect(service.resolve(user)).rejects.toMatchObject(required('refused'));
    await expect(service.resolve(user)).rejects.toMatchObject(required('refused'));
    expect(provider.refresh).toHaveBeenCalledTimes(1);
    expect(await service.status(user)).toMatchObject({ enabled: true, connected: false });
    const [{ expiresAt }] = await rows();
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000);

    await connect();
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
  });

  it('keeps what a stalled replica saves after the one that took over was refused', async () => {
    const { connect, service, create, user, provider, grant, advance } = setup();
    await connect();
    advance(HOUR);
    provider.refresh
      .mockImplementationOnce(async () => {
        /** The provider rotated the token for this replica, which stalls before it can save. */
        await mongoose.models.OpenIDRefreshFlight.collection.updateMany(
          {},
          { $set: { lockExpiresAt: new Date(0) } },
        );
        await expect(create().resolve(user)).rejects.toMatchObject(required('refused'));
        return grant();
      })
      .mockRejectedValueOnce(new BackgroundSignInRefusedError());

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(await create().resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(provider.refresh).toHaveBeenCalledTimes(2);
  });

  it('renews an ID token that ends before its access token', async () => {
    const { connect, service, user, provider, grant, advance } = setup();
    const idToken = { idToken: 'id-1', idTokenExpiresAt: Date.now() + 10 * 60 * 1000 };
    provider.exchange.mockResolvedValueOnce(grant(idToken));
    await connect();
    advance(5 * 60 * 1000);
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-1' });
    advance(4 * 60 * 1000);
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });

    /** This provider sent no new ID token, so asking again for one would not help. */
    advance(10 * 60 * 1000);
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(provider.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps the record when the provider cannot be reached', async () => {
    const { connect, service, user, provider, advance } = setup();
    await connect();
    advance(HOUR);
    provider.refresh.mockRejectedValueOnce(new Error('socket hang up refresh-secret-1'));

    const failure = await service.resolve(user).catch((error: Error) => error);
    expect(failure).toMatchObject({ code: 'unavailable', statusCode: 503 });
    expect(`${failure}${logged.join()}`).not.toContain('secret');
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
  });

  it('keeps the record when the store cannot be reached', async () => {
    const { connect, service, user, store } = setup();
    await connect();
    const { findToken } = store;
    store.findToken = async () => {
      throw new Error('connection lost');
    };
    await expect(service.resolve(user)).rejects.toMatchObject({ code: 'unavailable' });
    store.findToken = findToken;

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-1' });
  });

  it('saves the rotated token through a short store outage', async () => {
    const { connect, service, user, store, provider, grant, advance } = setup();
    await connect();
    advance(HOUR);
    const { replaceTokenIfCurrent } = store;
    let failures = 2;
    provider.refresh.mockImplementationOnce(async () => {
      store.replaceTokenIfCurrent = async (...args) => {
        if (failures-- > 0) throw new Error('connection lost');
        return replaceTokenIfCurrent(...args);
      };
      return grant();
    });

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    advance(HOUR);
    await service.resolve(user);
    expect(provider.refresh).toHaveBeenLastCalledWith('refresh-secret-2');
  });

  it('refuses a refreshed token that belongs to another account', async () => {
    const { connect, service, user, provider, grant, advance, rows } = setup();
    await connect();
    advance(HOUR);
    provider.refresh.mockResolvedValueOnce(grant({ subject: 'subject-2' }));

    await expect(service.resolve(user)).rejects.toMatchObject(required('identity_mismatch'));
    expect(await rows()).toHaveLength(0);
    expect(provider.revoke).toHaveBeenCalledWith('refresh-secret-2');
  });

  it('does not bring back a record erased with the account while it refreshed', async () => {
    const { connect, service, user, provider, grant, store, advance, rows } = setup();
    await connect();
    advance(HOUR);
    provider.refresh.mockImplementationOnce(async () => {
      await store.deleteTokens({ userId: user.id });
      return grant();
    });

    await expect(service.resolve(user)).rejects.toMatchObject(required('missing'));
    expect(await rows()).toEqual([]);
  });

  it('does not bring back a record revoked while it refreshed', async () => {
    const { connect, service, user, provider, grant, advance } = setup();
    await connect();
    advance(HOUR);
    provider.refresh.mockImplementationOnce(async () => {
      await service.revoke(user, 'signed_out');
      return grant();
    });

    await expect(service.resolve(user)).rejects.toMatchObject(required('missing'));
    await expect(service.resolve(user)).rejects.toMatchObject(required('missing'));
  });

  it('lets another replica take over a lease whose owner died', async () => {
    const { connect, service, user, provider, flights, advance, leases } = setup();
    const acquire = flights.acquireOpenIDRefreshFlight;
    await connect();
    advance(HOUR);
    const dead = jest
      .spyOn(flights, 'acquireOpenIDRefreshFlight')
      .mockImplementationOnce(async (args) => {
        await acquire({ ...args, ownerId: 'dead', lockTtl: 300 });
        return acquire(args);
      });

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(dead.mock.calls.length).toBeGreaterThan(1);
    expect(provider.refresh).toHaveBeenCalledTimes(1);
    expect((await leases())[0]).toMatchObject({ status: 'completed' });
  }, 15_000);

  it('keeps the record when the provider refuses a token another replica took over', async () => {
    const { connect, service, user, provider, advance } = setup();
    await connect();
    advance(HOUR);
    provider.refresh.mockImplementationOnce(async () => {
      /** This replica stalled, so another one holds the lease and spent the token first. */
      await mongoose.models.OpenIDRefreshFlight.collection.updateMany(
        {},
        { $set: { ownerId: 'other', lockExpiresAt: new Date(0) } },
      );
      throw new BackgroundSignInRefusedError();
    });

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(provider.refresh).toHaveBeenCalledTimes(2);
  });

  it('does not send a token once another replica took its lease over', async () => {
    const { connect, service, user, store, provider, advance } = setup();
    await connect();
    advance(HOUR);
    const { findToken } = store;
    let reads = 0;
    store.findToken = async (query) => {
      if (++reads === 2) {
        await mongoose.models.OpenIDRefreshFlight.collection.updateMany(
          {},
          { $set: { ownerId: 'other', lockExpiresAt: new Date(0) } },
        );
      }
      return findToken(query);
    };

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(reads).toBe(4);
    expect(provider.refresh).toHaveBeenCalledTimes(1);
  });

  it('spends nothing when the lease cannot be taken', async () => {
    const { connect, service, user, provider, flights, advance } = setup();
    await connect();
    advance(HOUR);
    jest
      .spyOn(flights, 'acquireOpenIDRefreshFlight')
      .mockRejectedValueOnce(new Error('connection lost'));

    await expect(service.resolve(user)).rejects.toMatchObject({ code: 'unavailable' });
    expect(provider.refresh).not.toHaveBeenCalled();
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
  });

  it('does not spend a token again that was replaced before it got the lease', async () => {
    const { connect, service, create, user, provider, flights, advance } = setup();
    const acquire = flights.acquireOpenIDRefreshFlight;
    await connect();
    advance(HOUR);
    jest.spyOn(flights, 'acquireOpenIDRefreshFlight').mockImplementationOnce(async (args) => {
      await create().resolve(user);
      await mongoose.models.OpenIDRefreshFlight.collection.deleteMany({});
      return acquire(args);
    });

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(provider.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps no credential in the lease', async () => {
    const { connect, service, user, advance, leases } = setup();
    await connect();
    advance(HOUR);
    await service.resolve(user);

    const [lease] = await leases();
    expect(await decryptV2(lease.encryptedResult)).not.toContain('secret');
    expect(JSON.stringify(lease)).not.toContain(user.id);
  });

  it('stops waiting for another replica when the run is cancelled', async () => {
    const { connect, service, user, provider, flights, advance } = setup();
    const acquire = flights.acquireOpenIDRefreshFlight;
    await connect();
    const source = await service.source('channels', user);
    advance(HOUR);
    const controller = new AbortController();
    jest.spyOn(flights, 'acquireOpenIDRefreshFlight').mockImplementationOnce(async (args) => {
      await acquire({ ...args, ownerId: 'other' });
      setTimeout(() => controller.abort(), 50);
      return acquire(args);
    });

    await expect(source?.({ signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(provider.refresh).not.toHaveBeenCalled();
  });
});

describe('a token that is short-lived, unstated or turned down', () => {
  const MINUTE = 60 * 1000;

  it('reuses a token that lives five minutes instead of renewing it each time', async () => {
    const { connect, service, user, provider, grant, advance } = setup();
    provider.exchange.mockImplementation(async () => grant({ expiresAt: Date.now() + 5 * MINUTE }));
    await connect();
    await service.resolve(user);
    advance(2 * MINUTE);
    await service.resolve(user);
    expect(provider.refresh).not.toHaveBeenCalled();
    advance(2 * MINUTE);
    await service.resolve(user);
    expect(provider.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not call a token expired when the provider gave no lifetime', async () => {
    const { connect, service, user, provider, grant, advance } = setup();
    provider.exchange.mockImplementation(async () => grant({ expiresAt: undefined }));
    await connect();
    expect(await service.resolve(user)).not.toHaveProperty('expires_at');
    expect(provider.refresh).not.toHaveBeenCalled();
    advance(5 * MINUTE);
    await service.resolve(user);
    expect(provider.refresh).toHaveBeenCalledTimes(1);
  });

  it('replaces exactly the token a server turned down', async () => {
    const { connect, service, user, provider } = setup();
    await connect();
    const [first, second] = [
      await service.source('channels', user),
      await service.source('channels', user),
    ];
    expect(await first?.()).toMatchObject({ access_token: 'access-secret-1' });
    await second?.();

    expect(await first?.({ forceRefresh: true })).toMatchObject({
      access_token: 'access-secret-2',
    });
    expect(await second?.({ forceRefresh: true })).toMatchObject({
      access_token: 'access-secret-2',
    });
    expect(provider.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not wait on a provider that returns the token a server turned down', async () => {
    const { connect, service, user, provider, grant } = setup();
    await connect();
    const source = await service.source('channels', user);
    await source?.();
    provider.refresh.mockImplementation(async () =>
      grant({ accessToken: 'access-secret-1', refreshToken: undefined }),
    );

    expect(await source?.({ forceRefresh: true })).toMatchObject({
      access_token: 'access-secret-1',
    });
    expect(await source?.({ forceRefresh: true })).toMatchObject({
      access_token: 'access-secret-1',
    });
    expect(provider.refresh).toHaveBeenCalledTimes(1);
  });

  it('stops a run that is under way once the user removed the sign-in', async () => {
    const { connect, service, user } = setup();
    await connect();
    const source = await service.source('channels', user);
    await source?.();
    await service.revoke(user, 'user_request');

    await expect(source?.()).rejects.toMatchObject(required('missing'));
  });
});

describe('a record that moves on while it is judged', () => {
  it('uses the sign-in the user stored while the old one was refused', async () => {
    const { connect, service, user, store, advance } = setup();
    await connect();
    advance(7 * DAY);
    const { deleteTokens } = store;
    store.deleteTokens = async (query) => {
      store.deleteTokens = deleteTokens;
      await connect();
      return deleteTokens(query);
    };

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
  });

  it('accepts its own write when only the answer was lost', async () => {
    const { connect, service, user, store, provider, grant, advance } = setup();
    await connect();
    advance(HOUR);
    const { replaceTokenIfCurrent } = store;
    provider.refresh.mockImplementationOnce(async () => {
      store.replaceTokenIfCurrent = async (...args) => {
        store.replaceTokenIfCurrent = replaceTokenIfCurrent;
        await replaceTokenIfCurrent(...args);
        throw new Error('connection lost');
      };
      return grant();
    });

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-2' });
    expect(provider.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a token that was saved after its own', async () => {
    const { connect, service, create, user, store, provider, grant, advance } = setup();
    await connect();
    advance(HOUR);
    const { replaceTokenIfCurrent } = store;
    provider.refresh.mockImplementationOnce(async () => {
      store.replaceTokenIfCurrent = async (...args) => {
        store.replaceTokenIfCurrent = replaceTokenIfCurrent;
        await replaceTokenIfCurrent(...args);
        advance(40 * 1000);
        await create().resolve(user);
        throw new Error('connection lost');
      };
      return grant({ expiresAt: Date.now() + HOUR + 90 * 1000 });
    });

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-secret-3' });
    advance(HOUR);
    await service.resolve(user);
    expect(provider.refresh).toHaveBeenLastCalledWith('refresh-secret-3');
  });

  it('keeps the newer access token of a provider that never rotates the refresh token', async () => {
    const { connect, service, user, provider, grant, advance } = setup();
    await connect();
    advance(HOUR);
    const newer = grant({ accessToken: 'access-newer', refreshToken: undefined });
    provider.refresh.mockImplementationOnce(async () => {
      /** This replica's lease lapsed while it waited, and another one renewed meanwhile. */
      await mongoose.models.OpenIDRefreshFlight.collection.deleteMany({});
      provider.refresh.mockImplementationOnce(async () => newer);
      await service.resolve(user);
      return grant({ accessToken: 'access-older', refreshToken: undefined });
    });

    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-newer' });
    expect(await service.resolve(user)).toMatchObject({ access_token: 'access-newer' });
  });
});

describe('ending a sign-in at the provider', () => {
  it.each(['user_request', 'signed_out', 'unlinked'] as const)(
    'revokes the refresh token on %s',
    async (reason) => {
      const { connect, service, user, provider } = setup();
      await connect();
      await service.revoke(user, reason);
      expect(provider.revoke.mock.calls).toEqual([['refresh-secret-1']]);
    },
  );

  it('revokes it once the permission is gone', async () => {
    const { connect, service, user, provider, isPermitted } = setup();
    await connect();
    isPermitted.mockResolvedValue(false);
    await expect(service.resolve(user)).rejects.toMatchObject(required('permission_lost'));
    expect(provider.revoke.mock.calls).toEqual([['refresh-secret-1']]);
  });

  it('removes the record whatever the provider answers', async () => {
    const { connect, service, user, provider } = setup();
    await connect();
    provider.revoke.mockRejectedValueOnce(new Error('refresh-secret-1 unreachable'));
    await service.revoke(user, 'signed_out');

    await expect(service.resolve(user)).rejects.toMatchObject(required('missing'));
    expect(logged.join()).toContain('Not revoked at the provider');
    expect(logged.join()).not.toContain('secret');
  });

  it('also revokes a token that was issued while the sign-in was being removed', async () => {
    const { connect, service, user, provider, grant, advance } = setup();
    await connect();
    advance(HOUR);
    provider.refresh.mockImplementationOnce(async () => {
      await service.revoke(user, 'signed_out');
      return grant();
    });

    await expect(service.resolve(user)).rejects.toMatchObject(required('missing'));
    expect(provider.revoke.mock.calls).toEqual([['refresh-secret-1'], ['refresh-secret-2']]);
  });

  it('never sends a token to a provider that did not issue it', async () => {
    const { connect, service, user, provider } = setup();
    await connect();
    provider.issuer = () => 'https://other.example.test';
    await service.revoke(user, 'signed_out');

    expect(provider.revoke).not.toHaveBeenCalled();
  });
});

describe('what the user and the log see', () => {
  it('offers nothing to a user who cannot sign in this way', async () => {
    const { service, user } = setup();
    expect(await service.status({ ...user, provider: 'local' })).toEqual({
      enabled: false,
      connected: false,
    });
  });

  it('shows the idle limit when that ends it first', async () => {
    const { connect, service, user } = setup();
    await connect();
    const { connectedAt = 0, expiresAt } = await service.status(user);
    expect(expiresAt).toBe(connectedAt + 7 * DAY);
  });

  it('reports dates and what it is for, and never tokens', async () => {
    const { connect, service, user, settings } = setup();
    const { runs } = settings;
    expect(await service.status(user)).toEqual({ enabled: true, connected: false, runs });
    await connect();

    expect(await service.status(user)).toEqual({
      enabled: true,
      connected: true,
      runs,
      connectedAt: expect.any(Number),
      expiresAt: expect.any(Number),
    });
  });

  it('shows no connection after a revocation', async () => {
    const { connect, service, user } = setup();
    await connect();
    await service.revoke(user, 'user_request');

    expect(await service.status(user)).toMatchObject({ enabled: true, connected: false });
  });

  it('logs a use for the run, not for each check made before it', async () => {
    const { connect, service, user } = setup();
    await connect();
    logged.length = 0;
    await service.provide('channels', user, null);
    await (
      await service.source('channels', user, 'checked')
    )?.();
    await service.provide('channels', user);

    const events = logged.map((line) => line.match(/\[backgroundSignIn\] (\w+)/)?.[1]);
    expect(events).toEqual(['checked', 'used']);
  });

  it('logs each step with ids and no token material', async () => {
    const { connect, service, user, advance } = setup();
    await connect();
    advance(HOUR);
    await service.resolve(user);
    await service.revoke(user, 'signed_out');
    advance(1);
    await connect();
    advance(30 * DAY);
    await expect(service.resolve(user)).rejects.toMatchObject(required('expired'));

    const text = logged.join('\n');
    for (const event of ['captured', 'refreshed', 'used', 'deleted', 'expired'])
      expect(text).toContain(`[backgroundSignIn] ${event}`);
    expect(text).toContain(user.id);
    expect(text).not.toMatch(/secret|subject-1/);
  });
});
