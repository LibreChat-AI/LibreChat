import type { Response } from 'express';
import type { ProviderSessionAuthorizer } from './authorize';
import {
  establishOpenIDCallbackProviderSession,
  persistOpenIDAdminProviderSessionBinding,
  markOpenIDLoginIssued,
  type OpenIDCallbackProviderSessionDeps,
} from './callback';
import { ProviderSessionUnavailableError } from './errors';

const logger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};

function createResponse(): Response {
  return { redirect: jest.fn() } as unknown as Response;
}

function createAuthorizer(
  overrides: Partial<ProviderSessionAuthorizer> = {},
): ProviderSessionAuthorizer {
  return {
    establish: jest.fn().mockResolvedValue({ ok: true }),
    authorize: jest.fn().mockResolvedValue({ ok: true }),
    preCheck: jest.fn().mockResolvedValue({ ok: true }),
    getMode: jest.fn().mockResolvedValue('enforce'),
    ...overrides,
  };
}

function createDeps(
  overrides: Partial<OpenIDCallbackProviderSessionDeps> = {},
): OpenIDCallbackProviderSessionDeps {
  return {
    authorizer: createAuthorizer(),
    getProviderSessionClient: jest
      .fn()
      .mockReturnValue({ issuer: 'https://issuer.example.com', clientId: 'client-1' }),
    logger,
    refreshTokenExpiryMs: 86400000,
    ...overrides,
  };
}

