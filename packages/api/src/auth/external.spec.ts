import { Keyv } from 'keyv';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { ErrorTypes, TWO_FACTOR_SIGN_IN_EXPIRED_CODE } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { ExternalSignInDependencies, ExternalSignInSettings } from './external';
import type { EnrollmentControllerDependencies } from './enrollment';
import { createExternalSignIn, EXTERNAL_SIGN_IN_COOKIE } from './external';
import { confirmOpenIdEmailBinding, findOpenIDUser } from './openid';
import { createEnrollmentControllers } from './enrollment';
import { createSealer } from '~/crypto/sealer';
import { exchangeAdminCode } from './exchange';

const CLIENT = 'https://chat.example.com';
const ADMIN = 'https://admin.example.com';
const ADMIN_CALLBACK = `${ADMIN}/auth/openid/callback`;
const USER_ID = '507f1f77bcf86cd799439011';
const RIGHT = '123456';
const WRONG = '000000';
const tokenset = {
  access_token: 'provider-access',
  id_token: 'provider-id',
  refresh_token: 'provider-refresh',
  expires_in: 3600,
};
const env = { ...process.env };
let settings: ExternalSignInSettings;

const sealer = createSealer({
  key: 'key',
  encrypt: async (text) => Buffer.from(text).toString('base64'),
  decrypt: async (sealed) => Buffer.from(sealed, 'base64').toString(),
});

beforeEach(() => {
  process.env = {
    ...env,
    JWT_SECRET: 'external-spec-secret',
    ENFORCE_TWO_FACTOR_AUTHENTICATION: 'false',
  };
  settings = {
    clientDomain: CLIENT,
    adminPanelUrl: ADMIN,
    jwtSecret: 'external-spec-secret',
    sessionExpiry: 15 * 60 * 1000,
    reuseOpenIDTokens: false,
    useEndSessionEndpoint: false,
    secureCookies: false,
  };
});

afterEach(() => {
  jest.useRealTimers();
  process.env = env;
});

function setup({
  user: fields = {},
  config,
  redirectUri = CLIENT,
}: {
  user?: Partial<IUser>;
  config?: { externalSignIn: boolean };
  redirectUri?: string;
} = {}) {
  const account: { current: IUser | null } = {
    current: {
      _id: USER_ID,
      id: USER_ID,
      email: 'person@example.com',
      name: 'Person',
      role: 'USER',
      provider: 'openid',
      openidId: 'subject',
      openidIssuer: 'https://idp.example.com',
      twoFactorEnabled: true,
      totpSecret: 'stored',
      ...fields,
    } as unknown as IUser,
  };
  const events: string[] = [];
  const session: Record<string, unknown> = {};
  const store = new Keyv();
  const exchange = new Keyv();
  const note =
    (name: string, answer: unknown = undefined) =>
    async () => {
      events.push(name);
      return answer;
    };
  const setAuthTokens = jest.fn(async (_id, res) => {
    events.push('session');
    res.cookie('refreshToken', 'own-refresh');
    return 'own-token';
  });
  const onSignIn = jest.fn(() => void events.push('onSignIn'));
  const deps = {
    getSettings: () => settings,
    getStore: () => store,
    getExchangeStore: () => exchange,
    getSealer: () => sealer,
    getAppConfig: jest.fn(async () => ({ twoFactor: config })),
    getUserById: jest.fn(async () => account.current),
    checkBan: jest.fn(async (_req, _res, next) => next()),
    generateToken: jest.fn(async () => 'admin-token'),
    setAuthTokens,
    syncUserEntraGroupMemberships: jest.fn(note('groups')),
    sendOpenIDAuthResponse: jest.fn(async () => {
      events.push('openid session');
      return 'provider-id';
    }),
    clearOpenIDAuthTokens: jest.fn(),
    onSignIn,
  };
  const service = createExternalSignIn(deps as unknown as ExternalSignInDependencies);
  let step: number | null = 1;
  const enrollment = {
    externalSignIn: service,
    onSignIn,
    getUserById: jest.fn(async () => account.current),
    getTOTPSecret: jest.fn(async () => 'secret'),
    matchTOTPStep: jest.fn(async (_secret, token) => (token === RIGHT ? 1 : null)),
    /** One step is accepted once, as in the database. */
    consumeTOTPStep: jest.fn(async () => {
      const accepted = step != null;
      step = null;
      return accepted;
    }),
    verifyBackupCode: jest.fn(async ({ backupCode }) => backupCode.startsWith('backup')),
    setAuthTokens,
    deleteAllUserSessions: jest.fn(async () => ({})),
    clearCloudFrontCookies: jest.fn(),
  };
  const controllers = createEnrollmentControllers(
    enrollment as unknown as EnrollmentControllerDependencies,
  );

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const pairs = (req.headers.cookie ?? '').split('; ').filter(Boolean);
    const cookies = Object.fromEntries(pairs.map((pair) => pair.split('=')));
    Object.assign(req, { session, cookies });
    next();
  });
  app.get(
    '/callback',
    (req, _res, next) => {
      const { provider } = account.current ?? {};
      Object.assign(req, {
        user: { ...account.current, ...(provider === 'openid' && { tokenset }) },
        authInfo: provider === 'google' ? { refreshToken: 'google-refresh' } : undefined,
        pkceChallenge: undefined,
      });
      next();
    },
    (req, res, next) => service.createHandler(redirectUri)(req as never, res, next),
  );
  app.post('/verify', (req, res, next) => {
    controllers.verify2FAWithTempToken(req, res).catch(next);
  });

  const begin = async () => {
    const response = await request(app).get('/callback');
    const cookies = ([] as string[]).concat(response.headers['set-cookie'] ?? []);
    const url = new URL(response.headers.location);
    return {
      response,
      cookies,
      url,
      cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
      tempToken: url.searchParams.get('tempToken') ?? '',
    };
  };
  const verify = (body: object, cookie = '') =>
    request(app).post('/verify').set('Cookie', cookie).send(body);
  return { account, begin, deps, enrollment, events, exchange, onSignIn, session, store, verify };
}

