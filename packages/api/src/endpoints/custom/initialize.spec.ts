import { HumanMessage } from '@langchain/core/messages';
import { Providers, getChatModelClass } from '@librechat/agents';
import { AuthType, ErrorTypes, EModelEndpoint } from 'librechat-data-provider';
import type { BaseInitializeParams } from '~/types';

const mockValidateEndpointURL = jest.fn();
const mockCreateSSRFSafeUndiciConnect = jest.fn(
  (_allowedAddresses?: string[] | null, _port?: string | number | null) => ({
    lookup: jest.fn(),
  }),
);
jest.mock('~/auth', () => ({
  validateEndpointURL: (...args: unknown[]) => mockValidateEndpointURL(...args),
  createSSRFSafeUndiciConnect: (
    ...args: [allowedAddresses?: string[] | null, port?: string | number | null]
  ) => mockCreateSSRFSafeUndiciConnect(...args),
}));

const mockGetOpenAIConfig = jest.fn().mockReturnValue({
  llmConfig: { model: 'test-model' },
  configOptions: {},
});
jest.mock('~/endpoints/openai/config', () => ({
  getOpenAIConfig: (...args: unknown[]) => mockGetOpenAIConfig(...args),
}));

jest.mock('~/endpoints/models', () => ({
  fetchModels: jest.fn(),
}));

jest.mock('~/cache', () => ({
  standardCache: jest.fn(() => ({ get: jest.fn().mockResolvedValue(null) })),
  tokenConfigCache: jest.fn(() => ({ get: jest.fn().mockResolvedValue(null), set: jest.fn() })),
}));

jest.mock('~/utils', () => ({
  isUserProvided: (val: string) => val === 'user_provided',
  checkUserKeyExpiry: jest.fn(),
  resolveHeaders: ({ headers }: { headers?: Record<string, string> }) => ({ ...headers }),
  applyAxiosProxyConfig: jest.fn(),
}));

const mockGetCustomEndpointConfig = jest.fn();
jest.mock('~/app/config', () => ({
  getCustomEndpointConfig: (...args: unknown[]) => mockGetCustomEndpointConfig(...args),
}));

import {
  usesFetchedTokenConfig,
  getTokenConfigKey,
  initializeCustom,
  toFreeTokenConfig,
} from './initialize';
import { SCOPED_TOKEN_CONFIG_KEY_PREFIX } from '../keys';

function createParams(overrides: {
  apiKey?: string;
  baseURL?: string;
  userBaseURL?: string;
  userApiKey?: string;
  expiresAt?: string;
  headers?: Record<string, string>;
}): BaseInitializeParams {
  const { apiKey = 'sk-test-key', baseURL = 'https://api.example.com/v1' } = overrides;

  mockGetCustomEndpointConfig.mockReturnValue({
    apiKey,
    baseURL,
    models: {},
    headers: overrides.headers,
  });

  const db = {
    getUserKeyValues: jest.fn().mockResolvedValue({
      apiKey: overrides.userApiKey ?? 'sk-user-key',
      baseURL: overrides.userBaseURL ?? 'https://user-api.example.com/v1',
    }),
  } as unknown as BaseInitializeParams['db'];

  return {
    req: {
      user: { id: 'user-1' },
      body: { key: overrides.expiresAt ?? '2099-01-01' },
      config: {},
    } as unknown as BaseInitializeParams['req'],
    endpoint: 'test-custom',
    model_parameters: { model: 'gpt-4' },
    db,
  };
}

describe('initializeCustom – Agents API user key resolution', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should fetch user key even when expiresAt is not in request body (Agents API flow)', async () => {
    const { checkUserKeyExpiry } = jest.requireMock('~/utils');
    const params = createParams({
      apiKey: AuthType.USER_PROVIDED,
      baseURL: 'https://api.example.com/v1',
      userApiKey: 'sk-user-key',
    });
    // Simulate Agents API request body (no `key` field)
    params.req.body = { model: 'agent_123' };

    await initializeCustom(params);

    expect(params.db.getUserKeyValues).toHaveBeenCalledWith({
      userId: 'user-1',
      name: 'test-custom',
    });
    expect(checkUserKeyExpiry).not.toHaveBeenCalled();
    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'sk-user-key',
      expect.any(Object),
      'test-custom',
    );
  });

  it('should fetch user key for user-provided URL without expiresAt (Agents API flow)', async () => {
    const { checkUserKeyExpiry } = jest.requireMock('~/utils');
    const params = createParams({
      apiKey: 'sk-system-key',
      baseURL: AuthType.USER_PROVIDED,
      userBaseURL: 'https://user-api.example.com/v1',
    });
    params.req.body = { model: 'agent_123' };

    await initializeCustom(params);

    expect(params.db.getUserKeyValues).toHaveBeenCalledWith({
      userId: 'user-1',
      name: 'test-custom',
    });
    expect(checkUserKeyExpiry).not.toHaveBeenCalled();
    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'sk-user-key',
      expect.any(Object),
      'test-custom',
    );
  });

  it('should still check key expiry when expiresAt is provided (UI flow)', async () => {
    const { checkUserKeyExpiry } = jest.requireMock('~/utils');
    const params = createParams({
      apiKey: AuthType.USER_PROVIDED,
      baseURL: 'https://api.example.com/v1',
      userApiKey: 'sk-user-key',
      expiresAt: '2099-01-01',
    });

    await initializeCustom(params);

    expect(checkUserKeyExpiry).toHaveBeenCalledWith('2099-01-01', 'test-custom');
    expect(params.db.getUserKeyValues).toHaveBeenCalled();
  });

  it('should throw EXPIRED_USER_KEY when expiresAt is expired', async () => {
    const { checkUserKeyExpiry } = jest.requireMock('~/utils');
    checkUserKeyExpiry.mockImplementationOnce(() => {
      throw new Error(JSON.stringify({ type: ErrorTypes.EXPIRED_USER_KEY }));
    });

    const params = createParams({
      apiKey: AuthType.USER_PROVIDED,
      baseURL: 'https://api.example.com/v1',
      userApiKey: 'sk-user-key',
      expiresAt: '2020-01-01',
    });

    await expect(initializeCustom(params)).rejects.toThrow(ErrorTypes.EXPIRED_USER_KEY);
    expect(params.db.getUserKeyValues).not.toHaveBeenCalled();
  });

  it('should NOT call getUserKeyValues when key and URL are system-defined', async () => {
    const params = createParams({
      apiKey: 'sk-system-key',
      baseURL: 'https://api.provider.com/v1',
    });

    await initializeCustom(params);

    expect(params.db.getUserKeyValues).not.toHaveBeenCalled();
  });
});

