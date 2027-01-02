/** Installed packages need real module IDs when Jest reuses a resolver across suites. */
jest.mock(
  '@librechat/data-schemas',
  () => ({
    logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
    runAsSystem: (callback) => callback(),
    getTenantId: jest.fn(() => undefined),
    DEFAULT_SESSION_EXPIRY: 900000,
    DEFAULT_REFRESH_TOKEN_EXPIRY: 604800000,
  }),
  { virtual: false },
);
jest.mock(
  'librechat-data-provider',
  () => ({
    ...jest.requireActual('librechat-data-provider'),
    ErrorTypes: {},
    SystemRoles: { USER: 'USER', ADMIN: 'ADMIN' },
    errorsToString: jest.fn(),
    SESSION_HINT_COOKIE: 'session_hint',
  }),
  { virtual: false },
);
jest.mock(
  '@librechat/api',
  () => {
    const shouldUseSecureCookie = jest.fn(() => false);
    return {
      checkStoredAccountBan: jest.requireActual('@librechat/api').checkStoredAccountBan,
      isEnabled: jest.fn((val) => val === 'true' || val === true),
      /** Real bcrypt on the test thread; the worker pool has its own spec in packages/api. */
      hashSecret: jest.fn((plain) => require('bcryptjs').hash(plain, 4)),
      compareSecret: jest.fn((plain, hash) => require('bcryptjs').compare(plain, hash)),
      getOpenIDBearerAudiences: jest.requireActual('@librechat/api').getOpenIDBearerAudiences,
      getOpenIDAppAccessToken: jest.requireActual('@librechat/api').getOpenIDAppAccessToken,
      createLogoutUser: jest.requireActual('@librechat/api').createLogoutUser,
      createLocalRegistration: jest.requireActual('@librechat/api').createLocalRegistration,
      registerShutdownTask: jest.fn(),
      ...jest.requireActual('../../../packages/api/src/auth/mail'),
      ...jest.requireActual('../../../packages/api/src/auth/resend'),
      checkEmailConfig: jest.fn(),
      isEmailDomainAllowed: jest.fn(),
      getSafeErrorMetadata: jest.fn((error) => ({ type: error?.name ?? 'UnknownError' })),
      math: jest.fn((val, fallback) => (val ? Number(val) : fallback)),
      storeOpenIdSession: jest.fn(),
      shouldUseSecureCookie,
      setRefreshTokenCookie: jest.fn((res, refreshToken, expires) => {
        res.cookie('refreshToken', refreshToken, {
          expires,
          httpOnly: true,
          secure: shouldUseSecureCookie(),
          sameSite: 'strict',
        });
      }),
      setLocalSessionCookies: jest.fn(),
      setOpenIDMarkerCookies: jest.fn((res, { userId, expires }) => {
        res.cookie('token_provider', 'openid', {
          expires,
          httpOnly: true,
          secure: shouldUseSecureCookie(),
          sameSite: 'strict',
        });
        if (userId) {
          res.cookie('openid_user_id', `signed:${userId}`, {
            expires,
            httpOnly: true,
            secure: shouldUseSecureCookie(),
            sameSite: 'strict',
          });
        }
      }),
      normalizeExpiresIn: (value) => {
        const normalized = typeof value === 'string' && value.trim() ? Number(value) : value;
        return typeof normalized === 'number' && Number.isFinite(normalized)
          ? normalized
          : undefined;
      },
      resolveAppConfigForUser: jest.fn(async (_getAppConfig, _user) => ({})),
      /** Mirrors the real resolver's options so `getAppConfig` mocks still decide the result. */
      resolvePreAuthAppConfig: jest.fn((getAppConfig) =>
        getAppConfig({ skipRuntimeAugmentation: true, failClosed: true }),
      ),
      ...jest.requireActual('../../../packages/api/src/auth/resetRequest'),
      resetPasswordWithToken: jest.fn(),
      /** The notice policy is covered by passwordReset.spec.ts; this double keeps the wiring. */
      sendPasswordResetNotice: jest.fn(async (user, deps) => {
        if (deps.isEmailConfigured()) {
          await deps.sendEmail({ email: user.email, template: 'passwordReset.handlebars' });
        }
      }),
      createOpenIDSessionIdentity: jest.fn(
        ({ user, userId, openidSubject, tenantId, openidIssuer }) => {
          const normalize = (value) => {
            if (value == null) {
              return undefined;
            }
            const normalized = typeof value === 'string' ? value.trim() : value.toString().trim();
            return normalized || undefined;
          };
          const normalizeIssuer = (value) =>
            normalize(value)
              ?.replace(/\/\.well-known\/openid-configuration$/, '')
              .replace(/\/+$/, '');
          return {
            appUserId: normalize(userId) ?? normalize(user?._id) ?? normalize(user?.id),
            openidSubject: normalize(openidSubject) ?? normalize(user?.openidId),
            tenantId: normalize(tenantId) ?? normalize(user?.tenantId),
            openidIssuer: normalizeIssuer(openidIssuer) ?? normalizeIssuer(user?.openidIssuer),
          };
        },
      ),
      setCloudFrontCookies: jest.fn(() => true),
      clearCloudFrontCookies: jest.fn(),
      getCloudFrontConfig: jest.fn(() => ({
        domain: 'https://cdn.example.com',
        imageSigning: 'cookies',
        cookieDomain: '.example.com',
        privateKey: 'test-private-key',
        keyPairId: 'K123ABC',
      })),
      parseCloudFrontCookieScope: jest.fn(() => null),
      CLOUDFRONT_SCOPE_COOKIE: 'LibreChat-CloudFront-Scope',
      extractSubFromAccessToken: jest.fn((token) => {
        if (!token) {
          return { sub: null, error: 'No access token provided' };
        }
        if (token === 'the-access-token' || token === 'test-access-token') {
          return { sub: 'cognito-sub-12345' };
        }
        if (token === 'token-without-sub') {
          return { sub: null, error: 'No sub claim in access token' };
        }
        return { sub: null, error: 'Failed to decode access token' };
      }),
    };
  },
  { virtual: false },
);
jest.mock('~/models', () => ({
  findUser: jest.fn(),
  findToken: jest.fn(),
  createUser: jest.fn(),
  updateUser: jest.fn(),
  countUsersForBootstrap: jest.fn(),
  withUserBootstrapLock: jest.fn((operation) => operation(jest.fn().mockResolvedValue(undefined))),
  getUserById: jest.fn(),
  findSession: jest.fn(),
  createToken: jest.fn(),
  deleteTokens: jest.fn(),
  deleteSession: jest.fn(),
  createSession: jest.fn(),
  upsertSession: jest.fn(),
  generateToken: jest.fn(),
  deleteUserById: jest.fn(),
  generateRefreshToken: jest.fn(),
}));
jest.mock('~/strategies/validators', () => ({
  registerSchema: {
    safeParse: jest.fn((user) => ({
      success: true,
      data: {
        name: user.name,
        username: user.username,
        email: user.email,
        password: user.password,
        confirm_password: user.confirm_password,
      },
    })),
  },
}));
const mockReadBan = jest.fn();
jest.mock('~/cache', () => ({
  getLogStores: () => ({ get: mockReadBan, opts: { ttl: 60_000 } }),
}));

jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/utils', () => ({ sendEmail: jest.fn() }));

let checkEmailConfig;
let isEmailDomainAllowed;
let resolveAppConfigForUser;
let resolvePreAuthAppConfig;
let setRefreshTokenCookie;
let setOpenIDMarkerCookies;
let setLocalSessionCookies;
let setCloudFrontCookies;
let getCloudFrontConfig;
let parseCloudFrontCookieScope;
let storeOpenIdSession;
let jwt;
let logger;
let registerSchema;
let getTenantId;
let findUser;
let findToken;
let createUser;
let updateUser;
let deleteUserById;
let countUsersForBootstrap;
let withUserBootstrapLock;
let getUserById;
let generateToken;
let generateRefreshToken;
let createSession;
let upsertSession;
let deleteSession;
let createToken;
let deleteTokens;
let getAppConfig;
let sendEmail;
let bcrypt;
let setOpenIDAuthTokens;
let storeOpenIDSession;
let requestPasswordReset;
let registerUser;
let resetPassword;
let resendVerificationEmail;
let setAuthTokens;
let setCloudFrontAuthCookies;
let verifyEmail;
let extractSubFromAccessToken;
let clearOpenIDAuthTokens;
let setOpenIDSubCookie;
let crypto;
let resetPasswordWithToken;

jest.isolateModules(() => {
  ({
    checkEmailConfig,
    isEmailDomainAllowed,
    resolveAppConfigForUser,
    resolvePreAuthAppConfig,
    resetPasswordWithToken,
    setRefreshTokenCookie,
    setOpenIDMarkerCookies,
    setLocalSessionCookies,
    setCloudFrontCookies,
    getCloudFrontConfig,
    parseCloudFrontCookieScope,
    storeOpenIdSession,
    extractSubFromAccessToken,
  } = require('@librechat/api'));
  jwt = require('jsonwebtoken');
  crypto = require('crypto');
  ({ registerSchema } = require('~/strategies/validators'));
  ({ logger, getTenantId } = require('@librechat/data-schemas'));
  ({
    findUser,
    findToken,
    createUser,
    updateUser,
    deleteUserById,
    countUsersForBootstrap,
    withUserBootstrapLock,
    getUserById,
    generateToken,
    generateRefreshToken,
    createSession,
    upsertSession,
    deleteSession,
    createToken,
    deleteTokens,
  } = require('~/models'));
  ({ getAppConfig } = require('~/server/services/Config'));
  ({ sendEmail } = require('~/server/utils'));
  bcrypt = require('bcryptjs');
  ({
    setOpenIDAuthTokens,
    setOpenIDSubCookie,
    clearOpenIDAuthTokens,
    storeOpenIDSession,
    requestPasswordReset,
    registerUser,
    resetPassword,
    resendVerificationEmail,
    setAuthTokens,
    setCloudFrontAuthCookies,
    verifyEmail,
  } = require('./AuthService'));
});

