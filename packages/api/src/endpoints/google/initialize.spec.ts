import { Providers, initializeModel } from '@librechat/agents';
import { AuthKeys, EModelEndpoint, ErrorTypes } from 'librechat-data-provider';
import type { GoogleClientOptions } from '@librechat/agents';
import type { EndpointDbMethods, ServerRequest } from '~/types';

const mockGetGoogleConfig = jest.fn(
  (_credentials?: unknown, _options?: unknown, _acceptRawApiKey?: unknown) => ({
    provider: Providers.VERTEXAI,
    llmConfig: { model: 'gemini-2.5-flash' },
  }),
);
const mockIsEnabled = jest.fn();
const mockLoadServiceKey = jest.fn();
const mockCheckUserKeyExpiry = jest.fn();

jest.mock('./llm', () => ({
  getGoogleConfig: (credentials: unknown, options: unknown, acceptRawApiKey?: unknown) =>
    mockGetGoogleConfig(credentials, options, acceptRawApiKey),
}));

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  isEnabled: (value: unknown) => mockIsEnabled(value),
  loadServiceKey: (keyPath: unknown) => mockLoadServiceKey(keyPath),
  checkUserKeyExpiry: (expiresAt: unknown, endpoint: unknown) =>
    mockCheckUserKeyExpiry(expiresAt, endpoint),
}));

import { initializeGoogle, resolveGoogleBaseURL, getGoogleReverseProxyUrl } from './initialize';
import { resolveConfigHeaders } from '~/utils/headers';

function createDb(): EndpointDbMethods {
  return {
    getUserKey: jest.fn().mockResolvedValue('user-google-key'),
    getUserKeyValues: jest.fn().mockResolvedValue({}),
  };
}

function createReq(): ServerRequest {
  return {
    body: {},
    config: {},
    user: { id: 'user-1' },
  } as ServerRequest;
}

function getGoogleConfigCall(): [Record<string, unknown>, Record<string, unknown>] {
  expect(mockGetGoogleConfig).toHaveBeenCalled();
  return mockGetGoogleConfig.mock.calls[0] as unknown as [
    Record<string, unknown>,
    Record<string, unknown>,
  ];
}

