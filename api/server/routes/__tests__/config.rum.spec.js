jest.mock('~/cache/getLogStores');

const mockGetAppConfig = jest.fn();
jest.mock('~/server/services/Config/app', () => ({
  getAppConfig: (...args) => mockGetAppConfig(...args),
}));

jest.mock('~/server/services/Config/ldap', () => ({
  getLdapConfig: jest.fn(() => null),
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: jest.fn(),
}));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  getTenantId: jest.fn(() => undefined),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  getCloudFrontConfig: jest.fn(() => null),
}));

const request = require('supertest');
const express = require('express');
const configRoute = require('../config');

function createApp(user) {
  const app = express();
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
  interfaceConfig: { modelSelect: true },
  turnstileConfig: { siteKey: 'test-key' },
  modelSpecs: { list: [{ name: 'test-spec' }] },
};

const mockUser = {
  id: 'user123',
  role: 'USER',
  tenantId: undefined,
};

afterEach(() => {
  jest.resetAllMocks();
  delete process.env.RUM_ENABLED;
  delete process.env.RUM_PROVIDER;
  delete process.env.RUM_URL;
  delete process.env.RUM_PROXY_TARGET_URL;
  delete process.env.RUM_PROXY_AUTHORIZATION;
  delete process.env.RUM_SERVICE_NAME;
  delete process.env.RUM_AUTH_MODE;
  delete process.env.RUM_PUBLIC_TOKEN;
  delete process.env.RUM_TRACE_PROPAGATION_TARGETS;
  delete process.env.RUM_CONSOLE_CAPTURE;
  delete process.env.RUM_DISABLE_REPLAY;
  delete process.env.RUM_SESSION_REPLAY_ENABLED;
  delete process.env.RUM_ADVANCED_NETWORK_CAPTURE;
  delete process.env.RUM_SAMPLE_RATE;
  delete process.env.RUM_ENVIRONMENT;
  delete process.env.RUM_CLIENT_LOGS;
});