/** Helper to build a mock Express response */
function mockResponse() {
  const cookies = {};
  const res = {
    cookie: jest.fn((name, value, options) => {
      cookies[name] = { value, options };
    }),
    clearCookie: jest.fn(),
    _cookies: cookies,
  };
  return res;
}

/** Helper to build a mock Express request with session */
function mockRequest(sessionData = {}, cookies = {}) {
  return {
    session: { openidTokens: null, ...sessionData },
    cookies,
  };
}

describe('setOpenIDAuthTokens', () => {
  const env = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...env,
      JWT_REFRESH_SECRET: 'test-refresh-secret',
      OPENID_REUSE_TOKENS: 'true',
    };
  });

  afterAll(() => {
    process.env = env;
  });

  describe('token selection (id_token vs access_token)', () => {
    it('should return id_token when both id_token and access_token are present', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');
      expect(result).toBe('the-id-token');
    });

    it('should return access_token when id_token is not available', () => {
      const tokenset = {
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');
      expect(result).toBe('the-access-token');
    });

    it('should return access_token when id_token is undefined', () => {
      const tokenset = {
        id_token: undefined,
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');
      expect(result).toBe('the-access-token');
    });

    it('should return access_token when id_token is null', () => {
      const tokenset = {
        id_token: null,
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');
      expect(result).toBe('the-access-token');
    });

    it('should return id_token even when id_token and access_token differ', () => {
      const tokenset = {
        id_token: 'id-token-jwt-signed-by-idp',
        access_token: 'opaque-graph-api-token',
        refresh_token: 'refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');
      expect(result).toBe('id-token-jwt-signed-by-idp');
      expect(result).not.toBe('opaque-graph-api-token');
    });

    describe('with configured bearer audiences', () => {
      const originalClientId = process.env.OPENID_CLIENT_ID;
      const originalAudience = process.env.OPENID_AUDIENCE;
      const signAccessToken = (aud) =>
        jwt.sign({ aud, exp: Math.floor(Date.now() / 1000) + 600 }, 'idp-secret');

      beforeEach(() => {
        process.env.OPENID_CLIENT_ID = 'app-client-id';
        process.env.OPENID_AUDIENCE = 'api://app-resource';
      });

      afterEach(() => {
        for (const [key, value] of [
          ['OPENID_CLIENT_ID', originalClientId],
          ['OPENID_AUDIENCE', originalAudience],
        ]) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      });

      it('does not return a JWT access token minted for another resource', () => {
        const tokenset = {
          access_token: signAccessToken('00000003-0000-0000-c000-000000000000'),
          refresh_token: 'the-refresh-token',
        };

        const result = setOpenIDAuthTokens(tokenset, mockRequest(), mockResponse(), 'user-123');
        expect(result).toBeUndefined();
      });

      it('returns a JWT access token minted for a configured audience', () => {
        const accessToken = signAccessToken('api://app-resource');
        const tokenset = { access_token: accessToken, refresh_token: 'the-refresh-token' };

        const result = setOpenIDAuthTokens(tokenset, mockRequest(), mockResponse(), 'user-123');
        expect(result).toBe(accessToken);
      });

      it('keeps returning an opaque access token', () => {
        const tokenset = { access_token: 'opaque-access-token', refresh_token: 'refresh' };

        const result = setOpenIDAuthTokens(tokenset, mockRequest(), mockResponse(), 'user-123');
        expect(result).toBe('opaque-access-token');
      });
    });
  });

  describe('session token storage', () => {
    it('should store the original access_token in session (not id_token)', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(req.session.openidTokens.accessToken).toBe('the-access-token');
      expect(req.session.openidTokens.idToken).toBe('the-id-token');
      expect(req.session.openidTokens.refreshToken).toBe('the-refresh-token');
      expect(req.session.openidTokens.browserRefreshToken).toBe('the-refresh-token');
      expect(req.session.openidTokens.lastRefreshedAt).toEqual(expect.any(Number));
    });

    it('should bind session tokens to the OpenID user identity', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(tokenset, req, res, {
        userId: 'user-123',
        openidSubject: 'oidc-sub-123',
        tenantId: 'tenantA',
        openidIssuer: 'https://issuer.example.com/.well-known/openid-configuration',
      });

      expect(req.session.openidTokens).toEqual(
        expect.objectContaining({
          appUserId: 'user-123',
          openidSubject: 'oidc-sub-123',
          tenantId: 'tenantA',
          openidIssuer: 'https://issuer.example.com',
        }),
      );
    });

    /**
     * Codex Finding 5: persist the access-token's expiry (unix seconds) so the
     * first OBO call after login or SPA refresh can reuse a still-valid OPAQUE
     * access token without burning a redundant inline refresh. The expiry comes
     * from the IdP's `tokenset.expires_in`; downstream consumers (notably
     * `OpenIDSessionRefresh.getAccessTokenExp`) read it as a fallback when the
     * access token isn't a JWT and can't be decoded.
     */
    it('should persist accessTokenExpiresAt when tokenset.expires_in is provided', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
        expires_in: 3600,
      };
      const req = mockRequest();
      const res = mockResponse();
      const beforeSec = Math.floor(Date.now() / 1000);

      setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      const persisted = req.session.openidTokens.accessTokenExpiresAt;
      expect(typeof persisted).toBe('number');
      expect(persisted).toBeGreaterThanOrEqual(beforeSec + 3590);
      expect(persisted).toBeLessThanOrEqual(beforeSec + 3610);
    });

    it('should persist accessTokenExpiresAt when tokenset.expires_in is a numeric string', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
        expires_in: '3600',
      };
      const req = mockRequest();
      const res = mockResponse();
      const beforeSec = Math.floor(Date.now() / 1000);

      setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(req.session.openidTokens.accessTokenExpiresAt).toBeGreaterThanOrEqual(
        beforeSec + 3590,
      );
    });

    it('should NOT persist accessTokenExpiresAt when tokenset.expires_in is missing', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
        // expires_in deliberately omitted
      };
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(req.session.openidTokens).not.toHaveProperty('accessTokenExpiresAt');
    });

    it('should return the existing unexpired session id_token when refresh omits one', () => {
      const existingIdToken = jwt.sign(
        { sub: 'user-123', exp: Math.floor(Date.now() / 1000) + 3600 },
        'idp-signing-secret',
      );
      const tokenset = {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      };
      const req = mockRequest({
        openidTokens: {
          accessToken: 'old-access-token',
          idToken: existingIdToken,
          refreshToken: 'old-refresh-token',
        },
      });
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(result).toBe(existingIdToken);
      expect(req.session.openidTokens.accessToken).toBe('new-access-token');
      expect(req.session.openidTokens.idToken).toBe(existingIdToken);
      expect(req.session.openidTokens.refreshToken).toBe('new-refresh-token');
      expect(req.session.openidTokens.lastRefreshedAt).toEqual(expect.any(Number));
    });

    it('should fall back to access_token when the existing session id_token is expired', () => {
      const expiredIdToken = jwt.sign(
        { sub: 'user-123', exp: Math.floor(Date.now() / 1000) - 60 },
        'idp-signing-secret',
      );
      const tokenset = {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      };
      const req = mockRequest({
        openidTokens: {
          accessToken: 'old-access-token',
          idToken: expiredIdToken,
          refreshToken: 'old-refresh-token',
        },
      });
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(result).toBe('new-access-token');
      expect(req.session.openidTokens.idToken).toBe(expiredIdToken);
      expect(req.session.openidTokens.accessToken).toBe('new-access-token');
    });

    it('falls back to access_token when the refresh carried an expired id_token forward', () => {
      const expiredIdToken = jwt.sign(
        { sub: 'user-123', exp: Math.floor(Date.now() / 1000) - 60 },
        'idp-signing-secret',
      );
      const tokenset = {
        id_token: expiredIdToken,
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      };
      const req = mockRequest({
        openidTokens: {
          accessToken: 'old-access-token',
          idToken: expiredIdToken,
          refreshToken: 'old-refresh-token',
        },
      });
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(result).toBe('new-access-token');
      expect(req.session.openidTokens.idToken).toBe(expiredIdToken);
    });

    it('still prefers an id_token whose expiry cannot be read', () => {
      const tokenset = {
        id_token: 'opaque-but-not-a-jwt',
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      expect(setOpenIDAuthTokens(tokenset, req, res, 'user-123')).toBe('opaque-but-not-a-jwt');
    });

    it('should fall back to access_token when the existing session id_token is near expiry', () => {
      const nearExpiryIdToken = jwt.sign(
        { sub: 'user-123', exp: Math.floor(Date.now() / 1000) + 10 },
        'idp-signing-secret',
      );
      const tokenset = {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      };
      const req = mockRequest({
        openidTokens: {
          accessToken: 'old-access-token',
          idToken: nearExpiryIdToken,
          refreshToken: 'old-refresh-token',
        },
      });
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(result).toBe('new-access-token');
      expect(req.session.openidTokens.idToken).toBe(nearExpiryIdToken);
      expect(req.session.openidTokens.accessToken).toBe('new-access-token');
    });
  });

  it('stores an OpenID refresh token for durable revocation checks', async () => {
    storeOpenIdSession.mockResolvedValue(true);

    await storeOpenIDSession('user-123', 'the-refresh-token', 'tenant-a');

    expect(storeOpenIdSession).toHaveBeenCalledWith(
      {
        userId: 'user-123',
        refreshToken: 'the-refresh-token',
        tenantId: 'tenant-a',
        previousRefreshToken: undefined,
      },
      { upsertSession, deleteSession },
    );
  });

  it('revokes the previous durable session when the IdP rotates the refresh token', async () => {
    storeOpenIdSession.mockResolvedValue(true);

    await storeOpenIDSession('user-123', 'new-refresh-token', 'tenant-a', 'old-refresh-token');

    expect(storeOpenIdSession).toHaveBeenCalledWith(
      {
        userId: 'user-123',
        refreshToken: 'new-refresh-token',
        tenantId: 'tenant-a',
        previousRefreshToken: 'old-refresh-token',
      },
      { upsertSession, deleteSession },
    );
  });

  describe('OpenID cookie delegation', () => {
    it('delegates session-path refresh and marker cookies to shared cookie helpers', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(setRefreshTokenCookie).toHaveBeenCalledWith(
        res,
        'the-refresh-token',
        expect.any(Date),
      );
      expect(setOpenIDMarkerCookies).toHaveBeenCalledWith(res, {
        userId: 'user-123',
        expires: expect.any(Date),
        refreshExpiryMs: 604800000,
        refreshToken: 'the-refresh-token',
      });
      expect(res.cookie).not.toHaveBeenCalledWith(
        'openid_access_token',
        expect.any(String),
        expect.any(Object),
      );
      expect(res.cookie).not.toHaveBeenCalledWith(
        'openid_id_token',
        expect.any(String),
        expect.any(Object),
      );
    });

    it('uses cookie fallback for OpenID access tokens when no session is available', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = { session: null };
      const res = mockResponse();

      setOpenIDAuthTokens(tokenset, req, res, 'user-123');

      expect(setRefreshTokenCookie).toHaveBeenCalledWith(
        res,
        'the-refresh-token',
        expect.any(Date),
      );
      expect(setOpenIDMarkerCookies).toHaveBeenCalledWith(res, {
        userId: 'user-123',
        expires: expect.any(Date),
        refreshExpiryMs: 604800000,
        refreshToken: 'the-refresh-token',
      });
      expect(res.cookie).toHaveBeenCalledWith(
        'openid_access_token',
        'the-access-token',
        expect.objectContaining({
          expires: expect.any(Date),
          httpOnly: true,
          sameSite: 'strict',
        }),
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'openid_id_token',
        'the-id-token',
        expect.objectContaining({
          expires: expect.any(Date),
          httpOnly: true,
          sameSite: 'strict',
        }),
      );
    });
  });

  describe('OPENID_EXPOSE_SUB_COOKIE', () => {
    const validTokenset = {
      id_token: 'the-id-token',
      access_token: 'the-access-token',
      refresh_token: 'the-refresh-token',
    };

    it('sets JWT-signed openid_sub cookie with sameSite lax when OPENID_EXPOSE_SUB_COOKIE is true', () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(validTokenset, req, res, 'user-123');

      expect(extractSubFromAccessToken).toHaveBeenCalledWith('the-access-token');
      expect(res.cookie).toHaveBeenCalledWith(
        'openid_sub',
        expect.any(String),
        expect.objectContaining({
          expires: expect.any(Date),
          httpOnly: true,
          sameSite: 'lax',
        }),
      );

      const subCookieCall = res.cookie.mock.calls.find((call) => call[0] === 'openid_sub');
      const decoded = jwt.verify(subCookieCall[1], process.env.JWT_REFRESH_SECRET);
      expect(decoded.sub).toBe('cognito-sub-12345');
      expect(decoded.typ).toBe('openid_sub');
      const expectedHash = crypto
        .createHash('sha256')
        .update('the-refresh-token')
        .digest('base64url');
      expect(decoded.refreshTokenHash).toBe(expectedHash);
    });

    it('clears openid_sub cookie when OPENID_EXPOSE_SUB_COOKIE is not enabled', () => {
      delete process.env.OPENID_EXPOSE_SUB_COOKIE;
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(validTokenset, req, res, 'user-123');

      expect(res.clearCookie).toHaveBeenCalledWith('openid_sub');
      expect(res._cookies['openid_sub']).toBeUndefined();
    });

    it('prioritizes OPENID_SUB_SECRET over JWT_REFRESH_SECRET for signing openid_sub', () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      process.env.JWT_REFRESH_SECRET = 'internal-refresh-secret';
      process.env.OPENID_SUB_SECRET = 'dedicated-sub-secret';
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(validTokenset, req, res, 'user-123');

      const subCookieCall = res.cookie.mock.calls.find((call) => call[0] === 'openid_sub');
      expect(subCookieCall).toBeDefined();
      const decoded = jwt.verify(subCookieCall[1], 'dedicated-sub-secret');
      expect(decoded.sub).toBe('cognito-sub-12345');
      expect(decoded.typ).toBe('openid_sub');
      expect(() => jwt.verify(subCookieCall[1], 'internal-refresh-secret')).toThrow();
    });

    it('logs an error and does not set openid_sub cookie when both secrets are missing', () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      delete process.env.JWT_REFRESH_SECRET;
      delete process.env.OPENID_SUB_SECRET;
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(validTokenset, req, res, 'user-123');

      expect(res._cookies['openid_sub']).toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          'Neither OPENID_SUB_SECRET nor JWT_REFRESH_SECRET configured for openid_sub cookie',
        ),
      );
    });

    it('does not set openid_sub cookie when token has no sub claim', () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      const tokensetWithoutSub = {
        id_token: 'the-id-token',
        access_token: 'token-without-sub',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(tokensetWithoutSub, req, res, 'user-123');

      expect(res._cookies['openid_sub']).toBeUndefined();
    });

    it('leaves all other cookies with sameSite strict', () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      const req = { session: null };
      const res = mockResponse();

      setOpenIDAuthTokens(validTokenset, req, res, 'user-123');

      const calls = res.cookie.mock.calls;
      const refreshTokenCall = calls.find((call) => call[0] === 'refreshToken');
      const openidAccessTokenCall = calls.find((call) => call[0] === 'openid_access_token');
      const tokenProviderCall = calls.find((call) => call[0] === 'token_provider');
      const openidSubCall = calls.find((call) => call[0] === 'openid_sub');

      expect(refreshTokenCall[2].sameSite).toBe('strict');
      expect(openidAccessTokenCall[2].sameSite).toBe('strict');
      expect(tokenProviderCall[2].sameSite).toBe('strict');
      expect(openidSubCall[2].sameSite).toBe('lax');
    });

    it('uses sessionIdentity openidSubject for openid_sub cookie when access token is opaque', () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      const opaqueTokenset = {
        id_token: 'the-id-token',
        access_token: 'opaque-access-token',
        refresh_token: 'the-refresh-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(opaqueTokenset, req, res, {
        userId: 'user-123',
        openidSubject: 'canonical-sub-from-claims',
      });

      const subCookieCall = res.cookie.mock.calls.find((call) => call[0] === 'openid_sub');
      expect(subCookieCall).toBeDefined();
      const decoded = jwt.verify(subCookieCall[1], process.env.JWT_REFRESH_SECRET);
      expect(decoded.sub).toBe('canonical-sub-from-claims');
      expect(decoded.typ).toBe('openid_sub');
    });

    it('clears openid_sub cookie in clearOpenIDAuthTokens', () => {
      const req = mockRequest({ openidTokens: { some: 'token' } });
      const res = mockResponse();

      clearOpenIDAuthTokens(req, res, 'user-123', 'tenant-a');

      expect(res.clearCookie).toHaveBeenCalledWith('openid_sub');
      expect(res.clearCookie).toHaveBeenCalledWith('refreshToken');
      expect(res.clearCookie).toHaveBeenCalledWith('openid_access_token');
    });

    describe('setOpenIDSubCookie', () => {
      it('clears cookie if sub is null or undefined', () => {
        process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
        const res = mockResponse();
        setOpenIDSubCookie(res, null);
        expect(res.clearCookie).toHaveBeenCalledWith('openid_sub');
        setOpenIDSubCookie(res, undefined);
        expect(res.clearCookie).toHaveBeenCalledWith('openid_sub');
      });

      it('clears cookie if OPENID_EXPOSE_SUB_COOKIE is disabled', () => {
        delete process.env.OPENID_EXPOSE_SUB_COOKIE;
        const res = mockResponse();
        setOpenIDSubCookie(res, 'some-sub');
        expect(res.clearCookie).toHaveBeenCalledWith('openid_sub');
      });

      it('sets cookie with custom expiration date, typ claim, and refreshTokenHash', () => {
        process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
        const res = mockResponse();
        const expires = new Date(Date.now() + 3600000);
        const refreshToken = 'test-refresh-token';
        setOpenIDSubCookie(res, 'sub-custom-exp', expires, { refreshToken });
        const subCookieCall = res.cookie.mock.calls.find((call) => call[0] === 'openid_sub');
        expect(subCookieCall).toBeDefined();
        expect(subCookieCall[2].expires).toEqual(expires);
        const decoded = jwt.verify(subCookieCall[1], process.env.JWT_REFRESH_SECRET);
        expect(decoded.sub).toBe('sub-custom-exp');
        expect(decoded.typ).toBe('openid_sub');
        const expectedHash = crypto.createHash('sha256').update(refreshToken).digest('base64url');
        expect(decoded.refreshTokenHash).toBe(expectedHash);
      });
    });
  });

  describe('edge cases', () => {
    it('should return undefined when tokenset is null', () => {
      const req = mockRequest();
      const res = mockResponse();
      const result = setOpenIDAuthTokens(null, req, res, 'user-123');
      expect(result).toBeUndefined();
    });

    it('should return undefined when access_token is missing', () => {
      const tokenset = { refresh_token: 'refresh' };
      const req = mockRequest();
      const res = mockResponse();
      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');
      expect(result).toBeUndefined();
    });

    it('should return undefined when no refresh token is available', () => {
      const tokenset = { access_token: 'access', id_token: 'id' };
      const req = mockRequest();
      const res = mockResponse();
      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123');
      expect(result).toBeUndefined();
    });

    it('should use existingRefreshToken when tokenset has no refresh_token', () => {
      const tokenset = {
        id_token: 'the-id-token',
        access_token: 'the-access-token',
      };
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(tokenset, req, res, 'user-123', 'existing-refresh');
      expect(result).toBe('the-id-token');
      expect(req.session.openidTokens.refreshToken).toBe('existing-refresh');
    });
  });
});