describe('establishOpenIDCallbackProviderSession', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('is a true no-op under mode off: never decodes claims, never establishes', async () => {
    const getClaims = jest.fn();
    const authorizer = createAuthorizer({ getMode: jest.fn().mockResolvedValue('off') });
    const deps = createDeps({ authorizer });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, {
      getClaims,
      res,
    });

    expect(result).toEqual({ ok: true, ref: null });
    expect(getClaims).not.toHaveBeenCalled();
    expect(authorizer.establish).not.toHaveBeenCalled();
  });

  it('extracts the ref from the configured client, not the caller-supplied issuer', async () => {
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
    const authorizer = createAuthorizer();
    const deps = createDeps({ authorizer });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, {
      getClaims,
      callbackIssuedAt: new Date('2024-01-01T00:00:00.000Z'),
      res,
    });

    expect(result).toEqual({
      ok: true,
      ref: { issuer: 'https://issuer.example.com', clientId: 'client-1', sid: 'sid-1' },
    });
    expect(authorizer.establish).toHaveBeenCalledWith({
      ref: { issuer: 'https://issuer.example.com', clientId: 'client-1', sid: 'sid-1' },
      subject: 'sub-1',
      expiresAt: expect.any(Date),
      callbackIssuedAt: new Date('2024-01-01T00:00:00.000Z'),
    });
  });

  it('stores the concrete tenant issuer, not the configured {tenantid} template, for a template-issuer login', async () => {
    const tenantIssuer =
      'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0';
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1', iss: tenantIssuer });
    const authorizer = createAuthorizer();
    const deps = createDeps({
      authorizer,
      getProviderSessionClient: jest.fn().mockReturnValue({
        issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
        clientId: 'client-1',
      }),
    });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, { getClaims, res });

    expect(result).toEqual({
      ok: true,
      ref: { issuer: tenantIssuer, clientId: 'client-1', sid: 'sid-1' },
    });
    expect(authorizer.establish).toHaveBeenCalledWith(
      expect.objectContaining({
        ref: { issuer: tenantIssuer, clientId: 'client-1', sid: 'sid-1' },
      }),
    );
  });

  it('record mode: establishes with a null ref and logs a configuration error when the provider-session client is unresolved', async () => {
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
    const deps = createDeps({
      authorizer: createAuthorizer({ getMode: jest.fn().mockResolvedValue('record') }),
      getProviderSessionClient: jest.fn().mockReturnValue(null),
    });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, { getClaims, res });

    expect(result).toEqual({ ok: true, ref: null });
    expect(deps.authorizer.establish).toHaveBeenCalledWith(expect.objectContaining({ ref: null }));
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('provider-session client unresolved'),
      { mode: 'record' },
    );
  });

  it('enforce mode: an unresolved provider-session client redirects as unavailable, not as a missing sid', async () => {
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
    const deps = createDeps({ getProviderSessionClient: jest.fn().mockReturnValue(null) });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, {
      getClaims,
      res,
      clientDomain: 'http://client.test',
    });

    expect(result).toEqual({ ok: false });
    expect(deps.authorizer.establish).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('provider-session client unresolved'),
      { mode: 'enforce' },
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=AUTH_SESSION_CHECK_UNAVAILABLE',
    );
  });

  it('treats a missing callbackIssuedAt as indeterminately old rather than omitting it', async () => {
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
    const deps = createDeps();
    const res = createResponse();

    await establishOpenIDCallbackProviderSession(deps, { getClaims, res });

    expect(deps.authorizer.establish).toHaveBeenCalledWith(
      expect.objectContaining({ callbackIssuedAt: new Date(0) }),
    );
  });

  it('redirects to login and reports a denial without establishing a session', async () => {
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
    const authorizer = createAuthorizer({
      establish: jest.fn().mockResolvedValue({ ok: false, code: 'OPENID_SESSION_ENDED' }),
    });
    const deps = createDeps({ authorizer });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, {
      getClaims,
      res,
      clientDomain: 'http://client.test',
    });

    expect(result).toEqual({ ok: false });
    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=OPENID_SESSION_ENDED',
    );
  });

  it('redirects a callback older than callbackGraceMs with the login-expired error', async () => {
    const authorizer = createAuthorizer({
      establish: jest.fn().mockResolvedValue({ ok: false, code: 'CALLBACK_EXPIRED' }),
    });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(createDeps({ authorizer }), {
      getClaims: jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' }),
      res,
      clientDomain: 'http://client.test',
    });

    expect(result).toEqual({ ok: false });
    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=OPENID_LOGIN_EXPIRED',
    );
  });

  it('logs and redirects with the missing-sid error when enforce denies a missing sid', async () => {
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
    const authorizer = createAuthorizer({
      establish: jest.fn().mockResolvedValue({ ok: false, code: 'OPENID_SESSION_ID_MISSING' }),
    });
    const deps = createDeps({ authorizer });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, {
      getClaims,
      res,
      clientDomain: 'http://client.test',
    });

    expect(result).toEqual({ ok: false });
    expect(logger.warn).toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=OPENID_SESSION_ID_MISSING',
    );
  });

  it('redirects with the temporary-unavailable error and reports a denial when the check cannot run', async () => {
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
    const authorizer = createAuthorizer({
      establish: jest.fn().mockRejectedValue(new ProviderSessionUnavailableError()),
    });
    const deps = createDeps({ authorizer });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, {
      getClaims,
      res,
      clientDomain: 'http://client.test',
    });

    expect(result).toEqual({ ok: false });
    expect(logger.error).toHaveBeenCalledWith(
      '[OAuth] Provider session check unavailable during OpenID callback',
      { type: 'Error', status: 503 },
    );
    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=AUTH_SESSION_CHECK_UNAVAILABLE',
    );
  });

  it.each([
    [
      'a denial',
      { establish: jest.fn().mockResolvedValue({ ok: false, code: 'OPENID_SESSION_ENDED' }) },
      'error=OPENID_SESSION_ENDED&error_description=Provider+session+ended',
    ],
    [
      'a late callback',
      { establish: jest.fn().mockResolvedValue({ ok: false, code: 'CALLBACK_EXPIRED' }) },
      'error=OPENID_LOGIN_EXPIRED&error_description=Sign-in+took+too+long',
    ],
    [
      'an unavailable check',
      { establish: jest.fn().mockRejectedValue(new ProviderSessionUnavailableError()) },
      'error=AUTH_SESSION_CHECK_UNAVAILABLE&error_description=Session+check+unavailable',
    ],
  ])(
    'redirects an admin-panel login to the admin callback on %s',
    async (_label, overrides, query) => {
      const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
      const deps = createDeps({ authorizer: createAuthorizer(overrides) });
      const res = createResponse();

      const result = await establishOpenIDCallbackProviderSession(deps, {
        getClaims,
        res,
        clientDomain: 'http://client.test',
        adminCallbackUrl: 'http://admin.test/auth/openid/callback',
      });

      expect(result).toEqual({ ok: false });
      expect(res.redirect).toHaveBeenCalledWith(`http://admin.test/auth/openid/callback?${query}`);
    },
  );

  it('maps a getMode config-load failure to the unavailable redirect, not an uncaught throw', async () => {
    const getClaims = jest.fn();
    const authorizer = createAuthorizer({
      getMode: jest.fn().mockRejectedValue(new ProviderSessionUnavailableError()),
    });
    const deps = createDeps({ authorizer });
    const res = createResponse();

    const result = await establishOpenIDCallbackProviderSession(deps, {
      getClaims,
      res,
      clientDomain: 'http://client.test',
    });

    expect(result).toEqual({ ok: false });
    expect(getClaims).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(
      'http://client.test/login?redirect=false&error=AUTH_SESSION_CHECK_UNAVAILABLE',
    );
  });

  it('rethrows an unrelated establish failure instead of redirecting', async () => {
    const getClaims = jest.fn().mockReturnValue({ sub: 'sub-1', sid: 'sid-1' });
    const unrelated = new Error('boom');
    const authorizer = createAuthorizer({ establish: jest.fn().mockRejectedValue(unrelated) });
    const deps = createDeps({ authorizer });
    const res = createResponse();

    await expect(establishOpenIDCallbackProviderSession(deps, { getClaims, res })).rejects.toThrow(
      unrelated,
    );
    expect(res.redirect).not.toHaveBeenCalled();
  });
});

