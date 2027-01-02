jest.mock('~/cache/getLogStores');

const mockGetAppConfig = jest.fn();
jest.mock('~/server/services/Config/app', () => ({
  getAppConfig: (...args) => mockGetAppConfig(...args),
}));

jest.mock('~/server/services/Config/ldap', () => ({
  getLdapConfig: jest.fn(() => null),
}));

const mockHasCapability = jest.fn();
const mockGetHeldCapabilities = jest.fn();
jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: (...args) => mockHasCapability(...args),
  getHeldCapabilities: (...args) => mockGetHeldCapabilities(...args),
}));

const mockGetTenantId = jest.fn(() => undefined);
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  getTenantId: (...args) => mockGetTenantId(...args),
}));

const mockGetCloudFrontConfig = jest.fn(() => null);
const mockResolveBuildInfo = jest.fn(() => ({
  commit: null,
  commitShort: null,
  branch: null,
  buildDate: null,
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  getCloudFrontConfig: (...args) => mockGetCloudFrontConfig(...args),
  resolveBuildInfo: (...args) => mockResolveBuildInfo(...args),
}));

const request = require('supertest');
const express = require('express');
const { createAppRevision } = require('@librechat/api');
const { APP_REVISION_HEADER } = require('librechat-data-provider');
const { SystemCapabilities, configCapability } = require('@librechat/data-schemas');
const configRoute = require('../config');

function createApp(user, clustered = false) {
  const app = express();
  if (clustered) {
    app.locals.automationsUnavailable = 'clustered';
  }
  app.disable('x-powered-by');
  if (user) {
    app.use((req, _res, next) => {
      req.user = user;
      next();
    });
  }
  app.use('/api/config', configRoute);
  return app;
}

const baseAppConfig = {
  registration: { socialLogins: ['google', 'github'] },
  interfaceConfig: {
    privacyPolicy: { externalUrl: 'https://example.com/privacy' },
    termsOfService: { externalUrl: 'https://example.com/tos' },
    modelSelect: true,
  },
  turnstileConfig: { siteKey: 'test-key' },
  modelSpecs: { list: [{ name: 'test-spec' }] },
  webSearch: { searchProvider: 'tavily' },
};

const mockUser = {
  id: 'user123',
  role: 'USER',
  tenantId: undefined,
};

afterEach(() => {
  jest.resetAllMocks();
  mockResolveBuildInfo.mockReturnValue({
    commit: null,
    commitShort: null,
    branch: null,
    buildDate: null,
  });
  delete process.env.APP_TITLE;
  delete process.env.CHECK_BALANCE;
  delete process.env.START_BALANCE;
  delete process.env.SANDPACK_BUNDLER_URL;
  delete process.env.SANDPACK_STATIC_BUNDLER_URL;
  delete process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES;
  delete process.env.ALLOW_REGISTRATION;
  delete process.env.ALLOW_SOCIAL_LOGIN;
  delete process.env.ALLOW_PASSWORD_RESET;
  delete process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
  delete process.env.DOMAIN_SERVER;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.OPENID_CLIENT_ID;
  delete process.env.OPENID_CLIENT_SECRET;
  delete process.env.OPENID_ISSUER;
  delete process.env.OPENID_SCOPE;
  delete process.env.OPENID_SESSION_SECRET;
  delete process.env.OPENID_USE_PKCE;
  delete process.env.GITHUB_CLIENT_ID;
  delete process.env.GITHUB_CLIENT_SECRET;
  delete process.env.DISCORD_CLIENT_ID;
  delete process.env.DISCORD_CLIENT_SECRET;
  delete process.env.FACEBOOK_CLIENT_ID;
  delete process.env.FACEBOOK_CLIENT_SECRET;
  delete process.env.APPLE_CLIENT_ID;
  delete process.env.APPLE_TEAM_ID;
  delete process.env.APPLE_KEY_ID;
  delete process.env.APPLE_PRIVATE_KEY_PATH;
  delete process.env.SAML_ENTRY_POINT;
  delete process.env.SAML_ISSUER;
  delete process.env.SAML_CERT;
  delete process.env.SAML_SESSION_SECRET;
  delete process.env.ALLOW_ACCOUNT_DELETION;
  delete process.env.ALLOW_EMAIL_CHANGE;
  delete process.env.RAG_API_URL;
  delete process.env.RAG_USE_FULL_CONTEXT;
  delete process.env.ADMIN_PANEL_URL;
  delete process.env.ENABLE_INSIGHTS;
  delete process.env.ANALYTICS_GTM_ID;
  delete process.env.CUSTOM_FOOTER;
  delete process.env.HELP_AND_FAQ_URL;
  delete process.env.LANGFUSE_PROMPT_SYNC_AVAILABLE;
  delete process.env.LANGFUSE_FANOUT_ENABLED;
  delete process.env.LANGFUSE_FANOUT_COLLECTOR_URL;
  delete process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED;
  delete process.env.LANGFUSE_PUBLIC_KEY;
  delete process.env.LANGFUSE_SECRET_KEY;
  delete process.env.LANGFUSE_TRACING_ENABLED;
  delete process.env.LANGFUSE_SAMPLE_RATE;
  delete process.env.TENANT_ISOLATION_STRICT;
  delete process.env.CODE_ENVIRONMENT_DECISION_VERSION;
});