type Setup = ReturnType<typeof setup>;

function expectNothingGiven({ events, deps, exchange }: Setup) {
  expect(events).toEqual([]);
  expect(deps.generateToken).not.toHaveBeenCalled();
  expect((exchange.store as Map<string, unknown>).size).toBe(0);
}

describe('an account without two-factor', () => {
  it.each([
    ['openid', false, ['session', 'onSignIn']],
    ['openid', true, ['groups', 'openid session', 'onSignIn']],
    ['google', true, ['session', 'onSignIn']],
    ['saml', false, ['session', 'onSignIn']],
  ])('signs in at once with %s, reuse %s', async (provider, reuse, expected) => {
    settings.reuseOpenIDTokens = reuse;
    const test = setup({ user: { provider, twoFactorEnabled: false } });
    const { response } = await test.begin();
    expect(response.headers.location).toBe(CLIENT);
    expect(test.events).toEqual(expected);
    expect(test.deps.getAppConfig).not.toHaveBeenCalled();
  });

  it('hands the provider tokens on as the provider sent them', async () => {
    settings.reuseOpenIDTokens = true;
    const test = setup({ user: { twoFactorEnabled: false } });
    await test.begin();
    expect(test.deps.sendOpenIDAuthResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenset,
        openidSubject: 'subject',
        openidIssuer: 'https://idp.example.com',
        discardSessionTokens: true,
      }),
    );
  });

  it.each([
    ['openid', false, undefined],
    ['openid', true, 'provider-refresh'],
    ['google', false, 'google-refresh'],
    ['discord', true, undefined],
  ])('sends %s with reuse %s to the admin panel', async (provider, reuse, refreshToken) => {
    settings.reuseOpenIDTokens = reuse;
    const test = setup({
      user: { provider, twoFactorEnabled: false },
      redirectUri: ADMIN_CALLBACK,
    });
    const { url } = await test.begin();
    expect(`${url.origin}${url.pathname}`).toBe(ADMIN_CALLBACK);
    const given = await exchangeAdminCode(
      test.exchange,
      url.searchParams.get('code') ?? '',
      ADMIN,
      undefined,
      sealer,
    );
    expect(given).toMatchObject({ token: 'admin-token', user: { id: USER_ID } });
    expect(given?.refreshToken).toBe(refreshToken);
    expect(test.deps.generateToken).toHaveBeenCalledWith(expect.anything(), 15 * 60 * 1000);
    expect(test.events).toEqual([]);
  });

  it('stops when the ban check cannot complete', async () => {
    const test = setup({ user: { twoFactorEnabled: false } });
    test.deps.checkBan.mockImplementation(async (_req, _res, next) => next(new Error('down')));
    const { response } = await test.begin();
    expect(response.headers.location).toBe(`${CLIENT}/login?redirect=false&error=auth_failed`);
    expectNothingGiven(test);
  });

  it('tells of no sign-in when no session could be made', async () => {
    const test = setup({ user: { twoFactorEnabled: false, provider: 'google' } });
    test.deps.setAuthTokens.mockRejectedValueOnce(new Error('store unavailable'));
    const response = await test.begin().catch(() => null);
    expect(response).toBeNull();
    expect(test.onSignIn).not.toHaveBeenCalled();
  });
});

