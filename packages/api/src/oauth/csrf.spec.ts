import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { SESSION_HINT_COOKIE } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import {
  shouldUseSecureCookie,
  setRefreshTokenCookie,
  setOpenIDMarkerCookies,
  setSessionHintCookie,
  setLocalSessionCookies,
  REFRESH_TOKEN_COOKIE,
  TOKEN_PROVIDER_COOKIE,
  OPENID_USER_ID_COOKIE,
  setOAuthCsrfCookie,
  setOAuthSessionCookie,
  setOAuthSession,
  validateOAuthCsrf,
  validateOAuthSession,
  generateOAuthCsrfToken,
  endOtherOAuthSignIns,
} from './csrf';

describe('OAuth browser binding cookie paths', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      DOMAIN_CLIENT: 'https://client.example/ui',
      JWT_SECRET: 'cookie-path-test-secret',
      SESSION_COOKIE_SECURE: 'false',
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it.each([
    { domainServer: undefined, basePath: '' },
    { domainServer: '', basePath: '' },
    { domainServer: 'invalid', basePath: '' },
    { domainServer: 'https://server.example', basePath: '' },
    { domainServer: 'https://server.example/', basePath: '' },
    { domainServer: 'https://server.example/chat', basePath: '/chat' },
    { domainServer: 'https://server.example/chat/', basePath: '/chat' },
    { domainServer: 'https://server.example/chat///', basePath: '/chat' },
    { domainServer: 'https://server.example/apps/librechat', basePath: '/apps/librechat' },
  ])(
    'issues and clears cookies under $basePath for $domainServer',
    async ({ domainServer, basePath }) => {
      if (domainServer === undefined) {
        delete process.env.DOMAIN_SERVER;
      } else {
        process.env.DOMAIN_SERVER = domainServer;
      }

      const res = { cookie: jest.fn(), clearCookie: jest.fn() } as unknown as Response;
      setOAuthSessionCookie(res, 'user-123');
      expect(res.cookie).toHaveBeenCalledWith(
        'oauth_session',
        generateOAuthCsrfToken('user-123'),
        expect.objectContaining({ path: `${basePath}/api`, httpOnly: true, sameSite: 'lax' }),
      );
      const req = { originalUrl: '/oauth/google/callback' };
      endOtherOAuthSignIns({ ...res, req } as unknown as Response, 'user-123');
      expect(res.cookie).toHaveBeenCalledWith(
        'oauth_signed_in',
        generateOAuthCsrfToken('user-123'),
        expect.objectContaining({ path: `${basePath}/api`, httpOnly: true, sameSite: 'lax' }),
      );
      for (const route of ['mcp', 'actions']) {
        const cookiePath = `/api/${route}`;
        const flowId = `user-123:${route}`;
        const token = generateOAuthCsrfToken(flowId);
        setOAuthCsrfCookie(res, flowId, cookiePath);
        expect(res.cookie).toHaveBeenCalledWith(
          'oauth_csrf',
          token,
          expect.objectContaining({
            path: `${basePath}${cookiePath}`,
            httpOnly: true,
            sameSite: 'lax',
          }),
        );
        const req = { cookies: { oauth_csrf: token } } as Request;
        expect(validateOAuthCsrf(req, res, flowId, cookiePath)).toBe(true);
        expect(res.clearCookie).toHaveBeenCalledWith('oauth_csrf', {
          path: `${basePath}${cookiePath}`,
        });
      }
    },
  );
});

