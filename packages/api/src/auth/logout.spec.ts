import type { Request, Response } from 'express';
import { CLOUDFRONT_SCOPE_COOKIE } from '~/cdn/cloudfront-cookies';
import { createLogoutCookieClearing } from './logout';

const encodeScope = (scope: Record<string, string>) =>
  Buffer.from(JSON.stringify(scope), 'utf8').toString('base64url');

const run = (cookies: Record<string, string>) => {
  const clearCloudFrontCookies = jest.fn();
  const res = { clearCookie: jest.fn() } as unknown as Response;
  const next = jest.fn();
  createLogoutCookieClearing({ clearCloudFrontCookies })({ cookies } as Request, res, next);
  return { clearCloudFrontCookies, res, next };
};

describe('createLogoutCookieClearing', () => {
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
    ]);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('scopes the CDN cookie clearing to the scope cookie the browser holds', () => {
    const { clearCloudFrontCookies } = run({
      [CLOUDFRONT_SCOPE_COOKIE]: encodeScope({
        userId: 'user-1',
        tenantId: 'tenant-1',
        storageRegion: 'us-east-2',
      }),
    });

    expect(clearCloudFrontCookies).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-1',
      tenantId: 'tenant-1',
      storageRegion: 'us-east-2',
    });
  });

  it('clears the unscoped CDN cookies when the scope cookie is unreadable', () => {
    const { clearCloudFrontCookies } = run({ [CLOUDFRONT_SCOPE_COOKIE]: 'not-base64-json' });

    expect(clearCloudFrontCookies).toHaveBeenCalledWith(expect.anything(), {
      userId: undefined,
      tenantId: undefined,
      storageRegion: undefined,
    });
  });
});
