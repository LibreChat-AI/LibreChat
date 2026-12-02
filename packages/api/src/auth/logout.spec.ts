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

import type { Request, Response } from 'express';
import {
  CLOUDFRONT_SCOPE_COOKIE,
  clearCloudFrontCookies,
  maybeRefreshCloudFrontAuthCookiesMiddleware,
} from '~/cdn/cloudfront-cookies';
import { createLogoutCookieClearing } from './logout';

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

  it('clears every session cookie and continues', () => {
    const { res, next } = run({});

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
    const { res, setHeader } = run({});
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
