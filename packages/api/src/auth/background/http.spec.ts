import express from 'express';
import request from 'supertest';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import { AGENT_QUEUED_TURN_SOURCE, captureChatTurnOrigin } from '~/agents/chat/origin';
import { BackgroundSignInError, BackgroundSignInRequiredError } from './errors';
import { createBackgroundSignInHttp, isReturnPath } from './http';

const mockWorker = jest.fn();
jest.mock('~/agents/responses/worker', () => ({
  getBackgroundResponseWorkerRecord: () => mockWorker(),
}));

const redirectUri = 'https://chat.example.test/oauth/openid/callback';
const user = {
  _id: 'user-1',
  provider: 'openid',
  openidId: 'subject',
  openidIssuer: 'https://issuer.example.test',
  tenantId: 'tenant-a',
  role: 'USER',
} as unknown as IUser;

const owner = (extra: Partial<IUser> = {}): IUser => Object.assign({}, user, extra);

beforeEach(() => {
  mockWorker.mockReset();
});

interface Identity {
  user?: IUser;
  apiKeyId?: string;
  apiKeyBound?: boolean;
}

const EVENT = { agentTrigger: { event: { source: { type: 'remote_api_key' } } } };

/** `body` makes it a request of the trigger host. */
function setup(identity: Identity = { user: owner() }, body?: object) {
  const signIn = {
    begin: jest.fn(async () => ({
      url: 'https://issuer.example.test/a',
      flow: 'f',
      maxAgeMs: 1000,
    })),
    recognize: jest.fn(async (): Promise<string | null> => '/c/new?x=1'),
    complete: jest.fn(async (_flow: string, _callback: URL) => undefined),
    resolve: jest.fn(),
    isEnabled: jest.fn(async () => true),
    provide: jest.fn(),
    /** What the source answers, and the source itself. */
    tokens: jest.fn(async () => ({ access_token: 'secret-token' })),
    source: jest.fn(
      async (..._use: unknown[]) =>
        () =>
          signIn.tokens(),
    ),
    status: jest.fn(async () => ({ enabled: true, connected: false })),
    recheck: jest.fn(),
    revoke: jest.fn(async () => undefined),
  };
  const isBoundKey = jest.fn(async () => false);
  const isPerUserKey = jest.fn(async () => true);
  const http = createBackgroundSignInHttp({
    signIn,
    isBoundKey,
    isPerUserKey,
    redirectUri,
    clientUrl: 'https://chat.example.test/base/',
  });
  const app = express();
  const as =
    (
      handler: (req: Request & Identity, res: Response, next: NextFunction) => Promise<void>,
    ): RequestHandler =>
    (req, res, next) => {
      if (body) captureChatTurnOrigin(req, { triggered: true, body });
      void handler(Object.assign(req, identity), res, next);
    };
  app.use(express.json(), (req, _res, next) => {
    const [name, value] = (req.headers.cookie ?? '').split('=');
    req.cookies = name ? { [name]: value } : {};
    next();
  });
  app.get('/sign-in', as(http.status));
  app.post('/sign-in', as(http.start));
  app.delete('/sign-in', as(http.remove));
  app.get('/oauth/openid/callback', http.callback, (_req, res) => {
    res.json({ ordinary: true });
  });
  app.post('/run', as(http.attach), (_req, res) => {
    res.json({ ran: true, token: identity.user?.federatedTokens?.access_token });
  });
  return { app, signIn, isBoundKey, isPerUserKey };
}

describe('isReturnPath', () => {
  it.each(['/', '/c/new?x=1', '/channels/links#top'])('accepts %s', (path) => {
    expect(isReturnPath(path)).toBe(true);
  });
  it.each(['', 'c/new', '//evil.test', '/\\evil.test', '/\t/evil.test', 'https://evil.test'])(
    'refuses %j',
    (path) => {
      expect(isReturnPath(path)).toBe(false);
    },
  );
});