describe('an account with two-factor', () => {
  it.each(['openid', 'google', 'saml', 'github', 'discord', 'facebook', 'apple'])(
    'is asked for its code after %s, and has nothing before',
    async (provider) => {
      const test = setup({ user: { provider } });
      const { response, url, cookies, cookie, tempToken } = await test.begin();
      expect(response.status).toBe(302);
      expect(`${url.origin}${url.pathname}`).toBe(`${CLIENT}/login/2fa`);
      expect([...url.searchParams.keys()]).toEqual(['tempToken']);
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toMatch(new RegExp(`^${EXTERNAL_SIGN_IN_COOKIE}=[a-f0-9]{64};`));
      expect(cookies[0]).toMatch(/Max-Age=300;.*HttpOnly.*SameSite=Strict/);
      expectNothingGiven(test);

      const finished = await test.verify({ tempToken, token: RIGHT }, cookie);
      expect(finished.status).toBe(200);
      expect(finished.body).toEqual({ redirectTo: CLIENT });
      expect(finished.headers['set-cookie']).toContainEqual(
        expect.stringMatching(/^provider_sign_in=.+;/),
      );
      expect(test.events).toEqual(['session', 'onSignIn']);
      expect(test.deps.setAuthTokens.mock.calls[0]).toEqual(
        expect.arrayContaining([
          { authMethod: ['openid', 'saml'].includes(provider) ? provider : 'social' },
        ]),
      );
    },
  );

  it('keeps the provider tokens sealed on the server and out of the challenge', async () => {
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    const [entry] = [...(test.store.store as Map<string, string>).entries()];
    expect(JSON.stringify(entry)).not.toContain('provider-');
    expect(JSON.stringify(entry)).not.toContain(cookie.split('=')[1]);
    expect(JSON.stringify(jwt.decode(tempToken))).not.toContain(cookie.split('=')[1]);
  });

  it('finishes with reused provider tokens only after the code, less the time it waited', async () => {
    settings.reuseOpenIDTokens = true;
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    expectNothingGiven(test);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 100_000);
    await test.verify({ tempToken, token: RIGHT }, cookie).expect(200, { redirectTo: CLIENT });
    jest.restoreAllMocks();
    expect(test.events).toEqual(['groups', 'openid session', 'onSignIn']);
    const [[input]] = test.deps.sendOpenIDAuthResponse.mock.calls as unknown as [
      [{ tokenset: typeof tokenset }],
    ];
    expect(input.tokenset).toMatchObject({ ...tokenset, expires_in: expect.any(Number) });
    expect(input.tokenset.expires_in).toBeLessThanOrEqual(3500);
    expect(input.tokenset.expires_in).toBeGreaterThan(3490);
  });

  it('keeps the logout token of the provider for its end-session page', async () => {
    settings.useEndSessionEndpoint = true;
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    expect(test.session).toEqual({});
    await test.verify({ tempToken, token: RIGHT }, cookie).expect(200);
    expect(test.session).toEqual({ openidLogoutIdToken: 'provider-id' });
  });

  it.each([
    ['openid', true, 'provider-refresh'],
    ['google', false, 'google-refresh'],
    ['saml', false, undefined],
  ])('gets the admin exchange code of %s after the code', async (provider, reuse, refresh) => {
    settings.reuseOpenIDTokens = reuse;
    const test = setup({ user: { provider }, redirectUri: ADMIN_CALLBACK });
    const { url, tempToken, cookie } = await test.begin();
    expect(url.origin).toBe(CLIENT);
    expectNothingGiven(test);
    const { body } = await test.verify({ tempToken, token: RIGHT }, cookie).expect(200);
    const target = new URL(body.redirectTo);
    expect(`${target.origin}${target.pathname}`).toBe(ADMIN_CALLBACK);
    const given = await exchangeAdminCode(
      test.exchange,
      target.searchParams.get('code') ?? '',
      ADMIN,
      undefined,
      sealer,
    );
    expect(given?.token).toBe('admin-token');
    expect(given?.refreshToken).toBe(refresh);
    expect(test.events).toEqual([]);
  });

  it('lets a wrong code be corrected without going back to the provider', async () => {
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    await test.verify({ tempToken, token: WRONG }, cookie).expect(401);
    expectNothingGiven(test);
    expect((await test.verify({ tempToken, token: RIGHT }, cookie)).status).toBe(200);
  });

  it('takes a backup code', async () => {
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    const { status } = await test.verify({ tempToken, backupCode: 'backup-1' }, cookie);
    expect(status).toBe(200);
  });

  it('is also asked while two-factor is enforced for local accounts', async () => {
    process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'true';
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    const { body } = await test.verify({ tempToken, token: RIGHT }, cookie);
    expect(body).toEqual({ redirectTo: CLIENT });
  });

  it('signs in without the code where the operator leaves it to the provider', async () => {
    const test = setup({ config: { externalSignIn: false } });
    const { response } = await test.begin();
    expect(response.headers.location).toBe(CLIENT);
    expect(test.events).toEqual(['session', 'onSignIn']);
  });

  it('is asked where the setting is on', async () => {
    const test = setup({ config: { externalSignIn: true } });
    expect((await test.begin()).url.pathname).toBe('/login/2fa');
    expectNothingGiven(test);
  });

  it('gets no session when the configuration cannot be read', async () => {
    const test = setup();
    test.deps.getAppConfig.mockRejectedValueOnce(new Error('unavailable'));
    expect(await test.begin().catch(() => null)).toBeNull();
    expectNothingGiven(test);
  });
});

