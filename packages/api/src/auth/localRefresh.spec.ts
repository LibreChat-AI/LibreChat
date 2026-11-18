import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { ISession, IUser } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ProviderSessionAuthorizeOutcome } from './openid/providerSession';
import { ProviderSessionUnavailableError } from './openid/providerSession';
import { createLocalRefreshHandler } from './localRefresh';
import { createLogoutUser } from './logout';

type Methods = ReturnType<typeof createMethods>;
type Deps = Parameters<typeof createLocalRefreshHandler>[0];

/** What one refresh response carried back to the browser. */
type Sent = { status?: number; body?: unknown; cookies: Record<string, string | null> };

let mongoServer: MongoMemoryServer;
let methods: Methods;

/** CI exports `NODE_ENV=CI`, which sends the handler down its sessionless shortcut. */
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'access-secret';
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET ?? 'refresh-secret';
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  await mongoose.disconnect();
  await mongoServer?.stop();
});

afterEach(async () => {
  await mongoose.models.User.deleteMany({});
  await mongoose.models.Session.deleteMany({});
});

async function createUser(): Promise<string> {
  const user = (await methods.createUser(
    { email: `user-${Date.now()}-${Math.random()}@example.com`, provider: 'local' },
    undefined,
    true,
    true,
  )) as Partial<IUser>;
  return String(user._id);
}

/** `AuthService.setAuthTokens` as production wires it: a session it is handed gets rotated. */
async function setAuthTokens(_userId: string, res: Response, session: ISession | null) {
  if (session) {
    res.cookie('refreshToken', await methods.generateRefreshToken(session));
  }
  return 'set-auth-tokens-access-token';
}

function createDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    userProjection: '-password -__v -totpSecret -backupCodes -federatedTokens',
    getUserById: (userId, projection) => methods.getUserById(userId, projection),
    findSession: (query, options) => methods.findSession(query, options),
    generateRefreshToken: (session) => methods.generateRefreshToken(session as ISession),
    generateToken: (user, expiresIn) => methods.generateToken(user as IUser, expiresIn),
    setAuthTokens,
    setCloudFrontAuthCookies: jest.fn(),
    deleteSession: (query) => methods.deleteSession(query),
    deleteAllUserSessions: (query) => methods.deleteAllUserSessions(query),
    clearCloudFrontCookies: jest.fn(),
    authorizeProviderSession: jest.fn().mockResolvedValue({ ok: true }),
    warn: jest.fn(),
    error: jest.fn(),
    ...overrides,
  };
}

/** One tab's refresh, sent with whatever refresh cookie the browser held when the tab sent it. */
async function refresh(deps: Deps, refreshToken: string): Promise<Sent> {
  const sent: Sent = { cookies: {} };
  const res = {
    status: (code: number) => ((sent.status = code), res),
    send: (body: unknown) => ((sent.body = body), res),
    redirect: () => res,
    cookie: (name: string, value: string) => ((sent.cookies[name] = value), res),
    clearCookie: (name: string) => ((sent.cookies[name] = null), res),
  };
  await createLocalRefreshHandler(deps)(
    { query: {} } as unknown as Request,
    res as unknown as Response,
    refreshToken,
  );
  return sent;
}

/** The browser keeps one refresh cookie for every tab; each response that sets it replaces it. */
const land = (cookie: string, ...responses: Sent[]) =>
  responses.reduce((current, sent) => sent.cookies.refreshToken ?? current, cookie);

const accessToken = (sent: Sent) => (sent.body as { token?: unknown } | undefined)?.token;