const loggedText = () =>
  JSON.stringify(['info', 'warn', 'error', 'debug'].map((level) => logger[level].mock.calls));

describe('registerUser', () => {
  const registrationPayload = {
    name: 'Test User',
    username: 'testuser',
    email: 'test@example.com',
    password: 'Password123!',
    confirm_password: 'Password123!',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ALLOW_UNVERIFIED_EMAIL_LOGIN = 'false';
    checkEmailConfig.mockReturnValue(false);
    isEmailDomainAllowed.mockReturnValue(true);
    getAppConfig.mockResolvedValue({
      balance: { enabled: false },
      registration: { allowedDomains: [] },
    });
    findUser.mockResolvedValue(null);
    countUsersForBootstrap.mockResolvedValue(1);
    createUser.mockResolvedValue({ _id: 'new-user-id' });
    updateUser.mockResolvedValue({ _id: 'new-user-id' });
  });

  it('ignores provider values from the public registration payload', async () => {
    const result = await registerUser({ ...registrationPayload, provider: 'google' });

    expect(result.status).toBe(200);
    expect(createUser.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        email: registrationPayload.email,
        provider: 'local',
      }),
    );
  });

  it('allows trusted callers to set provider through additional data', async () => {
    const result = await registerUser(registrationPayload, {
      emailVerified: true,
      provider: 'google',
    });

    expect(result.status).toBe(200);
    expect(createUser.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        email: registrationPayload.email,
        emailVerified: true,
        provider: 'google',
      }),
    );
  });

  it('normalizes mixed-case emails when issuing the verification token and link', async () => {
    checkEmailConfig.mockReturnValue(true);

    const result = await registerUser({
      ...registrationPayload,
      email: 'Mixed.Case@Example.com',
    });

    expect(result.status).toBe(200);
    expect(createToken).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'mixed.case@example.com',
        type: 'email_verification',
      }),
    );
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'mixed.case@example.com',
        payload: expect.objectContaining({
          verificationLink: expect.stringContaining(encodeURIComponent('mixed.case@example.com')),
        }),
      }),
    );
  });

  it('contains a failed cleanup of the temporary user and logs safe metadata only', async () => {
    updateUser.mockRejectedValueOnce(new Error('db failure leak@example.com'));
    deleteUserById.mockRejectedValueOnce(new Error('db failure leak@example.com'));

    const result = await registerUser(registrationPayload);

    expect(result).toEqual({ status: 500, message: 'Something went wrong' });
    expect(deleteUserById).toHaveBeenCalledWith('new-user-id');
    expect(loggedText()).not.toContain('leak@example.com');
  });

  it('keeps the account when its email fails and logs safe metadata only', async () => {
    checkEmailConfig.mockReturnValue(true);
    sendEmail.mockRejectedValueOnce(new Error('smtp rejected leak@example.com'));

    const { mail, ...result } = await registerUser({
      ...registrationPayload,
      email: 'leak@example.com',
    });

    expect(result).toMatchObject({ status: 200, userCreated: true });
    expect(await mail).toBe(false);
    expect(deleteUserById).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('[User ID: new-user-id] The verification email was not sent'),
      expect.anything(),
    );
    expect(loggedText()).not.toContain('leak@example.com');
  });

  it('logs a duplicate registration by id without the body or existing user', async () => {
    findUser.mockResolvedValue({ _id: 'existing-id', email: 'dup@example.com' });

    const result = await registerUser({ ...registrationPayload, email: 'dup@example.com' });

    expect(result.status).toBe(200);
    expect(createUser).not.toHaveBeenCalled();
    expect(logger.info.mock.calls).toEqual([
      ['[registerUser] Email in use [User ID: existing-id]'],
    ]);
    const logged = loggedText();
    for (const secret of [
      'dup@example.com',
      'testuser',
      'Test User',
      registrationPayload.password,
    ]) {
      expect(logged).not.toContain(secret);
    }
  });

  it('does not log the registration body on validation failure', async () => {
    registerSchema.safeParse.mockReturnValueOnce({
      success: false,
      error: { errors: [{ path: ['password'], message: 'Password too short' }] },
    });

    const result = await registerUser({
      ...registrationPayload,
      email: 'pii-leak@example.com',
    });

    expect(result.status).toBe(404);
    expect(logger.info).toHaveBeenCalled();
    const logged = loggedText();
    for (const secret of [
      'pii-leak@example.com',
      'testuser',
      'Test User',
      registrationPayload.password,
    ]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('verifyEmail public response handling', () => {
  const email = 'user@example.com';
  const encodedEmail = encodeURIComponent(email);
  const invalidEmailVerificationMessage = 'Invalid or expired email verification token';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not reveal that an account is already verified without a valid token', async () => {
    findUser.mockResolvedValue({ _id: 'user-id', email, emailVerified: true });
    findToken.mockResolvedValue(null);

    const result = await verifyEmail({ body: { email: encodedEmail, token: 'not-the-token' } });

    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe(invalidEmailVerificationMessage);
    expect(updateUser).not.toHaveBeenCalled();
    expect(deleteTokens).not.toHaveBeenCalled();
  });

  it('returns the same generic error for missing users and invalid tokens', async () => {
    findUser.mockResolvedValueOnce(null);

    const missingUserResult = await verifyEmail({
      body: { email: encodedEmail, token: 'not-the-token' },
    });

    findUser.mockResolvedValueOnce({ _id: 'user-id', email, emailVerified: false });
    findToken.mockResolvedValueOnce({
      userId: 'user-id',
      email,
      token: bcrypt.hashSync('real-token', 10),
    });

    const invalidTokenResult = await verifyEmail({
      body: { email: encodedEmail, token: 'not-the-token' },
    });

    expect(missingUserResult).toBeInstanceOf(Error);
    expect(invalidTokenResult).toBeInstanceOf(Error);
    expect(missingUserResult.message).toBe(invalidEmailVerificationMessage);
    expect(invalidTokenResult.message).toBe(invalidEmailVerificationMessage);
  });

  it('verifies an unverified account when the token is valid', async () => {
    const hashedToken = bcrypt.hashSync('real-token', 10);
    findUser.mockResolvedValue({ _id: 'user-id', email, emailVerified: false });
    findToken.mockResolvedValue({ userId: 'user-id', email, token: hashedToken });
    updateUser.mockResolvedValue({ _id: 'user-id', emailVerified: true });

    const result = await verifyEmail({ body: { email: encodedEmail, token: 'real-token' } });

    expect(result).toEqual({
      message: 'Email verification was successful',
      status: 'success',
    });
    expect(updateUser).toHaveBeenCalledWith('user-id', { emailVerified: true });
    expect(deleteTokens).toHaveBeenCalledWith({
      token: hashedToken,
      userId: 'user-id',
      email,
      identifier: null,
      type: null,
    });
  });

  it('returns the generic error when a valid verification update fails', async () => {
    const hashedToken = bcrypt.hashSync('real-token', 10);
    findUser.mockResolvedValue({ _id: 'user-id', email, emailVerified: false });
    findToken.mockResolvedValue({ userId: 'user-id', email, token: hashedToken });
    updateUser.mockResolvedValue(null);

    const result = await verifyEmail({ body: { email: encodedEmail, token: 'real-token' } });

    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe(invalidEmailVerificationMessage);
    expect(deleteTokens).not.toHaveBeenCalled();
  });

  it('allows idempotent success only when an already verified account presents a valid token', async () => {
    const hashedToken = bcrypt.hashSync('real-token', 10);
    findUser.mockResolvedValue({ _id: 'user-id', email, emailVerified: true });
    findToken.mockResolvedValue({ userId: 'user-id', email, token: hashedToken });

    const result = await verifyEmail({ body: { email: encodedEmail, token: 'real-token' } });

    expect(result).toEqual({
      message: 'Email verification was successful',
      status: 'success',
    });
    expect(updateUser).not.toHaveBeenCalled();
    expect(deleteTokens).toHaveBeenCalledWith({
      token: hashedToken,
      userId: 'user-id',
      email,
      identifier: null,
      type: null,
    });
  });
});

describe('requestPasswordReset', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    checkEmailConfig.mockReturnValue(true);
    sendEmail.mockReset().mockResolvedValue(undefined);
    isEmailDomainAllowed.mockReturnValue(true);
    getAppConfig.mockResolvedValue({
      registration: { allowedDomains: ['example.com'] },
    });
    resolveAppConfigForUser.mockResolvedValue({
      registration: { allowedDomains: ['example.com'] },
    });
  });

  it('returns the generic response without issuing a reset for a banned account', async () => {
    const enabled = process.env.BAN_VIOLATIONS;
    process.env.BAN_VIOLATIONS = 'true';
    try {
      findUser.mockResolvedValue({ _id: 'banned-user', email: 'user@example.com' });
      mockReadBan.mockResolvedValueOnce({ expiresAt: Date.now() + 60_000 });
      const result = await requestPasswordReset({ body: { email: 'user@example.com' } });
      expect(result.message).toContain('If an account with that email exists');
      expect(mockReadBan).toHaveBeenCalledWith('banned-user');
      expect(createToken).not.toHaveBeenCalled();
      expect(deleteTokens).not.toHaveBeenCalled();
      expect(sendEmail).not.toHaveBeenCalled();
    } finally {
      if (enabled === undefined) delete process.env.BAN_VIOLATIONS;
      else process.env.BAN_VIOLATIONS = enabled;
    }
  });

  it('issues no link when the ban lookup fails, with the general answer', async () => {
    const enabled = process.env.BAN_VIOLATIONS;
    process.env.BAN_VIOLATIONS = 'true';
    try {
      findUser.mockResolvedValueOnce({ _id: 'known-user', email: 'user@example.com' });
      const cause = new Error('database unavailable');
      mockReadBan.mockRejectedValueOnce(cause);
      const known = await requestPasswordReset({ body: { email: 'user@example.com' } });
      findUser.mockResolvedValueOnce(null);
      expect(known).toEqual(await requestPasswordReset({ body: { email: 'nobody@example.com' } }));
      expect(createToken).not.toHaveBeenCalled();
      expect(sendEmail).not.toHaveBeenCalled();
    } finally {
      if (enabled === undefined) delete process.env.BAN_VIOLATIONS;
      else process.env.BAN_VIOLATIONS = enabled;
    }
  });

  it.each([false, true])(
    'never returns recovery credentials (email enabled: %s)',
    async (enabled) => {
      checkEmailConfig.mockReturnValue(enabled);
      findUser.mockResolvedValue({ _id: 'user-reset', email: 'user@example.com' });

      const known = await requestPasswordReset({ body: { email: 'user@example.com' } });
      findUser.mockResolvedValue(null);
      const unknown = await requestPasswordReset({ body: { email: 'nobody@example.com' } });

      expect(known).toEqual({
        message: 'If an account with that email exists, a password reset link has been sent to it.',
      });
      expect(unknown).toEqual(known);
      expect(known).not.toHaveProperty('link');
      expect(known).not.toHaveProperty('token');
      if (enabled) {
        const { link } = sendEmail.mock.calls[0][0].payload;
        expect(link).toContain('/reset-password?token=');
        expect(createToken).toHaveBeenCalledTimes(1);
        expect(loggedText()).not.toContain(link);
      } else {
        expect(deleteTokens).not.toHaveBeenCalled();
        expect(createToken).not.toHaveBeenCalled();
        expect(sendEmail).not.toHaveBeenCalled();
      }
    },
  );

  it('should fast-fail with the pre-auth config before DB lookup for blocked domains', async () => {
    isEmailDomainAllowed.mockReturnValue(false);

    const req = { body: { email: 'blocked@evil.com' }, ip: '127.0.0.1' };
    const result = await requestPasswordReset(req);

    expect(resolvePreAuthAppConfig).toHaveBeenCalledWith(getAppConfig);
    expect(getAppConfig).not.toHaveBeenCalledWith({ baseOnly: true });
    expect(findUser).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(Error);
  });

  it('should propagate a pre-auth config read failure before the user lookup', async () => {
    getAppConfig.mockRejectedValue(new Error('override read failed'));

    const req = { body: { email: 'user@example.com' }, ip: '127.0.0.1' };

    await expect(requestPasswordReset(req)).rejects.toThrow('override read failed');
    expect(findUser).not.toHaveBeenCalled();
    expect(createToken).not.toHaveBeenCalled();
  });

  it('should call resolveAppConfigForUser for tenant user', async () => {
    const user = {
      _id: 'user-tenant',
      email: 'user@example.com',
      tenantId: 'tenant-x',
      role: 'USER',
    };
    findUser.mockResolvedValue(user);

    const req = { body: { email: 'user@example.com' }, ip: '127.0.0.1' };
    await requestPasswordReset(req);

    expect(resolveAppConfigForUser).toHaveBeenCalledWith(getAppConfig, user);
  });

  it('should resolve the account config for a user without a tenant', async () => {
    const user = { _id: 'user-no-tenant', email: 'user@example.com', role: 'USER' };
    findUser.mockResolvedValue(user);

    const req = { body: { email: 'user@example.com' }, ip: '127.0.0.1' };
    await requestPasswordReset(req);

    expect(resolveAppConfigForUser).toHaveBeenCalledWith(getAppConfig, user);
  });

  it('should keep the pre-auth config when no account exists', async () => {
    findUser.mockResolvedValue(null);

    const req = { body: { email: 'nobody@example.com' }, ip: '127.0.0.1' };
    const result = await requestPasswordReset(req);

    expect(resolveAppConfigForUser).not.toHaveBeenCalled();
    expect(result.message).toContain('If an account with that email exists');
  });

  it("should return the generic response when a role's config blocks the domain", async () => {
    const user = { _id: 'user-no-tenant', email: 'user@example.com', role: 'USER' };
    findUser.mockResolvedValue(user);
    isEmailDomainAllowed.mockReturnValueOnce(true).mockReturnValueOnce(false);

    const req = { body: { email: 'user@example.com' }, ip: '127.0.0.1' };
    const result = await requestPasswordReset(req);

    expect(result).not.toBeInstanceOf(Error);
    expect(result.message).toContain('If an account with that email exists');
    expect(createToken).not.toHaveBeenCalled();
  });

  it("issues no link, with the generic answer, when the account's config cannot be read", async () => {
    const user = { _id: 'user-no-tenant', email: 'user@example.com', role: 'USER' };
    findUser.mockResolvedValue(user);
    getAppConfig.mockResolvedValue({ registration: { allowedDomains: ['example.com'] } });
    resolveAppConfigForUser.mockRejectedValue(new Error('role read failed user@example.com'));

    const req = { body: { email: 'user@example.com' }, ip: '127.0.0.1' };
    const result = await requestPasswordReset(req);

    expect(result).toEqual({
      message: 'If an account with that email exists, a password reset link has been sent to it.',
    });
    expect(deleteTokens).not.toHaveBeenCalled();
    expect(createToken).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      "[requestPasswordReset] Failed to resolve the account's config; no link issued:",
      { type: 'Error' },
    );
    expect(loggedText()).not.toContain('user@example.com');
  });

  it('should return generic response when tenant config blocks the domain (non-enumerable)', async () => {
    const user = {
      _id: 'user-tenant',
      email: 'user@example.com',
      tenantId: 'tenant-x',
      role: 'USER',
    };
    findUser.mockResolvedValue(user);
    isEmailDomainAllowed.mockReturnValueOnce(true).mockReturnValueOnce(false);

    const req = { body: { email: 'user@example.com' }, ip: '127.0.0.1' };
    const result = await requestPasswordReset(req);

    expect(result).not.toBeInstanceOf(Error);
    expect(result.message).toContain('If an account with that email exists');
  });

  it('gives an account with another sign-in method the generic reply and no link', async () => {
    const stored = { _id: 'user-sso', email: 'user@example.com', provider: 'openid' };
    findUser.mockImplementation(async (_query, fields) =>
      Object.fromEntries(Object.entries(stored).filter(([key]) => fields.split(' ').includes(key))),
    );

    const known = await requestPasswordReset({ body: { email: 'user@example.com' } });
    findUser.mockReset().mockResolvedValue(null);
    const unknown = await requestPasswordReset({ body: { email: 'nobody@example.com' } });

    expect(known).toEqual(unknown);
    expect(createToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('should only delete existing password reset tokens when issuing a new reset link', async () => {
    const user = { _id: 'user-reset', email: 'user@example.com' };
    findUser.mockResolvedValue(user);

    const req = { body: { email: 'user@example.com' }, ip: '127.0.0.1' };
    await requestPasswordReset(req);

    expect(deleteTokens).toHaveBeenCalledWith({
      userId: user._id,
      type: 'password_reset',
    });
    expect(deleteTokens).toHaveBeenCalledWith({
      userId: user._id,
      email: null,
      identifier: null,
      type: null,
    });
    expect(createToken).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user._id,
        email: user.email,
        type: 'password_reset',
      }),
    );
  });
});

