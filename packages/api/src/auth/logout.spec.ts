const mockGetCloudFrontConfig = jest.fn();

jest.mock('~/cdn/cloudfront', () => ({
  getCloudFrontConfig: () => mockGetCloudFrontConfig(),
}));

jest.mock('@aws-sdk/cloudfront-signer', () => ({
  getSignedCookies: () => ({
    'CloudFront-Policy': 'policy',
    'CloudFront-Signature': 'signature',
    'CloudFront-Key-Pair-Id': 'K123ABC',
  }),
}));

import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import {
  CLOUDFRONT_SCOPE_COOKIE,
  clearCloudFrontCookies,
  maybeRefreshCloudFrontAuthCookiesMiddleware,
} from '~/cdn/cloudfront-cookies';
import { createLogoutCookieClearing, createLogoutUser } from './logout';

const encodeScope = (scope: Record<string, string>) =>
  Buffer.from(JSON.stringify(scope), 'utf8').toString('base64url');

const run = (cookies: Record<string, string>) => {
  const clear = jest.fn();
  const req = { cookies } as Request;
  const setHeader = jest.fn();
  const res = { clearCookie: jest.fn(), cookie: jest.fn(), setHeader } as unknown as Response;
  const next = jest.fn();
  createLogoutCookieClearing({ clearCloudFrontCookies: clear })(req, res, next);
  return { clear, req, res, next, setHeader };
};

