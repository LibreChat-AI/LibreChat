import type { Request, Response } from 'express';
import type { IntegrationService } from './service';
import { OAUTH_CSRF_COOKIE, generateOAuthCsrfToken } from '~/oauth/csrf';
import { createIntegrationHandlers } from './routes';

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
});