describe('resetPassword', () => {
  /** The reset policy itself (address binding, the compare-and-set, the email change
   *  sweep) lives in `@librechat/api` and is covered by passwordReset.spec.ts. What
   *  remains here is this file's wiring: which token lookup it injects, and which token
   *  it deletes once the policy has committed. The double runs the injected lookup so
   *  that wiring is still exercised, and decides nothing else. */
  const resolvedUser = { email: 'user@example.com' };

  beforeEach(() => {
    jest.clearAllMocks();
    checkEmailConfig.mockReturnValue(false);
    resetPasswordWithToken.mockImplementation(async (deps, { userId }) => {
      const resetToken = await deps.findResetToken(userId);
      if (!resetToken) {
        return { ok: false };
      }
      await deps.consumeResetToken(resetToken);
      await deps.sendResetNotice(resolvedUser);
      return { ok: true, tokenConsumed: true };
    });
  });

  it('looks for a typed reset token before the untyped legacy shape', async () => {
    findToken.mockResolvedValue(null);

    const result = await resetPassword('user-reset', 'reset-token', 'new-password');

    expect(result).toEqual({ ok: false });
    expect(findToken).toHaveBeenNthCalledWith(
      1,
      { userId: 'user-reset', type: 'password_reset' },
      { sort: { createdAt: -1 } },
    );
    expect(findToken).toHaveBeenNthCalledWith(
      2,
      { userId: 'user-reset', email: null, identifier: null, type: null },
      { sort: { createdAt: -1 } },
    );
    expect(deleteTokens).not.toHaveBeenCalled();
  });

  it('hands the policy the database and password surfaces it needs', async () => {
    findToken.mockResolvedValue({
      token: 'reset-hash',
      userId: 'user-reset',
      type: 'password_reset',
    });

    await resetPassword('user-reset', 'reset-token', 'new-password');

    expect(resetPasswordWithToken).toHaveBeenCalledWith(
      expect.objectContaining({
        consumeResetToken: expect.any(Function),
        sendResetNotice: expect.any(Function),
        findResetToken: expect.any(Function),
        getUserById: expect.any(Function),
        updateUser: expect.any(Function),
        deleteTokens: expect.any(Function),
        compareToken: expect.any(Function),
        hashPassword: expect.any(Function),
      }),
      { userId: 'user-reset', token: 'reset-token', password: 'new-password' },
    );
  });

  it('deletes only the typed reset token the policy consumed', async () => {
    findToken.mockResolvedValue({
      token: 'reset-hash',
      userId: 'user-reset',
      email: 'user@example.com',
      type: 'password_reset',
    });

    const result = await resetPassword('user-reset', 'reset-token', 'new-password');

    expect(result).toEqual({ ok: true, tokenConsumed: true });
    expect(deleteTokens).toHaveBeenCalledWith({ token: 'reset-hash', type: 'password_reset' });
  });

  it('deletes an untyped legacy token by its exact stored shape', async () => {
    findToken.mockImplementation(async (query) =>
      query.type === 'password_reset'
        ? null
        : { token: 'legacy-hash', userId: 'user-reset', email: null, identifier: null, type: null },
    );

    const result = await resetPassword('user-reset', 'legacy-reset-token', 'new-password');

    expect(result).toEqual({ ok: true, tokenConsumed: true });
    expect(deleteTokens).toHaveBeenCalledWith({
      token: 'legacy-hash',
      email: null,
      identifier: null,
      type: null,
    });
  });

  it('returns the generic error and touches nothing when the policy refuses', async () => {
    findToken.mockResolvedValue(null);

    const result = await resetPassword('user-reset', 'reset-token', 'new-password');

    expect(result).toEqual({ ok: false });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(deleteTokens).not.toHaveBeenCalled();
  });

  it('notifies the account once the reset has committed', async () => {
    checkEmailConfig.mockReturnValue(true);
    findToken.mockResolvedValue({
      token: 'reset-hash',
      userId: 'user-reset',
      type: 'password_reset',
    });

    await resetPassword('user-reset', 'reset-token', 'new-password');

    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'user@example.com',
        template: 'passwordReset.handlebars',
      }),
    );
  });
});