describe('local refresh shared by several tabs', () => {
  it('serves a tab whose refresh carries the token another tab just rotated', async () => {
    const userId = await createUser();
    const { refreshToken: initial } = await methods.createSession(userId);
    const deps = createDeps();

    const first = await refresh(deps, initial);
    const second = await refresh(deps, initial);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const token = accessToken(second);
    expect(jwt.verify(String(token), process.env.JWT_SECRET as string)).toMatchObject({
      id: userId,
    });
    /** Rotating again would leave the browser with whichever of two new tokens landed last. */
    expect(second.cookies).not.toHaveProperty('refreshToken');
    expect(second.cookies).not.toHaveProperty('session_hint');

    const later = await refresh(deps, land(initial, first, second));
    expect(later.status).toBe(200);
    expect(later.cookies.refreshToken).toEqual(expect.any(String));
  });

  it('lets one of two simultaneous refreshes rotate, so the stored token matches the cookie', async () => {
    const userId = await createUser();
    const { refreshToken: initial } = await methods.createSession(userId);
    /** Both refreshes read the session before either rotates it. */
    let reads = 0;
    let release: () => void = () => undefined;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    const deps = createDeps({
      findSession: async (query, options) => {
        const session = await methods.findSession(query, options);
        if (++reads === 2) {
          release();
        }
        await bothRead;
        return session;
      },
    });

    const [a, b] = await Promise.all([refresh(deps, initial), refresh(deps, initial)]);

    expect([a.status, b.status]).toEqual([200, 200]);
    expect(typeof accessToken(a)).toBe('string');
    expect(typeof accessToken(b)).toBe('string');
    const rotations = [a, b].filter((sent) => sent.cookies.refreshToken != null);
    expect(rotations).toHaveLength(1);
    expect(deps.setCloudFrontAuthCookies).toHaveBeenCalledTimes(1);
    /** Losing the race is expected, so nothing reports it as a failure. */
    expect(deps.error).not.toHaveBeenCalled();

    /** Whichever response the browser applies last, the cookie it keeps still refreshes. */
    for (const cookie of [land(initial, a, b), land(initial, b, a)]) {
      const stored = await methods.findSession({ userId, refreshToken: cookie }, { lean: true });
      expect(stored).not.toBeNull();
    }
    const later = await refresh(createDeps(), land(initial, b, a));
    expect(later.status).toBe(200);
  });

  it('serves a slow refresh whose token two later refreshes have replaced since', async () => {
    const userId = await createUser();
    const { refreshToken: initial } = await methods.createSession(userId);
    const deps = createDeps();
    const first = await refresh(deps, initial);
    const second = await refresh(deps, land(initial, first));

    const slow = await refresh(deps, initial);

    expect(slow.status).toBe(200);
    expect(slow.cookies).not.toHaveProperty('refreshToken');
    expect((await refresh(deps, land(initial, first, second, slow))).status).toBe(200);
  });

  it('refuses the replaced token once the grace window has passed', async () => {
    const userId = await createUser();
    const { refreshToken: initial } = await methods.createSession(userId);
    const deps = createDeps();
    const first = await refresh(deps, initial);
    await mongoose.models.Session.updateOne(
      { user: userId },
      { $set: { 'previousRefreshTokens.$[].rotatedAt': new Date(Date.now() - 61_000) } },
    );

    const stale = await refresh(deps, initial);

    expect(stale.status).toBe(401);
    expect(stale.cookies.session_hint).toBeNull();
    expect((await refresh(deps, land(initial, first))).status).toBe(200);
  });

  it('refuses the replaced token at once when REFRESH_TOKEN_GRACE_MS is 0', async () => {
    const original = process.env.REFRESH_TOKEN_GRACE_MS;
    process.env.REFRESH_TOKEN_GRACE_MS = '0';
    try {
      const userId = await createUser();
      const { refreshToken: initial } = await methods.createSession(userId);
      const deps = createDeps();
      const first = await refresh(deps, initial);

      expect((await refresh(deps, initial)).status).toBe(401);
      expect((await refresh(deps, land(initial, first))).status).toBe(200);
    } finally {
      if (original === undefined) {
        delete process.env.REFRESH_TOKEN_GRACE_MS;
      } else {
        process.env.REFRESH_TOKEN_GRACE_MS = original;
      }
    }
  });

  it('refuses the replaced token after the session was revoked', async () => {
    const userId = await createUser();
    const { refreshToken: initial } = await methods.createSession(userId);
    const deps = createDeps();
    await refresh(deps, initial);
    await methods.deleteAllUserSessions({ userId });

    expect((await refresh(deps, initial)).status).toBe(401);
  });

  it('refuses a replaced token whose session is revoked after the lookup', async () => {
    const userId = await createUser();
    const { refreshToken: initial } = await methods.createSession(userId);
    await refresh(createDeps(), initial);
    let reads = 0;
    const deps = createDeps({
      findSession: async (query, options) => {
        const session = await methods.findSession(query, options);
        if (++reads === 1) {
          await methods.deleteAllUserSessions({ userId });
        }
        return session;
      },
    });

    const sent = await refresh(deps, initial);

    expect(sent.status).toBe(401);
    expect(accessToken(sent)).toBeUndefined();
  });

  it('ends the session for a logout that carries the token another tab just replaced', async () => {
    const userId = await createUser();
    const { refreshToken: initial } = await methods.createSession(userId);
    const deps = createDeps();
    const first = await refresh(deps, initial);
    const logout = createLogoutUser({
      findSession: (query, options) => methods.findSession(query, options),
      deleteSession: (query) => methods.deleteSession(query),
    });

    const result = await logout({ user: { _id: userId } }, initial);

    expect(result.status).toBe(200);
    expect(await mongoose.models.Session.countDocuments({ user: userId })).toBe(0);
    expect((await refresh(deps, land(initial, first))).status).toBe(401);
  });

  it('refuses a refresh that lost the rotation to a revocation', async () => {
    const userId = await createUser();
    const { refreshToken: initial } = await methods.createSession(userId);
    const deps = createDeps({
      generateRefreshToken: async (session) => {
        await methods.deleteAllUserSessions({ userId });
        return methods.generateRefreshToken(session as ISession);
      },
    });

    const sent = await refresh(deps, initial);

    expect(sent.status).toBe(401);
    expect(sent.cookies).not.toHaveProperty('refreshToken');
    expect(await mongoose.models.Session.countDocuments({ user: userId })).toBe(0);
  });
});