describe('initializeCustom – OpenAI-compatible header forwarding', () => {
  const userControlledHeaderCases: Array<{
    headerType: string;
    headers: Record<string, string>;
  }> = [
    {
      headerType: 'Authorization',
      headers: { Authorization: 'Bearer static-gateway-token' },
    },
    {
      headerType: 'env-secret',
      headers: { 'X-Env-Secret': '${GATEWAY_SECRET}' },
    },
    {
      headerType: 'user-placeholder',
      headers: { 'X-User-Email': '{{LIBRECHAT_USER_EMAIL}}' },
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('forwards Agent model transport timeout policy', async () => {
    const params = createParams({
      apiKey: 'sk-system-key',
      baseURL: 'https://gateway.example.com/v1',
    });
    (params.req.config as { endpoints: Record<string, unknown> }).endpoints = {
      agents: {
        modelResponseBodyTimeoutMs: 1_800_000,
        modelResponseHeadersTimeoutMs: 120_000,
      },
    };

    await initializeCustom(params);

    const clientOptions = mockGetOpenAIConfig.mock.calls[0][1] as {
      transportTimeouts?: { bodyTimeout: number; headersTimeout: number };
    };
    expect(clientOptions.transportTimeouts).toEqual({
      bodyTimeout: 1_800_000,
      headersTimeout: 120_000,
    });
  });

  it('preserves configured headers for admin-trusted base URLs', async () => {
    const headers = {
      Authorization: 'Bearer static-gateway-token',
      'X-Env-Secret': '${GATEWAY_SECRET}',
      'X-User-Email': '{{LIBRECHAT_USER_EMAIL}}',
    };
    const params = createParams({
      apiKey: 'sk-system-key',
      baseURL: 'https://gateway.example.com/v1',
      headers,
    });

    await initializeCustom(params);

    const clientOptions = mockGetOpenAIConfig.mock.calls[0][1] as {
      headers?: Record<string, string>;
    };
    expect(clientOptions.headers).toEqual(headers);
  });

  it('uses the user API key when the user supplies the base URL', async () => {
    const params = createParams({
      apiKey: 'sk-system-key',
      baseURL: AuthType.USER_PROVIDED,
      userApiKey: 'sk-user-owned-key',
      userBaseURL: 'https://user-controlled.example.com/v1',
    });

    await initializeCustom(params);

    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'sk-user-owned-key',
      expect.any(Object),
      'test-custom',
    );
    expect(mockGetOpenAIConfig).not.toHaveBeenCalledWith(
      'sk-system-key',
      expect.any(Object),
      'test-custom',
    );
  });

  it('throws NO_USER_KEY when the user supplies the base URL without an API key', async () => {
    const params = createParams({
      apiKey: 'sk-system-key',
      baseURL: AuthType.USER_PROVIDED,
      userApiKey: '',
      userBaseURL: 'https://user-controlled.example.com/v1',
    });

    await expect(initializeCustom(params)).rejects.toThrow(ErrorTypes.NO_USER_KEY);
    expect(mockGetOpenAIConfig).not.toHaveBeenCalled();
  });

  it.each(userControlledHeaderCases)(
    'withholds configured $headerType headers when the user supplies the base URL',
    async ({ headers }) => {
      const params = createParams({
        apiKey: 'sk-system-key',
        baseURL: AuthType.USER_PROVIDED,
        userBaseURL: 'https://user-controlled.example.com/v1',
        headers,
      });

      await initializeCustom(params);

      const clientOptions = mockGetOpenAIConfig.mock.calls[0][1] as {
        headers?: Record<string, string>;
      };
      expect(clientOptions.headers).toBeUndefined();
    },
  );
});

describe('initializeCustom – SSRF guard wiring', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should call validateEndpointURL when baseURL is user_provided', async () => {
    const params = createParams({
      apiKey: 'sk-test-key',
      baseURL: AuthType.USER_PROVIDED,
      userBaseURL: 'https://user-api.example.com/v1',
      expiresAt: '2099-01-01',
    });

    await initializeCustom(params);

    expect(mockValidateEndpointURL).toHaveBeenCalledTimes(1);
    expect(mockValidateEndpointURL).toHaveBeenCalledWith(
      'https://user-api.example.com/v1',
      'test-custom',
      undefined,
    );
  });

  it('should NOT call validateEndpointURL when baseURL is system-defined', async () => {
    const params = createParams({
      apiKey: 'sk-test-key',
      baseURL: 'https://api.provider.com/v1',
    });

    await initializeCustom(params);

    expect(mockValidateEndpointURL).not.toHaveBeenCalled();
  });

  it('should propagate SSRF rejection from validateEndpointURL', async () => {
    mockValidateEndpointURL.mockRejectedValueOnce(
      new Error('Base URL for test-custom targets a restricted address.'),
    );

    const params = createParams({
      apiKey: 'sk-test-key',
      baseURL: AuthType.USER_PROVIDED,
      userBaseURL: 'http://169.254.169.254/latest/meta-data/',
      expiresAt: '2099-01-01',
    });

    await expect(initializeCustom(params)).rejects.toThrow('targets a restricted address');
    expect(mockGetOpenAIConfig).not.toHaveBeenCalled();
  });
});