describe('verifyEmail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should scope verification token lookup to the user and token category', async () => {
    const verificationHash = bcrypt.hashSync('verification-token', 10);
    const user = {
      _id: 'user-verify',
      email: 'user@example.com',
      emailVerified: false,
    };
    findUser.mockResolvedValue(user);
    findToken.mockImplementation(async (query) => {
      if (query.type === 'email_verification') {
        return {
          userId: user._id,
          email: user.email,
          token: verificationHash,
          type: 'email_verification',
        };
      }
      return null;
    });
    updateUser.mockResolvedValue({ ...user, emailVerified: true });

    const result = await verifyEmail({
      body: {
        email: encodeURIComponent(user.email),
        token: 'verification-token',
      },
    });

    expect(result).toEqual({
      message: 'Email verification was successful',
      status: 'success',
    });
    expect(findToken).toHaveBeenCalledWith(
      {
        userId: user._id,
        email: user.email,
        type: 'email_verification',
      },
      { sort: { createdAt: -1 } },
    );
    expect(deleteTokens).toHaveBeenCalledWith({
      token: verificationHash,
      type: 'email_verification',
    });
  });

  it('should fall back only to legacy verification tokens for the same user', async () => {
    const verificationHash = bcrypt.hashSync('legacy-verification-token', 10);
    const user = {
      _id: 'user-verify',
      email: 'user@example.com',
      emailVerified: false,
    };
    findUser.mockResolvedValue(user);
    findToken.mockImplementation(async (query) => {
      if (query.type === 'email_verification') {
        return null;
      }
      if (query.type === null && query.identifier === null && query.userId === user._id) {
        return {
          userId: user._id,
          email: user.email,
          token: verificationHash,
        };
      }
      return null;
    });
    updateUser.mockResolvedValue({ ...user, emailVerified: true });

    const result = await verifyEmail({
      body: {
        email: encodeURIComponent(user.email),
        token: 'legacy-verification-token',
      },
    });

    expect(result).toEqual({
      message: 'Email verification was successful',
      status: 'success',
    });
    expect(findToken).toHaveBeenCalledWith(
      {
        userId: user._id,
        email: user.email,
        identifier: null,
        type: null,
      },
      { sort: { createdAt: -1 } },
    );
    expect(deleteTokens).toHaveBeenCalledWith({
      token: verificationHash,
      userId: user._id,
      email: user.email,
      identifier: null,
      type: null,
    });
  });
});

