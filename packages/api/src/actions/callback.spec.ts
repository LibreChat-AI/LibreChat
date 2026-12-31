import axios from 'axios';
import { Keyv } from 'keyv';
import express from 'express';
import request from 'supertest';
import { TokenExchangeMethodEnum } from 'librechat-data-provider';
import { OAUTH_CSRF_COOKIE, generateOAuthCsrfToken } from '~/oauth/csrf';
import { signActionSignInState } from '~/crypto/signing';
import { createActionSignInCallback } from './callback';
import { FlowStateManager } from '~/flow/manager';

jest.mock('axios');
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: jest.fn(async (value: string) => value),
  decryptV2: jest.fn(async (value: string) => value),
}));

describe('the way back from the sign-in to the service of an action', () => {
  const env = { JWT_SECRET: 'test-secret' };
  const id = 'user-1:action-1';
  const state = signActionSignInState({ nonce: 'n', user: 'user-1', action_id: 'action-1' }, env);
  const before = { secret: process.env.JWT_SECRET, client: process.env.DOMAIN_CLIENT };
  const tokens = { findToken: jest.fn(), updateToken: jest.fn(), createToken: jest.fn() };
  let flows: FlowStateManager;
  let waiting: Promise<unknown>;

  const open = (query: object, cookie = generateOAuthCsrfToken(id)) => {
    const app = express();
    app.use((req, _res, next) => {
      req.cookies = { [OAUTH_CSRF_COOKIE]: cookie };
      next();
    });
    app.get(
      '/:action_id/oauth/callback',
      createActionSignInCallback({ getFlows: () => flows, tokens, env }),
    );
    return request(app).get('/action-1/oauth/callback').query(query);
  };

  beforeEach(async () => {
    process.env.JWT_SECRET = env.JWT_SECRET;
    process.env.DOMAIN_CLIENT = 'https://chat.example/base';
    jest.clearAllMocks();
    tokens.findToken.mockResolvedValue(null);
    flows = new FlowStateManager(new Keyv(), { ttl: 60_000, ci: true });
    waiting = flows.createFlow(id, 'oauth', {
      state,
      client_url: 'https://8.8.8.8/token',
      redirect_uri: 'https://chat.example/base/api/actions/action-1/oauth/callback',
      token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
      encrypted_oauth_client_id: 'client',
      encrypted_oauth_client_secret: 'secret',
    });
    waiting.catch(() => undefined);
    while (!(await flows.getFlowState(id, 'oauth'))) await new Promise(setImmediate);
  });
  afterAll(() => {
    process.env.JWT_SECRET = before.secret;
    if (before.client == null) delete process.env.DOMAIN_CLIENT;
    else process.env.DOMAIN_CLIENT = before.client;
  });

  it.each([
    ['access_denied', 'access_denied'],
    ['Provider said <no>', 'callback_failed'],
  ])('says why there is no code when the provider answers "%s"', async (error, reason) => {
    const { headers } = await open({ state, error });
    expect(headers.location).toBe(`/base/oauth/error?error=${reason}`);
    await expect(waiting).rejects.toThrow(reason);
    expect(axios).not.toHaveBeenCalled();
  });

  it('exchanges the code and ends the wait', async () => {
    jest.mocked(axios).mockResolvedValue({ data: { access_token: 'token', expires_in: 60 } });
    const { headers } = await open({ state, code: 'code-1' });
    expect(headers.location).toBe('/base/oauth/success?serverName=Action%20action-1');
    await expect(waiting).resolves.toMatchObject({ access_token: 'token' });
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://8.8.8.8/token',
        data: expect.stringContaining('code=code-1'),
      }),
    );
  });

  it('fails when the exchange does', async () => {
    jest.mocked(axios).mockRejectedValue(new Error('down'));
    const { headers } = await open({ state, code: 'code-1' });
    expect(headers.location).toBe('/base/oauth/error?error=callback_failed');
    await expect(waiting).rejects.toThrow();
  });

  it.each([
    ['a state nobody signed', { state: 'made-up' }, undefined, 'invalid_state'],
    ['no state', {}, undefined, 'invalid_state'],
    ['another browser', { state }, 'made-up', 'csrf_validation_failed'],
  ])('refuses %s, whatever the provider says', async (_, query, cookie, reason) => {
    const { headers } = await open({ ...query, error: 'access_denied' }, cookie);
    expect(headers.location).toBe(`/base/oauth/error?error=${reason}`);
    expect(axios).not.toHaveBeenCalled();
  });
});