describe('initializeGoogle', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.GOOGLE_KEY;
    delete process.env.GOOGLE_REVERSE_PROXY;
    delete process.env.GOOGLE_AUTH_HEADER;
    delete process.env.GOOGLE_SERVICE_KEY_FILE;
    delete process.env.VERTEX_PROJECT_ID;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GCLOUD_PROJECT;
    delete process.env.GOOGLE_PROJECT_ID;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it.each([EModelEndpoint.google, Providers.VERTEXAI])(
    'carries configured rates into %s chat and Agent initialization',
    async (endpoint) => {
      process.env.GOOGLE_KEY = 'test-key';
      process.env.VERTEX_PROJECT_ID = 'test-project';
      mockLoadServiceKey.mockResolvedValue(null);
      mockGetGoogleConfig.mockImplementationOnce((credentials, options) =>
        jest.requireActual('./llm').getGoogleConfig(credentials, options),
      );
      const req = createReq();
      if (!req.config) throw new Error('Expected initialized test config');
      req.config.endpoints = {
        google: {
          tokenConfig: {
            'gemini-2.5-flash': { prompt: 0, completion: 0, cacheRead: 0 },
          },
        },
      };
      const result = await initializeGoogle({
        runtime: { appConfig: req.config, user: req.user, requestBody: {} },
        endpoint,
        model_parameters: { model: 'models/gemini-2.5-flash' },
        db: createDb(),
      });
      expect(result.endpointTokenConfig).toEqual({
        'models/gemini-2.5-flash': { prompt: 0, completion: 0, cacheRead: 0, read: 0 },
        'gemini-2.5-flash': { prompt: 0, completion: 0, cacheRead: 0, read: 0 },
      });
      expect(result.provider).toBe(
        endpoint === EModelEndpoint.google ? Providers.GOOGLE : Providers.VERTEXAI,
      );
    },
  );

  it.each(['google', 'all'])(
    'resolves %s agent headers after initialization without touching provider auth',
    async (endpoint) => {
      const apiKey = 'literal-${NOT_AN_ENV_VAR}-{{LIBRECHAT_AGENT_ID}}';
      process.env.GOOGLE_KEY = apiKey;
      process.env.GOOGLE_AUTH_HEADER = 'true';
      mockIsEnabled.mockImplementation((value) => value === 'true');
      mockGetGoogleConfig.mockImplementationOnce((credentials, options) =>
        jest.requireActual('./llm').getGoogleConfig(credentials, options),
      );
      const req = createReq();
      if (!req.config) throw new Error('Expected initialized test config');
      const configuredHeaders = { 'X-Agent-Id': '{{LIBRECHAT_AGENT_ID}}' };
      req.config.endpoints =
        endpoint === 'google'
          ? { google: { headers: configuredHeaders } }
          : { all: { headers: configuredHeaders } };
      const result = await initializeGoogle({
        req,
        endpoint: EModelEndpoint.google,
        model_parameters: { model: 'gemini-2.5-flash' },
        db: createDb(),
      });
      const headers = (result.llmConfig as { customHeaders?: Record<string, string> })
        .customHeaders;
      expect(headers?.['X-Agent-Id']).toBe('{{LIBRECHAT_AGENT_ID}}');
      expect(headers?.Authorization).toBe(`Bearer ${apiKey}`);
      resolveConfigHeaders({ llmConfig: result.llmConfig, agent: { id: 'agent_root' } });
      const resolved = (result.llmConfig as { customHeaders?: Record<string, string> })
        .customHeaders;
      expect(resolved?.['X-Agent-Id']).toBe('agent_root');
      expect(resolved?.Authorization).toBe(`Bearer ${apiKey}`);
    },
  );

  it.each([
    ['google', 'Authorization'],
    ['google', 'authorization'],
    ['all', 'Authorization'],
    ['all', 'authorization'],
  ])('resolves operator %s %s without provider-managed auth', async (endpoint, name) => {
    process.env.GOOGLE_KEY = 'test-key';
    mockIsEnabled.mockImplementation((value) => value === 'true');
    mockGetGoogleConfig.mockImplementationOnce((credentials, options) =>
      jest.requireActual('./llm').getGoogleConfig(credentials, options),
    );
    const req = createReq();
    if (!req.config) throw new Error('Expected initialized test config');
    const headers = { [name]: 'Bearer {{LIBRECHAT_USER_TENANT_ID}}/{{LIBRECHAT_AGENT_ID}}' };
    req.config.endpoints = endpoint === 'google' ? { google: { headers } } : { all: { headers } };
    const result = await initializeGoogle({
      req,
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });
    const runConfig = { ...result.llmConfig };
    resolveConfigHeaders({
      llmConfig: runConfig,
      tenantId: 'tenant-one',
      agent: { id: 'agent_root' },
    });
    expect((runConfig as { customHeaders?: Record<string, string> }).customHeaders?.[name]).toBe(
      'Bearer tenant-one/agent_root',
    );
  });

  it('forces Vertex AI ADC config and ignores GOOGLE_KEY for vertexai endpoint', async () => {
    process.env.GOOGLE_KEY = 'test-api-key';
    process.env.VERTEX_PROJECT_ID = 'fiery-catwalk-385918';
    mockLoadServiceKey.mockResolvedValue(null);

    const db = createDb();

    await initializeGoogle({
      req: createReq(),
      endpoint: Providers.VERTEXAI,
      model_parameters: { model: 'gemini-2.5-flash' },
      db,
    });

    expect(mockLoadServiceKey).toHaveBeenCalledTimes(1);
    expect(db.getUserKey).not.toHaveBeenCalled();
    expect(mockCheckUserKeyExpiry).not.toHaveBeenCalled();

    const [credentials, options] = getGoogleConfigCall();
    expect(credentials).toEqual({
      [AuthKeys.GOOGLE_SERVICE_KEY]: {},
    });
    expect(credentials).not.toHaveProperty(AuthKeys.GOOGLE_API_KEY);
    expect(options).toEqual(
      expect.objectContaining({
        forceVertex: true,
        projectId: 'fiery-catwalk-385918',
        modelOptions: { model: 'gemini-2.5-flash' },
      }),
    );
  });

  it('keeps Google API-key config for the google endpoint', async () => {
    process.env.GOOGLE_KEY = 'test-api-key';
    process.env.VERTEX_PROJECT_ID = 'fiery-catwalk-385918';

    await initializeGoogle({
      req: createReq(),
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });

    expect(mockLoadServiceKey).not.toHaveBeenCalled();

    const [credentials, options] = getGoogleConfigCall();
    expect(credentials).toEqual({
      [AuthKeys.GOOGLE_SERVICE_KEY]: {},
      [AuthKeys.GOOGLE_API_KEY]: 'test-api-key',
    });
    expect(options).toEqual(
      expect.objectContaining({
        forceVertex: false,
        projectId: undefined,
        modelOptions: { model: 'gemini-2.5-flash' },
      }),
    );
  });

  it('loads the stored API key when a resumed request omits expiry metadata', async () => {
    process.env.GOOGLE_KEY = 'user_provided';
    const db = createDb();

    await initializeGoogle({
      req: createReq(),
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db,
    });

    expect(db.getUserKey).toHaveBeenCalledWith({
      userId: 'user-1',
      name: EModelEndpoint.google,
    });
    expect(mockCheckUserKeyExpiry).not.toHaveBeenCalled();

    const [credentials] = getGoogleConfigCall();
    expect(credentials).toEqual({ [AuthKeys.GOOGLE_API_KEY]: 'user-google-key' });
  });

  it('rejects unsupported stored Google credential types at use time', async () => {
    process.env.GOOGLE_KEY = 'user_provided';
    const db = createDb();
    jest.mocked(db.getUserKey).mockResolvedValue(
      JSON.stringify({
        [AuthKeys.GOOGLE_SERVICE_KEY]: JSON.stringify({ type: 'authorized_user' }),
      }),
    );
    await expect(
      initializeGoogle({
        req: createReq(),
        endpoint: EModelEndpoint.google,
        model_parameters: { model: 'gemini-2.5-flash' },
        db,
      }),
    ).rejects.toThrow(ErrorTypes.INVALID_USER_KEY);
    expect(mockGetGoogleConfig).not.toHaveBeenCalled();
  });

  it.each([undefined, 'service_account'])(
    'uses only safe service-account fields for a stored Google key with type %s',
    async (type) => {
      process.env.GOOGLE_KEY = 'user_provided';
      const db = createDb();
      jest.mocked(db.getUserKey).mockResolvedValue(
        JSON.stringify({
          [AuthKeys.GOOGLE_SERVICE_KEY]: JSON.stringify({
            type,
            project_id: 'project',
            client_email: 'account@example.test',
            private_key: 'key',
            token_uri: 'https://custom.example.test',
            extra: 'ignored',
          }),
        }),
      );
      await initializeGoogle({
        req: createReq(),
        endpoint: EModelEndpoint.google,
        model_parameters: { model: 'gemini-2.5-flash' },
        db,
      });
      const [credentials] = getGoogleConfigCall();
      expect(credentials[AuthKeys.GOOGLE_SERVICE_KEY]).toEqual({
        type: 'service_account',
        project_id: 'project',
        client_email: 'account@example.test',
        private_key: 'key',
      });
    },
  );

  it('preserves API-key precedence when a stored Google key also has a service account', async () => {
    process.env.GOOGLE_KEY = 'user_provided';
    const db = createDb();
    jest.mocked(db.getUserKey).mockResolvedValue(
      JSON.stringify({
        [AuthKeys.GOOGLE_API_KEY]: 'saved-api-key',
        [AuthKeys.GOOGLE_SERVICE_KEY]: JSON.stringify({
          type: 'service_account',
          project_id: 'project',
          client_email: 'account@example.test',
          private_key: 'key',
        }),
      }),
    );
    mockGetGoogleConfig.mockImplementationOnce((credentials, options) =>
      jest.requireActual('./llm').getGoogleConfig(credentials, options),
    );
    const result = await initializeGoogle({
      req: createReq(),
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db,
    });
    expect(result.provider).toBe(Providers.GOOGLE);
    expect(result.llmConfig).toHaveProperty('apiKey', 'saved-api-key');
  });

  it('resolves configured headers at init (merged over endpoints.all) before getGoogleConfig', async () => {
    process.env.GOOGLE_KEY = 'test-api-key';

    const req = {
      body: { conversationId: 'convo-9' },
      user: { id: 'user-1' },
      config: {
        endpoints: {
          all: { headers: { 'X-Common': 'all', 'X-Override': 'all' } },
          [EModelEndpoint.google]: {
            headers: {
              'X-Override': 'google',
              'X-Conversation-Id': '{{LIBRECHAT_BODY_CONVERSATIONID}}',
              'X-User-Id': '{{LIBRECHAT_USER_ID}}',
            },
          },
        },
      },
    } as unknown as ServerRequest;

    await initializeGoogle({
      req,
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });

    const [, options] = getGoogleConfigCall();
    expect(options.headers).toEqual({
      'X-Common': 'all',
      'X-Override': 'google',
      'X-Conversation-Id': 'convo-9',
      'X-User-Id': 'user-1',
    });
  });

  it('passes endpoints.google.baseURL into llmConfig.baseUrl and the built Google client', async () => {
    process.env.GOOGLE_KEY = 'test-api-key';
    mockGetGoogleConfig.mockImplementationOnce((credentials, options) =>
      jest.requireActual('./llm').getGoogleConfig(credentials, options),
    );
    const req = createReq();
    if (!req.config) throw new Error('Expected initialized test config');
    req.config.endpoints = {
      [EModelEndpoint.google]: {
        baseURL: 'https://custom-google-proxy.example.test',
      },
    };

    const result = await initializeGoogle({
      req,
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });

    expect(result.llmConfig).toHaveProperty('baseUrl', 'https://custom-google-proxy.example.test');
    const client = initializeModel({
      provider: Providers.GOOGLE,
      clientOptions: result.llmConfig as GoogleClientOptions,
    }) as { transport?: { options?: { baseUrl?: string } } };
    expect(client.transport?.options?.baseUrl).toBe('https://custom-google-proxy.example.test');
  });

  it('prefers endpoints.google.baseURL over GOOGLE_REVERSE_PROXY and falls back when unset or blank', async () => {
    process.env.GOOGLE_KEY = 'test-api-key';
    process.env.GOOGLE_REVERSE_PROXY = 'https://env-google-proxy.example.test';
    mockGetGoogleConfig.mockImplementation((credentials, options) =>
      jest.requireActual('./llm').getGoogleConfig(credentials, options),
    );

    const withYaml = createReq();
    if (!withYaml.config) throw new Error('Expected initialized test config');
    withYaml.config.endpoints = {
      [EModelEndpoint.google]: { baseURL: '  https://yaml-google-proxy.example.test  ' },
    };
    const yamlResult = await initializeGoogle({
      req: withYaml,
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });
    expect(yamlResult.llmConfig).toHaveProperty(
      'baseUrl',
      'https://yaml-google-proxy.example.test',
    );

    const withBlankYaml = createReq();
    if (!withBlankYaml.config) throw new Error('Expected initialized test config');
    withBlankYaml.config.endpoints = {
      [EModelEndpoint.google]: { baseURL: '   ' },
    };
    const fallbackResult = await initializeGoogle({
      req: withBlankYaml,
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });
    expect(fallbackResult.llmConfig).toHaveProperty(
      'baseUrl',
      'https://env-google-proxy.example.test',
    );
  });

  it('expands env placeholders in endpoints.google.baseURL and fails closed when unresolved', async () => {
    process.env.GOOGLE_KEY = 'test-api-key';
    process.env.CUSTOM_GOOGLE_GATEWAY = 'https://expanded-gateway.example.test';
    process.env.CUSTOM_GOOGLE_PATH = 'v1/gemini';
    process.env.CREDS_KEY = '0123456789abcdef0123456789abcdef';
    mockGetGoogleConfig.mockImplementation((credentials, options) =>
      jest.requireActual('./llm').getGoogleConfig(credentials, options),
    );

    const expandedReq = createReq();
    if (!expandedReq.config) throw new Error('Expected initialized test config');
    expandedReq.config.endpoints = {
      [EModelEndpoint.google]: { baseURL: '${CUSTOM_GOOGLE_GATEWAY}' },
    };
    const expanded = await initializeGoogle({
      req: expandedReq,
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });
    expect(expanded.llmConfig).toHaveProperty('baseUrl', 'https://expanded-gateway.example.test');

    const compositeReq = createReq();
    if (!compositeReq.config) throw new Error('Expected initialized test config');
    compositeReq.config.endpoints = {
      [EModelEndpoint.google]: { baseURL: '${CUSTOM_GOOGLE_GATEWAY}/${CUSTOM_GOOGLE_PATH}' },
    };
    const composite = await initializeGoogle({
      req: compositeReq,
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });
    expect(composite.llmConfig).toHaveProperty(
      'baseUrl',
      'https://expanded-gateway.example.test/v1/gemini',
    );

    for (const unresolved of [
      '${UNSET_GOOGLE_GATEWAY}',
      '${CUSTOM_GOOGLE_GATEWAY}/${UNSET_GOOGLE_PATH}',
      '${CREDS_KEY}',
    ]) {
      const badReq = createReq();
      if (!badReq.config) throw new Error('Expected initialized test config');
      badReq.config.endpoints = {
        [EModelEndpoint.google]: { baseURL: unresolved },
      };
      await expect(
        initializeGoogle({
          req: badReq,
          endpoint: EModelEndpoint.google,
          model_parameters: { model: 'gemini-2.5-flash' },
          db: createDb(),
        }),
      ).rejects.toThrow('Missing Base URL for google.');
    }
  });

  it('resolves Google base URLs against an injected env without reading process.env', () => {
    process.env.CUSTOM_GOOGLE_GATEWAY = 'https://global-env.example.test';
    process.env.GOOGLE_REVERSE_PROXY = 'https://global-reverse.example.test';

    const injectedEnv = {
      CUSTOM_GOOGLE_GATEWAY: 'https://injected-gw.example.test',
      CUSTOM_GOOGLE_PATH: 'gemini-proxy',
      GOOGLE_REVERSE_PROXY: 'https://injected-reverse.example.test',
    };

    expect(
      resolveGoogleBaseURL('${CUSTOM_GOOGLE_GATEWAY}/${CUSTOM_GOOGLE_PATH}', injectedEnv),
    ).toBe('https://injected-gw.example.test/gemini-proxy');
    expect(getGoogleReverseProxyUrl(undefined, injectedEnv)).toBe(
      'https://injected-reverse.example.test',
    );
    expect(getGoogleReverseProxyUrl('${CUSTOM_GOOGLE_GATEWAY}', {})).toBe(
      '${CUSTOM_GOOGLE_GATEWAY}',
    );
  });
});

