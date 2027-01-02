import express from 'express';
import request from 'supertest';
import type { Request, RequestHandler, Response } from 'express';
import type { IntegrationService } from './service';
import {
  OAUTH_CSRF_COOKIE,
  OAUTH_SESSION_COOKIE,
  OAUTH_MISMATCH_COOKIE,
  generateOAuthCsrfToken,
} from '~/oauth/csrf';
import { createIntegrationHandlers, createIntegrationRouter } from './routes';
import { AccountMismatchError } from './service';

describe('integration sign-in callback', () => {
  const secret = process.env.JWT_SECRET;
  beforeAll(() => {
    process.env.JWT_SECRET = 'integration-callback-secret';
  });
  afterAll(() => {
    process.env.JWT_SECRET = secret;
  });

  it('tells a browser that signed out meanwhile to sign in and start again', async () => {
    const complete = jest.fn();
    const handlers = createIntegrationHandlers({
      service: {
        verifyState: () => ({ userId: 'u1', flowId: 'f1' }),
        complete,
      } as unknown as IntegrationService,
      getAppConfig: jest.fn(),
      getUser: jest.fn(),
      env: {},
    });
    const redirect = jest.fn();

    await handlers.callback(
      { query: { state: 's', code: 'c' }, cookies: {} } as unknown as Request,
      { redirect, clearCookie: jest.fn() } as unknown as Response,
    );

    expect(redirect).toHaveBeenCalledWith('/oauth/error?error=session_required');
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    ['access_denied', 'access_denied'],
    ['Provider said <no>', 'callback_failed'],
  ])('answers the provider error "%s" with the code %s', async (error, code) => {
    const complete = jest.fn();
    const handlers = createIntegrationHandlers({
      service: {
        verifyState: () => ({ userId: 'u1', flowId: 'f1' }),
        complete,
      } as unknown as IntegrationService,
      getAppConfig: jest.fn(),
      getUser: jest.fn(),
      env: {},
    });
    const redirect = jest.fn();

    await handlers.callback(
      {
        query: { state: 's', error },
        cookies: { [OAUTH_CSRF_COOKIE]: generateOAuthCsrfToken('f1') },
      } as unknown as Request,
      { redirect, clearCookie: jest.fn() } as unknown as Response,
    );

    expect(redirect).toHaveBeenCalledWith(`/oauth/error?error=${code}&flow=f1`);
    expect(complete).not.toHaveBeenCalled();
  });

  it('names an account mismatch only to the owner session without putting it in the URL', async () => {
    const [cookie, redirect] = [jest.fn(), jest.fn()];
    const handlers = createIntegrationHandlers({
      service: {
        verifyState: () => ({
          userId: 'u1',
          host: 'github.com',
          client: 'oauth_app',
          features: ['pulls'],
          flowId: 'f1',
        }),
        complete: jest.fn().mockRejectedValue(new AccountMismatchError('acct-1')),
        expectedAccount: jest.fn().mockResolvedValue('octo-dev'),
      } as unknown as IntegrationService,
      getAppConfig: jest.fn().mockResolvedValue({
        integrations: {
          github: { oauthApp: { clientId: '${GH_ID}', clientSecret: '${GH_SECRET}' } },
        },
        pullRequests: { enabled: true },
      }),
      getUser: jest.fn().mockResolvedValue({ id: 'u1' }),
      env: { JWT_SECRET: 'integration-callback-secret', GH_ID: 'c1', GH_SECRET: 's1' },
    });
    const req = {
      query: { state: 's', code: 'c' },
      cookies: { [OAUTH_CSRF_COOKIE]: generateOAuthCsrfToken('f1') },
    } as unknown as Request;
    await handlers.callback(req, {
      redirect,
      cookie,
      clearCookie: jest.fn(),
    } as unknown as Response);
    expect(redirect).toHaveBeenCalledWith('/oauth/error?error=account_mismatch&flow=f1');
    const signed = cookie.mock.calls.find(([name]) => name === OAUTH_MISMATCH_COOKIE)?.[1];
    const ask = async (cookies: Record<string, string>) => {
      const json = jest.fn();
      const status = jest.fn().mockReturnValue({ json, end: jest.fn() });
      await handlers.mismatch(
        { query: { flow: 'f1' }, cookies } as unknown as Request,
        { status, setHeader: jest.fn(), clearCookie: jest.fn() } as unknown as Response,
      );
      return [status.mock.calls[0]?.[0], json.mock.calls[0]?.[0]];
    };
    expect(
      await ask({
        [OAUTH_MISMATCH_COOKIE]: signed,
        [OAUTH_SESSION_COOKIE]: generateOAuthCsrfToken('u1'),
      }),
    ).toEqual([200, { expected: 'octo-dev' }]);
    expect(await ask({ [OAUTH_MISMATCH_COOKIE]: signed })).toEqual([204, undefined]);
    expect(
      await ask({
        [OAUTH_MISMATCH_COOKIE]: signed,
        [OAUTH_SESSION_COOKIE]: generateOAuthCsrfToken('u2'),
      }),
    ).toEqual([204, undefined]);
  });

  it('does not spend the sign-in callback limiter on mismatch lookups', async () => {
    let remaining = 1;
    const callbackLimiter: RequestHandler = (_req, res, next) => {
      if (remaining-- <= 0) return void res.status(429).end();
      next();
    };
    const app = express();
    app.use(
      createIntegrationRouter({
        service: { verifyState: () => null } as unknown as IntegrationService,
        env: { JWT_SECRET: 'integration-callback-secret' },
        getAppConfig: jest.fn(),
        getUserById: jest.fn(),
        requireJwtAuth: (_req, _res, next) => next(),
        markNavigation: (_req, _res, next) => next(),
        callbackLimiter,
      }),
    );
    expect((await request(app).get('/oauth/mismatch?flow=f1')).status).toBe(204);
    expect((await request(app).get('/oauth/mismatch?flow=f1')).status).toBe(204);
    expect((await request(app).get('/oauth/callback')).status).toBe(302);
    expect((await request(app).get('/oauth/callback')).status).toBe(429);
  });
});