describe('GET /api/config RUM config', () => {
  it.each([null, mockUser])('serves separate YAML RUM/replay opt-ins for %p', async (user) => {
    mockGetAppConfig.mockResolvedValue({
      ...baseAppConfig,
      config: {
        telemetry: {
          rum: { enabled: true, sessionReplay: { enabled: true } },
        },
      },
    });
    process.env.RUM_ENABLED = 'false';
    process.env.RUM_AUTH_MODE = 'proxy';
    process.env.RUM_PROXY_TARGET_URL = 'http://otel-collector:4318';
    const response = await request(createApp(user)).get('/api/config');
    expect(response.body.rum).toMatchObject({
      enabled: true,
      sessionReplay: { enabled: true },
      disableReplay: false,
    });
  });

  it('lets YAML disable replay while RUM and client logs stay enabled', async () => {
    mockGetAppConfig.mockResolvedValue({
      ...baseAppConfig,
      config: {
        telemetry: {
          rum: { sessionReplay: { enabled: false } },
        },
      },
    });
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_SESSION_REPLAY_ENABLED = 'true';
    process.env.RUM_CLIENT_LOGS = 'true';
    process.env.RUM_AUTH_MODE = 'proxy';
    process.env.RUM_PROXY_TARGET_URL = 'http://otel-collector:4318';
    const response = await request(createApp(mockUser)).get('/api/config');
    expect(response.body.rum).toMatchObject({
      enabled: true,
      sessionReplay: { enabled: false },
      disableReplay: true,
      clientLogs: true,
    });
  });

  it('includes public-token RUM config when enabled with valid env', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_URL = 'https://rum.example.com';
    process.env.RUM_PUBLIC_TOKEN = 'public-token';
    process.env.RUM_TRACE_PROPAGATION_TARGETS =
      'https://app.example.com,https://api.openai.com,*,http://api.example.com';
    process.env.RUM_SAMPLE_RATE = '0.25';
    process.env.RUM_ENVIRONMENT = 'test';
    const app = createApp(null);

    const response = await request(app).get('/api/config');

    expect(response.body.rum).toEqual({
      provider: 'hyperdx',
      enabled: true,
      url: 'https://rum.example.com',
      serviceName: 'librechat-web',
      authMode: 'publicToken',
      publicToken: 'public-token',
      tracePropagationTargets: ['https://app.example.com', 'https://api.openai.com'],
      consoleCapture: false,
      disableReplay: true,
      sessionReplay: { enabled: false },
      advancedNetworkCapture: false,
      withholdMessageBodies: false,
      sampleRate: 0.25,
      environment: 'test',
      clientLogs: false,
    });
  });

  it('omits malformed RUM config', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_URL = 'not a url';
    process.env.RUM_PUBLIC_TOKEN = 'public-token';
    const app = createApp(null);

    const response = await request(app).get('/api/config');

    expect(response.body).not.toHaveProperty('rum');
  });

  it.each([null, mockUser])(
    'keeps proxy credentials out of startup config for %p',
    async (user) => {
      mockGetAppConfig.mockResolvedValue(baseAppConfig);
      process.env.RUM_ENABLED = 'true';
      process.env.RUM_AUTH_MODE = 'proxy';
      process.env.RUM_PROXY_TARGET_URL = 'http://otel-collector:4318';
      process.env.RUM_PROXY_AUTHORIZATION = 'server-only-ingestion-key';
      const app = createApp(user);

      const response = await request(app).get('/api/config');

      expect(JSON.stringify(response.body)).not.toContain('server-only-ingestion-key');
      expect(JSON.stringify(response.body)).not.toContain('otel-collector');
      expect(response.body.rum).toEqual({
        provider: 'hyperdx',
        enabled: true,
        url: '/api/rum',
        serviceName: 'librechat-web',
        authMode: 'proxy',
        consoleCapture: false,
        disableReplay: true,
        sessionReplay: { enabled: false },
        advancedNetworkCapture: false,
        withholdMessageBodies: false,
        clientLogs: false,
      });
    },
  );

  it('turns client logs on in proxy mode only when RUM_CLIENT_LOGS=true', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_AUTH_MODE = 'proxy';
    process.env.RUM_PROXY_TARGET_URL = 'http://otel-collector:4318';
    process.env.RUM_CLIENT_LOGS = 'true';

    const response = await request(createApp(mockUser)).get('/api/config');

    expect(response.body.rum).toEqual(expect.objectContaining({ clientLogs: true }));
  });

  it('omits proxy RUM config without a target collector URL', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_AUTH_MODE = 'proxy';
    const app = createApp(mockUser);

    const response = await request(app).get('/api/config');

    expect(response.body).not.toHaveProperty('rum');
  });

  it('omits RUM config when the URL contains credentials', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_URL = 'https://user:password@rum.example.com';
    process.env.RUM_PUBLIC_TOKEN = 'public-token';
    const app = createApp(null);

    const response = await request(app).get('/api/config');

    expect(response.body).not.toHaveProperty('rum');
  });

  it('allows IPv6 localhost HTTP RUM URLs in public-token mode', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_URL = 'http://[::1]:4318';
    process.env.RUM_PUBLIC_TOKEN = 'public-token';
    const app = createApp(null);

    const response = await request(app).get('/api/config');

    expect(response.body.rum?.url).toBe('http://[::1]:4318');
  });

  it('omits unsupported userJwt RUM config for authenticated users', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_URL = 'https://rum.example.com';
    process.env.RUM_AUTH_MODE = 'userJwt';
    const app = createApp(mockUser);

    const response = await request(app).get('/api/config');

    expect(response.body).not.toHaveProperty('rum');
  });

  it('omits unsupported userJwt RUM config for unauthenticated users', async () => {
    mockGetAppConfig.mockResolvedValue(baseAppConfig);
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_URL = 'https://rum.example.com';
    process.env.RUM_AUTH_MODE = 'userJwt';
    const app = createApp(null);

    const response = await request(app).get('/api/config');

    expect(response.body).not.toHaveProperty('rum');
  });

  it.each([
    [
      'active message redaction with default starters',
      { filters: { messages: { pii: { action: 'redact' } } } },
      true,
    ],
    [
      'active message redaction with explicit text field and custom pattern',
      {
        filters: {
          messages: {
            pii: {
              action: 'redact',
              fields: ['text'],
              starterPatterns: [],
              customPatterns: [
                { id: 'secret_pattern_id', label: 'Secret Pattern', regex: 'SEC-[0-9]+' },
              ],
            },
          },
        },
      },
      true,
    ],
    [
      'active message redaction in raw config fallback',
      {
        config: {
          filters: { messages: { pii: { action: 'redact', starterPatterns: ['email_address'] } } },
        },
      },
      true,
    ],
    ['no message filter', {}, false],
    ['message block action', { filters: { messages: { pii: { action: 'block' } } } }, false],
    ['message audit action', { filters: { messages: { pii: { action: 'audit' } } } }, false],
    ['message default action', { filters: { messages: { pii: {} } } }, false],
    [
      'message redact with no active patterns',
      { filters: { messages: { pii: { action: 'redact', starterPatterns: [] } } } },
      false,
    ],
    [
      'message redact without text field',
      { filters: { messages: { pii: { action: 'redact', fields: ['quote'] } } } },
      false,
    ],
    ['non-message redact', { filters: { prompts: { pii: { action: 'redact' } } } }, false],
    [
      'legacy messageFilter only',
      { messageFilter: { pii: { starterPatterns: ['sk_prefix'] } } },
      false,
    ],
  ])(
    'sets withholdMessageBodies for %s without exposing filter details',
    async (_name, patch, expected) => {
      process.env.RUM_ENABLED = 'true';
      process.env.RUM_AUTH_MODE = 'proxy';
      process.env.RUM_PROXY_TARGET_URL = 'http://otel-collector:4318';

      for (const user of [null, mockUser]) {
        mockGetAppConfig.mockResolvedValue({ ...baseAppConfig, ...patch });
        const response = await request(createApp(user)).get('/api/config');
        expect(response.status).toBe(200);
        expect(response.body.rum?.withholdMessageBodies).toBe(expected);
        expect(JSON.stringify(response.body)).not.toMatch(
          /secret_pattern_id|Secret Pattern|SEC-\[0-9\]\+|email_address|starterPatterns|customPatterns/,
        );
      }
    },
  );

  it('fails closed when pre-login config is absent and updates without stale values after config changes', async () => {
    process.env.RUM_ENABLED = 'true';
    process.env.RUM_AUTH_MODE = 'proxy';
    process.env.RUM_PROXY_TARGET_URL = 'http://otel-collector:4318';

    mockGetAppConfig.mockResolvedValueOnce(undefined);
    const unknown = await request(createApp(null)).get('/api/config');
    expect(unknown.body.rum?.withholdMessageBodies).toBe(true);

    mockGetAppConfig.mockResolvedValueOnce({
      ...baseAppConfig,
      filters: { messages: { pii: { action: 'redact' } } },
    });
    const enabled = await request(createApp(mockUser)).get('/api/config');
    expect(enabled.body.rum?.withholdMessageBodies).toBe(true);

    mockGetAppConfig.mockResolvedValueOnce({
      ...baseAppConfig,
      filters: { messages: { pii: { action: 'audit' } } },
    });
    const disabled = await request(createApp(mockUser)).get('/api/config');
    expect(disabled.body.rum?.withholdMessageBodies).toBe(false);
    expect(disabled.headers['x-rum-withhold-message-bodies']).toBeUndefined();

    process.env.RUM_ADVANCED_NETWORK_CAPTURE = 'true';
    mockGetAppConfig.mockResolvedValueOnce({
      ...baseAppConfig,
      interfaceConfig: { updateNotice: false },
      filters: { messages: { pii: { action: 'redact' } } },
    });
    const redactedHeader = await request(createApp(mockUser)).get('/api/config');
    expect(redactedHeader.headers['x-rum-withhold-message-bodies']).toBe('1');

    mockGetAppConfig.mockResolvedValueOnce({
      ...baseAppConfig,
      interfaceConfig: { updateNotice: false },
      filters: { messages: { pii: { action: 'audit' } } },
    });
    const unredactedHeader = await request(createApp(mockUser)).get('/api/config');
    expect(unredactedHeader.headers['x-rum-withhold-message-bodies']).toBe('0');

    mockGetAppConfig.mockResolvedValueOnce({
      ...baseAppConfig,
      config: { telemetry: { rum: { enabled: false } } },
      filters: { messages: { pii: { action: 'redact' } } },
    });
    const rumDisabledWithRedact = await request(createApp(mockUser)).get('/api/config');
    expect(rumDisabledWithRedact.body).not.toHaveProperty('rum');
    expect(rumDisabledWithRedact.headers['x-rum-withhold-message-bodies']).toBe('1');

    expect(
      configRoute.buildStartupPayload({
        ...baseAppConfig,
        filters: { messages: { pii: { action: 'redact' } } },
      }).rum?.withholdMessageBodies,
    ).toBe(true);
    expect(configRoute.buildStartupPayload(baseAppConfig).rum?.withholdMessageBodies).toBe(false);
  });
});