const JWT_REFRESH_SECRET = 'refresh-secret';

function signRefreshToken(userId: string, issuedAtMs = Date.now()): string {
  return jwt.sign({ id: userId, issuedAtMs }, JWT_REFRESH_SECRET);
}

function buildRes(): Response {
  const res = {} as Response;
  res.status = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  res.redirect = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn().mockReturnValue(res);
  res.clearCookie = jest.fn().mockReturnValue(res);
  return res;
}

function buildDeps(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    userProjection: 'projection',
    getUserById: jest.fn(),
    findSession: jest.fn(),
    setAuthTokens: jest.fn().mockResolvedValue('new-token'),
    generateRefreshToken: jest.fn().mockResolvedValue('new-refresh-token'),
    generateToken: jest.fn().mockResolvedValue('new-token'),
    setCloudFrontAuthCookies: jest.fn(),
    authorizeProviderSession: jest.fn(),
    deleteSession: jest.fn().mockResolvedValue({ deletedCount: 1 }),
    deleteAllUserSessions: jest.fn(),
    clearCloudFrontCookies: jest.fn(),
    isTwoFactorEnrollmentRequired: jest.fn().mockReturnValue(false),
    warn: jest.fn(),
    error: jest.fn(),
    ...overrides,
  };
}

const USER_ID = 'user-123';
const SESSION_ID = 'session-123';