describe('initializeCustom – token-config fetch header forwarding', () => {
  const { fetchModels } = jest.requireMock('~/endpoints/models');

  function createTokenConfigParams(overrides: {
    provider?: EModelEndpoint.anthropic;
    apiKey?: string;
    baseURL?: string;
    userBaseURL?: string;
    headers?: Record<string, string>;
    tenantId?: string;
    fetchTimeoutMs?: number;
  }): BaseInitializeParams {
    const { apiKey = 'sk-test-key', baseURL = 'https://openrouter.ai/api/v1' } = overrides;

    mockGetCustomEndpointConfig.mockReturnValue({
      apiKey,
      baseURL,
      models: { fetch: true, fetchTimeoutMs: overrides.fetchTimeoutMs },
      headers: overrides.headers,
      provider: overrides.provider,
    });

    const db = {
      getUserKeyValues: jest.fn().mockResolvedValue({
        apiKey: 'sk-user-key',
        baseURL: overrides.userBaseURL ?? 'https://user-api.example.com/v1',
      }),
    } as unknown as BaseInitializeParams['db'];

    return {
      req: {
        user: { id: 'user-1', email: 'user@example.com', tenantId: overrides.tenantId },
        body: { key: '2099-01-01' },
        config: {},
      } as unknown as BaseInitializeParams['req'],
      // openrouter is in FetchTokenConfig, so the fetchModels call is reached
      endpoint: 'openrouter',
      model_parameters: { model: 'gpt-4' },
      db,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    fetchModels.mockReset().mockResolvedValue([]);
  });

  it('remembers a failed fetch, and uses the config a later success stores', async () => {
    const { tokenConfigCache } = jest.requireMock('~/cache');
    const entries = new Map<string, unknown>();
    tokenConfigCache.mockReturnValue({
      get: async (key: string) => entries.get(key),
      set: async (key: string, value: unknown) => entries.set(key, value),
    });
    const { signal } = new AbortController();
    const params = () => ({ ...createTokenConfigParams({}), signal });

    await initializeCustom(params());
    await initializeCustom(params());

    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ signal }));

    const config = { 'gpt-4': { prompt: 1, completion: 2, context: 1000 } };
    entries.set(fetchModels.mock.calls[0][0].tokenKey, config);

    await expect(initializeCustom(params())).resolves.toMatchObject({
      endpointTokenConfig: config,
    });
    tokenConfigCache.mockImplementation(() => ({
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn(),
    }));
  });

  it('forwards the native provider to token-config discovery', async () => {
    await initializeCustom(
      createTokenConfigParams({
        provider: EModelEndpoint.anthropic,
        baseURL: 'https://api.anthropic.com',
      }),
    );
    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: EModelEndpoint.anthropic,
        baseURL: 'https://api.anthropic.com',
      }),
    );
  });

  it('forwards models.fetchTimeoutMs to fetchModels during token-config discovery', async () => {
    await initializeCustom(
      createTokenConfigParams({
        baseURL: 'https://openrouter.ai/api/v1',
        fetchTimeoutMs: 20000,
      }),
    );

    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'openrouter',
        timeout: 20000,
      }),
    );
  });

  it('forwards configured headers and user object to fetchModels for admin-trusted base URL', async () => {
    const headers = {
      Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}',
      'X-User-Email': '{{LIBRECHAT_USER_EMAIL}}',
    };
    const params = createTokenConfigParams({
      apiKey: 'sk-test-key',
      baseURL: 'https://openrouter.ai/api/v1',
      headers,
    });

    await initializeCustom(params);

    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'openrouter',
        headers,
        userObject: params.req.user,
        baseURLIsUserProvided: false,
      }),
    );
  });

  it('drops headers when base URL is user-provided (token leak guard)', async () => {
    const headers = {
      Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}',
    };
    const params = createTokenConfigParams({
      apiKey: 'sk-test-key',
      baseURL: AuthType.USER_PROVIDED,
      userBaseURL: 'https://user-controlled.example.com/v1',
      headers,
    });

    await initializeCustom(params);

    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'openrouter',
        apiKey: 'sk-user-key',
        headers: undefined,
        userObject: params.req.user,
        baseURLIsUserProvided: true,
      }),
    );
  });

  it('uses the unscoped endpoint tokenKey when no user-bound headers are configured', async () => {
    const params = createTokenConfigParams({
      apiKey: 'sk-test-key',
      baseURL: 'https://openrouter.ai/api/v1',
    });

    await initializeCustom(params);

    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'openrouter',
        tokenKey: 'openrouter',
        headers: undefined,
      }),
    );
  });

  it('tenant-scopes the tokenKey when a tenant id is present', async () => {
    const params = createTokenConfigParams({
      apiKey: 'sk-test-key',
      baseURL: 'https://openrouter.ai/api/v1',
      tenantId: 'tenant-a',
    });

    await initializeCustom(params);

    const tokenKey = fetchModels.mock.calls[0][0].tokenKey;
    expect(fetchModels.mock.calls[0][0].name).toBe('openrouter');
    expect(tokenKey.startsWith(SCOPED_TOKEN_CONFIG_KEY_PREFIX)).toBe(true);
    expect(tokenKey).not.toBe('tenant:tenant-a:openrouter');
  });

  it('user-scopes the tokenKey when headers will be forwarded (admin-trusted base URL)', async () => {
    const params = createTokenConfigParams({
      apiKey: 'sk-test-key',
      baseURL: 'https://openrouter.ai/api/v1',
      headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}' },
    });

    await initializeCustom(params);

    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenKey: 'openrouter:user-1',
      }),
    );
  });

  it('does NOT user-scope the tokenKey when headers are dropped (user-provided base URL)', async () => {
    const params = createTokenConfigParams({
      apiKey: 'sk-test-key',
      baseURL: AuthType.USER_PROVIDED,
      userBaseURL: 'https://user-controlled.example.com/v1',
      headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}' },
    });

    await initializeCustom(params);

    // baseURL is user-provided so tokenKey is already user-scoped via the
    // existing rule, not via the new headers signal. Either way the value
    // should be the user-scoped key.
    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenKey: 'openrouter:user-1',
        headers: undefined,
      }),
    );
  });

  it('uses a static tokenConfig for billing and skips the model fetch', async () => {
    const tokenConfig = {
      'gpt-4': {
        prompt: 1.5,
        completion: 4.5,
        context: 32000,
        cacheRead: 0.3,
        cacheWrite: 1.8,
        cacheWrite1h: 2.9,
      },
    };
    mockGetCustomEndpointConfig.mockReturnValue({
      apiKey: 'sk-test-key',
      baseURL: 'https://openrouter.ai/api/v1',
      models: { fetch: true },
      tokenConfig,
    });

    const params: BaseInitializeParams = {
      req: {
        user: { id: 'user-1', email: 'user@example.com' },
        body: { key: '2099-01-01' },
        config: {},
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'openrouter',
      model_parameters: { model: 'gpt-4' },
      db: {
        getUserKeyValues: jest.fn(),
      } as unknown as BaseInitializeParams['db'],
    };

    const result = (await initializeCustom(params)) as {
      endpointTokenConfig?: Record<string, Record<string, number>>;
    };

    expect(fetchModels).not.toHaveBeenCalled();
    /** Original rates pass through, plus the billing-shape cache keys so
     *  getCacheMultiplier (which reads `write`/`read`) finds them */
    expect(result.endpointTokenConfig?.['gpt-4']).toEqual({
      prompt: 1.5,
      completion: 4.5,
      context: 32000,
      cacheRead: 0.3,
      cacheWrite: 1.8,
      cacheWrite1h: 2.9,
      write: 1.8,
      write1h: 2.9,
      read: 0.3,
    });
  });

  it('sets wildcard zero rates without context when freeOfCharge is true', async () => {
    const local = {
      name: 'LocalOllama',
      apiKey: 'ollama',
      baseURL: 'http://localhost:11434/v1',
      models: { default: ['llama3'] },
      freeOfCharge: true,
    };
    mockGetCustomEndpointConfig.mockReturnValue(local);

    const params: BaseInitializeParams = {
      req: {
        user: { id: 'user-1', email: 'user@example.com' },
        body: {},
        config: { config: { endpoints: { custom: [local] } } },
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'LocalOllama',
      model_parameters: { model: 'llama3' },
      db: {
        getUserKeyValues: jest.fn(),
      } as unknown as BaseInitializeParams['db'],
    };

    const result = (await initializeCustom(params)) as {
      endpointTokenConfig?: Record<string, Record<string, number>>;
    };

    expect(fetchModels).not.toHaveBeenCalled();
    expect(result.endpointTokenConfig).toEqual({
      '*': {
        prompt: 0,
        completion: 0,
        write: 0,
        read: 0,
        write1h: 0,
        write12h: 0,
        cacheWrite: 0,
        cacheRead: 0,
        cacheWrite1h: 0,
      },
    });
    expect(result.endpointTokenConfig?.['*']).not.toHaveProperty('context');
  });

  it('preserves static tokenConfig context limits while zeroing rates when freeOfCharge is true', async () => {
    const local = {
      name: 'openrouter',
      apiKey: 'ollama',
      baseURL: 'http://localhost:11434/v1',
      models: { fetch: true },
      freeOfCharge: true,
      tokenConfig: {
        'llama3-custom': { prompt: 1, completion: 2, context: 131072 },
      },
    };
    mockGetCustomEndpointConfig.mockReturnValue(local);

    const params: BaseInitializeParams = {
      req: {
        user: { id: 'user-1', email: 'user@example.com' },
        body: {},
        config: { config: { endpoints: { custom: [local] } } },
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'openrouter',
      model_parameters: { model: 'llama3-custom' },
      db: {
        getUserKeyValues: jest.fn(),
      } as unknown as BaseInitializeParams['db'],
    };

    const result = (await initializeCustom(params)) as {
      endpointTokenConfig?: Record<string, Record<string, number>>;
    };

    expect(fetchModels).not.toHaveBeenCalled();
    expect(result.endpointTokenConfig?.['llama3-custom']).toEqual({
      prompt: 0,
      completion: 0,
      write: 0,
      read: 0,
      write1h: 0,
      write12h: 0,
      cacheWrite: 0,
      cacheRead: 0,
      cacheWrite1h: 0,
      context: 131072,
    });
    expect(result.endpointTokenConfig?.['*']).toMatchObject({ prompt: 0, completion: 0 });
    expect(result.endpointTokenConfig?.['*']).not.toHaveProperty('context');
  });

  it('preserves cached fetched context limits without mutating cache when freeOfCharge is true', async () => {
    const cached = {
      'openai/gpt-4o': { prompt: 2.5, completion: 10, context: 128000 },
    };
    const { tokenConfigCache } = jest.requireMock('~/cache');
    tokenConfigCache.mockReturnValueOnce({
      get: jest.fn().mockResolvedValue(cached),
    });
    mockGetCustomEndpointConfig.mockReturnValue({
      apiKey: 'sk-test-key',
      baseURL: 'https://openrouter.ai/api/v1',
      models: { fetch: true },
      freeOfCharge: true,
    });

    const params: BaseInitializeParams = {
      req: {
        user: { id: 'user-1', email: 'user@example.com' },
        body: {},
        config: {},
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'openrouter',
      model_parameters: { model: 'openai/gpt-4o' },
      db: {
        getUserKeyValues: jest.fn(),
      } as unknown as BaseInitializeParams['db'],
    };

    const result = (await initializeCustom(params)) as {
      endpointTokenConfig?: Record<string, Record<string, number>>;
    };

    expect(result.endpointTokenConfig?.['openai/gpt-4o']).toMatchObject({
      prompt: 0,
      completion: 0,
      context: 128000,
    });
    expect(result.endpointTokenConfig?.['*']).toMatchObject({ prompt: 0, completion: 0 });
    expect(cached['openai/gpt-4o']).toEqual({ prompt: 2.5, completion: 10, context: 128000 });
  });

  it('uses a structured-looking custom Anthropic key literally', async () => {
    const key = JSON.stringify({ GOOGLE_SERVICE_KEY: { project_id: 'project' } });
    mockGetCustomEndpointConfig.mockReturnValue({
      apiKey: key,
      baseURL: 'https://anthropic-proxy.example.com',
      provider: EModelEndpoint.anthropic,
    });
    const params: BaseInitializeParams = {
      req: {
        user: { id: 'user-1' },
        body: {},
        config: {},
      } as BaseInitializeParams['req'],
      endpoint: 'Claude-Proxy',
      model_parameters: { model: 'claude-sonnet-4-5' },
      db: { getUserKeyValues: jest.fn() } as unknown as BaseInitializeParams['db'],
    };
    const result = await initializeCustom(params);
    expect(result.llmConfig).toMatchObject({ apiKey: key });
    expect(result.llmConfig).not.toHaveProperty('createClient');
  });

  it('applies freeOfCharge to native Anthropic custom endpoints', async () => {
    mockGetCustomEndpointConfig.mockReturnValue({
      apiKey: 'sk-test-key',
      baseURL: 'https://anthropic-proxy.example.com',
      provider: EModelEndpoint.anthropic,
      freeOfCharge: true,
    });

    const params: BaseInitializeParams = {
      req: {
        user: { id: 'user-1', email: 'user@example.com' },
        body: { conversationId: 'convo-1' },
        config: {},
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'Claude-Free',
      model_parameters: { model: 'claude-sonnet-4-5' },
      db: {
        getUserKeyValues: jest.fn(),
      } as unknown as BaseInitializeParams['db'],
    };

    const result = (await initializeCustom(params)) as {
      endpointTokenConfig?: Record<string, Record<string, number>>;
    };

    expect(result.endpointTokenConfig?.['*']).toMatchObject({
      prompt: 0,
      completion: 0,
      write: 0,
      read: 0,
      write1h: 0,
      write12h: 0,
    });
  });

  it('drops wildcard context and omits context-less entries in toFreeTokenConfig', () => {
    const result = toFreeTokenConfig({
      '*': { prompt: 1, completion: 2, context: 4096 },
      'no-context': { prompt: 3, completion: 6 },
      'with-context': { prompt: 3, completion: 6, context: 64000 },
    });

    expect(result['*']).not.toHaveProperty('context');
    expect(result['no-context']).toBeUndefined();
    expect(result['with-context']).toMatchObject({ prompt: 0, completion: 0, context: 64000 });
  });

  it('applies freeOfCharge when API key and base URL are user-provided', async () => {
    mockGetCustomEndpointConfig.mockReturnValue({
      apiKey: AuthType.USER_PROVIDED,
      baseURL: AuthType.USER_PROVIDED,
      models: { default: ['llama3'] },
      freeOfCharge: true,
    });

    const params: BaseInitializeParams = {
      req: {
        user: { id: 'user-1', email: 'user@example.com' },
        body: { key: '2099-01-01' },
        config: {},
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'UserOllama',
      model_parameters: { model: 'llama3' },
      db: {
        getUserKeyValues: jest.fn().mockResolvedValue({
          apiKey: 'sk-user-key',
          baseURL: 'https://user-ollama.example.com/v1',
        }),
      } as unknown as BaseInitializeParams['db'],
    };

    const result = (await initializeCustom(params)) as {
      endpointTokenConfig?: Record<string, Record<string, number>>;
    };

    expect(result.endpointTokenConfig?.['*']).toMatchObject({ prompt: 0, completion: 0 });
    expect(result.endpointTokenConfig?.['*']).not.toHaveProperty('context');
  });

  it('still applies wildcard zero rates on a FetchTokenConfig endpoint when fetch yields no cached config', async () => {
    mockGetCustomEndpointConfig.mockReturnValue({
      apiKey: 'sk-test-key',
      baseURL: 'https://openrouter.ai/api/v1',
      models: { fetch: true },
      freeOfCharge: true,
    });

    const params: BaseInitializeParams = {
      req: {
        user: { id: 'user-1', email: 'user@example.com' },
        body: {},
        config: {},
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'openrouter',
      model_parameters: { model: 'openai/gpt-4o' },
      db: {
        getUserKeyValues: jest.fn(),
      } as unknown as BaseInitializeParams['db'],
    };

    const result = (await initializeCustom(params)) as {
      endpointTokenConfig?: Record<string, Record<string, number>>;
    };

    expect(fetchModels).toHaveBeenCalled();
    expect(result.endpointTokenConfig?.['*']).toMatchObject({
      prompt: 0,
      completion: 0,
      write: 0,
      read: 0,
    });
  });
});

describe('getTokenConfigKey – tenant fallback', () => {
  const endpointConfig = {
    apiKey: 'sk-test-key',
    baseURL: 'https://openrouter.ai/api/v1',
  };

  it('keeps legacy shared keys when tenant context is unavailable or empty', () => {
    const tenantIds = [undefined, null, '', '   '] as Array<string | null | undefined>;

    for (const tenantId of tenantIds) {
      expect(getTokenConfigKey(endpointConfig, 'openrouter', 'user-1', tenantId)).toBe(
        'openrouter',
      );
    }
  });

  it('keeps legacy user-scoped keys when tenant context is unavailable or empty', () => {
    const userScopedConfig = {
      ...endpointConfig,
      headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}' },
    };
    const tenantIds = [undefined, null, '', '   '] as Array<string | null | undefined>;

    for (const tenantId of tenantIds) {
      expect(getTokenConfigKey(userScopedConfig, 'openrouter', 'user-1', tenantId)).toBe(
        'openrouter:user-1',
      );
    }
  });

  it('adds tenant scope only when tenant context is non-empty', () => {
    const key = getTokenConfigKey(endpointConfig, 'openrouter', 'user-1', ' tenant-a ');

    expect(key.startsWith(SCOPED_TOKEN_CONFIG_KEY_PREFIX)).toBe(true);
    expect(key).not.toBe('tenant:tenant-a:openrouter');
    expect(key).not.toContain('openrouter');
    expect(key).not.toContain('tenant-a');
    expect(key).toBe(getTokenConfigKey(endpointConfig, 'openrouter', 'user-1', 'tenant-a'));
  });
});

describe('initializeCustom – native Anthropic provider', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function createAnthropicParams(
    config: Record<string, unknown>,
    model_parameters: Record<string, unknown> = { model: 'claude-sonnet-4-5' },
  ): BaseInitializeParams {
    mockGetCustomEndpointConfig.mockReturnValue(config);
    return {
      req: {
        user: { id: 'user-1', email: 'user@example.com' },
        body: { conversationId: 'convo-1' },
        config: {},
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'Claude-Compatible',
      model_parameters,
      db: {
        getUserKeyValues: jest.fn().mockResolvedValue({
          apiKey: 'sk-user-key',
          baseURL: 'https://user-controlled.example.com',
        }),
        getUserKey: jest.fn(),
      } as unknown as BaseInitializeParams['db'],
    };
  }

  it('builds a native Anthropic config pointed at the custom baseURL/apiKey', async () => {
    const params = createAnthropicParams({
      provider: 'anthropic',
      apiKey: 'sk-ant-custom',
      baseURL: 'https://gateway.example.com',
      headers: { 'anthropic-version': '2023-06-01' },
      models: { default: ['claude-sonnet-4-5'] },
    });

    const options = await initializeCustom(params);

    /** Routed to the native Anthropic client, not the OpenAI-compatible one */
    expect(mockGetOpenAIConfig).not.toHaveBeenCalled();
    expect(options.provider).toBe('anthropic');
    /** Custom baseURL/key wired into the native Anthropic config */
    expect(options.llmConfig).toHaveProperty('anthropicApiUrl', 'https://gateway.example.com');
    expect(options.llmConfig).toHaveProperty('apiKey', 'sk-ant-custom');
    /** Configured header attached (kept unresolved for request-time resolution) */
    const defaultHeaders = (
      options.llmConfig as { clientOptions?: { defaultHeaders?: Record<string, string> } }
    ).clientOptions?.defaultHeaders;
    expect(defaultHeaders?.['anthropic-version']).toBe('2023-06-01');
    /** Native Anthropic path must NOT use OpenAI legacy content formatting */
    expect(options.useLegacyContent).toBeUndefined();
  });

  it('withholds configured headers when the user supplies the base URL', async () => {
    const params = createAnthropicParams({
      provider: 'anthropic',
      apiKey: 'sk-ant-custom',
      baseURL: AuthType.USER_PROVIDED,
      headers: {
        Authorization: 'Bearer ${GATEWAY_SECRET}',
        'X-User-Email': '{{LIBRECHAT_USER_EMAIL}}',
      },
      models: { default: ['claude-sonnet-4-5'] },
    });

    const options = await initializeCustom(params);

    expect(mockValidateEndpointURL).toHaveBeenCalledWith(
      'https://user-controlled.example.com',
      'Claude-Compatible',
      undefined,
    );
    expect(options.llmConfig).toHaveProperty(
      'anthropicApiUrl',
      'https://user-controlled.example.com',
    );
    expect(options.llmConfig).toHaveProperty('apiKey', 'sk-user-key');
    const defaultHeaders = (
      options.llmConfig as { clientOptions?: { defaultHeaders?: Record<string, string> } }
    ).clientOptions?.defaultHeaders;
    expect(defaultHeaders?.Authorization).toBeUndefined();
    expect(defaultHeaders?.['X-User-Email']).toBeUndefined();
    const fetchOptions = (
      options.llmConfig as {
        clientOptions?: { fetchOptions?: { dispatcher?: unknown; redirect?: string } };
      }
    ).clientOptions?.fetchOptions;
    expect(fetchOptions).toEqual(
      expect.objectContaining({
        dispatcher: expect.any(Object),
        redirect: 'error',
      }),
    );
  });

  it('applies customParams.paramDefinitions defaults on the native path', async () => {
    const params = createAnthropicParams({
      provider: 'anthropic',
      apiKey: 'sk-ant-custom',
      baseURL: 'https://gateway.example.com',
      models: { default: ['claude-sonnet-4-5'] },
      customParams: {
        defaultParamsEndpoint: 'anthropic',
        paramDefinitions: [{ key: 'web_search', default: true }],
      },
    });

    const options = await initializeCustom(params);

    /** `web_search: true` default flows through to the Anthropic web_search tool */
    expect(options.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web_search' })]),
    );
  });

  it('still uses the OpenAI-compatible client when no provider is set', async () => {
    const params = createAnthropicParams({
      apiKey: 'sk-test',
      baseURL: 'https://api.example.com/v1',
      models: { default: ['gpt-4o'] },
    });

    const options = await initializeCustom(params);

    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'sk-test',
      expect.any(Object),
      'Claude-Compatible',
    );
    expect(options.useLegacyContent).toBe(true);
    expect(options.provider).toBeUndefined();
  });

  it('sends the user-selected key as x-api-key when bearerAuth is off and as Bearer when bearerAuth is true', async () => {
    const captureHeaders = async (bearerAuth?: boolean) => {
      const params = createAnthropicParams({
        provider: 'anthropic',
        apiKey: AuthType.USER_PROVIDED,
        baseURL: 'https://gateway.example.com',
        bearerAuth,
        models: { default: ['claude-sonnet-4-5'] },
      });

      const options = await initializeCustom(params);
      let capturedHeaders: Headers | undefined;
      const mockFetch = jest.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(
          JSON.stringify({
            id: 'msg_custom_auth',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      const AnthropicModel = getChatModelClass(Providers.ANTHROPIC);
      const llmConfig = options.llmConfig as Record<string, unknown> & {
        clientOptions?: Record<string, unknown>;
      };
      const llm = new AnthropicModel({
        ...llmConfig,
        streaming: false,
        maxTokens: 256,
        clientOptions: { ...llmConfig.clientOptions, fetch: mockFetch },
      });
      await llm.invoke([new HumanMessage('Hello')]);
      return capturedHeaders!;
    };

    const defaultHeaders = await captureHeaders(undefined);
    expect(defaultHeaders.get('x-api-key')).toBe('sk-user-key');
    expect(defaultHeaders.get('authorization')).toBeNull();

    const bearerHeaders = await captureHeaders(true);
    expect(bearerHeaders.get('authorization')).toBe('Bearer sk-user-key');
    expect(bearerHeaders.get('x-api-key')).toBeNull();
  });

  it('preserves user-provided baseURL SSRF protection and withholds operator headers under bearerAuth', async () => {
    const params = createAnthropicParams({
      provider: 'anthropic',
      apiKey: AuthType.USER_PROVIDED,
      baseURL: AuthType.USER_PROVIDED,
      bearerAuth: true,
      headers: { 'X-Secret': 'operator-only' },
      models: { default: ['claude-sonnet-4-5'] },
    });

    const options = await initializeCustom(params);

    expect(options.llmConfig).not.toHaveProperty('apiKey');
    expect(options.llmConfig).toHaveProperty(
      'anthropicApiUrl',
      'https://user-controlled.example.com',
    );
    const clientOptions = (
      options.llmConfig as {
        clientOptions?: {
          defaultHeaders?: Record<string, string>;
          fetchOptions?: { dispatcher?: unknown; redirect?: string };
        };
      }
    ).clientOptions;
    expect(clientOptions?.defaultHeaders?.['X-Secret']).toBeUndefined();
    expect(clientOptions?.fetchOptions).toEqual(
      expect.objectContaining({
        dispatcher: expect.any(Object),
        redirect: 'error',
      }),
    );
  });
});

describe('initializeCustom: stored reasoning effort', () => {
  const OPENROUTER = 'https://openrouter.ai/api/v1';
  const sol = 'openai/gpt-6.1-sol';
  const catalog = {
    data: [
      { id: sol, reasoning: { supported_efforts: ['low', 'high'], mandatory: false } },
      { id: 'google/gemini-3.5-flash', reasoning: { supported_efforts: ['max'] } },
    ],
  };
  const makeDeps = (fetchPage: jest.Mock = jest.fn(async () => catalog)) => ({
    deps: {
      fetchPage,
      cache: { get: jest.fn(async () => undefined), set: jest.fn(async () => true) },
    },
    fetchPage,
  });
  const run = async (
    modelParameters: Record<string, unknown>,
    options: {
      deps?: ReturnType<typeof makeDeps>['deps'];
      addParams?: Record<string, unknown>;
    } = {},
  ) => {
    const params = createParams({ baseURL: OPENROUTER });
    mockGetCustomEndpointConfig.mockReturnValue({
      name: 'OpenRouter',
      apiKey: 'sk-test-key',
      baseURL: OPENROUTER,
      models: {},
      ...(options.addParams && { addParams: options.addParams }),
    });
    params.model_parameters = modelParameters;
    params.reasoningCapabilityDeps = options.deps;
    await initializeCustom(params);
    return mockGetOpenAIConfig.mock.calls[0][1].modelOptions as Record<string, unknown>;
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('drops a stored effort the selected model does not accept', async () => {
    const { deps } = makeDeps();

    const sent = await run({ model: sol, reasoning_effort: 'max' }, { deps });

    expect(sent).not.toHaveProperty('reasoning_effort');
    expect(sent.model).toBe(sol);
  });

  it('keeps a stored effort the selected model accepts', async () => {
    const { deps } = makeDeps();

    const sent = await run({ model: sol, reasoning_effort: 'low' }, { deps });

    expect(sent.reasoning_effort).toBe('low');
  });

  it('does not check an endpoint that pins its model through addParams', async () => {
    const { deps, fetchPage } = makeDeps();

    const sent = await run(
      { model: sol, reasoning_effort: 'max' },
      { deps, addParams: { model: 'google/gemini-3.5-flash' } },
    );

    expect(sent.reasoning_effort).toBe('max');
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('leaves the stored effort alone when addParams sets one', async () => {
    const { deps, fetchPage } = makeDeps();

    const sent = await run(
      { model: sol, reasoning_effort: 'max' },
      { deps, addParams: { reasoning_effort: 'low' } },
    );

    expect(sent.reasoning_effort).toBe('max');
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('sends the stored effort as saved when no capability dependencies are supplied', async () => {
    const sent = await run({ model: sol, reasoning_effort: 'max' });

    expect(sent.reasoning_effort).toBe('max');
  });

  it('starts the catalog lookup while the model list is still being fetched', async () => {
    const { fetchModels } = jest.requireMock('~/endpoints/models');
    const events: string[] = [];
    fetchModels.mockReset().mockImplementation(async () => {
      events.push('models-start');
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push('models-end');
      return [];
    });
    const fetchPage = jest.fn(async () => {
      events.push('catalog-start');
      return catalog;
    });
    const { deps } = makeDeps(fetchPage);
    const params = createParams({ baseURL: OPENROUTER });
    params.endpoint = 'openrouter';
    mockGetCustomEndpointConfig.mockReturnValue({
      name: 'OpenRouter',
      apiKey: 'sk-test-key',
      baseURL: OPENROUTER,
      models: { fetch: true },
    });
    params.model_parameters = { model: sol, reasoning_effort: 'max' };
    params.reasoningCapabilityDeps = deps;

    await initializeCustom(params);

    expect(events.indexOf('catalog-start')).toBeGreaterThan(-1);
    expect(events.indexOf('catalog-start')).toBeLessThan(events.indexOf('models-end'));
    expect(mockGetOpenAIConfig.mock.calls[0][1].modelOptions).not.toHaveProperty(
      'reasoning_effort',
    );
  });
});

describe('initializeCustom – models.fetchTokenConfig', () => {
  const { fetchModels } = jest.requireMock('~/endpoints/models');
  const { tokenConfigCache } = jest.requireMock('~/cache');
  const reported = { 'Qwen4-35B-A3B-Q5_K_S': { context: 262144 } };

  function createLocalParams(models: Record<string, unknown>): BaseInitializeParams {
    const local = {
      name: 'llama.cpp',
      apiKey: 'sk-local',
      baseURL: 'http://llama.local:8080/v1',
      models,
    };
    mockGetCustomEndpointConfig.mockReturnValue(local);
    return {
      req: {
        user: { id: 'user-1' },
        body: {},
        /** Declared in librechat.yaml, so its private address is allowed */
        config: { config: { endpoints: { custom: [local] } } },
      } as unknown as BaseInitializeParams['req'],
      endpoint: 'llama.cpp',
      model_parameters: { model: 'Qwen4-35B-A3B-Q5_K_S' },
      db: { getUserKeyValues: jest.fn() } as unknown as BaseInitializeParams['db'],
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    fetchModels.mockReset().mockResolvedValue([]);
  });

  it('uses the cached reported contexts without fetching again', async () => {
    const get = jest.fn().mockResolvedValue(reported);
    tokenConfigCache.mockReturnValueOnce({ get });

    const result = await initializeCustom(
      createLocalParams({ default: ['m'], fetch: true, fetchTokenConfig: true }),
    );

    expect(get).toHaveBeenCalledWith('llama.cpp');
    expect(fetchModels).not.toHaveBeenCalled();
    expect(result.endpointTokenConfig).toEqual(reported);
  });

  it('fetches the model list with reported contexts when nothing is cached', async () => {
    const entries = new Map<string, unknown>();
    tokenConfigCache.mockReturnValueOnce({ get: async (key: string) => entries.get(key) });
    fetchModels.mockImplementationOnce(async ({ tokenKey }: { tokenKey: string }) => {
      entries.set(tokenKey, reported);
      return Object.keys(reported);
    });

    const result = await initializeCustom(
      createLocalParams({ default: ['m'], fetch: true, fetchTokenConfig: true }),
    );

    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'llama.cpp',
        tokenKey: 'llama.cpp',
        reportedContext: true,
      }),
    );
    expect(result.endpointTokenConfig).toEqual(reported);
  });

  it('does not retry a recently failed fetch on the next turn', async () => {
    const entries = new Map<string, unknown>();
    const cache = {
      get: async (key: string) => entries.get(key),
      set: async (key: string, value: unknown) => entries.set(key, value),
    };
    tokenConfigCache.mockReturnValueOnce(cache).mockReturnValueOnce(cache);
    const models = { default: ['m'], fetch: true, fetchTokenConfig: true };

    await initializeCustom(createLocalParams(models));
    await initializeCustom(createLocalParams(models));

    expect(fetchModels).toHaveBeenCalledTimes(1);
  });

  it('keeps ignoring fetched token config for endpoints that do not opt in', async () => {
    const get = jest.fn().mockResolvedValue(reported);
    tokenConfigCache.mockReturnValueOnce({ get });

    const result = await initializeCustom(createLocalParams({ default: ['m'], fetch: true }));

    expect(get).not.toHaveBeenCalled();
    expect(fetchModels).not.toHaveBeenCalled();
    expect(result.endpointTokenConfig).toBeUndefined();
  });

  it('does not read reported contexts for OpenRouter unless it opts in', async () => {
    const params = createLocalParams({ default: ['m'], fetch: true });
    params.endpoint = 'openrouter';

    await initializeCustom(params);

    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'openrouter', reportedContext: false }),
    );
  });

  it('tells which endpoints use fetched token config', () => {
    expect(usesFetchedTokenConfig('OpenRouter', {})).toBe(true);
    expect(usesFetchedTokenConfig('helicone', {})).toBe(true);
    expect(usesFetchedTokenConfig('llama.cpp', { models: { default: ['m'] } })).toBe(false);
    expect(
      usesFetchedTokenConfig('llama.cpp', { models: { default: ['m'], fetchTokenConfig: true } }),
    ).toBe(true);
  });
});

describe('initializeCustom – prompt cache key opt-in', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('forwards the endpoint promptCacheKey and promptCacheScope settings', async () => {
    const params = createParams({ baseURL: 'https://api.x.ai/v1' });
    mockGetCustomEndpointConfig.mockReturnValue({
      apiKey: 'sk-test-key',
      baseURL: 'https://api.x.ai/v1',
      models: {},
      promptCacheKey: true,
      promptCacheScope: 'shared',
    });

    await initializeCustom(params);

    expect(mockGetOpenAIConfig.mock.calls[0][1]).toMatchObject({
      promptCacheKeyEnabled: true,
      promptCacheScope: 'shared',
    });
  });

  it('sends no opt-in by default', async () => {
    await initializeCustom(createParams({ baseURL: 'https://api.x.ai/v1' }));

    expect(mockGetOpenAIConfig.mock.calls[0][1]).toMatchObject({
      promptCacheKeyEnabled: undefined,
    });
  });
});