describe('createLogoutCookieClearing', () => {
  beforeEach(() => {
    mockGetCloudFrontConfig.mockReturnValue(undefined);
  });

  /** A browser that holds every session cookie sends each one with the logout request. */
  const everySessionCookie = {
    refreshToken: 'refresh',
    token_provider: 'openid',
    openid_access_token: 'access',
    openid_id_token: 'id',
    openid_user_id: 'marker',
    session_hint: 'hint',
    'connect.sid': 's%3Aold',
  };
  const expiry = 'Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT';

  it('clears every session cookie and continues', () => {
    const { res, next } = run(everySessionCookie);

    const cleared = (res.clearCookie as jest.Mock).mock.calls.map(([name]) => name);
    expect(cleared).toEqual([
      'refreshToken',
      'token_provider',
      'openid_access_token',
      'openid_id_token',
      'openid_user_id',
      'session_hint',
      'connect.sid',
    ]);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('clears only the session cookies the browser sent', () => {
    const { res } = run({ refreshToken: 'refresh', session_hint: '' });

    const cleared = (res.clearCookie as jest.Mock).mock.calls.map(([name]) => name);
    expect(cleared).toEqual(['refreshToken', 'session_hint']);
  });

  it.each<[string, Record<string, string>]>([
    ['a connection was started', { oauth_session: 'bound' }],
    ['a provider sign-in named somebody', { oauth_signed_in: 'named' }],
  ])('ends the OAuth sign-ins the browser still has under way when %s', (_case, held) => {
    const { res } = run(held);

    const cleared = (res.clearCookie as jest.Mock).mock.calls.map(
      ([name, options]) => `${name} ${options.path}`,
    );
    expect(cleared).toEqual([
      'oauth_session /api',
      'oauth_signed_in /api',
      'oauth_csrf /api/mcp',
      'oauth_csrf /api/actions',
      'oauth_csrf /api/integrations/oauth/callback',
      'oauth_csrf /api/pull-requests/oauth/callback',
      'oauth_mismatch /api/integrations/oauth',
    ]);
  });

  it('drops a later clear of a session cookie the browser did not send', () => {
    const { res, setHeader } = run({ refreshToken: 'refresh', 'connect.sid': 's%3Aold' });

    res.setHeader('Set-Cookie', [
      `refreshToken=; ${expiry}`,
      `openid_access_token=; ${expiry}`,
      `openid_id_token=; ${expiry}`,
      `connect.sid=; ${expiry}`,
      `CloudFront-Policy=; Domain=.example.com; ${expiry}`,
    ]);

    expect(setHeader).toHaveBeenLastCalledWith('Set-Cookie', [
      `refreshToken=; ${expiry}`,
      `connect.sid=; ${expiry}`,
      `CloudFront-Policy=; Domain=.example.com; ${expiry}`,
    ]);
  });

  it('still blocks a session cookie write when the request had none', () => {
    const { res, setHeader } = run({});

    res.setHeader('Set-Cookie', 'connect.sid=s%3Anew; Path=/; HttpOnly');

    expect(setHeader).toHaveBeenLastCalledWith('Set-Cookie', []);
  });

  it('scopes the CDN cookie clearing to the scope cookie the browser holds', () => {
    const { clear } = run({
      [CLOUDFRONT_SCOPE_COOKIE]: encodeScope({
        userId: 'user-1',
        tenantId: 'tenant-1',
        storageRegion: 'us-east-2',
      }),
    });

    expect(clear).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-1',
      tenantId: 'tenant-1',
      storageRegion: 'us-east-2',
    });
  });

  it('clears the unscoped CDN cookies when the scope cookie is unreadable', () => {
    const { clear } = run({ [CLOUDFRONT_SCOPE_COOKIE]: 'not-base64-json' });

    expect(clear).toHaveBeenCalledWith(expect.anything(), {
      userId: undefined,
      tenantId: undefined,
      storageRegion: undefined,
    });
  });

  it('drops a later Set-Cookie value that sets a cleared cookie again', () => {
    const { res, setHeader } = run({ 'connect.sid': 's%3Aold' });
    const cleared = 'connect.sid=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT';

    res.setHeader('Set-Cookie', [cleared, 'connect.sid=s%3Anew; Path=/; HttpOnly', 'theme=dark']);
    res.setHeader('Set-Cookie', 'refreshToken=abc; Path=/');
    res.setHeader('Content-Type', 'application/json');

    expect(setHeader.mock.calls).toEqual([
      ['Set-Cookie', [cleared, 'theme=dark']],
      ['Set-Cookie', []],
      ['Content-Type', 'application/json'],
    ]);
  });

  describe('identical Set-Cookie values', () => {
    const clear = 'CloudFront-Policy=; Domain=.example.com; Path=/images; Expires=Thu, 01 Jan 1970';
    const set = 'CloudFront-Policy=policy; Domain=.example.com; Path=/images; Secure';
    const other =
      'CloudFront-Policy=; Domain=.example.com; Path=/avatars; Expires=Thu, 01 Jan 1970';

    /** The value the browser keeps for each cookie: the last one for its name and attributes. */
    const finalValues = (cookies: readonly string[]) => {
      const byCookie = new Map<string, string>();
      for (const cookie of cookies) {
        const [pair, ...attributes] = cookie.split('; ');
        const key = [pair.split('=')[0], ...attributes.filter((a) => /^(Domain|Path)=/.test(a))];
        byCookie.set(key.join('; '), cookie);
      }
      return byCookie;
    };

    it.each([
      ['clear, other, clear', [clear, other, clear], [other, clear]],
      ['clear, set, clear', [clear, set, clear], [set, clear]],
      ['clear, clear, set', [clear, clear, set], [clear, set]],
      ['set, clear, set', [set, clear, set], [clear, set]],
      ['distinct values', [clear, other], [clear, other]],
    ])('keeps the last copy for %s', (_label, written, sent) => {
      const { res, setHeader } = run({});

      res.setHeader('Set-Cookie', written);

      expect(setHeader).toHaveBeenLastCalledWith('Set-Cookie', sent);
      expect(finalValues(sent)).toEqual(finalValues(written));
    });

    it('removes copies across appended writes', () => {
      const { res, setHeader } = run({});

      res.setHeader('Set-Cookie', [clear, other]);
      res.setHeader('Set-Cookie', [clear, other, clear, other]);

      expect(setHeader).toHaveBeenLastCalledWith('Set-Cookie', [clear, other]);
    });
  });

  it('keeps the CDN cookie refresh that follows authentication from setting them again', () => {
    mockGetCloudFrontConfig.mockReturnValue({
      domain: 'https://cdn.example.com',
      imageSigning: 'cookies',
      cookieExpiry: 1800,
      cookieDomain: '.example.com',
      privateKey: 'test-key',
      keyPairId: 'K123ABC',
    });
    const req = { cookies: {} } as Request;
    const res = {
      clearCookie: jest.fn(),
      cookie: jest.fn(),
      setHeader: jest.fn(),
    } as unknown as Response;
    createLogoutCookieClearing({ clearCloudFrontCookies })(req, res, jest.fn());
    req.user = { id: 'user-1' } as Request['user'];

    const next = jest.fn();
    maybeRefreshCloudFrontAuthCookiesMiddleware(req, res, next);

    expect(res.clearCookie).toHaveBeenCalledWith('CloudFront-Policy', expect.anything());
    expect(res.cookie).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('createLogoutUser', () => {
  let server: MongoMemoryServer;
  const refreshSecret = process.env.JWT_REFRESH_SECRET;

  beforeAll(async () => {
    process.env.JWT_REFRESH_SECRET = 'logout-spec-refresh-secret';
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
    createModels(mongoose);
  }, 60000);

  afterAll(async () => {
    process.env.JWT_REFRESH_SECRET = refreshSecret;
    await mongoose.disconnect();
    await server?.stop();
  });

  it('ends no stored session when a sign-out carries no refresh token, as from the admin panel', async () => {
    const { createSession, findSession, deleteSession } = createMethods(mongoose);
    const userId = new mongoose.Types.ObjectId().toString();
    await createSession(userId);
    await createSession(userId);
    const destroy = jest.fn();
    const logoutUser = createLogoutUser({ findSession, deleteSession });

    const result = await logoutUser({ user: { _id: userId }, session: { destroy } });

    expect(result.status).toBe(200);
    expect(await mongoose.models.Session.countDocuments({ user: userId })).toBe(2);
    expect(destroy).toHaveBeenCalled();
  }, 60000);
});