describe('GET /api/config', () => {
  it('names the settings a signed-in person gets, and none on a signed-out reply', async () => {
    mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, revision: 'r1' });
    const read = async (user) => {
      const app = createApp(user);
      app.locals.appRevision = createAppRevision({
        html: '<head></head>',
        secret: 'test-secret',
        startup: configRoute.buildStartupPayload(baseAppConfig),
      });
      const { headers } = await request(app).get('/api/config');
      return headers[APP_REVISION_HEADER];
    };
    expect(await read(null)).toBeUndefined();
    const code = await read(mockUser);
    expect(code).toMatch(/^[0-9a-f]{12}\.[0-9a-f]{12}$/);
    expect(await read(mockUser)).toBe(code);
    process.env.HELP_AND_FAQ_URL = 'https://example.com/help';
    expect(await read(mockUser)).not.toBe(code);
  });

  it('reports clustered unavailability only on the signed-in, non-cacheable config', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    const [anonymous, standard, clustered] = await Promise.all([
      request(createApp(null, true)).get('/api/config'),
      request(createApp(mockUser)).get('/api/config'),
      request(createApp(mockUser, true)).get('/api/config'),
    ]);

    expect([anonymous.status, standard.status, clustered.status]).toEqual([200, 200, 200]);
    expect(anonymous.body).not.toHaveProperty('automationsUnavailable');
    expect(standard.body).not.toHaveProperty('automationsUnavailable');
    expect(clustered.body.automationsUnavailable).toBe('clustered');
    expect(clustered.headers['cache-control']).toBe('private, no-store');
  });
  describe('unauthenticated (no req.user)', () => {
    it('should resolve the __base__ overrides without runtime augmentation when no tenant context', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetTenantId.mockReturnValue(undefined);
      const app = createApp(null);

      await request(app).get('/api/config');

      expect(mockGetAppConfig).toHaveBeenCalledWith({ skipRuntimeAugmentation: true });
      expect(mockGetAppConfig).not.toHaveBeenCalledWith(
        expect.objectContaining({ failClosed: true }),
      );
    });

    it('should serve the pre-login config: __base__ socialLogins and interface, YAML Turnstile', async () => {
      mockGetTenantId.mockReturnValue(undefined);
      mockResolveBuildInfo.mockReturnValue({
        commit: 'abc1234def',
        commitShort: 'abc1234',
        branch: 'main',
        buildDate: '2026-01-01T00:00:00.000Z',
      });
      /** What the merge hands back: `turnstile` is base-only, so it is librechat.yaml's. */
      const preLoginConfig = {
        registration: { socialLogins: ['google', 'openid'] },
        interfaceConfig: {
          privacyPolicy: { externalUrl: 'https://base.example/privacy' },
          theme: 'clickhouse',
          buildInfo: false,
          modelSelect: false,
        },
        turnstileConfig: { siteKey: 'yaml-site-key' },
      };
      mockGetAppConfig.mockResolvedValue(preLoginConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(mockGetAppConfig).toHaveBeenCalledTimes(1);
      expect(mockGetAppConfig).toHaveBeenCalledWith({ skipRuntimeAugmentation: true });
      expect(response.body.socialLogins).toEqual(['google', 'openid']);
      expect(response.body.interface).toEqual({
        privacyPolicy: { externalUrl: 'https://base.example/privacy' },
        buildInfo: false,
        theme: 'clickhouse',
      });
      expect(response.body).not.toHaveProperty('buildInfo');
      expect(response.body.turnstile).toEqual({ siteKey: 'yaml-site-key' });
    });

    it('publishes configured client timeouts before login and omits invalid ones', async () => {
      mockGetTenantId.mockReturnValue(undefined);
      mockGetAppConfig.mockResolvedValue({ config: { clientLimits: { refreshMs: 90000 } } });
      const configured = await request(createApp(null)).get('/api/config');
      expect(configured.body.clientLimits).toEqual({ refreshMs: 90000 });

      mockGetAppConfig.mockResolvedValue({ config: { clientLimits: { refreshMs: -1 } } });
      const invalid = await request(createApp(null)).get('/api/config');
      expect(invalid.body).not.toHaveProperty('clientLimits');
    });

    it('should never serve a signed-out visitor a policy link that would run script', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: {
          privacyPolicy: {
            externalUrl: '\u00a0javascript:alert(document.domain)',
            openNewTab: true,
          },
          termsOfService: { externalUrl: '\u0001data:text/html,<script>alert(1)</script>' },
        },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.interface).toEqual({
        privacyPolicy: { openNewTab: true },
        termsOfService: {},
      });
    });

    it('should resolve a tenant context in one read without an explicit tenantId', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetTenantId.mockReturnValue('tenant-abc');
      const app = createApp(null);

      await request(app).get('/api/config');

      expect(mockGetAppConfig).toHaveBeenCalledTimes(1);
      expect(mockGetAppConfig).toHaveBeenCalledWith({ skipRuntimeAugmentation: true });
    });

    it('should map tenant-scoped config fields in unauthenticated response', async () => {
      const tenantConfig = {
        ...baseAppConfig,
        registration: { socialLogins: ['saml'] },
      };
      mockGetAppConfig.mockResolvedValue(tenantConfig);
      mockGetTenantId.mockReturnValue('tenant-abc');
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.socialLogins).toEqual(['saml']);
      expect(response.body.turnstile).toEqual({ siteKey: 'test-key' });
      expect(response.body).not.toHaveProperty('modelSpecs');
    });

    it('should return minimal payload without authenticated-only fields', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body).not.toHaveProperty('modelSpecs');
      expect(response.body).not.toHaveProperty('balance');
      expect(response.body).not.toHaveProperty('webSearch');
      expect(response.body).not.toHaveProperty('bundlerURL');
      expect(response.body).not.toHaveProperty('staticBundlerURL');
      expect(response.body).not.toHaveProperty('sharePointFilePickerEnabled');
      expect(response.body).not.toHaveProperty('sharePointBaseUrl');
      expect(response.body).not.toHaveProperty('sharePointPickerGraphScope');
      expect(response.body).not.toHaveProperty('sharePointPickerSharePointScope');
      expect(response.body).not.toHaveProperty('conversationImportMaxFileSize');
      expect(response.body).not.toHaveProperty('insightsEnabled');
      expect(response.body).not.toHaveProperty('pullRequestsEnabled');
      expect(response.body).not.toHaveProperty('agentEventsEnabled');
      expect(response.body).not.toHaveProperty('pullRequestsBatchVersion');
      expect(response.body).not.toHaveProperty('mcpApps');
    });

    it('should strip authenticated-only informational fields from unauthenticated response (#12688)', async () => {
      process.env.ANALYTICS_GTM_ID = 'GTM-XYZ';
      process.env.CUSTOM_FOOTER = 'internal footer text';
      process.env.HELP_AND_FAQ_URL = 'https://internal.example.com/faq';
      process.env.ADMIN_PANEL_URL = 'https://admin.example.com';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body).not.toHaveProperty('showBirthdayIcon');
      expect(response.body).not.toHaveProperty('helpAndFaqURL');
      expect(response.body).not.toHaveProperty('sharedLinksEnabled');
      expect(response.body).not.toHaveProperty('publicSharedLinksEnabled');
      expect(response.body).not.toHaveProperty('analyticsGtmId');
      expect(response.body).not.toHaveProperty('openidReuseTokens');
      expect(response.body).not.toHaveProperty('allowAccountDeletion');
      expect(response.body).not.toHaveProperty('allowEmailChange');
      expect(response.body).not.toHaveProperty('customFooter');
      expect(response.body).not.toHaveProperty('adminPanelURL');
    });

    it('should not include share-only fields when share context is requested', async () => {
      process.env.ANALYTICS_GTM_ID = 'GTM-XYZ';
      process.env.CUSTOM_FOOTER = 'public footer text';
      process.env.HELP_AND_FAQ_URL = 'https://internal.example.com/faq';
      process.env.SANDPACK_BUNDLER_URL = 'https://bundler.test';
      process.env.SANDPACK_STATIC_BUNDLER_URL = 'https://static-bundler.test';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config?context=share');

      expect(response.statusCode).toBe(200);
      expect(response.body).not.toHaveProperty('analyticsGtmId');
      expect(response.body).not.toHaveProperty('customFooter');
      expect(response.body).not.toHaveProperty('bundlerURL');
      expect(response.body).not.toHaveProperty('staticBundlerURL');
      expect(response.body).not.toHaveProperty('helpAndFaqURL');
      expect(response.body).not.toHaveProperty('allowAccountDeletion');
      expect(response.body).not.toHaveProperty('allowEmailChange');
    });

    it('should include socialLogins and turnstile from base config', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.socialLogins).toEqual(['google', 'github']);
      expect(response.body.turnstile).toEqual({ siteKey: 'test-key' });
    });

    it('matches strategy setup for OpenID scope, SAML precedence, and default Apple login', async () => {
      mockGetAppConfig.mockResolvedValue({});
      process.env.OPENID_CLIENT_ID = 'oidc-id';
      process.env.OPENID_CLIENT_SECRET = 'oidc-secret';
      process.env.OPENID_ISSUER = 'https://issuer.example.com';
      process.env.OPENID_SESSION_SECRET = 'oidc-session';
      process.env.SAML_ENTRY_POINT = 'https://idp.example.com';
      process.env.SAML_ISSUER = 'saml-issuer';
      process.env.SAML_CERT = 'cert.pem';
      process.env.SAML_SESSION_SECRET = 'saml-session';
      process.env.APPLE_CLIENT_ID = 'apple-id';
      process.env.APPLE_TEAM_ID = 'apple-team';
      process.env.APPLE_KEY_ID = 'apple-key';
      process.env.APPLE_PRIVATE_KEY_PATH = '/keys/apple.p8';

      const withoutScope = await request(createApp(null)).get('/api/config').expect(200);
      expect(withoutScope.body.openidLoginEnabled).toBe(false);
      expect(withoutScope.body.samlLoginEnabled).toBe(true);
      expect(withoutScope.body.appleLoginEnabled).toBe(true);
      expect(withoutScope.body.socialLogins).toContain('apple');

      process.env.OPENID_SCOPE = 'openid profile email';
      delete process.env.APPLE_KEY_ID;

      const withScope = await request(createApp(null)).get('/api/config').expect(200);
      expect(withScope.body.openidLoginEnabled).toBe(true);
      expect(withScope.body.samlLoginEnabled).toBe(false);
      expect(withScope.body.appleLoginEnabled).toBe(false);
    });

    it('should include only privacyPolicy and termsOfService from interface config', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toEqual({
        privacyPolicy: { externalUrl: 'https://example.com/privacy' },
        termsOfService: { externalUrl: 'https://example.com/tos' },
      });
      expect(response.body.interface).not.toHaveProperty('modelSelect');
    });

    it('should not include interface if no privacyPolicy or termsOfService', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { modelSelect: true },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('interface');
    });

    it('should include the deployment theme so the login page paints it', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { modelSelect: true, theme: 'clickhouse' },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toEqual({ theme: 'clickhouse' });
    });

    it('keeps passkeys advertised for management when email login is disabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const previous = {
        ALLOW_EMAIL_LOGIN: process.env.ALLOW_EMAIL_LOGIN,
        ALLOW_PASSKEY_LOGIN: process.env.ALLOW_PASSKEY_LOGIN,
      };
      process.env.ALLOW_EMAIL_LOGIN = 'false';
      process.env.ALLOW_PASSKEY_LOGIN = 'true';
      try {
        let isolatedRoute;
        jest.isolateModules(() => {
          isolatedRoute = require('../config');
        });
        const app = express();
        app.use('/api/config', isolatedRoute);

        const response = await request(app).get('/api/config');

        expect(response.body.emailLoginEnabled).toBe(false);
        expect(response.body.passkeyLoginEnabled).toBe(true);
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      }
    });

    it('should include shared env var fields', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.APP_TITLE = 'Test App';
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.appTitle).toBe('Test App');
      expect(response.body).toHaveProperty('emailLoginEnabled');
      expect(response.body).toHaveProperty('serverDomain');
    });

    it('should expose the effective two-factor enforcement policy', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'true';
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.twoFactorAuthenticationRequired).toBe(true);
    });

    it('should omit CloudFront cookie refresh from unauthenticated response (#12688)', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetCloudFrontConfig.mockReturnValue({
        domain: 'https://cdn.example.com',
        imageSigning: 'cookies',
        cookieDomain: '.example.com',
        privateKey: 'test-private-key',
        keyPairId: 'K123ABC',
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('cloudFront');
    });

    it('should return 500 when getAppConfig throws', async () => {
      mockGetAppConfig.mockRejectedValue(new Error('Config service failure'));
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to load startup config' });
    });

    it.each([
      ['a signed-in person', mockUser],
      ['an unauthenticated caller', null],
    ])('should send %s nothing about the service that rates tool calls', async (_who, user) => {
      const toolRating = {
        enabled: true,
        provider: 'typesafe',
        apiKey: 'private-rating-key',
        apiKeyPreview: 'private-rating-preview',
        baseURL: 'https://private-rating.example.com',
      };
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: { agents: { toolRating } },
        config: { endpoints: { agents: { toolRating } } },
      });

      const response = await request(createApp(user)).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.text).not.toMatch(/toolRating|private-rating/);
    });

    it('should not expose endpointsDropParamsMap to unauthenticated callers', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          custom: [{ name: 'custom-provider', dropParams: ['temperature'] }],
        },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('endpointsDropParamsMap');
    });
  });

  describe('authenticated (req.user exists)', () => {
    it('exposes retrieval availability only after login without exposing the service URL', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);
      delete process.env.RAG_API_URL;

      const disabled = await request(app).get('/api/config');
      expect(disabled.statusCode).toBe(200);
      expect(disabled.body.ragEnabled).toBe(false);

      process.env.RAG_API_URL = 'http://rag.internal:8000';
      const enabled = await request(app).get('/api/config');
      expect(enabled.statusCode).toBe(200);
      expect(enabled.body.ragEnabled).toBe(true);
      expect(JSON.stringify(enabled.body)).not.toContain(process.env.RAG_API_URL);

      const anonymous = await request(createApp()).get('/api/config');
      expect(anonymous.statusCode).toBe(200);
      expect(anonymous.body).not.toHaveProperty('ragEnabled');
    });

    it('says whether a direct chat with files gets File Search while nobody has chosen', async () => {
      const agents = { capabilities: ['file_search'] };
      const offered = async (config = {}) => {
        mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, endpoints: { agents }, ...config });
        const { body } = await request(createApp(mockUser)).get('/api/config');
        return body.fileSearchOffered;
      };
      expect(await offered()).toBe(false);

      process.env.RAG_API_URL = 'http://rag.internal:8000';
      expect(await offered()).toBe(true);
      expect(await offered({ endpoints: { agents: { capabilities: [] } } })).toBe(false);
      expect(await offered({ config: { outputProtection: { version: 1 } } })).toBe(false);

      process.env.RAG_USE_FULL_CONTEXT = 'true';
      expect(await offered()).toBe(false);
    });

    it('drops a policy link that would run script and keeps the rest of the interface', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: {
          privacyPolicy: { externalUrl: 'https://example.com/privacy' },
          termsOfService: { externalUrl: 'JavaScript:alert(1)', modalAcceptance: true },
          modelSelect: true,
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.interface).toEqual({
        privacyPolicy: { externalUrl: 'https://example.com/privacy' },
        termsOfService: { modalAcceptance: true },
        modelSelect: true,
      });
    });

    it('should call getAppConfig with role, userId, and tenantId', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetTenantId.mockReturnValue('fallback-tenant');
      const app = createApp(mockUser);

      await request(app).get('/api/config');

      expect(mockGetAppConfig).toHaveBeenCalledWith({
        role: 'USER',
        userId: 'user123',
        idOnTheSource: undefined,
        tenantId: 'fallback-tenant',
        failClosed: true,
      });
    });

    it('should prefer user tenantId over getTenantId fallback', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetTenantId.mockReturnValue('fallback-tenant');
      const app = createApp({ ...mockUser, tenantId: 'user-tenant' });

      await request(app).get('/api/config');

      expect(mockGetAppConfig).toHaveBeenCalledWith({
        role: 'USER',
        userId: 'user123',
        idOnTheSource: undefined,
        tenantId: 'user-tenant',
        failClosed: true,
      });
    });

    it.each([
      [undefined, { enabled: false, legacyHtmlEnabled: true }],
      [true, { enabled: true, legacyHtmlEnabled: true }],
      [false, { enabled: false, legacyHtmlEnabled: false }],
    ])('publishes the authenticated MCP Apps policy for raw apps=%s', async (apps, expected) => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        mcpSettings: apps === undefined ? {} : { apps },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.mcpApps).toEqual({
        ...expected,
        cspLimits: { maxSourcesPerDirective: 32, maxSerializedLength: 4096 },
        maxPersistedAppBytes: 1048576,
        maxAdmissionRequestsPerMinute: 240,
        maxActiveViews: 3,
        maxActionPreviewChars: 16384,
      });
    });

    it('publishes deployment-owned MCP App sandbox limits', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        mcpSettings: { apps: true },
        mcpAppSandbox: {
          url: 'https://mcp-sandbox.example.com/api/mcp/sandbox',
          maxSourcesPerDirective: 64,
          maxSerializedLength: 8192,
          maxAdmissionRequestsPerMinute: 480,
          maxActiveViews: 7,
          maxActionPreviewChars: 32768,
        },
      });
      const response = await request(createApp(mockUser)).get('/api/config');

      expect(response.body.mcpApps).toEqual({
        enabled: true,
        legacyHtmlEnabled: true,
        cspLimits: { maxSourcesPerDirective: 64, maxSerializedLength: 8192 },
        maxPersistedAppBytes: 1048576,
        maxAdmissionRequestsPerMinute: 480,
        maxActiveViews: 7,
        maxActionPreviewChars: 32768,
        sandboxUrl: 'https://mcp-sandbox.example.com/api/mcp/sandbox',
      });
    });

    it('publishes deployment-owned MCP App operation limits over the defaults', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        mcpSettings: { apps: true },
        mcpAppSandbox: { operationLimits: { timeoutMs: 45000, maxActive: 4 } },
      });
      const response = await request(createApp(mockUser)).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.mcpApps.operationLimits).toEqual({
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 45000,
        maxActive: 4,
      });
    });

    it('publishes no operation limits override when the deployment sets none', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        mcpSettings: { apps: true },
        mcpAppSandbox: { maxActiveViews: 7 },
      });
      const response = await request(createApp(mockUser)).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.mcpApps).not.toHaveProperty('operationLimits');
    });

    it('should include modelSpecs, balance, and webSearch', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.CHECK_BALANCE = 'true';
      process.env.START_BALANCE = '10000';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.modelSpecs).toEqual({ list: [{ name: 'test-spec' }] });
      expect(response.body.balance).toEqual({ enabled: true, startBalance: 10000 });
      expect(response.body.webSearch).toEqual({ searchProvider: 'tavily' });
      expect(response.body.codeEnvironmentDecisionVersion).toBe(1);
    });

    it('does not advertise conversation moves unless the effective policy enables them', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.codeEnvironmentMoveVersion).toBeUndefined();
      expect(response.body.codeWorkspaceRecoveryVersion).toBeUndefined();
    });

    it('advertises enabled conversation moves regardless of decision activation', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              conversationMoves: { enabled: true, allowAttachDetach: true },
            },
          },
        },
      });
      process.env.CODE_ENVIRONMENT_DECISION_VERSION = '0';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.codeEnvironmentDecisionVersion).toBeUndefined();
      // An already-open V1 client compares this value against its compiled literal 1.
      expect(response.body.codeEnvironmentMoveVersion).toBe(1);
      /** Attach and detach ride the same policy on their own number. */
      expect(response.body.codeEnvironmentTransitionVersion).toBe(2);
      expect(response.body.codeWorkspaceRecoveryVersion).toBe(1);
    });

    it.each([undefined, '1'])(
      'advertises code environment decisions by default and when set to 1 (%p)',
      async (version) => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        if (version === undefined) {
          delete process.env.CODE_ENVIRONMENT_DECISION_VERSION;
        } else {
          process.env.CODE_ENVIRONMENT_DECISION_VERSION = version;
        }
        const app = createApp(mockUser);

        const response = await request(app).get('/api/config');

        expect(response.body.codeEnvironmentDecisionVersion).toBe(1);
      },
    );

    it.each(['0', '2', '1.0', 'true'])(
      'does not advertise unsupported code environment decision version %s',
      async (version) => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        process.env.CODE_ENVIRONMENT_DECISION_VERSION = version;
        const app = createApp(mockUser);

        const response = await request(app).get('/api/config');

        expect(response.body.codeEnvironmentDecisionVersion).toBeUndefined();
      },
    );

    it('should strip private prompt fields from model spec presets', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        modelSpecs: {
          enforce: false,
          prioritize: true,
          list: [
            {
              name: 'guarded-spec',
              label: 'Guarded Spec',
              skills: ['private-skill'],
              preset: {
                endpoint: 'openAI',
                model: 'gpt-4o',
                promptPrefix: 'private prompt prefix',
                instructions: 'private assistant instructions',
                additional_instructions: 'private additional instructions',
                system: 'private bedrock system',
                context: 'private context',
                examples: [{ input: { content: 'a' }, output: { content: 'b' } }],
                greeting: 'Hello',
              },
            },
          ],
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.modelSpecs.list[0].preset).toEqual({
        endpoint: 'openAI',
        model: 'gpt-4o',
        greeting: 'Hello',
      });
      /** Narrowed to the boolean the chat badge seeds from — an absent field is
       *  indistinguishable from `skills: false` — while the names stay server-side. */
      expect(response.body.modelSpecs.list[0].skills).toBe(true);
      expect(JSON.stringify(response.body.modelSpecs.list[0])).not.toContain('private-skill');
    });

    it('should include full interface config', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toEqual(baseAppConfig.interfaceConfig);
    });

    it('delivers the configured steer arm confirmation timeout to authenticated clients', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: {
          ...baseAppConfig.interfaceConfig,
          steerArmConfirmationTimeoutMs: 30_000,
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(200);
      expect(response.body.interface.steerArmConfirmationTimeoutMs).toBe(30_000);
    });

    it('should include authenticated-only env var fields', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.SANDPACK_BUNDLER_URL = 'https://bundler.test';
      process.env.SANDPACK_STATIC_BUNDLER_URL = 'https://static-bundler.test';
      process.env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES = '5000000';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.bundlerURL).toBe('https://bundler.test');
      expect(response.body.staticBundlerURL).toBe('https://static-bundler.test');
      expect(response.body.conversationImportMaxFileSize).toBe(5000000);
    });

    it('should advertise Insights only when ENABLE_INSIGHTS is enabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      let response = await request(app).get('/api/config');
      expect(response.body.insightsEnabled).toBe(false);

      process.env.ENABLE_INSIGHTS = 'true';
      response = await request(app).get('/api/config');
      expect(response.body.insightsEnabled).toBe(true);
    });

    describe('pull requests', () => {
      const savedEnv = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
      beforeEach(() => {
        delete process.env.GITHUB_TOKEN;
        delete process.env.GH_TOKEN;
        delete process.env.GITHUB_PULL_REQUEST_TOKEN;
      });
      afterEach(() => {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });

      it.each([
        ['unset', undefined, 'tok', false],
        ['switched off', { enabled: false, allowAllRepositories: true }, 'tok', false],
        ['scoped but without any token', { allowAllRepositories: true }, undefined, false],
        ['a token but no repository scope', { enabled: true }, 'tok', false],
        ['scoped with a token, no enabled switch', { allowAllRepositories: true }, 'tok', true],
        ['listed repositories with a token', { allowedRepositories: ['o/r'] }, 'tok', true],
      ])(
        'should advertise pull requests only when they can work (%s)',
        async (_label, pullRequests, token, expected) => {
          if (token) process.env.GITHUB_TOKEN = token;
          mockGetAppConfig.mockResolvedValue({
            ...baseAppConfig,
            endpoints: { agents: pullRequests ? { pullRequests } : {} },
          });
          const response = await request(createApp(mockUser)).get('/api/config');
          expect(response.body.pullRequestsEnabled).toBe(expected);
          /** The batch route's version rides with the flag, so a client never sees one without the other. */
          if (expected) {
            expect(response.body.pullRequestsBatchVersion).toBe(1);
            expect(response.body.pullRequestsMaxConcurrentLookups).toBe(4);
          } else {
            expect(response.body).not.toHaveProperty('pullRequestsBatchVersion');
            expect(response.body).not.toHaveProperty('pullRequestsMaxConcurrentLookups');
          }
        },
      );

      it('advertises the configured lookup limit so a fallback client can keep to it', async () => {
        process.env.GITHUB_TOKEN = 'tok';
        mockGetAppConfig.mockResolvedValue({
          ...baseAppConfig,
          endpoints: {
            agents: { pullRequests: { allowAllRepositories: true, maxConcurrentLookups: 2 } },
          },
        });
        const response = await request(createApp(mockUser)).get('/api/config');
        expect(response.body.pullRequestsMaxConcurrentLookups).toBe(2);
      });

      it('should not advertise pull requests for a config with no endpoints', async () => {
        mockGetAppConfig.mockResolvedValue(baseAppConfig);
        const response = await request(createApp(mockUser)).get('/api/config');
        expect(response.body.pullRequestsEnabled).toBe(false);
      });

      it.each([
        ['no events section', undefined, false],
        ['events switched off', { enabled: false }, false],
        ['events switched on', { enabled: true }, true],
      ])('should say whether agent events are on (%s)', async (_label, events, expected) => {
        mockGetAppConfig.mockResolvedValue({
          ...baseAppConfig,
          endpoints: { agents: events ? { events } : {} },
        });
        const response = await request(createApp(mockUser)).get('/api/config');
        expect(response.body.agentEventsEnabled).toBe(expected);
      });
    });

    /** A held-capability set that grants connection access and prompt-sync manage access. */
    const fullLangfuseAccess = () =>
      new Set([
        SystemCapabilities.ACCESS_ADMIN,
        SystemCapabilities.MANAGE_CONFIGS,
        configCapability('langfuse'),
        SystemCapabilities.MANAGE_PROMPTS,
      ]);

    it('should advertise Langfuse fanout only when the toggle and collector URL are configured', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      const app = createApp(mockUser);

      let response = await request(app).get('/api/config');
      expect(response.body.langfuseFanoutEnabled).toBe(false);
      expect(response.body.langfuseConnectionAccess).toBe(true);

      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = '   ';
      response = await request(app).get('/api/config');
      expect(response.body.langfuseFanoutEnabled).toBe(false);
      expect(response.body.langfuseConnectionAccess).toBe(true);

      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      response = await request(app).get('/api/config');
      expect(response.body.langfuseFanoutEnabled).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(true);
    });

    it('hides Langfuse connection access when tenant export is emergency-disabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED = 'true';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseFanoutEnabled).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(mockGetHeldCapabilities).not.toHaveBeenCalled();
    });

    it('advertises Langfuse connection access from capabilities rather than the user role', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.TENANT_ISOLATION_STRICT = 'true';
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      const app = createApp({ ...mockUser, role: 'DELEGATED_ADMIN' });

      mockGetHeldCapabilities.mockResolvedValue(
        new Set([SystemCapabilities.ACCESS_ADMIN, configCapability('langfuse')]),
      );
      let response = await request(app).get('/api/config');
      expect(response.body.langfuseConnectionAccess).toBe(true);

      mockGetHeldCapabilities.mockResolvedValue(new Set([SystemCapabilities.ACCESS_ADMIN]));
      response = await request(app).get('/api/config');
      expect(response.body.langfuseFanoutEnabled).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(false);
    });

    it('advertises prompt-sync manage access alongside connection access when the admin holds manage:prompts', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(true);
      expect(response.body.langfusePromptManageAccess).toBe(true);
      expect(mockGetHeldCapabilities).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([SystemCapabilities.MANAGE_PROMPTS]),
      );
    });

    it('withholds prompt-sync manage access when the admin lacks manage:prompts', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      const app = createApp(mockUser);

      mockGetHeldCapabilities.mockResolvedValue(
        new Set([SystemCapabilities.ACCESS_ADMIN, SystemCapabilities.MANAGE_CONFIGS]),
      );

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(true);
      expect(response.body.langfusePromptManageAccess).toBe(false);
    });

    it('withholds prompt-sync manage access when Langfuse connection access itself is unavailable, even if manage:prompts is held', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
      const app = createApp(mockUser);

      mockGetHeldCapabilities.mockResolvedValue(
        new Set([SystemCapabilities.ACCESS_ADMIN, SystemCapabilities.MANAGE_PROMPTS]),
      );

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(response.body.langfusePromptManageAccess).toBe(false);
      expect(mockGetHeldCapabilities).toHaveBeenCalledTimes(1);
    });

    it('withholds Langfuse connection access without admin access', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(new Set());
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(false);
    });

    it('advertises Langfuse connection access by default in single-tenant mode', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseFanoutEnabled).toBe(false);
      expect(response.body.langfuseConnectionAccess).toBe(true);
    });

    it('hides single-tenant connection settings when environment credentials are configured', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
      process.env.LANGFUSE_SECRET_KEY = 'sk-env';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(mockGetHeldCapabilities).not.toHaveBeenCalled();
    });

    it.each([
      ['LANGFUSE_TRACING_ENABLED', 'false'],
      ['LANGFUSE_SAMPLE_RATE', '0'],
    ])('hides Langfuse connection settings when %s=%s', async (key, value) => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      process.env[key] = value;
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(mockGetHeldCapabilities).not.toHaveBeenCalled();
    });

    it.each([
      ['environment credentials', { LANGFUSE_PUBLIC_KEY: 'pk-env', LANGFUSE_SECRET_KEY: 'sk-env' }],
      ['tracing disabled', { LANGFUSE_TRACING_ENABLED: 'false' }],
      ['zero sampling', { LANGFUSE_SAMPLE_RATE: '0' }],
      ['strict tenants without fanout', { TENANT_ISOLATION_STRICT: 'true' }],
      [
        'tenant export disabled',
        {
          LANGFUSE_FANOUT_ENABLED: 'true',
          LANGFUSE_FANOUT_COLLECTOR_URL: 'http://collector:4318',
          LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED: 'true',
        },
      ],
    ])('advertises prompt access with %s without advertising trace access', async (_mode, env) => {
      Object.assign(process.env, env, { LANGFUSE_PROMPT_SYNC_AVAILABLE: 'true' });
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(fullLangfuseAccess());
      const response = await request(createApp(mockUser)).get('/api/config');
      expect(response.status).toBe(200);
      expect(response.body.langfusePromptSyncAccess).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(response.body.langfusePromptManageAccess).toBe(true);
      expect(mockGetHeldCapabilities).toHaveBeenCalledTimes(1);
    });

    it.each([
      [false, true],
      [true, false],
    ])('requires admin=%s and Langfuse manage=%s for prompt access', async (admin, manage) => {
      process.env.LANGFUSE_PROMPT_SYNC_AVAILABLE = 'true';
      process.env.LANGFUSE_TRACING_ENABLED = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(
        new Set([
          ...(admin ? [SystemCapabilities.ACCESS_ADMIN] : []),
          ...(manage ? [configCapability('langfuse')] : []),
          SystemCapabilities.MANAGE_PROMPTS,
        ]),
      );
      const response = await request(createApp(mockUser)).get('/api/config');
      expect(response.body.langfusePromptSyncAccess).toBe(false);
      expect(response.body.langfuseConnectionAccess).toBe(false);
    });

    it('shows prompt settings without sync permission when tracing is disabled', async () => {
      process.env.LANGFUSE_PROMPT_SYNC_AVAILABLE = 'true';
      process.env.LANGFUSE_TRACING_ENABLED = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetHeldCapabilities.mockResolvedValue(
        new Set([SystemCapabilities.ACCESS_ADMIN, configCapability('langfuse')]),
      );

      const response = await request(createApp(mockUser)).get('/api/config');

      expect(response.body.langfusePromptSyncAccess).toBe(true);
      expect(response.body.langfuseConnectionAccess).toBe(false);
      expect(response.body.langfusePromptManageAccess).toBe(false);
    });

    it('advertises only user-provided archive key slots to signed-in users', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        ASSISTANTS_API_KEY: 'user_provided',
        ASSISTANTS_BASE_URL: 'user_provided',
        AZURE_ASSISTANTS_API_KEY: 'fixture-private-key',
        AZURE_ASSISTANTS_BASE_URL: 'https://private-archive.example.test/openai',
      });
      mockGetAppConfig.mockResolvedValue(baseAppConfig);

      const [guest, owner] = await Promise.all([
        request(createApp(null)).get('/api/config'),
        request(createApp(mockUser)).get('/api/config'),
      ]).finally(() => env.restore());

      expect(guest.status).toBe(200);
      expect(guest.body).not.toHaveProperty('archiveFileKeys');
      expect(owner.status).toBe(200);
      expect(owner.body.archiveFileKeys).toEqual([{ name: 'assistants', userProvideURL: true }]);
      expect(owner.text).not.toContain('fixture-private-key');
      expect(owner.text).not.toContain('private-archive.example.test');
    });

    it('should include post-login informational fields', async () => {
      process.env.ANALYTICS_GTM_ID = 'GTM-XYZ';
      process.env.CUSTOM_FOOTER = 'authenticated footer text';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).toHaveProperty('helpAndFaqURL');
      expect(response.body).toHaveProperty('sharedLinksEnabled');
      expect(response.body).toHaveProperty('publicSharedLinksEnabled');
      expect(response.body).toHaveProperty('showBirthdayIcon');
      expect(response.body).toHaveProperty('openidReuseTokens');
      expect(response.body.analyticsGtmId).toBe('GTM-XYZ');
      expect(response.body.customFooter).toBe('authenticated footer text');
    });

    it('should advertise CloudFront cookie refresh when signed-cookie mode is active', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetCloudFrontConfig.mockReturnValue({
        domain: 'https://cdn.example.com',
        imageSigning: 'cookies',
        cookieDomain: '.example.com',
        privateKey: 'test-private-key',
        keyPairId: 'K123ABC',
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.cloudFront).toEqual({
        cookieRefresh: {
          endpoint: '/api/auth/cloudfront/refresh',
          domain: 'https://cdn.example.com',
        },
      });
    });

    it('should omit CloudFront cookie refresh when signed-cookie mode is inactive', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetCloudFrontConfig.mockReturnValue({
        domain: 'https://cdn.example.com',
        imageSigning: 'url',
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('cloudFront');
    });

    it('should omit CloudFront cookie refresh when cookie mode cannot mint cookies', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockGetCloudFrontConfig.mockReturnValue({
        domain: 'https://cdn.example.com',
        imageSigning: 'cookies',
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('cloudFront');
    });

    it('should merge per-user balance override into config', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        balance: {
          enabled: true,
          startBalance: 50000,
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.balance).toEqual(
        expect.objectContaining({
          enabled: true,
          startBalance: 50000,
        }),
      );
    });

    it('should set allowAccountDeletion to false for authenticated users without ACCESS_ADMIN', async () => {
      process.env.ALLOW_ACCOUNT_DELETION = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(false);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowAccountDeletion).toBe(false);
      expect(mockHasCapability).toHaveBeenCalled();
    });

    it('should enable email changes by default for authenticated users', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowEmailChange).toBe(true);
    });

    it('says that background sign-in is offered only while it is on', async () => {
      const app = createApp(mockUser);
      for (const [enabled, expected] of [
        [true, true],
        [false, undefined],
      ]) {
        mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, backgroundSignIn: { enabled } });
        const response = await request(app).get('/api/config');
        expect(response.body.backgroundSignIn).toBe(expected);
      }
    });

    it('should disable email changes when ALLOW_EMAIL_CHANGE is false', async () => {
      process.env.ALLOW_EMAIL_CHANGE = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowEmailChange).toBe(false);
    });

    it('should override allowAccountDeletion to true for users with ACCESS_ADMIN capability', async () => {
      process.env.ALLOW_ACCOUNT_DELETION = 'false';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(true);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowAccountDeletion).toBe(true);
      expect(mockHasCapability).toHaveBeenCalled();
    });

    it('should not call hasCapability when allowAccountDeletion is already true', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.LANGFUSE_TRACING_ENABLED = 'false';
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.allowAccountDeletion).toBe(true);
      expect(mockHasCapability).not.toHaveBeenCalled();
    });

    it('should include adminPanelURL for users with ACCESS_ADMIN capability', async () => {
      process.env.ADMIN_PANEL_URL = 'https://admin.example.com';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(true);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.adminPanelURL).toBe('https://admin.example.com');
      expect(mockHasCapability).toHaveBeenCalled();
    });

    it('should omit adminPanelURL for authenticated users without ACCESS_ADMIN', async () => {
      process.env.ADMIN_PANEL_URL = 'https://admin.example.com';
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(false);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('adminPanelURL');
      expect(mockHasCapability).toHaveBeenCalled();
    });

    it('should omit adminPanelURL when ADMIN_PANEL_URL is not set', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockHasCapability.mockResolvedValue(true);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('adminPanelURL');
    });

    it('should return 500 when getAppConfig throws', async () => {
      mockGetAppConfig.mockRejectedValue(new Error('Config service failure'));
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.statusCode).toBe(500);
      expect(response.body).toHaveProperty('error');
      expect(mockGetAppConfig).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user123', failClosed: true }),
      );
    });
  });

  describe('endpointsDropParamsMap', () => {
    it('maps dropParams for array-configured custom endpoints', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          custom: [
            { name: 'custom-provider', dropParams: ['temperature', 'top_p'] },
            { name: 'no-drop-provider' },
          ],
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap).toEqual({
        'custom-provider': ['temperature', 'top_p'],
      });
    });

    it('normalizes an ollama custom endpoint name to lowercase', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          custom: [{ name: 'Ollama', dropParams: ['stop'] }],
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap).toEqual({ ollama: ['stop'] });
    });

    it('keeps azureOpenAI dropParams model-specific instead of merging across groups', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          azureOpenAI: {
            groupMap: {
              groupA: { dropParams: ['temperature'] },
              groupB: { dropParams: ['temperature', 'top_p'] },
            },
            modelGroupMap: {
              'model-a': { group: 'groupA' },
              'model-b': { group: 'groupB' },
            },
          },
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap.azureOpenAI).toEqual({
        'model-a': ['temperature'],
        'model-b': ['temperature', 'top_p'],
      });
    });

    it('excludes endpoints without dropParams and non-param endpoints like agents', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        endpoints: {
          custom: [{ name: 'no-drop-provider' }],
          azureOpenAI: {
            groupMap: { groupA: {} },
            modelGroupMap: { 'model-a': { group: 'groupA' } },
          },
          agents: [{ name: 'agents-provider', dropParams: ['temperature'] }],
        },
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap).toEqual({});
    });

    it('returns an empty map when appConfig has no endpoints', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.endpointsDropParamsMap).toEqual({});
    });
  });

  describe('buildInfo payload', () => {
    const populatedBuildInfo = {
      commit: 'abcdef1234567890abcdef1234567890abcdef12',
      commitShort: 'abcdef1',
      branch: 'dev',
      buildDate: '2026-04-20T12:00:00Z',
    };

    it('includes buildInfo in authenticated response when interface flag is not explicitly disabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockResolveBuildInfo.mockReturnValue(populatedBuildInfo);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body.buildInfo).toEqual(populatedBuildInfo);
    });

    it('omits buildInfo when interface.buildInfo is false', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { ...baseAppConfig.interfaceConfig, buildInfo: false },
      });
      mockResolveBuildInfo.mockReturnValue(populatedBuildInfo);
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('buildInfo');
    });

    it('omits buildInfo when all resolver fields are null', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockResolveBuildInfo.mockReturnValue({
        commit: null,
        commitShort: null,
        branch: null,
        buildDate: null,
      });
      const app = createApp(mockUser);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('buildInfo');
    });

    it('includes buildInfo in unauthenticated response when flag is not disabled', async () => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      mockResolveBuildInfo.mockReturnValue(populatedBuildInfo);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.buildInfo).toEqual(populatedBuildInfo);
    });

    it('omits buildInfo in unauthenticated response when interface.buildInfo is false', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { ...baseAppConfig.interfaceConfig, buildInfo: false },
      });
      mockResolveBuildInfo.mockReturnValue(populatedBuildInfo);
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body).not.toHaveProperty('buildInfo');
    });

    it('propagates interface.buildInfo=false in unauthenticated response so clients can hide About tab', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { ...baseAppConfig.interfaceConfig, buildInfo: false },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toBeDefined();
      expect(response.body.interface.buildInfo).toBe(false);
    });

    it('does not add interface.buildInfo=true to unauthenticated response (default stays implicit)', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { privacyPolicy: { externalUrl: 'https://x' }, buildInfo: true },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toBeDefined();
      expect(response.body.interface).not.toHaveProperty('buildInfo');
    });

    it('includes interface block with only buildInfo=false when nothing else is set', async () => {
      mockGetAppConfig.mockResolvedValue({
        ...baseAppConfig,
        interfaceConfig: { buildInfo: false },
      });
      const app = createApp(null);

      const response = await request(app).get('/api/config');

      expect(response.body.interface).toEqual({ buildInfo: false });
    });
  });
});