describe('resendVerificationEmail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('logs a failed resend without the error message or address', async () => {
    findUser.mockResolvedValue({ _id: 'user-fail', email: 'leak@example.com', name: 'Leaky' });
    checkEmailConfig.mockReturnValue(true);
    sendEmail.mockRejectedValueOnce(new Error('rejected leak@example.com'));

    await resendVerificationEmail({ body: { email: 'leak@example.com' } });

    expect(logger.error.mock.calls).toEqual([
      ['[resendVerificationEmail] Error resending verification email:', { type: 'Error' }],
    ]);
    expect(loggedText()).not.toContain('leak@example.com');
  });

  it('should not delete tokens when no user exists for the email', async () => {
    findUser.mockResolvedValue(null);

    const result = await resendVerificationEmail({
      body: { email: 'missing@example.com' },
    });

    expect(result).toEqual({
      status: 200,
      message: 'Please check your email to verify your email address.',
    });
    expect(deleteTokens).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(createToken).not.toHaveBeenCalled();
  });

  it('should delete only verification tokens scoped to the resolved user', async () => {
    const user = {
      _id: 'user-verify',
      email: 'user@example.com',
      name: 'User Verify',
    };
    findUser.mockResolvedValue(user);

    const result = await resendVerificationEmail({
      body: { email: user.email },
    });

    expect(result).toEqual({
      status: 200,
      message: 'Please check your email to verify your email address.',
    });
    expect(deleteTokens).toHaveBeenCalledWith({
      userId: user._id,
      email: user.email,
      type: 'email_verification',
    });
    expect(deleteTokens).toHaveBeenCalledWith({
      userId: user._id,
      email: user.email,
      identifier: null,
      type: null,
    });
    expect(deleteTokens).not.toHaveBeenCalledWith({ email: user.email });
    expect(createToken).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user._id,
        email: user.email,
        type: 'email_verification',
      }),
    );
  });

  it('returns the generic response when delivery fails', async () => {
    const user = {
      _id: 'user-delivery-failure',
      email: 'delivery-failure@example.com',
      name: 'Delivery Failure',
    };
    findUser.mockResolvedValue(user);
    sendEmail.mockRejectedValue(new Error('mail transport unavailable'));

    const result = await resendVerificationEmail({ body: { email: user.email } });

    expect(result).toEqual({
      status: 200,
      message: 'Please check your email to verify your email address.',
    });
    expect(logger.error).toHaveBeenCalledWith(
      '[resendVerificationEmail] Error resending verification email:',
      { type: 'Error' },
    );
  });
});