describe('shouldUseSecureCookie', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SESSION_COOKIE_SECURE;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('should return true in production with a non-localhost domain', () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_SERVER = 'https://myapp.example.com';
    expect(shouldUseSecureCookie()).toBe(true);
  });

  it('should return false in development regardless of domain', () => {
    process.env.NODE_ENV = 'development';
    process.env.DOMAIN_SERVER = 'https://myapp.example.com';
    expect(shouldUseSecureCookie()).toBe(false);
  });

  it('should return false when NODE_ENV is not set', () => {
    delete process.env.NODE_ENV;
    process.env.DOMAIN_SERVER = 'https://myapp.example.com';
    expect(shouldUseSecureCookie()).toBe(false);
  });

  it('should return true when SESSION_COOKIE_SECURE=true', () => {
    process.env.NODE_ENV = 'development';
    process.env.DOMAIN_SERVER = 'http://localhost:3080';
    process.env.SESSION_COOKIE_SECURE = 'true';
    expect(shouldUseSecureCookie()).toBe(true);
  });

  it('should return false when SESSION_COOKIE_SECURE=false', () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_SERVER = 'http://10.0.0.5:3080';
    process.env.SESSION_COOKIE_SECURE = 'false';
    expect(shouldUseSecureCookie()).toBe(false);
  });

  it('should trim and normalize SESSION_COOKIE_SECURE values', () => {
    process.env.NODE_ENV = 'development';
    process.env.DOMAIN_SERVER = 'http://localhost:3080';
    process.env.SESSION_COOKIE_SECURE = ' TRUE ';
    expect(shouldUseSecureCookie()).toBe(true);
  });

  it('should ignore invalid SESSION_COOKIE_SECURE values', () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_SERVER = 'https://myapp.example.com';
    process.env.SESSION_COOKIE_SECURE = 'yes';
    expect(shouldUseSecureCookie()).toBe(true);
  });

  describe('localhost detection in production', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
    });

    it('should return false for http://localhost:3080', () => {
      process.env.DOMAIN_SERVER = 'http://localhost:3080';
      expect(shouldUseSecureCookie()).toBe(false);
    });

    it('should return false for https://localhost:3080', () => {
      process.env.DOMAIN_SERVER = 'https://localhost:3080';
      expect(shouldUseSecureCookie()).toBe(false);
    });

    it('should return false for http://localhost (no port)', () => {
      process.env.DOMAIN_SERVER = 'http://localhost';
      expect(shouldUseSecureCookie()).toBe(false);
    });

    it('should return false for http://127.0.0.1:3080', () => {
      process.env.DOMAIN_SERVER = 'http://127.0.0.1:3080';
      expect(shouldUseSecureCookie()).toBe(false);
    });

    it('should return true for http://[::1]:3080 (IPv6 loopback — not detected due to URL bracket parsing)', () => {
      // Known limitation: new URL('http://[::1]:3080').hostname returns '[::1]' (with brackets)
      // but the check compares against '::1' (without brackets). IPv6 localhost is rare in practice.
      process.env.DOMAIN_SERVER = 'http://[::1]:3080';
      expect(shouldUseSecureCookie()).toBe(true);
    });

    it('should return false for subdomain of localhost', () => {
      process.env.DOMAIN_SERVER = 'http://app.localhost:3080';
      expect(shouldUseSecureCookie()).toBe(false);
    });

    it('should return true for a domain containing "localhost" as a substring but not as hostname', () => {
      process.env.DOMAIN_SERVER = 'https://notlocalhost.example.com';
      expect(shouldUseSecureCookie()).toBe(true);
    });

    it('should return true for a regular production domain', () => {
      process.env.DOMAIN_SERVER = 'https://chat.example.com';
      expect(shouldUseSecureCookie()).toBe(true);
    });

    it('should return true when DOMAIN_SERVER is empty (conservative default)', () => {
      process.env.DOMAIN_SERVER = '';
      expect(shouldUseSecureCookie()).toBe(true);
    });

    it('should return true when DOMAIN_SERVER is not set (conservative default)', () => {
      delete process.env.DOMAIN_SERVER;
      expect(shouldUseSecureCookie()).toBe(true);
    });

    it('should handle DOMAIN_SERVER without protocol prefix', () => {
      process.env.DOMAIN_SERVER = 'localhost:3080';
      expect(shouldUseSecureCookie()).toBe(false);
    });

    it('should handle case-insensitive hostnames', () => {
      process.env.DOMAIN_SERVER = 'http://LOCALHOST:3080';
      expect(shouldUseSecureCookie()).toBe(false);
    });
  });
});