describe('markOpenIDLoginIssued', () => {
  it('stamps the session with the given timestamp', () => {
    const session: { openidLoginIssuedAt?: number } = {};

    markOpenIDLoginIssued(session, 1704067200000);

    expect(session.openidLoginIssuedAt).toBe(1704067200000);
  });

  it('defaults to the current time when no timestamp is given', () => {
    const session: { openidLoginIssuedAt?: number } = {};
    const before = Date.now();

    markOpenIDLoginIssued(session);

    const after = Date.now();
    expect(session.openidLoginIssuedAt).toBeGreaterThanOrEqual(before);
    expect(session.openidLoginIssuedAt).toBeLessThanOrEqual(after);
  });

  it('is a no-op when there is no session', () => {
    expect(() => markOpenIDLoginIssued(undefined)).not.toThrow();
    expect(() => markOpenIDLoginIssued(null)).not.toThrow();
  });
});

describe('persistOpenIDAdminProviderSessionBinding', () => {
  function makeAuthorizer(mode: 'off' | 'record' | 'enforce' = 'enforce') {
    return { getMode: jest.fn().mockResolvedValue(mode) } as unknown as ProviderSessionAuthorizer;
  }

  function makeLogger() {
    return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  }

  it('does nothing when there is no refresh token to bind', async () => {
    const storeOpenIDSession = jest.fn();
    await persistOpenIDAdminProviderSessionBinding(
      { authorizer: makeAuthorizer(), storeOpenIDSession, logger: makeLogger() },
      { provider: 'openid', userId: 'user-1', tenantId: 'tenant-1', providerSession: null },
    );
    expect(storeOpenIDSession).not.toHaveBeenCalled();
  });

  it('does nothing for a non-OpenID login even with a refresh token', async () => {
    const storeOpenIDSession = jest.fn();
    await persistOpenIDAdminProviderSessionBinding(
      { authorizer: makeAuthorizer(), storeOpenIDSession, logger: makeLogger() },
      {
        provider: 'google',
        refreshToken: 'refresh-token',
        userId: 'user-1',
        tenantId: 'tenant-1',
        providerSession: null,
      },
    );
    expect(storeOpenIDSession).not.toHaveBeenCalled();
  });

  it('does nothing in mode off', async () => {
    const storeOpenIDSession = jest.fn();
    await persistOpenIDAdminProviderSessionBinding(
      { authorizer: makeAuthorizer('off'), storeOpenIDSession, logger: makeLogger() },
      {
        provider: 'openid',
        refreshToken: 'refresh-token',
        userId: 'user-1',
        tenantId: 'tenant-1',
        providerSession: null,
      },
    );
    expect(storeOpenIDSession).not.toHaveBeenCalled();
  });

  it('stores the binding outside mode off for an OpenID login with a refresh token', async () => {
    const storeOpenIDSession = jest.fn().mockResolvedValue(undefined);
    const ref = { issuer: 'https://issuer.example.com', clientId: 'client-1', sid: 'sid-1' };

    await persistOpenIDAdminProviderSessionBinding(
      { authorizer: makeAuthorizer('record'), storeOpenIDSession, logger: makeLogger() },
      {
        provider: 'openid',
        refreshToken: 'refresh-token',
        userId: 'user-1',
        tenantId: 'tenant-1',
        providerSession: ref,
      },
    );

    expect(storeOpenIDSession).toHaveBeenCalledWith(
      'user-1',
      'refresh-token',
      'tenant-1',
      undefined,
      { providerSession: ref },
    );
  });

  it('warns and resolves when mode record and the store rejects', async () => {
    const storeOpenIDSession = jest.fn().mockRejectedValue(new Error('store unavailable'));
    const logger = makeLogger();
    const ref = { issuer: 'https://issuer.example.com', clientId: 'client-1', sid: 'sid-1' };

    await expect(
      persistOpenIDAdminProviderSessionBinding(
        { authorizer: makeAuthorizer('record'), storeOpenIDSession, logger },
        {
          provider: 'openid',
          refreshToken: 'refresh-token',
          userId: 'user-1',
          tenantId: 'tenant-1',
          providerSession: ref,
        },
      ),
    ).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalled();
  });

  it('propagates the error when mode enforce and the store rejects', async () => {
    const error = new Error('store unavailable');
    const storeOpenIDSession = jest.fn().mockRejectedValue(error);
    const logger = makeLogger();
    const ref = { issuer: 'https://issuer.example.com', clientId: 'client-1', sid: 'sid-1' };

    await expect(
      persistOpenIDAdminProviderSessionBinding(
        { authorizer: makeAuthorizer('enforce'), storeOpenIDSession, logger },
        {
          provider: 'openid',
          refreshToken: 'refresh-token',
          userId: 'user-1',
          tenantId: 'tenant-1',
          providerSession: ref,
        },
      ),
    ).rejects.toThrow(error);

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