describe('passkey enrollment cap', () => {
  it('publishes the cap normalized from YAML only after authentication', async () => {
    const { AppService } = require('@librechat/data-schemas');
    const appConfig = await AppService({ config: { passkeys: { perUserMax: 2 } } });
    mockGetAppConfig.mockResolvedValue(appConfig);

    const authenticated = await request(createApp(mockUser)).get('/api/config');
    expect(authenticated.status).toBe(200);
    expect(authenticated.body.maxPasskeysPerUser).toBe(2);
    expect(mockGetAppConfig).toHaveBeenCalledWith(
      expect.objectContaining({ userId: mockUser.id, role: mockUser.role }),
    );

    const anonymous = await request(createApp()).get('/api/config');
    expect(anonymous.status).toBe(200);
    expect(anonymous.body).not.toHaveProperty('maxPasskeysPerUser');
  });
});

describe('chat list endpoint filter limit', () => {
  it('publishes the base config limits only after authentication', async () => {
    const { AppService } = require('@librechat/data-schemas');
    const baseConfig = await AppService({
      config: { conversationList: { maxEndpointFilters: 3, maxEndpointNameLength: 40 } },
    });
    mockGetAppConfig.mockResolvedValue(baseConfig);

    const authenticated = await request(createApp(mockUser)).get('/api/config');
    expect(authenticated.status).toBe(200);
    expect(authenticated.body.conversationListLimits).toEqual({
      maxEndpointFilters: 3,
      maxEndpointNameLength: 40,
    });
    expect(mockGetAppConfig).toHaveBeenCalledWith({ baseOnly: true });

    const anonymous = await request(createApp()).get('/api/config');
    expect(anonymous.status).toBe(200);
    expect(anonymous.body).not.toHaveProperty('conversationListLimits');
  });

  it('publishes the limits the list route enforces, not a principal override', async () => {
    const { AppService } = require('@librechat/data-schemas');
    const baseConfig = await AppService({
      config: { conversationList: { maxEndpointFilters: 2 } },
    });
    const mergedConfig = await AppService({
      config: { conversationList: { maxEndpointFilters: 9 } },
    });
    mockGetAppConfig.mockImplementation(async (options) =>
      options?.baseOnly === true ? baseConfig : mergedConfig,
    );

    const response = await request(createApp(mockUser)).get('/api/config');
    expect(response.body.conversationListLimits.maxEndpointFilters).toBe(2);
  });

  it('publishes the schema defaults for a deployment that sets none', async () => {
    const { AppService } = require('@librechat/data-schemas');
    mockGetAppConfig.mockResolvedValue(await AppService({ config: {} }));

    const response = await request(createApp(mockUser)).get('/api/config');
    expect(response.body.conversationListLimits).toEqual({
      maxEndpointFilters: 50,
      maxEndpointNameLength: 128,
    });
  });
});