describe('setRefreshTokenCookie', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SESSION_COOKIE_SECURE;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('writes the refresh token cookie with httpOnly + strict sameSite and the given expiry', () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_SERVER = 'https://myapp.example.com';
    const res = { cookie: jest.fn() } as unknown as import('express').Response;
    const expires = new Date(Date.now() + 1000);

    setRefreshTokenCookie(res, 'rt-value', expires);

    expect(res.cookie).toHaveBeenCalledWith(REFRESH_TOKEN_COOKIE, 'rt-value', {
      expires,
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
    });
  });

  it('uses an insecure cookie on localhost', () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_SERVER = 'http://localhost:3080';
    const res = { cookie: jest.fn() } as unknown as import('express').Response;

    setRefreshTokenCookie(res, 'rt-value', new Date());

    expect(res.cookie).toHaveBeenCalledWith(
      REFRESH_TOKEN_COOKIE,
      'rt-value',
      expect.objectContaining({ secure: false }),
    );
  });
});

describe('setSessionHintCookie', () => {
  it('names the owner and expiry, readable by the page and expiring with the session', () => {
    const res = { cookie: jest.fn() } as unknown as import('express').Response;
    const expires = new Date(Date.now() + 3600000);

    setSessionHintCookie(res, expires, { userId: { toString: () => 'user-1' }, tenantId: 'acme' });

    expect(res.cookie).toHaveBeenCalledWith(
      SESSION_HINT_COOKIE,
      `${expires.getTime()}~acme:user-1`,
      expect.not.objectContaining({ httpOnly: true }),
    );
    expect((res.cookie as jest.Mock).mock.calls[0][2]).toMatchObject({
      expires,
      sameSite: 'strict',
    });
  });

  it('names a tenantless owner the way the client cache does', () => {
    const res = { cookie: jest.fn() } as unknown as import('express').Response;
    const expires = new Date(Date.now() + 3600000);

    setSessionHintCookie(res, expires, { userId: 'user-1' });

    expect(res.cookie).toHaveBeenCalledWith(
      SESSION_HINT_COOKIE,
      `${expires.getTime()}~:user-1`,
      expect.anything(),
    );
  });

  it('clears a previous hint when the session names no user', () => {
    const res = { cookie: jest.fn(), clearCookie: jest.fn() } as unknown as Response;

    setSessionHintCookie(res, new Date(Date.now() + 3600000), { userId: null });

    expect(res.cookie).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith(SESSION_HINT_COOKIE);
  });
});