describe('initializeGoogle streamRate resolution', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GOOGLE_KEY = 'test-api-key';
  });

  async function initWithConfig(
    endpointsConfig: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const req = createReq();
    (req as unknown as { config: Record<string, unknown> }).config = {
      endpoints: endpointsConfig,
    };
    const result = await initializeGoogle({
      req,
      endpoint: EModelEndpoint.google,
      model_parameters: { model: 'gemini-2.5-flash' },
      db: createDb(),
    });
    return result.llmConfig as Record<string, unknown>;
  }

  it('wires the endpoint streamRate into llmConfig._lc_stream_delay', async () => {
    const llmConfig = await initWithConfig({ [EModelEndpoint.google]: { streamRate: 25 } });
    expect(llmConfig._lc_stream_delay).toBe(25);
  });

  it('preserves the endpoint streamRate when `endpoints.all` exists without one', async () => {
    const llmConfig = await initWithConfig({
      [EModelEndpoint.google]: { streamRate: 25 },
      all: { activityLabel: true },
    });
    expect(llmConfig._lc_stream_delay).toBe(25);
  });

  it('lets `endpoints.all.streamRate` override the endpoint value', async () => {
    const llmConfig = await initWithConfig({
      [EModelEndpoint.google]: { streamRate: 25 },
      all: { streamRate: 10 },
    });
    expect(llmConfig._lc_stream_delay).toBe(10);
  });

  it('lets `endpoints.all.streamRate: 0` disable smoothing explicitly', async () => {
    const llmConfig = await initWithConfig({
      [EModelEndpoint.google]: { streamRate: 25 },
      all: { streamRate: 0 },
    });
    expect(llmConfig._lc_stream_delay).toBe(0);
  });

  it('leaves the delay unset when neither level configures a streamRate', async () => {
    const llmConfig = await initWithConfig({ all: { activityLabel: true } });
    expect(llmConfig._lc_stream_delay).toBeUndefined();
  });
});