describe('an account that was made with a password', () => {
  const subject = { openidId: 'new-subject', openidIssuer: 'https://idp.example.com' };
  /** The first sign-in at the provider: it finds the account by its verified address only. */
  const resolve = ({ account }: Setup) =>
    findOpenIDUser({
      ...subject,
      email: 'person@example.com',
      emailVerified: true,
      findUser: async (query) => ('email' in query ? account.current : null),
    });
  const bind = ({ account }: Setup) =>
    jest.fn(async (_id: string, update: Partial<IUser>) => {
      account.current = { ...account.current, ...update } as IUser;
      return account.current;
    });

  it('is not taken over by a sign-in at the provider', async () => {
    const test = setup({ user: { provider: 'local', openidId: undefined } });
    expect(await resolve(test)).toMatchObject({ user: null, error: ErrorTypes.AUTH_FAILED });
  });

  it.each(['openid', undefined])(
    'is asked for its code by the sign-in that moves it (provider %s)',
    async (provider) => {
      const test = setup({ user: { provider, openidId: undefined, openidIssuer: undefined } });
      const found = await resolve(test);
      expect(found.error).toBeNull();
      const write = bind(test);
      expect(
        await confirmOpenIdEmailBinding(found, subject.openidId, subject.openidIssuer, write),
      ).toBe(true);
      expect(write).toHaveBeenCalledTimes(1);
      expect(test.account.current).toMatchObject({ ...subject, provider: 'openid' });

      const { url, cookie, tempToken } = await test.begin();
      expect(url.pathname).toBe('/login/2fa');
      expectNothingGiven(test);
      expect((await test.verify({ tempToken, token: WRONG }, cookie)).status).toBe(401);
      expectNothingGiven(test);
      expect((await test.verify({ tempToken, token: RIGHT }, cookie)).body).toEqual({
        redirectTo: CLIENT,
      });
      expect(test.events).toEqual(['session', 'onSignIn']);
    },
  );
});