describe('the sign-in routes', () => {
  it('starts a sign-in and binds it to this browser', async () => {
    const { app } = setup();
    const response = await request(app).post('/sign-in').send({ returnTo: '/c/new' });

    expect(response.body).toEqual({ url: 'https://issuer.example.test/a' });
    const [cookie] = response.get('Set-Cookie') ?? [];
    expect(cookie).toMatch(/^background_sign_in=f;/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/oauth/openid/callback');
  });

  it('refuses a return address on another site', async () => {
    const { app, signIn } = setup();
    const response = await request(app).post('/sign-in').send({ returnTo: '//evil.test' });

    expect(response.status).toBe(400);
    expect(signIn.begin).not.toHaveBeenCalled();
  });

  it('refuses everyone who is not signed in', async () => {
    const { app } = setup({});
    expect((await request(app).get('/sign-in')).status).toBe(401);
    expect((await request(app).post('/sign-in').send({ returnTo: '/' })).status).toBe(401);
    expect((await request(app).delete('/sign-in')).status).toBe(401);
  });

  it('lets the user see and remove the sign-in', async () => {
    const { app, signIn } = setup();
    expect((await request(app).get('/sign-in')).body).toEqual({ enabled: true, connected: false });
    expect((await request(app).delete('/sign-in')).status).toBe(204);
    expect(signIn.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      'user_request',
    );
  });

  it('answers with a stable code when it is off', async () => {
    const { app, signIn } = setup();
    signIn.begin.mockRejectedValueOnce(new BackgroundSignInError('disabled'));
    const response = await request(app).post('/sign-in').send({ returnTo: '/' });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'disabled' });
  });
});

describe('the callback', () => {
  const callback = '/oauth/openid/callback?code=c&state=s';

  it.each([
    ['no cookie', undefined, '/c/new'],
    ['another sign-in', 'background_sign_in=f', null],
  ])('leaves an ordinary sign-in alone with %s', async (_name, cookie, returnTo) => {
    const { app, signIn } = setup({});
    signIn.recognize.mockResolvedValue(returnTo);
    const call = request(app).get(callback);
    if (cookie) call.set('Cookie', cookie);

    expect((await call).body).toEqual({ ordinary: true });
    expect(signIn.complete).not.toHaveBeenCalled();
  });

  it.each([
    ['connected', undefined],
    ['failed', new BackgroundSignInError('identity_mismatch')],
  ])('returns to the page it started from as %s', async (result, error) => {
    const { app, signIn } = setup({});
    if (error) signIn.complete.mockRejectedValueOnce(error);
    const response = await request(app).get(callback).set('Cookie', 'background_sign_in=f');

    expect(response.get('Location')).toBe(
      `https://chat.example.test/base/c/new?x=1&background_sign_in=${result}`,
    );
    expect(response.get('Set-Cookie')?.[0]).toMatch(/^background_sign_in=;/);
    const [[, answer]] = signIn.complete.mock.calls;
    expect(String(answer)).toBe(`${redirectUri}?code=c&state=s`);
  });

  it.each(['@evil.test/x', '//evil.test/x', 'https://evil.test/x'])(
    'never leaves the application for %s',
    async (returnTo) => {
      const { app, signIn } = setup({});
      signIn.recognize.mockResolvedValue(returnTo);
      const response = await request(app).get(callback).set('Cookie', 'background_sign_in=f');

      expect(response.get('Location')).toBe(
        'https://chat.example.test/base/?background_sign_in=connected',
      );
    },
  );
});