describe('createLocalRefreshHandler provider-session recheck', () => {
  const originalSecret = process.env.JWT_REFRESH_SECRET;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.JWT_REFRESH_SECRET = JWT_REFRESH_SECRET;
    process.env.NODE_ENV = 'test';
  });

  afterAll(() => {
    process.env.JWT_REFRESH_SECRET = originalSecret;
    process.env.NODE_ENV = originalNodeEnv;
  });

  it.each(['getUserById', 'findSession', 'generateRefreshToken', 'generateToken'] as const)(
    'keeps a %s failure retryable without clearing credentials',
    async (method) => {
      const deps = buildDeps({
        getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'local' }),
        findSession: jest.fn().mockResolvedValue({
          _id: SESSION_ID,
          expiration: new Date(Date.now() + 60_000),
        }),
      });
      deps[method].mockRejectedValueOnce(new Error('storage unavailable'));
      const handler = createLocalRefreshHandler(deps);
      const res = buildRes();

      await handler({ query: {} } as never, res, signRefreshToken(USER_ID));

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.send).toHaveBeenCalledWith({ code: 'AUTH_SESSION_CHECK_UNAVAILABLE' });
      expect(res.clearCookie).not.toHaveBeenCalled();
      expect(deps.deleteSession).not.toHaveBeenCalled();
      expect(deps.deleteAllUserSessions).not.toHaveBeenCalled();

      const retry = buildRes();
      await handler({ query: {} } as never, retry, signRefreshToken(USER_ID));
      expect(retry.status).toHaveBeenCalledWith(200);
    },
  );

  it.each([
    ['malformed', (): string => 'not-a-token'],
    ['expired', (): string => jwt.sign({ id: USER_ID }, JWT_REFRESH_SECRET, { expiresIn: -1 })],
    ['not active', (): string => jwt.sign({ id: USER_ID }, JWT_REFRESH_SECRET, { notBefore: 60 })],
    ['invalid payload', (): string => jwt.sign({ invalid: true }, JWT_REFRESH_SECRET)],
  ] as const)('rejects a %s credential without querying storage', async (_label, token) => {
    const deps = buildDeps();
    const handler = createLocalRefreshHandler(deps);
    const res = buildRes();

    await handler({ query: {} } as never, res, token());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).toHaveBeenCalledWith('Invalid refresh token');
    expect(deps.getUserById).not.toHaveBeenCalled();
  });

  it('keeps a missing server secret retryable without clearing credentials', async () => {
    delete process.env.JWT_REFRESH_SECRET;
    const deps = buildDeps();
    const handler = createLocalRefreshHandler(deps);
    const res = buildRes();

    await handler({ query: {} } as never, res, signRefreshToken(USER_ID));

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.send).toHaveBeenCalledWith({ code: 'AUTH_SESSION_CHECK_UNAVAILABLE' });
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(deps.getUserById).not.toHaveBeenCalled();
  });

  it('returns an HTTP authentication failure for a deleted user instead of redirecting to HTML', async () => {
    const deps = buildDeps({ getUserById: jest.fn().mockResolvedValue(null) });
    const handler = createLocalRefreshHandler(deps);
    const app = express();
    app.post('/api/auth/refresh', async (req, res) => {
      await handler(req, res, signRefreshToken(USER_ID));
    });

    const response = await request(app).post('/api/auth/refresh');

    expect(response.status).toBe(401);
    expect(response.headers.location).toBeUndefined();
    expect(response.body).toEqual({ message: 'Refresh token expired or not found for this user' });
    expect(deps.findSession).not.toHaveBeenCalled();
  });

  it('rotates the credential once the provider session authorizes it', async () => {
    const refreshToken = signRefreshToken(USER_ID);
    const deps = buildDeps({
      getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'openid' }),
      findSession: jest.fn().mockResolvedValue({
        _id: SESSION_ID,
        expiration: new Date(Date.now() + 60_000),
        providerSession: {
          issuer: 'https://issuer.example.com',
          clientId: 'client-1',
          sid: 'sid-1',
        },
      }),
      authorizeProviderSession: jest
        .fn()
        .mockResolvedValue({ ok: true } satisfies ProviderSessionAuthorizeOutcome),
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    expect(deps.authorizeProviderSession).toHaveBeenCalledWith({
      ref: { issuer: 'https://issuer.example.com', clientId: 'client-1', sid: 'sid-1' },
      expiresAt: expect.any(Date),
      legacy: false,
    });
    expect(deps.generateRefreshToken).toHaveBeenCalledWith(
      expect.objectContaining({ _id: SESSION_ID }),
    );
    expect(deps.deleteSession).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ token: 'new-token' }));
  });

  it('denies the refresh, deletes only the session, and leaves auth cookies untouched', async () => {
    const refreshToken = signRefreshToken(USER_ID);
    const deps = buildDeps({
      getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'openid' }),
      findSession: jest.fn().mockResolvedValue({
        _id: SESSION_ID,
        expiration: new Date(Date.now() + 60_000),
        providerSession: {
          issuer: 'https://issuer.example.com',
          clientId: 'client-1',
          sid: 'sid-1',
        },
      }),
      authorizeProviderSession: jest.fn().mockResolvedValue({
        ok: false,
        code: 'OPENID_SESSION_ENDED',
      } satisfies ProviderSessionAuthorizeOutcome),
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    expect(deps.deleteSession).toHaveBeenCalledWith({ sessionId: SESSION_ID });
    expect(deps.generateRefreshToken).not.toHaveBeenCalled();
    expect(deps.clearCloudFrontCookies).not.toHaveBeenCalled();
    /** A denial must not clear any auth cookie, including the session hint: the same
     *  cross-account race that keeps the credential from rotating on this path. */
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.send).toHaveBeenCalledWith({ code: 'OPENID_SESSION_ENDED' });
  });

  it('denies an ended provider session before 2FA enrollment can mint a setup token', async () => {
    const refreshToken = signRefreshToken(USER_ID);
    const deps = buildDeps({
      getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'openid' }),
      findSession: jest.fn().mockResolvedValue({
        _id: SESSION_ID,
        expiration: new Date(Date.now() + 60_000),
        providerSession: {
          issuer: 'https://issuer.example.com',
          clientId: 'client-1',
          sid: 'sid-1',
        },
      }),
      isTwoFactorEnrollmentRequired: jest.fn().mockReturnValue(true),
      authorizeProviderSession: jest.fn().mockResolvedValue({
        ok: false,
        code: 'OPENID_SESSION_ENDED',
      } satisfies ProviderSessionAuthorizeOutcome),
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    expect(deps.deleteSession).toHaveBeenCalledWith({ sessionId: SESSION_ID });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.send).toHaveBeenCalledWith({ code: 'OPENID_SESSION_ENDED' });
    expect(res.send).not.toHaveBeenCalledWith(
      expect.objectContaining({ twoFASetupRequired: true }),
    );
    expect(deps.clearCloudFrontCookies).not.toHaveBeenCalled();
  });

  it('answers 503 and clears nothing when the provider-session check is unavailable', async () => {
    const refreshToken = signRefreshToken(USER_ID);
    const deps = buildDeps({
      getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'openid' }),
      findSession: jest.fn().mockResolvedValue({
        _id: SESSION_ID,
        expiration: new Date(Date.now() + 60_000),
        providerSession: {
          issuer: 'https://issuer.example.com',
          clientId: 'client-1',
          sid: 'sid-1',
        },
      }),
      authorizeProviderSession: jest
        .fn()
        .mockRejectedValue(new ProviderSessionUnavailableError('unavailable')),
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    expect(deps.deleteSession).not.toHaveBeenCalled();
    expect(deps.generateRefreshToken).not.toHaveBeenCalled();
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.send).toHaveBeenCalledWith({ code: 'AUTH_SESSION_CHECK_UNAVAILABLE' });
  });

  it('keeps an unexpected authorizer failure retryable', async () => {
    const refreshToken = signRefreshToken(USER_ID);
    const deps = buildDeps({
      getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'openid' }),
      findSession: jest.fn().mockResolvedValue({
        _id: SESSION_ID,
        expiration: new Date(Date.now() + 60_000),
        providerSession: {
          issuer: 'https://issuer.example.com',
          clientId: 'client-1',
          sid: 'sid-1',
        },
      }),
      authorizeProviderSession: jest.fn().mockRejectedValue(new Error('boom')),
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.send).toHaveBeenCalledWith({ code: 'AUTH_SESSION_CHECK_UNAVAILABLE' });
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(deps.error).toHaveBeenCalledWith(
      '[refreshController] Session check unavailable:',
      expect.any(Error),
    );
  });

  const activeSession = () =>
    jest.fn().mockResolvedValue({ _id: SESSION_ID, expiration: new Date(Date.now() + 60_000) });
  const failingRecheck = () =>
    jest
      .fn()
      .mockResolvedValueOnce({ _id: USER_ID, provider: 'local' })
      .mockRejectedValueOnce(new Error('database unavailable'));

  it.each([
    ['the withdrawal completes', jest.fn().mockResolvedValue({ deletedCount: 1 })],
    ['the withdrawal also fails', jest.fn().mockRejectedValue(new Error('database unavailable'))],
  ])(
    'ends the session when the post-mint recheck cannot complete and %s',
    async (_label, deleteAllUserSessions) => {
      const deps = buildDeps({
        getUserById: failingRecheck(),
        findSession: activeSession(),
        deleteAllUserSessions,
      });
      const res = buildRes();

      await createLocalRefreshHandler(deps)({ query: {} } as never, res, signRefreshToken(USER_ID));

      expect(deleteAllUserSessions).toHaveBeenCalledWith({ userId: USER_ID });
      expect(res.clearCookie).toHaveBeenCalledWith('refreshToken');
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.status).not.toHaveBeenCalledWith(503);
      expect(res.send).not.toHaveBeenCalledWith(expect.objectContaining({ token: 'new-token' }));
    },
  );

  it('ends the session when the enrollment recheck cannot complete after the delete', async () => {
    const deps = buildDeps({
      getUserById: failingRecheck(),
      findSession: activeSession(),
      isTwoFactorEnrollmentRequired: jest.fn().mockReturnValue(true),
    });
    const res = buildRes();

    await createLocalRefreshHandler(deps)({ query: {} } as never, res, signRefreshToken(USER_ID));

    expect(deps.deleteSession).toHaveBeenCalledWith({ sessionId: SESSION_ID });
    expect(res.clearCookie).toHaveBeenCalledWith('refreshToken');
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.status).not.toHaveBeenCalledWith(503);
    expect(res.send).not.toHaveBeenCalledWith(
      expect.objectContaining({ twoFASetupRequired: true }),
    );
  });

  it.each<[string, { authMethod?: 'openid'; provider?: string }]>([
    ['authMethod on the session', { authMethod: 'openid' }],
    ['the user provider when authMethod predates tracking', { provider: 'openid' }],
  ])('treats an unassociated legacy credential as openid via %s', async (_label, shape) => {
    const refreshToken = signRefreshToken(USER_ID);
    const deps = buildDeps({
      getUserById: jest
        .fn()
        .mockResolvedValue({ _id: USER_ID, provider: shape.provider ?? 'local' }),
      findSession: jest.fn().mockResolvedValue({
        _id: SESSION_ID,
        expiration: new Date(Date.now() + 60_000),
        authMethod: shape.authMethod,
      }),
      authorizeProviderSession: jest
        .fn()
        .mockResolvedValue({ ok: true } satisfies ProviderSessionAuthorizeOutcome),
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    expect(deps.authorizeProviderSession).toHaveBeenCalledWith({
      ref: null,
      expiresAt: expect.any(Date),
      legacy: true,
    });
  });

  it('skips the provider-session check for a session that was never an OpenID login', async () => {
    const refreshToken = signRefreshToken(USER_ID);
    const deps = buildDeps({
      getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'local' }),
      findSession: jest.fn().mockResolvedValue({
        _id: SESSION_ID,
        expiration: new Date(Date.now() + 60_000),
      }),
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    expect(deps.authorizeProviderSession).not.toHaveBeenCalled();
    expect(deps.generateRefreshToken).toHaveBeenCalled();
  });

  it('passes the untouched session forward, so a rotation keeps the ref the authorizer checked', async () => {
    const refreshToken = signRefreshToken(USER_ID);
    const providerSession = {
      issuer: 'https://issuer.example.com',
      clientId: 'client-1',
      sid: 'sid-1',
    };
    const session = {
      _id: SESSION_ID,
      expiration: new Date(Date.now() + 60_000),
      providerSession,
    };
    const deps = buildDeps({
      getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'openid' }),
      findSession: jest.fn().mockResolvedValue(session),
      authorizeProviderSession: jest
        .fn()
        .mockResolvedValue({ ok: true } satisfies ProviderSessionAuthorizeOutcome),
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    expect(deps.generateRefreshToken).toHaveBeenCalledWith(session);
  });

  it.each<['ldap' | 'passkey']>([['ldap'], ['passkey']])(
    "mints the required-enrollment setup token with the session's %s authMethod",
    async (authMethod) => {
      const refreshToken = signRefreshToken(USER_ID);
      const generateTwoFactorSetupToken = jest.fn().mockReturnValue('setup-token');
      const deps = buildDeps({
        getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'local' }),
        findSession: jest.fn().mockResolvedValue({
          _id: SESSION_ID,
          expiration: new Date(Date.now() + 60_000),
          authMethod,
        }),
        isTwoFactorEnrollmentRequired: jest.fn().mockReturnValue(true),
        generateTwoFactorSetupToken,
      });
      const handler = createLocalRefreshHandler(deps as never);
      const res = buildRes();

      await handler({ query: {} } as never, res, refreshToken);

      expect(generateTwoFactorSetupToken).toHaveBeenCalledWith(
        USER_ID,
        expect.any(String),
        undefined,
        authMethod,
      );
      expect(res.send).toHaveBeenCalledWith(
        expect.objectContaining({ twoFASetupRequired: true, tempToken: 'setup-token' }),
      );
    },
  );

  it('mints the required-enrollment setup token without an authMethod for a legacy session', async () => {
    const refreshToken = signRefreshToken(USER_ID);
    const generateTwoFactorSetupToken = jest.fn().mockReturnValue('setup-token');
    const deps = buildDeps({
      getUserById: jest.fn().mockResolvedValue({ _id: USER_ID, provider: 'local' }),
      findSession: jest.fn().mockResolvedValue({
        _id: SESSION_ID,
        expiration: new Date(Date.now() + 60_000),
      }),
      isTwoFactorEnrollmentRequired: jest.fn().mockReturnValue(true),
      generateTwoFactorSetupToken,
    });
    const handler = createLocalRefreshHandler(deps as never);
    const res = buildRes();

    await handler({ query: {} } as never, res, refreshToken);

    /** No `authMethod` argument: the setup-token chain falls back to `'local'` on its own. */
    expect(generateTwoFactorSetupToken).toHaveBeenCalledWith(
      USER_ID,
      expect.any(String),
      undefined,
      undefined,
    );
  });
});