describe('CloudFront cookie integration', () => {
  const cloudFrontCookieConfig = {
    domain: 'https://cdn.example.com',
    imageSigning: 'cookies',
    cookieDomain: '.example.com',
    privateKey: 'test-private-key',
    keyPairId: 'K123ABC',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    getCloudFrontConfig.mockReturnValue(cloudFrontCookieConfig);
    setCloudFrontCookies.mockReturnValue(true);
    parseCloudFrontCookieScope.mockReturnValue(null);
  });

  describe('setCloudFrontAuthCookies', () => {
    it('passes user id and tenant scope from the user', () => {
      const req = mockRequest();
      const res = mockResponse();
      const user = {
        _id: { toString: () => 'user-123' },
        tenantId: { toString: () => 'tenantA' },
      };

      const result = setCloudFrontAuthCookies(req, res, user);

      expect(result).toBe(true);
      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'user-123',
          tenantId: 'tenantA',
        },
        null,
      );
      expect(logger.debug).toHaveBeenCalledWith(
        '[setCloudFrontAuthCookies] CloudFront auth cookies refreshed',
        expect.objectContaining({
          attempted: true,
          set: true,
          has_user_id: true,
          has_tenant_scope: true,
        }),
      );
    });

    it('lets explicit scope options override user and request scope', () => {
      const req = mockRequest();
      req.user = { _id: 'request-user', tenantId: 'request-tenant' };
      const res = mockResponse();
      const user = { _id: 'user-123', tenantId: 'tenantA' };

      setCloudFrontAuthCookies(req, res, user, {
        userId: 'option-user',
        tenantId: 'option-tenant',
        storageRegion: 'us-east-2',
      });

      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'option-user',
          tenantId: 'option-tenant',
          storageRegion: 'us-east-2',
        },
        null,
      );
    });

    it('falls back to request tenant scope when the user has none', () => {
      const req = mockRequest();
      req.user = { tenantId: 'request-tenant' };
      const res = mockResponse();

      setCloudFrontAuthCookies(req, res, { _id: 'user-123' });

      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'user-123',
          tenantId: 'request-tenant',
        },
        null,
      );
    });

    it('uses org scope as tenant scope when tenantId is unavailable', () => {
      const req = mockRequest();
      const res = mockResponse();

      setCloudFrontAuthCookies(req, res, { _id: 'user-123', orgId: 'orgA' });

      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'user-123',
          tenantId: 'orgA',
        },
        null,
      );
    });

    it('uses previous CloudFront scope for stale cookie cleanup', () => {
      parseCloudFrontCookieScope.mockReturnValue({ userId: 'old-user', tenantId: 'old-tenant' });
      const req = mockRequest({}, { 'LibreChat-CloudFront-Scope': 'encoded-scope' });
      const res = mockResponse();

      setCloudFrontAuthCookies(req, res, { _id: 'user-123', tenantId: 'tenantA' });

      expect(parseCloudFrontCookieScope).toHaveBeenCalledWith('encoded-scope');
      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'user-123',
          tenantId: 'tenantA',
        },
        { userId: 'old-user', tenantId: 'old-tenant' },
      );
    });

    it('no-ops when CloudFront cookie signing is disabled', () => {
      getCloudFrontConfig.mockReturnValue({ ...cloudFrontCookieConfig, imageSigning: 'none' });
      const req = mockRequest();
      const res = mockResponse();

      const result = setCloudFrontAuthCookies(req, res, { _id: 'user-123' });

      expect(result).toBe(false);
      expect(setCloudFrontCookies).not.toHaveBeenCalled();
      expect(logger.debug).not.toHaveBeenCalledWith(
        '[setCloudFrontAuthCookies] CloudFront auth cookies skipped',
        expect.any(Object),
      );
    });

    it('fails closed when user id is missing', () => {
      const req = mockRequest();
      const res = mockResponse();

      const result = setCloudFrontAuthCookies(req, res, { tenantId: 'tenantA' });

      expect(result).toBe(false);
      expect(setCloudFrontCookies).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        '[setCloudFrontAuthCookies] CloudFront auth cookies skipped',
        expect.objectContaining({
          attempted: false,
          set: false,
          reason: 'missing_user_id',
        }),
      );
    });

    it('skips when CloudFront cookie domain is missing', () => {
      getCloudFrontConfig.mockReturnValue({ ...cloudFrontCookieConfig, cookieDomain: null });
      const req = mockRequest();
      const res = mockResponse();

      const result = setCloudFrontAuthCookies(req, res, { _id: 'user-123' });

      expect(result).toBe(false);
      expect(setCloudFrontCookies).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        '[setCloudFrontAuthCookies] CloudFront auth cookies skipped',
        expect.objectContaining({
          attempted: false,
          set: false,
          reason: 'missing_cookie_domain',
        }),
      );
    });

    it('does not log cookie secrets or signed-cookie values', () => {
      const req = mockRequest();
      const res = mockResponse();

      setCloudFrontAuthCookies(req, res, { _id: 'user-123' });

      const debugOutput = JSON.stringify(logger.debug.mock.calls);
      expect(debugOutput).not.toContain('test-private-key');
      expect(debugOutput).not.toContain('K123ABC');
      expect(debugOutput).not.toContain('CloudFront-Policy');
      expect(debugOutput).not.toContain('CloudFront-Signature');
      expect(debugOutput).not.toContain('CloudFront-Key-Pair-Id');
    });
  });

  describe('setOpenIDAuthTokens', () => {
    const validTokenset = {
      id_token: 'the-id-token',
      access_token: 'the-access-token',
      refresh_token: 'the-refresh-token',
    };

    it('calls setCloudFrontCookies with response object and user scope from options', () => {
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(validTokenset, req, res, {
        userId: 'user-123',
        tenantId: 'tenantA',
      });

      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'user-123',
          tenantId: 'tenantA',
        },
        null,
      );
    });

    it('keeps backward compatibility with positional user and tenant params', () => {
      const req = mockRequest();
      const res = mockResponse();

      setOpenIDAuthTokens(validTokenset, req, res, 'user-123', undefined, 'tenantA');

      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'user-123',
          tenantId: 'tenantA',
        },
        null,
      );
    });

    it('treats a null options argument as an empty legacy user id', () => {
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(validTokenset, req, res, null);

      expect(result).toBe('the-id-token');
      expect(setCloudFrontCookies).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        '[setCloudFrontAuthCookies] CloudFront auth cookies skipped',
        expect.objectContaining({
          attempted: false,
          set: false,
          reason: 'missing_user_id',
        }),
      );
    });

    it('treats omitted options as an empty legacy user id', () => {
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(validTokenset, req, res);

      expect(result).toBe('the-id-token');
      expect(setCloudFrontCookies).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        '[setCloudFrontAuthCookies] CloudFront auth cookies skipped',
        expect.objectContaining({
          attempted: false,
          set: false,
          reason: 'missing_user_id',
        }),
      );
    });

    it('treats an object without token option keys as empty options', () => {
      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(validTokenset, req, res, {});

      expect(result).toBe('the-id-token');
      expect(setCloudFrontCookies).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        '[setCloudFrontAuthCookies] CloudFront auth cookies skipped',
        expect.objectContaining({
          attempted: false,
          set: false,
          reason: 'missing_user_id',
        }),
      );
    });

    it('succeeds even when setCloudFrontCookies returns false', () => {
      setCloudFrontCookies.mockReturnValue(false);

      const req = mockRequest();
      const res = mockResponse();

      const result = setOpenIDAuthTokens(validTokenset, req, res, 'user-123');

      expect(result).toBe('the-id-token');
    });
  });

  describe('setAuthTokens', () => {
    beforeEach(() => {
      getUserById.mockResolvedValue({ _id: 'user-123', tenantId: 'tenantA' });
      generateToken.mockResolvedValue('mock-access-token');
      generateRefreshToken.mockReturnValue('mock-refresh-token');
      createSession.mockResolvedValue({
        session: { expiration: new Date(Date.now() + 604800000) },
        refreshToken: 'mock-refresh-token',
      });
    });

    it('calls setCloudFrontCookies with response object and user scope', async () => {
      const res = mockResponse();

      await setAuthTokens('user-123', res);

      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'user-123',
          tenantId: 'tenantA',
        },
        null,
      );
    });

    it('uses the fetched user id as the canonical CloudFront user scope', async () => {
      getUserById.mockResolvedValueOnce({
        _id: { toString: () => 'canonical-user' },
        tenantId: 'tenantA',
      });
      const res = mockResponse();

      await setAuthTokens('input-user-id', res);

      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'canonical-user',
          tenantId: 'tenantA',
        },
        null,
      );
    });

    it('passes the previous CloudFront cookie scope when present', async () => {
      parseCloudFrontCookieScope.mockReturnValue({ userId: 'old-user', tenantId: 'old-tenant' });
      const res = mockResponse();
      const req = mockRequest({}, { 'LibreChat-CloudFront-Scope': 'encoded-scope' });

      await setAuthTokens('user-123', res, null, req);

      expect(parseCloudFrontCookieScope).toHaveBeenCalledWith('encoded-scope');
      expect(setCloudFrontCookies).toHaveBeenCalledWith(
        res,
        {
          userId: 'user-123',
          tenantId: 'tenantA',
        },
        { userId: 'old-user', tenantId: 'old-tenant' },
      );
    });

    it('names the session owner and expiry in the readable cookie the theme replay checks', async () => {
      const expiration = new Date(Date.now() + 604800000);
      createSession.mockResolvedValueOnce({
        session: { expiration },
        refreshToken: 'mock-refresh-token',
      });
      const res = mockResponse();

      await setAuthTokens('user-123', res);

      expect(setLocalSessionCookies).toHaveBeenCalledWith(res, {
        refreshToken: 'mock-refresh-token',
        expires: expiration,
        userId: 'user-123',
        tenantId: 'tenantA',
      });
    });

    it('re-stamps the expiry of the session a refresh keeps', async () => {
      const expiration = new Date(Date.now() + 3600000);
      const res = mockResponse();

      await setAuthTokens('user-123', res, { _id: 'session-1', expiration });

      expect(createSession).not.toHaveBeenCalled();
      expect(setLocalSessionCookies).toHaveBeenCalledWith(res, {
        refreshToken: 'mock-refresh-token',
        expires: expiration,
        userId: 'user-123',
        tenantId: 'tenantA',
      });
    });

    it('succeeds even when setCloudFrontCookies returns false', async () => {
      setCloudFrontCookies.mockReturnValue(false);

      const res = mockResponse();

      const result = await setAuthTokens('user-123', res);

      expect(result).toBe('mock-access-token');
    });

    it('sets openid_sub cookie when user has openidId and OPENID_EXPOSE_SUB_COOKIE is true', async () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      getUserById.mockResolvedValueOnce({
        _id: 'user-123',
        openidId: 'auth0|user_12345',
        tenantId: 'tenantA',
      });
      const res = mockResponse();

      await setAuthTokens('user-123', res);

      const subCookieCall = res.cookie.mock.calls.find((call) => call[0] === 'openid_sub');
      expect(subCookieCall).toBeDefined();
      expect(subCookieCall[2].sameSite).toBe('lax');
      expect(subCookieCall[2].httpOnly).toBe(true);
      const decoded = jwt.verify(subCookieCall[1], process.env.JWT_REFRESH_SECRET);
      expect(decoded.sub).toBe('auth0|user_12345');
    });

    it('sets openid_sub cookie when req.user has openidId and OPENID_EXPOSE_SUB_COOKIE is true', async () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      getUserById.mockResolvedValueOnce({
        _id: 'user-123',
        tenantId: 'tenantA',
      });
      const req = mockRequest();
      req.user = { openidId: 'req-openid-sub-999' };
      const res = mockResponse();

      await setAuthTokens('user-123', res, null, req);

      const subCookieCall = res.cookie.mock.calls.find((call) => call[0] === 'openid_sub');
      expect(subCookieCall).toBeDefined();
      const decoded = jwt.verify(subCookieCall[1], process.env.JWT_REFRESH_SECRET);
      expect(decoded.sub).toBe('req-openid-sub-999');
      expect(decoded.typ).toBe('openid_sub');
      expect(decoded.refreshTokenHash).toBeDefined();
    });

    it('clears openid_sub cookie in setAuthTokens when user has no openidId', async () => {
      process.env.OPENID_EXPOSE_SUB_COOKIE = 'true';
      getUserById.mockResolvedValueOnce({
        _id: 'user-123',
        tenantId: 'tenantA',
      });
      const res = mockResponse();

      await setAuthTokens('user-123', res);

      expect(res.clearCookie).toHaveBeenCalledWith('openid_sub');
      expect(res._cookies['openid_sub']).toBeUndefined();
    });

    it('clears openid_sub cookie in setAuthTokens when OPENID_EXPOSE_SUB_COOKIE is not enabled', async () => {
      delete process.env.OPENID_EXPOSE_SUB_COOKIE;
      getUserById.mockResolvedValueOnce({
        _id: 'user-123',
        openidId: 'auth0|user_12345',
        tenantId: 'tenantA',
      });
      const res = mockResponse();

      await setAuthTokens('user-123', res);

      expect(res.clearCookie).toHaveBeenCalledWith('openid_sub');
      expect(res._cookies['openid_sub']).toBeUndefined();
    });
  });
});