describe('attaching the sign-in to a run', () => {
  it.each([
    ['a channel', { apiKeyId: 'k', apiKeyBound: true }, 'channels'],
    ['an API key', { apiKeyId: 'k' }, 'apiKeys'],
  ])('gives %s run the tokens of its user', async (_name, identity, run) => {
    const { app, signIn } = setup({ user: owner(), ...identity });
    const response = await request(app).post('/run');

    expect(response.body).toEqual({ ran: true, token: 'secret-token' });
    expect(signIn.source).toHaveBeenCalledWith(
      run,
      expect.objectContaining({ id: 'user-1' }),
      'used',
    );
  });

  it.each(['accepted', 'taken up'])(
    'gives a run of a shared channel no sign-in when it is %s',
    async (stage) => {
      const queued = stage === 'taken up';
      if (queued) mockWorker.mockReturnValue({ sourceKeyId: 'key', userId: 'user-1' });
      const { app, signIn, isBoundKey, isPerUserKey } = setup({
        user: owner(),
        ...(!queued && { apiKeyId: 'key', apiKeyBound: true }),
      });
      isBoundKey.mockResolvedValue(true);
      isPerUserKey.mockResolvedValue(false);

      const { body } = await request(app).post('/run').expect(200);
      expect(body).toEqual({ ran: true });
      expect(isPerUserKey).toHaveBeenCalledWith('key', 'user-1');
      expect(signIn.source).not.toHaveBeenCalled();
    },
  );

  it('logs a queued run when a worker takes it up, not when it is accepted', async () => {
    const body = { background: true };
    const accepted = setup({ user: owner(), apiKeyId: 'k', apiKeyBound: true });
    await request(accepted.app).post('/run').send(body);
    expect(accepted.signIn.source).toHaveBeenCalledWith('channels', expect.anything(), null);

    mockWorker.mockReturnValue({ sourceKeyId: 'key', userId: 'user-1' });
    const taken = setup();
    taken.isBoundKey.mockResolvedValue(true);
    await request(taken.app).post('/run').send(body);
    expect(taken.signIn.source).toHaveBeenCalledWith('channels', expect.anything(), 'used');
  });

  it.each([
    [true, 'channels'],
    [false, 'apiKeys'],
  ])('reads the key of a background worker (bound: %s)', async (bound, run) => {
    const { app, signIn, isBoundKey } = setup();
    mockWorker.mockReturnValue({ sourceKeyId: 'key', userId: 'user-1' });
    isBoundKey.mockResolvedValue(bound);
    await request(app).post('/run');

    expect(signIn.source).toHaveBeenCalledWith(run, expect.anything(), 'used');
  });

  it('covers schedules and events', async () => {
    const { app, signIn } = setup({ user: owner() }, EVENT);
    await request(app).post('/run');

    expect(signIn.source).toHaveBeenCalledWith('automations', expect.anything(), 'used');
  });

  it('covers a Discord message as a channel, with the sign-in of its sender', async () => {
    const sender = owner({ openidId: 'sender' });
    const { app, signIn } = setup(
      { user: sender },
      { agentTrigger: { event: { source: { type: 'discord' } } } },
    );

    await request(app).post('/run');

    expect(signIn.source).toHaveBeenCalledTimes(1);
    expect(signIn.source).toHaveBeenCalledWith(
      'channels',
      expect.objectContaining({ openidId: 'sender' }),
      'used',
    );
  });

  it.each([
    ['a person in the browser', { user: owner() }],
    [
      'a caller with their own token',
      { user: owner({ federatedTokens: { access_token: 'own' } }), apiKeyId: 'k' },
    ],
  ])('does not touch the request of %s', async (_name, identity) => {
    const { app, signIn } = setup(identity);

    expect((await request(app).post('/run')).body.ran).toBe(true);
    expect(signIn.source).not.toHaveBeenCalled();
  });

  it('refuses the run before it starts and says why', async () => {
    const { app, signIn } = setup({ user: owner(), apiKeyId: 'k' });
    signIn.tokens.mockRejectedValueOnce(new BackgroundSignInRequiredError('expired'));
    const response = await request(app).post('/run');

    expect(response.status).toBe(401);
    expect(response.body.error).toMatchObject({
      code: 'background_sign_in_required',
      reason: 'expired',
    });
  });

  it.each<[string, object]>([
    ['queued', { agentContinuationAdmission: { source: AGENT_QUEUED_TURN_SOURCE } }],
    ['a finished subagent', { agentCompletion: { sourceId: 'subagent-completion' } }],
    ['a started session', { agentTrigger: { event: { source: { type: 'internal' } } } }],
    ['a detached action', { agentEventDelivery: { event: { source: { type: 'internal' } } } }],
    ['a background tool', { agentEvent: { source: { type: 'internal' } } }],
  ])('goes on with work already admitted: %s', async (_name, body) => {
    const { app } = setup({ user: owner() }, body);
    expect((await request(app).post('/run')).body.token).toBe('secret-token');

    const ended = setup({ user: owner() }, body);
    ended.signIn.tokens.mockRejectedValueOnce(new BackgroundSignInRequiredError('missing'));
    expect((await request(ended.app).post('/run')).body).toEqual({ ran: true });
  });

  it('reads no key of a background worker while it is turned off', async () => {
    const { app, signIn, isBoundKey } = setup();
    mockWorker.mockReturnValue({ sourceKeyId: 'key', userId: 'user-1' });
    signIn.isEnabled.mockResolvedValue(false);

    expect((await request(app).post('/run')).body.ran).toBe(true);
    expect(isBoundKey).not.toHaveBeenCalled();
  });

  it('does not let a dispatcher take the refusal for its own credential', async () => {
    const { app, signIn } = setup({ user: owner() }, EVENT);
    signIn.tokens.mockRejectedValueOnce(new BackgroundSignInRequiredError('expired'));

    const response = await request(app).post('/run');
    expect(response.status).toBe(403);
    /** The trigger host reads only this one. */
    expect(response.body.code).toBe('background_sign_in_required');
  });

  it('answers an outage as temporary, without detail', async () => {
    const { app, signIn } = setup({ user: owner(), apiKeyId: 'k' });
    signIn.tokens.mockRejectedValueOnce(new Error('secret-token leaked'));
    const response = await request(app).post('/run');

    expect(response.status).toBe(503);
    expect(response.text).not.toContain('secret');
  });
});