describe('a waiting sign-in', () => {
  const expired = { code: TWO_FACTOR_SIGN_IN_EXPIRED_CODE };

  it('is finished only by the browser that began it', async () => {
    const test = setup();
    const first = await test.begin();
    const second = await test.begin();
    for (const cookie of ['', second.cookie, `${EXTERNAL_SIGN_IN_COOKIE}=short`]) {
      const refused = await test.verify({ tempToken: first.tempToken, token: RIGHT }, cookie);
      expect(refused.status).toBe(401);
      expect(refused.body).toMatchObject(expired);
    }
    expect(test.enrollment.consumeTOTPStep).not.toHaveBeenCalled();
    expectNothingGiven(test);
  });

  it('is given out once when two tabs send a right code at the same time', async () => {
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    const answers = await Promise.all(
      ['backup-1', 'backup-2'].map((backupCode) => test.verify({ tempToken, backupCode }, cookie)),
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 401]);
    expect(test.events).toEqual(['session', 'onSignIn']);
  });

  it('is over after its use and after its time, and then spends no code', async () => {
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    await test.verify({ tempToken, token: RIGHT }, cookie).expect(200);
    const again = await test.verify({ tempToken, backupCode: 'backup-1' }, cookie);
    expect([again.status, again.body.code]).toEqual([401, expired.code]);

    const other = await test.begin();
    await test.store.clear();
    const late = await test.verify(
      { tempToken: other.tempToken, backupCode: 'backup-1' },
      other.cookie,
    );
    expect([late.status, late.body.code]).toEqual([401, expired.code]);
    expect(test.enrollment.verifyBackupCode).not.toHaveBeenCalled();
  });

  it.each<[string, (test: Setup) => void]>([
    ['is gone', ({ account }) => (account.current = null)],
    [
      'is being deleted',
      ({ account }) =>
        Object.assign(account.current ?? {}, { agentTriggerDeletionStartedAt: new Date() }),
    ],
    [
      'turned two-factor off',
      ({ account }) => Object.assign(account.current ?? {}, { twoFactorEnabled: false }),
    ],
    [
      'set two-factor up anew',
      ({ account }) =>
        Object.assign(account.current ?? {}, { twoFactorEnrolledAt: new Date(Date.now() + 1000) }),
    ],
    [
      'reset its password',
      ({ account }) =>
        Object.assign(account.current ?? {}, { credentialsChangedAt: new Date(Date.now() + 1000) }),
    ],
  ])('is not finished once the account %s', async (_change, change) => {
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    change(test);
    const refused = await test.verify({ tempToken, token: RIGHT }, cookie);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.headers['set-cookie']).toBeUndefined();
    expectNothingGiven(test);
  });

  it('takes the session back when the account changes while it is made', async () => {
    const test = setup();
    const { tempToken, cookie } = await test.begin();
    test.deps.setAuthTokens.mockImplementationOnce(async () => {
      Object.assign(test.account.current ?? {}, {
        credentialsChangedAt: new Date(Date.now() + 1000),
      });
      return 'own-token';
    });
    const refused = await test.verify({ tempToken, token: RIGHT }, cookie);
    expect([refused.status, refused.body.code]).toEqual([401, expired.code]);
    expect(test.enrollment.deleteAllUserSessions).toHaveBeenCalledWith({ userId: USER_ID });
    expect(test.deps.clearOpenIDAuthTokens).toHaveBeenCalled();
    expect(test.onSignIn).not.toHaveBeenCalled();
  });
});