describe('setLocalSessionCookies', () => {
  it('issues the refresh token, provider marker and session hint on one expiry and owner', () => {
    const res = { cookie: jest.fn() } as unknown as Response;
    const expires = new Date(Date.now() + 3600000);

    setLocalSessionCookies(res, {
      refreshToken: 'rt-1',
      expires,
      userId: 'user-1',
      tenantId: 'acme',
    });

    expect(res.cookie).toHaveBeenCalledWith(
      REFRESH_TOKEN_COOKIE,
      'rt-1',
      expect.objectContaining({ expires, httpOnly: true, sameSite: 'strict' }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      TOKEN_PROVIDER_COOKIE,
      'librechat',
      expect.objectContaining({ expires, httpOnly: true, sameSite: 'strict' }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      SESSION_HINT_COOKIE,
      `${expires.getTime()}~acme:user-1`,
      expect.objectContaining({ expires, sameSite: 'strict' }),
    );
  });
});

describe('signing in while OAuth sign-ins are pending', () => {
  const previous = process.env.JWT_SECRET;
  beforeAll(() => {
    process.env.JWT_SECRET = 'csrf-test-secret';
  });
  afterAll(() => {
    process.env.JWT_SECRET = previous;
  });

  /** A browser that brings `oauth_session` of `holder`, `oauth_signed_in` of `named`, or neither. */
  const browser = (holder?: string, named?: string) => {
    const cookies = {
      ...(holder && { oauth_session: generateOAuthCsrfToken(holder) }),
      ...(named && { oauth_signed_in: generateOAuthCsrfToken(named) }),
    };
    const req = { cookies, originalUrl: '/api/auth/login' };
    const res = { req, cookie: jest.fn(), clearCookie: jest.fn() } as unknown as Response;
    return { req: req as unknown as Request, res };
  };
  const set = (res: Response) => (res.cookie as jest.Mock).mock.calls.map(([name]) => name);
  const cleared = (res: Response) =>
    (res.clearCookie as jest.Mock).mock.calls.map(([name]) => name);
  const signIn = (res: Response, userId: string) =>
    setLocalSessionCookies(res, {
      userId,
      refreshToken: 'refresh',
      expires: new Date(Date.now() + 3600000),
    });

  it('ends them when another person signs in', () => {
    const { res } = browser('first');

    signIn(res, 'second');

    expect(set(res)).not.toContain('oauth_session');
    expect(cleared(res)).toEqual([
      'oauth_session',
      'oauth_signed_in',
      'oauth_csrf',
      'oauth_csrf',
      'oauth_csrf',
      'oauth_csrf',
      'oauth_mismatch',
    ]);
  });

  it.each([
    ['the same person signs in again', 'first', undefined],
    ['the browser brings none', undefined, undefined],
    ['a provider sign-in has only named them', undefined, 'first'],
  ])('sets and clears nothing when %s', (_case, holder, named) => {
    const { res } = browser(holder, named);

    signIn(res, 'first');

    expect(set(res)).not.toContain('oauth_session');
    expect(cleared(res)).toEqual([]);
  });

  it('takes an empty cookie for one that names nobody, not for none', () => {
    const { req, res } = browser();
    req.cookies = { oauth_session: generateOAuthCsrfToken('first'), oauth_signed_in: '' };
    expect(validateOAuthSession(req, 'first')).toBe(false);

    req.cookies = { oauth_session: '', oauth_signed_in: generateOAuthCsrfToken('second') };
    signIn(res, 'second');
    expect(cleared(res)).toContain('oauth_session');
  });

  it('keeps the owner for another day with every new start', () => {
    const { req, res } = browser('first');
    req.user = { id: 'first' } as Request['user'];

    setOAuthSession(req, res, jest.fn());

    expect(set(res)).toContain('oauth_session');
  });
});

describe('a sign-in and the connections under way in the browser', () => {
  const previous = process.env;
  beforeAll(() => {
    process.env = { ...previous, JWT_SECRET: 'csrf-test-secret' };
    delete process.env.DOMAIN_SERVER;
  });
  afterAll(() => {
    process.env = previous;
  });

  type Issue = (res: Response, userId: string) => void;

  const local: Issue = (res, userId) =>
    setLocalSessionCookies(res, {
      userId,
      refreshToken: 'refresh',
      expires: new Date(Date.now() + 3600000),
    });
  const openid: Issue = (res, userId) =>
    setOpenIDMarkerCookies(res, {
      userId,
      expires: new Date(Date.now() + 3600000),
      refreshExpiryMs: 3600000,
      reuseTokens: false,
    });

  /** A browser that keeps cookies by path, in front of one sign-in route and two connections. */
  const browser = (signInPath: string, issue: Issue) => {
    const app = express();
    app.use((req, _res, next) => {
      const pairs = (req.headers.cookie ?? '').split('; ');
      req.cookies = Object.fromEntries(pairs.map((pair) => pair.split('=')));
      next();
    });
    app.post(`${signInPath}/:userId`, (req, res) => {
      issue(res, req.params.userId);
      res.end();
    });
    app.post('/api/mcp/start/:userId', (req, res) => {
      const { userId } = req.params;
      setOAuthSessionCookie(res, userId);
      setOAuthCsrfCookie(res, `${userId}:either`, '/api/mcp');
      setOAuthCsrfCookie(res, `${userId}:both`, '/api/mcp', undefined, 'oauth_csrf_flow');
      res.end();
    });
    app.get('/api/mcp/finish/:userId', (req, res) => {
      const { userId } = req.params;
      res.json({
        either:
          validateOAuthCsrf(req, res, `${userId}:either`, '/api/mcp') ||
          validateOAuthSession(req, userId),
        both:
          validateOAuthSession(req, userId) &&
          validateOAuthCsrf(req, res, `${userId}:both`, '/api/mcp', 'oauth_csrf_flow'),
      });
    });
    const agent = request.agent(app);
    return {
      signIn: (userId: string) => agent.post(`${signInPath}/${userId}`).expect(200),
      start: (userId: string) => agent.post(`/api/mcp/start/${userId}`).expect(200),
      finish: async (userId: string) => (await agent.get(`/api/mcp/finish/${userId}`)).body,
    };
  };

  it.each<[string, string, Issue]>([
    ['password, LDAP, passkey or two-factor', '/api/auth/login', local],
    ['an admin panel password', '/api/admin/login/local', local],
    ['a token refresh', '/api/auth/refresh', local],
    ['an OpenID token refresh', '/api/auth/refresh', openid],
    ['OpenID', '/oauth/openid/callback', openid],
    ['OpenID with local tokens', '/oauth/openid/callback', local],
    ['Google, GitHub, Discord or Facebook', '/oauth/google/callback', local],
    ['SAML or Apple', '/oauth/saml/callback', local],
  ])('by %s ends what another person started and keeps their own', async (_way, path, issue) => {
    const other = browser(path, issue);
    await other.start('first');
    await other.signIn('second');
    await expect(other.finish('first')).resolves.toEqual({ either: false, both: false });

    const same = browser(path, issue);
    await same.start('first');
    await same.signIn('first');
    await expect(same.finish('first')).resolves.toEqual({ either: true, both: true });
  });

  it('marks each provider sign-in by the same person but leaves the marker alone on refresh', async () => {
    const { signIn } = browser('/oauth/openid/callback', openid);
    const marker = async (issue: typeof signIn) => {
      const response = await issue('alice');
      return response.get('Set-Cookie')?.find((cookie) => cookie.startsWith('provider_sign_in='));
    };
    const first = await marker(signIn);
    expect(first).toBeDefined();
    expect(first).not.toContain('HttpOnly');
    expect(await marker(signIn)).not.toBe(first);
    expect(await marker(browser('/api/auth/refresh', openid).signIn)).toBeUndefined();
  });

  it('completes a connection started after a provider sign-in, across a refresh', async () => {
    const { signIn, start, finish } = browser('/oauth/google/callback', local);
    await signIn('first');
    await signIn('second');

    await start('second');
    await signIn('second');

    await expect(finish('second')).resolves.toEqual({ either: true, both: true });
  });
});

describe('setOpenIDMarkerCookies', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      JWT_REFRESH_SECRET: 'marker-secret',
      OPENID_REUSE_TOKENS: 'true',
    };
    delete process.env.SESSION_COOKIE_SECURE;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('writes OpenID provider and signed user-id marker cookies with the same expiry', () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_SERVER = 'https://myapp.example.com';
    const res = { cookie: jest.fn() } as unknown as import('express').Response;
    const expires = new Date(Date.now() + 604800000);

    setOpenIDMarkerCookies(res, {
      userId: 'user-123',
      expires,
      refreshExpiryMs: 604800000,
    });

    expect(res.cookie).toHaveBeenCalledWith(TOKEN_PROVIDER_COOKIE, 'openid', {
      expires,
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
    });
    expect(res.cookie).toHaveBeenCalledWith(
      OPENID_USER_ID_COOKIE,
      expect.any(String),
      expect.objectContaining({ expires, secure: true }),
    );

    const signedUserId = (res.cookie as jest.Mock).mock.calls.find(
      ([name]) => name === OPENID_USER_ID_COOKIE,
    )?.[1];
    expect(jwt.verify(signedUserId, 'marker-secret')).toMatchObject({
      id: 'user-123',
      issuedAtMs: expect.any(Number),
    });
  });

  it('names the session owner and expiry in a readable cookie beside the provider marker', () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_SERVER = 'https://myapp.example.com';
    const res = { cookie: jest.fn() } as unknown as import('express').Response;
    const expires = new Date(Date.now() + 604800000);

    setOpenIDMarkerCookies(res, {
      userId: 'user-123',
      tenantId: 'acme',
      expires,
      refreshExpiryMs: 604800000,
      reuseTokens: false,
    });

    expect(res.cookie).toHaveBeenCalledWith(
      SESSION_HINT_COOKIE,
      `${expires.getTime()}~acme:user-123`,
      {
        expires,
        secure: true,
        sameSite: 'strict',
      },
    );
  });

  /** Preserves the marker's binding to the durable refresh-token session: a marker signed for one
   *  session must not stand in for another once the refresh token has rotated. */
  it('binds the signed user marker to the refresh token it was issued with', () => {
    const res = { cookie: jest.fn() } as unknown as import('express').Response;
    const expires = new Date(Date.now() + 604800000);

    setOpenIDMarkerCookies(res, {
      userId: 'user-123',
      expires,
      refreshExpiryMs: 604800000,
      refreshToken: 'the-refresh-token',
    });

    const signedUserId = (res.cookie as jest.Mock).mock.calls.find(
      ([name]) => name === OPENID_USER_ID_COOKIE,
    )?.[1];
    expect(jwt.verify(signedUserId, 'marker-secret')).toMatchObject({
      id: 'user-123',
      refreshTokenHash: crypto.createHash('sha256').update('the-refresh-token').digest('base64url'),
      issuedAtMs: expect.any(Number),
    });
  });

  it('omits the binding when no refresh token is supplied', () => {
    const res = { cookie: jest.fn() } as unknown as import('express').Response;
    const expires = new Date(Date.now() + 604800000);

    setOpenIDMarkerCookies(res, { userId: 'user-123', expires, refreshExpiryMs: 604800000 });

    const signedUserId = (res.cookie as jest.Mock).mock.calls.find(
      ([name]) => name === OPENID_USER_ID_COOKIE,
    )?.[1];
    expect(jwt.verify(signedUserId, 'marker-secret')).not.toHaveProperty('refreshTokenHash');
  });

  it('updates token_provider even when the signed user marker is not applicable', () => {
    const res = { cookie: jest.fn(), clearCookie: jest.fn() } as unknown as Response;
    const expires = new Date(Date.now() + 604800000);

    setOpenIDMarkerCookies(res, {
      expires,
      refreshExpiryMs: 604800000,
      reuseTokens: false,
    });

    expect(res.cookie).toHaveBeenCalledTimes(1);
    expect(res.clearCookie).toHaveBeenCalledWith(SESSION_HINT_COOKIE);
    expect(res.cookie).toHaveBeenCalledWith(
      TOKEN_PROVIDER_COOKIE,
      'openid',
      expect.objectContaining({ expires }),
    );
  });

  it('uses integer seconds for fractional refresh expiry durations', () => {
    const res = { cookie: jest.fn() } as unknown as import('express').Response;
    const expires = new Date(Date.now() + 604800999);

    setOpenIDMarkerCookies(res, {
      userId: 'user-123',
      expires,
      refreshExpiryMs: 604800999,
    });

    const signedUserId = (res.cookie as jest.Mock).mock.calls.find(
      ([name]) => name === OPENID_USER_ID_COOKIE,
    )?.[1];
    const payload = jwt.verify(signedUserId, 'marker-secret') as jwt.JwtPayload;
    if (typeof payload.exp !== 'number' || typeof payload.iat !== 'number') {
      throw new Error('Expected signed marker JWT to include numeric exp and iat');
    }
    expect(payload.exp - payload.iat).toBe(604800);
  });

  it.each([0, -1000, 999, Number.NaN, Number.POSITIVE_INFINITY])(
    'throws when the refresh expiry duration is invalid: %p',
    (refreshExpiryMs) => {
      const res = { cookie: jest.fn() } as unknown as import('express').Response;
      const expires = new Date(Date.now() + 999);

      expect(() =>
        setOpenIDMarkerCookies(res, {
          userId: 'user-123',
          expires,
          refreshExpiryMs,
        }),
      ).toThrow('refreshExpiryMs must be a positive duration for OpenID marker cookies');
    },
  );
});