describe('registerUser - allowedDomains admin-panel override', () => {
  const validUser = {
    email: 'new-user@example.com',
    password: 'a-secure-password',
    name: 'New User',
    username: 'new-user',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    getTenantId.mockReturnValue(undefined);
    isEmailDomainAllowed.mockReturnValue(true);
    getAppConfig.mockResolvedValue({
      registration: { allowedDomains: ['example.com'] },
      balance: undefined,
    });
    findUser.mockResolvedValue(null);
    countUsersForBootstrap.mockResolvedValue(0);
  });

  it('should resolve the pre-auth config so admin-panel overrides on the __base__ principal apply', async () => {
    // Regression guard for getAppConfig({ baseOnly: true }): that option short-circuits
    // before the DB override merge, which silently ignores any admin-panel edits to
    // registration.allowedDomains (the admin panel writes overrides to the __base__
    // principal in the configs collection). registerUser uses the same pre-auth config
    // as the SSO, LDAP and password-reset checks. The tenant comes from ALS
    // (preAuthTenantMiddleware), which scopes both the query and the cache key.
    await registerUser(validUser);

    expect(resolvePreAuthAppConfig).toHaveBeenCalledWith(getAppConfig);
    expect(getAppConfig).toHaveBeenCalledTimes(1);
    expect(getAppConfig).not.toHaveBeenCalledWith(expect.objectContaining({ baseOnly: true }));
  });

  it('should fail closed when the pre-auth config cannot be read', async () => {
    getAppConfig.mockRejectedValue(new Error('override read failed'));

    const result = await registerUser(validUser);

    expect(result).toEqual({ status: 500, message: 'Something went wrong' });
    expect(findUser).not.toHaveBeenCalled();
    expect(createUser).not.toHaveBeenCalled();
  });

  it('does not bootstrap a tenant-scoped registrant as an administrator', async () => {
    getTenantId.mockReturnValue('attacker-selected-tenant');
    createUser.mockResolvedValue({ _id: 'new-user', emailVerified: true });
    checkEmailConfig.mockReturnValue(false);

    await registerUser(validUser);

    expect(countUsersForBootstrap).not.toHaveBeenCalled();
    expect(createUser).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'USER' }),
      undefined,
      expect.any(Boolean),
      true,
    );
  });

  it('preserves first-user administrator bootstrap without a tenant context', async () => {
    createUser.mockResolvedValue({ _id: 'new-user', emailVerified: true });
    checkEmailConfig.mockReturnValue(false);

    await registerUser(validUser);

    expect(countUsersForBootstrap).toHaveBeenCalledTimes(2);
    expect(createUser).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'ADMIN' }),
      undefined,
      expect.any(Boolean),
      true,
    );
  });

  it('passes deployment bootstrap wait limits to the shared lease', async () => {
    const bootstrap = { waitMs: 20_000, indexBuildWaitMs: 10_000 };
    getAppConfig.mockResolvedValue({ registration: { bootstrap } });
    createUser.mockResolvedValue({ _id: 'new-user', emailVerified: true });

    const result = await registerUser(validUser);

    expect(result.status).toBe(200);
    expect(withUserBootstrapLock).toHaveBeenCalledWith(expect.any(Function), bootstrap);
  });

  describe('the config of the role the account is created with', () => {
    const roleConfigs = {
      USER: { registration: { allowedDomains: ['corp.example'] } },
      ADMIN: {
        registration: { allowedDomains: ['example.com'] },
        balance: { enabled: true, startBalance: 100 },
      },
    };

    beforeEach(() => {
      countUsersForBootstrap.mockResolvedValue(1);
      resolveAppConfigForUser.mockImplementation(
        async (_getAppConfig, { role }) => roleConfigs[role],
      );
    });

    afterEach(() => {
      resolveAppConfigForUser.mockImplementation(async () => ({}));
    });

    it("refuses a domain the USER role's list excludes, creating nothing", async () => {
      isEmailDomainAllowed.mockReturnValueOnce(true).mockReturnValueOnce(false);

      const result = await registerUser(validUser);

      expect(result).toEqual({ status: 403, message: expect.stringMatching(/cannot be used/i) });
      expect(resolveAppConfigForUser).toHaveBeenCalledWith(getAppConfig, { role: 'USER' });
      expect(isEmailDomainAllowed).toHaveBeenLastCalledWith(validUser.email, ['corp.example']);
      expect(createUser).not.toHaveBeenCalled();
    });

    it('gives a registered email the same refusal, so it reveals no account', async () => {
      isEmailDomainAllowed.mockReturnValueOnce(true).mockReturnValueOnce(false);
      findUser.mockResolvedValue({ _id: 'existing-id', email: validUser.email });

      const result = await registerUser(validUser);

      expect(result.status).toBe(403);
      expect(createUser).not.toHaveBeenCalled();
    });

    it("creates the deployment's first account under the ADMIN role's config", async () => {
      countUsersForBootstrap.mockResolvedValue(0);
      createUser.mockResolvedValue({ _id: 'new-user', emailVerified: true });

      const result = await registerUser(validUser);

      expect(result.status).toBe(200);
      expect(resolveAppConfigForUser).toHaveBeenCalledWith(getAppConfig, { role: 'ADMIN' });
      expect(createUser).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'ADMIN' }),
        roleConfigs.ADMIN.balance,
        expect.any(Boolean),
        true,
      );
    });

    it('checks the role a trusted caller creates the account with', async () => {
      createUser.mockResolvedValue({ _id: 'new-user', emailVerified: true });

      const result = await registerUser(validUser, { role: 'ADMIN' });

      expect(result.status).toBe(200);
      expect(resolveAppConfigForUser).toHaveBeenCalledWith(getAppConfig, { role: 'ADMIN' });
      expect(createUser).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'ADMIN' }),
        roleConfigs.ADMIN.balance,
        expect.any(Boolean),
        true,
      );
    });

    it("fails closed when the role's config cannot be read", async () => {
      resolveAppConfigForUser.mockRejectedValue(new Error('role read failed'));

      const result = await registerUser(validUser);

      expect(result).toEqual({ status: 500, message: 'Something went wrong' });
      expect(createUser).not.toHaveBeenCalled();
    });
  });

  it('should block registration when the resolved allowedDomains rejects the email', async () => {
    isEmailDomainAllowed.mockReturnValue(false);

    const result = await registerUser({ ...validUser, email: 'blocked@evil.com' });

    expect(result.status).toBe(403);
    expect(result.message).toMatch(/cannot be used/i);
    // Domain check must happen before any DB user lookup.
    expect(findUser).not.toHaveBeenCalled();
  });
});
