import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { getTenantId } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { createOptionalShareFileAuth, requireFileViewer } from './share';

const visit = (user?: object) => {
  const status = jest.fn().mockReturnThis();
  const res = { status, json: jest.fn() } as unknown as Response;
  const seen: Array<string | undefined> = [];
  const next = jest.fn(() => seen.push(getTenantId()));
  requireFileViewer({ user } as unknown as ServerRequest, res, next);
  return { status, next, seen };
};

describe('requireFileViewer', () => {
  it('refuses a request nobody signed in for', () => {
    const { status, next } = visit();
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('goes on in the tenant of whoever signed in', () => {
    const { next, seen } = visit({ id: 'u-1', role: 'USER', tenantId: 'tenant-a' });
    expect(next).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['tenant-a']);
  });
});

describe('createOptionalShareFileAuth OpenID reuse marker', () => {
  const SECRET = 'share-auth-refresh-secret-0123456789';
  const originalSecret = process.env.JWT_REFRESH_SECRET;
  const originalReuse = process.env.OPENID_REUSE_TOKENS;

  const hashToken = (token: string) => createHash('sha256').update(token).digest('base64url');
  const signMarker = (
    payload: Record<string, unknown>,
    options: jwt.SignOptions = { expiresIn: '1h' },
  ) => jwt.sign(payload, SECRET, options);

  const parseCookie = (header: string) =>
    Object.fromEntries(
      header
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const idx = part.indexOf('=');
          return idx === -1 ? [part, ''] : [part.slice(0, idx), part.slice(idx + 1)];
        }),
    );

  const createMiddleware = (
    overrides: Partial<Parameters<typeof createOptionalShareFileAuth>[0]> = {},
  ) => {
    const deps: Parameters<typeof createOptionalShareFileAuth>[0] = {
      isBanned: jest.fn().mockResolvedValue(false),
      parseCookie,
      getUserById: jest.fn(async (id: string) => ({ _id: id, role: 'USER' })),
      findSession: jest.fn().mockResolvedValue({ _id: 'durable-session' }),
      runAsSystem: async <T>(fn: () => Promise<T>) => fn(),
      clearCloudFrontCookies: jest.fn(),
      warn: jest.fn(),
      ...overrides,
    };
    return { middleware: createOptionalShareFileAuth(deps), deps };
  };

  const run = async (
    middleware: ReturnType<typeof createOptionalShareFileAuth>,
    req: Record<string, unknown>,
  ) => {
    const next = jest.fn();
    await middleware(req as unknown as Parameters<typeof middleware>[0], {} as Response, next);
    return { req: req as { user?: { id?: string } }, next };
  };

  beforeEach(() => {
    process.env.JWT_REFRESH_SECRET = SECRET;
    process.env.OPENID_REUSE_TOKENS = 'true';
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = originalSecret;
    if (originalReuse === undefined) delete process.env.OPENID_REUSE_TOKENS;
    else process.env.OPENID_REUSE_TOKENS = originalReuse;
  });

  it('accepts a hashed marker bound to the session refresh token and owner, including after Express session expiry', async () => {
    const { middleware, deps } = createMiddleware();
    const marker = signMarker({ id: 'user-a', refreshTokenHash: hashToken('rt-1') });
    const cookie = `token_provider=openid; refreshToken=rt-1; openid_user_id=${marker}`;

    const active = await run(middleware, {
      headers: { cookie },
      session: { openidTokens: { refreshToken: 'rt-1', appUserId: 'user-a' } },
    });
    expect(active.req.user).toMatchObject({ id: 'user-a' });
    expect(deps.findSession).toHaveBeenCalledWith({ userId: 'user-a', refreshToken: 'rt-1' });

    const duringInlineRotation = await run(middleware, {
      headers: { cookie },
      session: {
        openidTokens: { refreshToken: 'rt-2', browserRefreshToken: 'rt-1', appUserId: 'user-a' },
      },
    });
    expect(duringInlineRotation.req.user).toMatchObject({ id: 'user-a' });

    const expiredExpress = await run(middleware, { headers: { cookie } });
    expect(expiredExpress.req.user).toMatchObject({ id: 'user-a' });
  });

  it.each([
    [
      'wrong token hash',
      'rt-1',
      () => signMarker({ id: 'user-a', refreshTokenHash: hashToken('rt-other') }),
      { refreshToken: 'rt-1', appUserId: 'user-a' },
    ],
    [
      'non-string hash',
      'rt-1',
      () => signMarker({ id: 'user-a', refreshTokenHash: 123 }),
      { refreshToken: 'rt-1', appUserId: 'user-a' },
    ],
    [
      'expired marker',
      'rt-1',
      () => signMarker({ id: 'user-a', refreshTokenHash: hashToken('rt-1') }, { expiresIn: -10 }),
      { refreshToken: 'rt-1', appUserId: 'user-a' },
    ],
    [
      'another user against session appUserId',
      'rt-1',
      () => signMarker({ id: 'user-b', refreshTokenHash: hashToken('rt-1') }),
      { refreshToken: 'rt-1', appUserId: 'user-a' },
    ],
    [
      'legacy marker belonging to another session user',
      'rt-1',
      () => signMarker({ id: 'user-b' }),
      { refreshToken: 'rt-1', appUserId: 'user-a' },
    ],
    [
      'legacy marker when Express session is gone',
      'rt-1',
      () => signMarker({ id: 'user-a' }),
      undefined,
    ],
    [
      'stale token after renewal',
      'rt-1',
      () => signMarker({ id: 'user-a', refreshTokenHash: hashToken('rt-1') }),
      { refreshToken: 'rt-2', browserRefreshToken: 'rt-2', appUserId: 'user-a' },
    ],
  ])('rejects an OpenID marker with %s', async (_label, refreshToken, makeMarker, openidTokens) => {
    const { middleware } = createMiddleware();
    const cookie = `token_provider=openid; refreshToken=${refreshToken}; openid_user_id=${makeMarker()}`;
    const { req, next } = await run(middleware, {
      headers: { cookie },
      ...(openidTokens ? { session: { openidTokens } } : {}),
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toBeUndefined();
  });

  it('rejects a hashed marker when the durable session is gone', async () => {
    const { middleware } = createMiddleware({ findSession: jest.fn().mockResolvedValue(null) });
    const marker = signMarker({ id: 'user-a', refreshTokenHash: hashToken('rt-1') });
    const cookie = `token_provider=openid; refreshToken=rt-1; openid_user_id=${marker}`;

    const withSession = await run(middleware, {
      headers: { cookie },
      session: { openidTokens: { refreshToken: 'rt-1', appUserId: 'user-a' } },
    });
    const withoutSession = await run(middleware, { headers: { cookie } });

    expect(withSession.req.user).toBeUndefined();
    expect(withoutSession.req.user).toBeUndefined();
  });

  it('keeps legacy unhashed markers working on matching active sessions until expiry', async () => {
    const { middleware, deps } = createMiddleware();
    const legacyMarker = signMarker({ id: 'user-a' });
    const cookie = `token_provider=openid; refreshToken=rt-legacy; openid_user_id=${legacyMarker}`;

    const owned = await run(middleware, {
      headers: { cookie },
      session: { openidTokens: { refreshToken: 'rt-legacy', appUserId: 'user-a' } },
    });
    const unstamped = await run(middleware, {
      headers: { cookie },
      session: { openidTokens: { refreshToken: 'rt-legacy' } },
    });

    expect(owned.req.user).toMatchObject({ id: 'user-a' });
    expect(unstamped.req.user).toMatchObject({ id: 'user-a' });
    expect(deps.findSession).not.toHaveBeenCalled();
  });

  it('preserves local sign-in, OpenID without token reuse, and anonymous public share access', async () => {
    const { middleware } = createMiddleware();
    const localToken = signMarker({ id: 'local-1' });

    const localReq = await run(middleware, {
      headers: { cookie: `token_provider=librechat; refreshToken=${localToken}` },
    });
    expect(localReq.req.user).toMatchObject({ id: 'local-1' });

    process.env.OPENID_REUSE_TOKENS = 'false';
    const noReuseReq = await run(middleware, {
      headers: { cookie: `token_provider=openid; refreshToken=${localToken}` },
    });
    expect(noReuseReq.req.user).toMatchObject({ id: 'local-1' });

    const publicReq = await run(middleware, { headers: {} });
    expect(publicReq.req.user).toBeUndefined();
    expect(publicReq.next).toHaveBeenCalledTimes(1);
  });
});
