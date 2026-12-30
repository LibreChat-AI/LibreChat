import axios from 'axios';
import Anthropic from '@anthropic-ai/sdk';
import { logger } from '@librechat/data-schemas';
import {
  Time,
  EModelEndpoint,
  defaultModels,
  AuthType,
  FileSources,
  MAX_MODEL_FETCH_TIMEOUT_MS,
  DEFAULT_MODEL_FETCH_TIMEOUT_MS,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { FetchModelsParams } from './models';
import type { ServerRequest } from '~/types';
import {
  fetchModels,
  splitAndTrim,
  getOpenAIModels,
  getGoogleModels,
  getBedrockModels,
  getAnthropicModels,
  resolveModelFetchTimeout,
} from './models';
import { createSavedSpecTargetResolver } from '~/conversations/target';
import { createLoadConfigModels } from './config/models';
import { SCOPED_TOKEN_CONFIG_KEY_PREFIX } from './keys';
import { createModelsService } from './config/service';

jest.mock('axios');

const mockValidateEndpointURL = jest.fn().mockResolvedValue(undefined);
const mockHttpAgent = { type: 'ssrf-http-agent' };
const mockHttpsAgent = { type: 'ssrf-https-agent' };
const mockCreateSSRFSafeAgents = jest.fn((_allowedAddresses?: string[] | null) => ({
  httpAgent: mockHttpAgent,
  httpsAgent: mockHttpsAgent,
}));
jest.mock('~/auth', () => ({
  validateEndpointURL: (
    ...args: [url: string, endpoint: string, allowedAddresses?: string[] | null]
  ) => mockValidateEndpointURL(...args),
  createSSRFSafeAgents: (...args: [allowedAddresses?: string[] | null]) =>
    mockCreateSSRFSafeAgents(...args),
}));

const mockCacheGet = jest.fn().mockResolvedValue(undefined);
const mockCacheSet = jest.fn().mockResolvedValue(true);
const mockTokenConfigGet = jest.fn().mockResolvedValue(undefined);
const mockTokenConfigSet = jest.fn().mockResolvedValue(true);
jest.mock('~/cache', () => ({
  standardCache: jest.fn().mockImplementation(() => ({
    get: mockCacheGet,
    set: mockCacheSet,
  })),
  tokenConfigCache: jest.fn().mockImplementation(() => ({
    get: mockTokenConfigGet,
    set: mockTokenConfigSet,
  })),
}));

jest.mock('~/utils', () => {
  const originalUtils = jest.requireActual('~/utils');
  return {
    ...originalUtils,
    processModelData: jest.fn((...args) => originalUtils.processModelData(...args)),
    logAxiosError: jest.fn(),
    resolveHeaders: jest.fn((options) => options?.headers || {}),
  };
});

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));

const mockedAxios = axios as jest.Mocked<typeof axios>;
const { logAxiosError, resolveHeaders } = jest.requireMock('~/utils');

mockedAxios.get.mockResolvedValue({
  data: {
    data: [{ id: 'model-1' }, { id: 'model-2' }],
  },
});

beforeEach(() => {
  mockCacheGet.mockReset().mockResolvedValue(undefined);
  mockCacheSet.mockReset().mockResolvedValue(true);
  mockTokenConfigGet.mockReset().mockResolvedValue(undefined);
  mockTokenConfigSet.mockReset().mockResolvedValue(true);
  mockValidateEndpointURL.mockReset().mockResolvedValue(undefined);
  mockCreateSSRFSafeAgents.mockClear();
});

describe('catalog discovery for saved target recovery', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['recovery-proxy', 'openAI', 'anthropic'])(
    'keeps discovery failure distinct from confirmed absence for %s',
    async (endpoint) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODELS: undefined,
        OPENAI_REVERSE_PROXY: undefined,
        ANTHROPIC_API_KEY: 'test-key',
        ANTHROPIC_MODELS: undefined,
        ANTHROPIC_REVERSE_PROXY: undefined,
      });
      const config: AppConfig = {
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: {
          custom: [
            {
              name: 'recovery-proxy',
              apiKey: 'test-key',
              baseURL: 'https://proxy.example.test/v1',
              models: { fetch: true, default: ['gpt-fallback'] },
            },
          ],
        },
        modelSpecs: {
          list: [{ name: 'saved-spec', preset: { endpoint, model: 'gpt-fallback' } }],
        },
      };
      const getAppConfig = async () => config;
      const modelService = createModelsService({
        getAppConfig,
        loadDefaultModels: async () => ({}),
        loadConfigModels: createLoadConfigModels({ getAppConfig, getUserKeyValues: jest.fn() }),
        defaultEndpointsConfig: {},
        loadAsyncEndpoints: async () => ({}),
      });
      const resolve = createSavedSpecTargetResolver({
        getAppConfig,
        getEndpointsConfig: async () => ({ [endpoint]: { order: 0 } }),
        getEndpointModelsConfig: modelService.getEndpointModelsConfig,
      });
      const stored = { endpoint: 'retired-endpoint', spec: 'saved-spec', model: 'gpt-saved' };
      const req = { config, user: { id: 'owner' } } as ServerRequest;
      const outage = new Error('Provider timed out');

      mockedAxios.get.mockRejectedValueOnce(outage);
      const picker = await modelService.getEndpointModelsConfig(req, endpoint);
      expect(picker[endpoint]?.length).toBeGreaterThan(0);

      mockedAxios.get.mockRejectedValueOnce(outage);
      await expect(resolve(req, stored)).rejects.toBe(outage);

      mockedAxios.get.mockResolvedValueOnce({ data: { data: [] } });
      await expect(resolve(req, stored)).resolves.toMatchObject({
        endpoint,
        model: 'gpt-fallback',
      });
      await expect(
        modelService.getEndpointModelsConfig(req, endpoint, { strictDiscovery: true }),
      ).resolves.toEqual({ [endpoint]: [] });
    },
  );
});

describe('built-in saved-spec catalogs', () => {
  it.each([
    ['openAI', 'OPENAI', 'gpt-saved'],
    ['anthropic', 'ANTHROPIC', 'claude-saved'],
  ])(
    'reuses the active owner credential for strict %s discovery',
    async (endpoint, prefix, saved) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        [`${prefix}_API_KEY`]: AuthType.USER_PROVIDED,
        [`${prefix}_MODELS`]: undefined,
        [`${prefix}_REVERSE_PROXY`]: 'https://model-fixture.example.test/v1',
      });
      const owner = { id: 'owner', tenantId: 'tenant-1' };
      const config: AppConfig = {
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: {},
        modelSpecs: {
          list: [{ name: 'saved-spec', preset: { endpoint, model: 'default-model' } }],
        },
      };
      const getAppConfig = async () => config;
      const getUserKey = jest.fn().mockResolvedValue('fixture-key');
      const getUserKeyValues = jest.fn().mockResolvedValue({ apiKey: 'fixture-key' });
      const modelService = createModelsService({
        getAppConfig,
        loadDefaultModels: async () => ({}),
        loadConfigModels: async () => ({}),
        defaultEndpointsConfig: {},
        loadAsyncEndpoints: async () => ({}),
        credentials: { getUserKey, getUserKeyValues },
      });
      const resolve = createSavedSpecTargetResolver({
        getAppConfig,
        getEndpointsConfig: async () => ({ [endpoint]: { order: 0 } }),
        getEndpointModelsConfig: modelService.getEndpointModelsConfig,
      });
      const req = () => ({ config, user: owner }) as ServerRequest;
      const stored = { endpoint: 'retired-endpoint', spec: 'saved-spec', model: saved };
      const readKey = endpoint === 'openAI' ? getUserKeyValues : getUserKey;
      const otherReader = endpoint === 'openAI' ? getUserKey : getUserKeyValues;
      mockedAxios.get.mockClear().mockResolvedValueOnce({ data: { data: [{ id: saved }] } });

      await modelService.getEndpointModelsConfig(req(), endpoint);
      expect(readKey).not.toHaveBeenCalled();
      expect(mockedAxios.get).not.toHaveBeenCalled();

      await expect(resolve(req(), stored)).resolves.toMatchObject({ endpoint, model: saved });
      expect(readKey).toHaveBeenCalledWith({ userId: owner.id, name: endpoint, activeOnly: true });
      expect(otherReader).not.toHaveBeenCalled();
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
      expect(mockedAxios.get).toHaveBeenCalledWith(
        'https://model-fixture.example.test/v1/models',
        expect.objectContaining({
          headers: expect.objectContaining(
            endpoint === 'openAI'
              ? { Authorization: 'Bearer fixture-key' }
              : { 'x-api-key': 'fixture-key' },
          ),
        }),
      );
      expect(mockTokenConfigSet).not.toHaveBeenCalled();
      expect(mockCacheSet).not.toHaveBeenCalled();

      process.env[`${prefix}_MODELS`] = saved;
      await expect(resolve(req(), stored)).resolves.toMatchObject({ endpoint, model: saved });
      expect(readKey).toHaveBeenCalledTimes(1);
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
      delete process.env[`${prefix}_MODELS`];

      readKey.mockRejectedValueOnce(new Error('Stored key unavailable'));
      await expect(resolve(req(), stored)).rejects.toThrow('Stored key unavailable');
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      'a gateway of the OpenAI endpoint',
      EModelEndpoint.openAI,
      'https://openai.example.test/v1',
      'org',
    ],
    ['a custom endpoint at OpenAI', 'Gateway', 'https://api.openai.com/v1', 'org'],
    ['a custom endpoint elsewhere', 'Gateway', 'https://openai.example.test/v1', undefined],
  ])('sends the organization to %s: %s, %s', async (_label, name, baseURL, organization) => {
    jest.replaceProperty(process, 'env', { ...process.env, OPENAI_ORGANIZATION: 'org' });
    mockedAxios.get.mockClear().mockResolvedValueOnce({ data: { data: [{ id: 'model' }] } });
    await fetchModels({ name, baseURL, apiKey: 'key', skipCache: true });
    const { headers } = mockedAxios.get.mock.calls[0][1] ?? {};
    expect(headers?.['OpenAI-Organization']).toBe(organization);
  });

  it('uses an active owner connection for configured OpenAI proxy discovery', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      OPENAI_API_KEY: 'configured-key',
      OPENAI_REVERSE_PROXY: AuthType.USER_PROVIDED,
      OPENAI_MODELS: undefined,
      OPENAI_ORGANIZATION: 'configured-organization',
    });
    const endpoint = EModelEndpoint.openAI;
    const baseURL = 'https://openai-proxy.example.test/v1';
    const allowedAddresses = ['openai-proxy.example.test'];
    const owner = { id: 'owner', tenantId: 'tenant-1' };
    const config: AppConfig = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      endpoints: {
        allowedAddresses,
        all: { headers: { Authorization: 'configured-authorization' } },
        openAI: { headers: { 'X-Gateway': 'configured-gateway' } },
      },
      modelSpecs: { list: [{ name: 'saved-spec', preset: { endpoint, model: 'default-model' } }] },
    };
    const getAppConfig = async () => config;
    const getUserKeyValues = jest.fn().mockResolvedValue({ apiKey: 'fixture-key', baseURL });
    const service = createModelsService({
      getAppConfig,
      loadDefaultModels: async () => ({}),
      loadConfigModels: async () => ({}),
      defaultEndpointsConfig: {},
      loadAsyncEndpoints: async () => ({}),
      credentials: { getUserKeyValues },
    });
    const resolve = createSavedSpecTargetResolver({
      getAppConfig,
      getEndpointsConfig: async () => ({ [endpoint]: { order: 0 } }),
      getEndpointModelsConfig: service.getEndpointModelsConfig,
    });
    const req = () => ({ config, user: owner }) as ServerRequest;
    const stored = { endpoint: 'retired-endpoint', spec: 'saved-spec', model: 'saved-model' };
    mockedAxios.get.mockClear().mockResolvedValueOnce({ data: { data: [{ id: stored.model }] } });

    await expect(resolve(req(), stored)).resolves.toMatchObject({ endpoint, model: stored.model });
    expect(getUserKeyValues).toHaveBeenCalledWith({
      userId: owner.id,
      name: endpoint,
      activeOnly: true,
    });
    expect(mockValidateEndpointURL).toHaveBeenCalledWith(baseURL, endpoint, allowedAddresses);
    expect(mockCreateSSRFSafeAgents).toHaveBeenCalledWith(allowedAddresses);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      `${baseURL}/models`,
      expect.objectContaining({
        headers: { Authorization: 'Bearer fixture-key' },
        httpAgent: mockHttpAgent,
        httpsAgent: mockHttpsAgent,
        maxRedirects: 0,
        proxy: false,
      }),
    );
    expect(mockCacheSet).not.toHaveBeenCalled();
    expect(mockTokenConfigSet).not.toHaveBeenCalled();

    getUserKeyValues.mockResolvedValueOnce({ baseURL });
    await expect(resolve(req(), stored)).rejects.toThrow('OpenAI model catalog unavailable');
    getUserKeyValues.mockResolvedValueOnce({ apiKey: 'fixture-key' });
    await expect(resolve(req(), stored)).rejects.toThrow('OpenAI model catalog unavailable');
    mockValidateEndpointURL.mockRejectedValueOnce(new Error('Destination unavailable'));
    await expect(resolve(req(), stored)).rejects.toThrow('Destination unavailable');
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);

    process.env.OPENAI_MODELS = stored.model;
    await expect(resolve(req(), stored)).resolves.toMatchObject({ endpoint, model: stored.model });
    expect(getUserKeyValues).toHaveBeenCalledTimes(4);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
  });
});

describe('custom Anthropic discovery', () => {
  afterAll(() => {
    mockedAxios.get.mockResolvedValue({ data: { data: [{ id: 'model-1' }, { id: 'model-2' }] } });
  });
  beforeEach(() => {
    mockedAxios.get.mockClear().mockResolvedValue({ data: { data: [{ id: 'claude-test' }] } });
  });

  it.each([
    ['https://api.anthropic.com', false, 'MyClaude'],
    ['https://api.anthropic.com/', false, 'MyClaude'],
    ['https://gateway.example.com/proxy/anthropic', false, 'MyClaude'],
    ['https://gateway.example.com/v1/account/gateway/anthropic', true, 'MyClaude'],
    ['https://api.anthropic.com', false, 'OllamaClaude'],
  ])('uses the sending base URL %s (direct=%s, name=%s)', async (baseURL, direct, name) => {
    const loadConfigModels = createLoadConfigModels({
      getAppConfig: jest.fn().mockResolvedValue({
        endpoints: {
          custom: [
            {
              name,
              provider: EModelEndpoint.anthropic,
              baseURL,
              apiKey: 'test-key',
              directEndpoint: direct,
              headers: { 'X-Gateway': 'test' },
              models: { fetch: true, default: ['fallback'] },
            },
          ],
        },
      }),
      getUserKeyValues: jest.fn(),
    });
    const result = await loadConfigModels({ user: { id: 'user-1' } } as ServerRequest);
    const prefix = baseURL.replace(/\/+$/, '');
    expect(result[name]).toEqual(['claude-test']);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      `${prefix}/v1/models`,
      expect.objectContaining({
        headers: {
          'X-Gateway': 'test',
          'x-api-key': 'test-key',
          'anthropic-version': process.env.ANTHROPIC_VERSION || '2023-06-01',
        },
      }),
    );
    const send = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'msg-test',
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'claude-test',
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = new Anthropic({ apiKey: 'test-key', baseURL, fetch: send, maxRetries: 0 });
    await client.messages.create({
      model: 'claude-test',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'Hi' }],
    });
    expect(String(send.mock.calls[0][0])).toBe(`${prefix}/v1/messages`);
    const sentHeaders = new Headers(send.mock.calls[0][1]?.headers);
    expect(sentHeaders.get('x-api-key')).toBe('test-key');
    expect(sentHeaders.get('anthropic-version')).toBe('2023-06-01');
  });

  it.each([false, true])(
    'uses Anthropic discovery with user credentials (user URL=%s)',
    async (userURL) => {
      const loadConfigModels = createLoadConfigModels({
        getAppConfig: jest.fn().mockResolvedValue({
          endpoints: {
            custom: [
              {
                name: 'MyClaude',
                provider: EModelEndpoint.anthropic,
                baseURL: userURL ? AuthType.USER_PROVIDED : 'https://api.anthropic.com',
                apiKey: AuthType.USER_PROVIDED,
                models: { fetch: true, default: ['fallback'] },
                headers: { 'X-Gateway': 'test' },
              },
            ],
          },
        }),
        getUserKeyValues: jest
          .fn()
          .mockResolvedValue({ apiKey: 'user-key', baseURL: 'https://api.anthropic.com' }),
      });
      expect(await loadConfigModels({ user: { id: 'user-1' } } as ServerRequest)).toEqual({
        MyClaude: ['claude-test'],
      });
      expect(mockedAxios.get).toHaveBeenCalledWith(
        'https://api.anthropic.com/v1/models',
        expect.objectContaining({
          headers: {
            ...(userURL ? {} : { 'X-Gateway': 'test' }),
            'x-api-key': 'user-key',
            'anthropic-version': process.env.ANTHROPIC_VERSION || '2023-06-01',
          },
        }),
      );
    },
  );

  it('separates cached discovery when the same models URL uses different providers', async () => {
    await fetchModels({
      apiKey: 'test-key',
      baseURL: 'https://gateway.example.com/v1',
      name: 'OpenAIProxy',
    });
    await fetchModels({
      apiKey: 'test-key',
      baseURL: 'https://gateway.example.com',
      name: 'ClaudeProxy',
      provider: EModelEndpoint.anthropic,
    });
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    expect(new Set(mockCacheGet.mock.calls.map(([key]) => key)).size).toBe(2);
  });

  it('keeps OpenAI-compatible and Anthropic discovery separate for a shared URL and key', async () => {
    const loadConfigModels = createLoadConfigModels({
      getAppConfig: jest.fn().mockResolvedValue({
        endpoints: {
          custom: [
            {
              name: 'OpenAIProxy',
              baseURL: 'https://gateway.example.com',
              apiKey: 'test-key',
              models: { fetch: true },
            },
            {
              name: 'ClaudeProxy',
              provider: EModelEndpoint.anthropic,
              baseURL: 'https://gateway.example.com',
              apiKey: 'test-key',
              models: { fetch: true },
            },
          ],
        },
      }),
      getUserKeyValues: jest.fn(),
    });
    await loadConfigModels({ user: { id: 'user-1' } } as ServerRequest);
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://gateway.example.com/models',
      expect.objectContaining({ headers: { Authorization: 'Bearer test-key' } }),
    );
    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://gateway.example.com/v1/models',
      expect.objectContaining({
        headers: {
          'x-api-key': 'test-key',
          'anthropic-version': process.env.ANTHROPIC_VERSION || '2023-06-01',
        },
      }),
    );
    expect(new Set(mockCacheGet.mock.calls.map(([key]) => key)).size).toBe(2);
  });

  it('does not collide when an apiKey containing a colon mimics the provider-suffixed cache key', async () => {
    // Without an unambiguous serialization, `${baseURL}:${apiKey}:${provider}` for
    // (baseURL, apiKey='secret', provider='anthropic') collides with
    // `${baseURL}:${apiKey}` for (baseURL, apiKey='secret:anthropic', no provider),
    // since both produce the same joined string. These two distinct configs must
    // use different cache keys.
    await fetchModels({
      apiKey: 'secret',
      baseURL: 'https://gateway.example.com',
      name: 'ClaudeProxy',
      provider: EModelEndpoint.anthropic,
    });
    await fetchModels({
      apiKey: 'secret:anthropic',
      baseURL: 'https://gateway.example.com/v1',
      name: 'OpenAIProxy',
    });

    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    expect(new Set(mockCacheGet.mock.calls.map(([key]) => key)).size).toBe(2);
  });
});

describe('fetchModels', () => {
  it('fetches models successfully from the API', async () => {
    const models = await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
    });

    expect(models).toEqual(['model-1', 'model-2']);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.objectContaining({
        timeout: 5000,
      }),
    );
  });

  it('stops waiting when the caller signal aborts', async () => {
    mockedAxios.get.mockReturnValueOnce(new Promise(() => undefined));
    const controller = new AbortController();
    const fetching = fetchModels({
      apiKey: 'testApiKey',
      baseURL: 'https://slow.test.com',
      name: 'TestAPI',
      signal: controller.signal,
    });

    controller.abort();

    await expect(fetching).rejects.toBe(controller.signal.reason);
  });

  it('uses custom timeout when timeout option is provided', async () => {
    const models = await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      timeout: 15000,
    });

    expect(models).toEqual(['model-1', 'model-2']);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.objectContaining({
        timeout: 15000,
      }),
    );
  });

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'falls back to the default timeout when timeout is invalid (%p)',
    async (timeout) => {
      expect(resolveModelFetchTimeout(timeout)).toBe(DEFAULT_MODEL_FETCH_TIMEOUT_MS);

      await fetchModels({
        user: 'user123',
        apiKey: 'testApiKey',
        baseURL: 'https://api.test.com',
        name: 'TestAPI',
        timeout,
      });

      expect(mockedAxios.get).toHaveBeenCalledWith(
        expect.stringContaining('https://api.test.com/models'),
        expect.objectContaining({
          timeout: DEFAULT_MODEL_FETCH_TIMEOUT_MS,
        }),
      );
    },
  );

  it('clamps timeout above MAX_MODEL_FETCH_TIMEOUT_MS', async () => {
    expect(resolveModelFetchTimeout(MAX_MODEL_FETCH_TIMEOUT_MS + 50_000)).toBe(
      MAX_MODEL_FETCH_TIMEOUT_MS,
    );

    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      timeout: MAX_MODEL_FETCH_TIMEOUT_MS + 50_000,
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.objectContaining({
        timeout: MAX_MODEL_FETCH_TIMEOUT_MS,
      }),
    );
  });

  it('adds the user ID to the models query when option and ID are passed', async () => {
    const models = await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      userIdQuery: true,
      name: 'TestAPI',
    });

    expect(models).toEqual(['model-1', 'model-2']);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models?user=user123'),
      expect.any(Object),
    );
  });

  it('should pass custom headers to the API request', async () => {
    const customHeaders = {
      'X-Custom-Header': 'custom-value',
      'X-API-Version': 'v2',
    };

    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      headers: customHeaders,
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Custom-Header': 'custom-value',
          'X-API-Version': 'v2',
          Authorization: 'Bearer testApiKey',
        }),
      }),
    );
  });

  it('should handle null headers gracefully', async () => {
    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      headers: null,
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer testApiKey',
        }),
      }),
    );
  });

  it('should handle undefined headers gracefully', async () => {
    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      headers: undefined,
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer testApiKey',
        }),
      }),
    );
  });

  it('should resolve template variables in custom headers on the OpenAI-compatible path', async () => {
    const customHeaders = {
      Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}',
      'X-User-Email': '{{LIBRECHAT_USER_EMAIL}}',
    };
    const userObject = { id: 'user123', email: 'user@example.com' };

    (resolveHeaders as jest.Mock).mockReturnValueOnce({
      Authorization: 'Bearer resolved-jwt',
      'X-User-Email': 'user@example.com',
    });

    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      headers: customHeaders,
      userObject,
    });

    expect(resolveHeaders).toHaveBeenCalledWith({
      headers: customHeaders,
      user: userObject,
      stripUnresolved: true,
    });
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer resolved-jwt',
          'X-User-Email': 'user@example.com',
        }),
      }),
    );
  });

  it('should preserve a config-supplied Authorization header instead of overwriting with the apiKey default', async () => {
    const customHeaders = {
      Authorization: 'Bearer user-jwt-token',
    };

    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      headers: customHeaders,
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer user-jwt-token',
        }),
      }),
    );
    expect(mockedAxios.get).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer testApiKey',
        }),
      }),
    );
  });

  it('should treat Authorization header case-insensitively when skipping the apiKey default', async () => {
    const customHeaders = {
      authorization: 'Bearer lower-case-user-jwt',
    };

    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      headers: customHeaders,
    });

    const lastCall = mockedAxios.get.mock.calls[mockedAxios.get.mock.calls.length - 1];
    const sentHeaders = lastCall[1]?.headers ?? {};
    expect(sentHeaders.authorization).toBe('Bearer lower-case-user-jwt');
    expect(sentHeaders.Authorization).toBeUndefined();
  });

  it('validates and hardens user-provided base URL model fetches', async () => {
    const savedEnv = {
      PROXY: process.env.PROXY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      NO_PROXY: process.env.NO_PROXY,
    };
    delete process.env.PROXY;
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.NO_PROXY;

    try {
      await fetchModels({
        user: 'user123',
        apiKey: 'testApiKey',
        baseURL: 'https://api.test.com',
        baseURLIsUserProvided: true,
        allowedAddresses: ['10.0.0.5:443'],
        name: 'TestAPI',
      });
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }

    expect(mockValidateEndpointURL).toHaveBeenCalledWith('https://api.test.com', 'TestAPI', [
      '10.0.0.5:443',
    ]);
    expect(mockCreateSSRFSafeAgents).toHaveBeenCalledWith(['10.0.0.5:443']);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://api.test.com/models',
      expect.objectContaining({
        httpAgent: mockHttpAgent,
        httpsAgent: mockHttpsAgent,
        maxRedirects: 0,
        proxy: false,
      }),
    );
  });

  it('rejects a blocked user-provided base URL before any model fetch request', async () => {
    mockValidateEndpointURL.mockRejectedValueOnce(new Error('blocked SSRF target'));

    await expect(
      fetchModels({
        user: 'user123',
        apiKey: 'testApiKey',
        baseURL: 'http://127.0.0.1:11434/v1',
        baseURLIsUserProvided: true,
        name: 'TestAPI',
      }),
    ).rejects.toThrow('blocked SSRF target');

    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });
});

describe('fetchModels with createTokenConfig true', () => {
  const data = {
    data: [
      {
        id: 'model-1',
        pricing: {
          prompt: '0.002',
          completion: '0.001',
        },
        context_length: 1024,
      },
      {
        id: 'model-2',
        pricing: {
          prompt: '0.003',
          completion: '0.0015',
        },
        context_length: 2048,
      },
    ],
  };

  beforeEach(() => {
    mockedAxios.get.mockClear();
    mockedAxios.get.mockResolvedValue({ data });
  });

  it('creates and stores token configuration if createTokenConfig is true', async () => {
    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      createTokenConfig: true,
    });

    const { processModelData } = jest.requireMock('~/utils');
    expect(processModelData).toHaveBeenCalled();
    expect(processModelData).toHaveBeenCalledWith(data);
  });

  it('backfills requested token config when model cache hits', async () => {
    const endpointTokenConfig = {
      'model-1': { prompt: 2000, completion: 1000, context: 1024 },
    };
    mockCacheGet.mockResolvedValue(['model-1']);
    mockTokenConfigGet.mockResolvedValue(endpointTokenConfig);

    const models = await fetchModels({
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      tokenKey: `${SCOPED_TOKEN_CONFIG_KEY_PREFIX}tenant\u0000abc123`,
    });

    expect(models).toEqual(['model-1']);
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(
      mockTokenConfigGet.mock.calls[0][0].startsWith(`${SCOPED_TOKEN_CONFIG_KEY_PREFIX}models`),
    ).toBe(true);
    expect(mockTokenConfigSet).toHaveBeenCalledWith(
      `${SCOPED_TOKEN_CONFIG_KEY_PREFIX}tenant\u0000abc123`,
      endpointTokenConfig,
    );
  });

  it('fetches and writes token config when scoped token key is missing on model cache hit', async () => {
    mockCacheGet.mockResolvedValue(['cached-model']);
    mockTokenConfigGet.mockResolvedValue(undefined);

    const models = await fetchModels({
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      tokenKey: `${SCOPED_TOKEN_CONFIG_KEY_PREFIX}tenant\u0000def456`,
    });

    expect(models).toEqual(['model-1', 'model-2']);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.test.com/models'),
      expect.any(Object),
    );
    expect(mockTokenConfigSet).toHaveBeenCalledWith(
      `${SCOPED_TOKEN_CONFIG_KEY_PREFIX}tenant\u0000def456`,
      expect.objectContaining({
        'model-1': expect.objectContaining({ context: 1024 }),
      }),
    );
    const sourceSetCall = mockTokenConfigSet.mock.calls.find(([key]) =>
      key.startsWith(`${SCOPED_TOKEN_CONFIG_KEY_PREFIX}models`),
    );
    expect(sourceSetCall).toBeDefined();
  });

  it('accepts both { data: [...] } and plain array model responses for ids, token config, and strictDiscovery', async () => {
    const entries = [
      {
        id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
        pricing: { prompt: '0.00088', completion: '0.00088' },
        context_length: 131072,
      },
      {
        id: 'deepseek-ai/DeepSeek-V4.1-Flash',
        pricing: { prompt: '0.0003', completion: '0.0012' },
        context_length: 1000000,
      },
    ];
    const expectedIds = [
      'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      'deepseek-ai/DeepSeek-V4.1-Flash',
    ];
    const expectedTokenConfig = {
      'meta-llama/Llama-3.3-70B-Instruct-Turbo': {
        context: 131072,
        listed: 1,
        prompt: 880,
        completion: 880,
      },
      'deepseek-ai/DeepSeek-V4.1-Flash': {
        context: 1000000,
        listed: 1,
        prompt: 300,
        completion: 1200,
      },
    };

    for (const [label, payload] of [
      ['wrapped', { data: entries }],
      ['array', entries],
    ] as const) {
      mockTokenConfigSet.mockClear();
      mockedAxios.get.mockResolvedValueOnce({ data: payload });

      const models = await fetchModels({
        apiKey: 'testApiKey',
        baseURL: `https://api.${label}.example/v1`,
        name: `Test-${label}`,
        createTokenConfig: true,
        strictDiscovery: true,
      });

      expect(models).toEqual(expectedIds);
      expect(mockTokenConfigSet).toHaveBeenCalledWith(`Test-${label}`, expectedTokenConfig);
    }

    // Plain array without OpenRouter-shaped pricing (Together AI shape) still yields model ids
    mockTokenConfigSet.mockClear();
    mockedAxios.get.mockResolvedValueOnce({
      data: [
        {
          id: 'deepseek-ai/DeepSeek-V4.1-Flash',
          object: 'model',
          context_length: 1000000,
          pricing: { input: 0.3, output: 1.2 },
        },
      ],
    });
    await expect(
      fetchModels({
        apiKey: 'testApiKey',
        baseURL: 'https://api.together.ai/v1',
        name: 'Together',
        createTokenConfig: true,
        strictDiscovery: true,
      }),
    ).resolves.toEqual(['deepseek-ai/DeepSeek-V4.1-Flash']);
    expect(mockTokenConfigSet).not.toHaveBeenCalled();

    // Empty arrays are accepted under strictDiscovery in both shapes without overwriting token config
    for (const [label, payload] of [
      ['empty-wrapped', { data: [] }],
      ['empty-array', []],
    ] as const) {
      mockTokenConfigSet.mockClear();
      mockedAxios.get.mockResolvedValueOnce({ data: payload });
      await expect(
        fetchModels({
          apiKey: 'testApiKey',
          baseURL: `https://api.${label}.example/v1`,
          name: `Test-${label}`,
          createTokenConfig: true,
          strictDiscovery: true,
        }),
      ).resolves.toEqual([]);
      expect(mockTokenConfigSet).not.toHaveBeenCalled();
    }

    // Malformed shapes fail under strictDiscovery and return [] when non-strict
    const malformed = [
      ['string-array', ['model-1']],
      ['missing-id-array', [{ name: 'model-1' }]],
      ['empty-id-array', [{ id: '' }]],
      ['null-entry-array', [null]],
      ['nested-array', [[{ id: 'model-1' }]]],
      ['wrong-key-object', { models: [{ id: 'model-1' }] }],
      ['primitive', 'not-a-list'],
      ['null', null],
    ] as const;

    for (const [label, payload] of malformed) {
      mockTokenConfigSet.mockClear();
      mockedAxios.get.mockResolvedValueOnce({ data: payload });
      await expect(
        fetchModels({
          apiKey: 'testApiKey',
          baseURL: `https://api.strict-${label}.example/v1`,
          name: `Strict-${label}`,
          createTokenConfig: true,
          strictDiscovery: true,
        }),
      ).rejects.toThrow('Invalid model discovery response');
      expect(mockTokenConfigSet).not.toHaveBeenCalled();

      mockedAxios.get.mockResolvedValueOnce({ data: payload });
      await expect(
        fetchModels({
          apiKey: 'testApiKey',
          baseURL: `https://api.lenient-${label}.example/v1`,
          name: `Lenient-${label}`,
          createTokenConfig: true,
        }),
      ).resolves.toEqual([]);
      expect(mockTokenConfigSet).not.toHaveBeenCalled();
    }
  });
});

describe('getOpenAIModels', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    mockedAxios.get.mockRejectedValue(new Error('Network error'));
  });

  afterEach(() => {
    process.env = originalEnv;
    mockedAxios.get.mockReset();
  });

  it('returns default models when no environment configurations are provided (and fetch fails)', async () => {
    const models = await getOpenAIModels({ user: 'user456' });
    expect(models).toContain('gpt-5.5');
  });

  it('returns default models when OpenAI API key is user provided', async () => {
    mockedAxios.get.mockResolvedValue({ data: { data: [{ id: 'should-not-appear' }] } });
    process.env.OPENAI_API_KEY = AuthType.USER_PROVIDED;

    const models = await getOpenAIModels({ user: 'user456' });

    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(models).not.toContain('should-not-appear');
    expect(models).toContain('gpt-5.5');
  });

  it('fetches models when OpenAI API key is provided through options', async () => {
    mockedAxios.get.mockResolvedValue({ data: { data: [{ id: 'gpt-runtime-key' }] } });
    process.env.OPENAI_API_KEY = AuthType.USER_PROVIDED;

    const models = await getOpenAIModels({ user: 'user456', openAIApiKey: 'sk-runtime' });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.openai.com/v1/models'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-runtime',
        }),
      }),
    );
    expect(models).toEqual(['gpt-runtime-key']);
  });

  it('falls back to environment OpenAI API key when options key is empty', async () => {
    mockedAxios.get.mockResolvedValue({ data: { data: [{ id: 'gpt-env-key' }] } });
    process.env.OPENAI_API_KEY = 'sk-env';

    const models = await getOpenAIModels({ user: 'user456', openAIApiKey: '' });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.openai.com/v1/models'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-env',
        }),
      }),
    );
    expect(models).toEqual(['gpt-env-key']);
  });

  it('forwards configured custom headers to the OpenAI model fetch', async () => {
    mockedAxios.get.mockResolvedValue({ data: { data: [{ id: 'gpt-x' }] } });
    process.env.OPENAI_API_KEY = 'sk-env';

    await getOpenAIModels({
      user: 'user456',
      headers: { 'cf-aig-token': 'tok' },
      userObject: { id: 'user456' },
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining('https://api.openai.com/v1/models'),
      expect.objectContaining({
        headers: expect.objectContaining({ 'cf-aig-token': 'tok' }),
      }),
    );
  });

  it('returns `AZURE_OPENAI_MODELS` with `azure` flag (and fetch fails)', async () => {
    process.env.AZURE_OPENAI_MODELS = 'azure-model,azure-model-2';
    const models = await getOpenAIModels({ azure: true });
    expect(models).toEqual(expect.arrayContaining(['azure-model', 'azure-model-2']));
  });

  it('returns `OPENAI_MODELS` with no flags (and fetch fails)', async () => {
    process.env.OPENAI_MODELS = 'openai-model,openai-model-2';
    const models = await getOpenAIModels({});
    expect(models).toEqual(expect.arrayContaining(['openai-model', 'openai-model-2']));
  });

  it('utilizes proxy configuration when PROXY is set', async () => {
    mockedAxios.get.mockResolvedValue({
      data: {
        data: [],
      },
    });
    process.env.PROXY = 'http://localhost:8888';
    process.env.OPENAI_API_KEY = 'mockedApiKey';
    await getOpenAIModels({ user: 'user456' });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        httpsAgent: expect.anything(),
      }),
    );
  });
});

describe('getOpenAIModels sorting behavior', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.OPENAI_API_KEY = 'mockedApiKey';
    mockedAxios.get.mockResolvedValue({
      data: {
        data: [
          { id: 'gpt-3.5-turbo-instruct-0914' },
          { id: 'gpt-3.5-turbo-instruct' },
          { id: 'gpt-3.5-turbo' },
          { id: 'gpt-4-0314' },
          { id: 'gpt-4-turbo-preview' },
        ],
      },
    });
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.clearAllMocks();
  });

  it('ensures instruct models are listed last', async () => {
    const models = await getOpenAIModels({ user: 'user456' });

    expect(models[models.length - 1]).toMatch(/instruct/);

    const instructIndexes = models
      .map((model, index) => (model.includes('instruct') ? index : -1))
      .filter((index) => index !== -1);
    const nonInstructIndexes = models
      .map((model, index) => (!model.includes('instruct') ? index : -1))
      .filter((index) => index !== -1);

    expect(Math.max(...nonInstructIndexes)).toBeLessThan(Math.min(...instructIndexes));

    const expectedOrder = [
      'gpt-3.5-turbo',
      'gpt-4-0314',
      'gpt-4-turbo-preview',
      'gpt-3.5-turbo-instruct-0914',
      'gpt-3.5-turbo-instruct',
    ];
    expect(models).toEqual(expectedOrder);
  });

  it('keeps chat-latest when filtering official OpenAI results', async () => {
    mockedAxios.get.mockResolvedValue({
      data: {
        data: [
          { id: 'chat-latest' },
          { id: 'gpt-5.5' },
          { id: 'dall-e-3' },
          { id: 'gpt-image-2.6-sunburst' },
          { id: 'gpt-image-2.6-flare' },
          { id: 'chatgpt-image-latest' },
          { id: 'gpt-realtime-2' },
        ],
      },
    });

    const models = await getOpenAIModels({ user: 'user456' });

    expect(models).toContain('chat-latest');
    expect(models).toContain('gpt-5.5');
    expect(models).not.toContain('dall-e-3');
    expect(models).not.toContain('gpt-image-2.6-sunburst');
    expect(models).not.toContain('gpt-image-2.6-flare');
    expect(models).not.toContain('chatgpt-image-latest');
    expect(models).not.toContain('gpt-realtime-2');
  });

  it('preserves image aliases returned by a custom gateway', async () => {
    const imageModels = ['chatgpt-image-latest', 'gpt-image-2.5-flare'];
    process.env.OPENAI_REVERSE_PROXY = 'https://gateway.example.com/v1';
    mockedAxios.get.mockResolvedValue({ data: { data: imageModels.map((id) => ({ id })) } });

    expect(await getOpenAIModels()).toEqual(imageModels);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://gateway.example.com/v1/models',
      expect.any(Object),
    );
  });

  it('preserves explicitly configured image aliases without discovery', async () => {
    const configuredModels = ['chatgpt-image-latest', 'gpt-image-2.5-flare'];

    expect(await getOpenAIModels({ configuredModels })).toEqual(configuredModels);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'preserves image aliases configured through the environment (azure=%s)',
    async (azure) => {
      const imageModels = ['chatgpt-image-latest', 'gpt-image-2.5-flare'];
      process.env[azure ? 'AZURE_OPENAI_MODELS' : 'OPENAI_MODELS'] = imageModels.join(',');

      expect(await getOpenAIModels({ azure })).toEqual(imageModels);
      expect(mockedAxios.get).not.toHaveBeenCalled();
    },
  );
});

describe('fetchModels with Ollama specific logic', () => {
  const mockOllamaData = {
    data: {
      models: [{ name: 'Ollama-Base' }, { name: 'Ollama-Advanced' }],
    },
  };

  beforeEach(() => {
    mockedAxios.get.mockResolvedValue(mockOllamaData);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should fetch Ollama models when name starts with "ollama"', async () => {
    const models = await fetchModels({
      user: 'user789',
      apiKey: 'testApiKey',
      baseURL: 'https://api.ollama.test.com',
      name: 'OllamaAPI',
    });

    expect(models).toEqual(['Ollama-Base', 'Ollama-Advanced']);
    expect(mockedAxios.get).toHaveBeenCalledWith('https://api.ollama.test.com/api/tags', {
      headers: {},
      timeout: 5000,
    });
  });

  it('should pass custom timeout to Ollama fetchModels and its OpenAI-compatible fallback', async () => {
    mockedAxios.get.mockRejectedValueOnce(new Error('Ollama API error'));
    mockedAxios.get.mockResolvedValueOnce({
      data: {
        data: [{ id: 'fallback-model-1' }],
      },
    });

    const models = await fetchModels({
      user: 'user789',
      apiKey: 'testApiKey',
      baseURL: 'https://api.ollama.test.com',
      name: 'OllamaAPI',
      timeout: 20000,
    });

    expect(models).toEqual(['fallback-model-1']);
    expect(mockedAxios.get).toHaveBeenNthCalledWith(1, 'https://api.ollama.test.com/api/tags', {
      headers: {},
      timeout: 20000,
    });
    expect(mockedAxios.get).toHaveBeenNthCalledWith(
      2,
      'https://api.ollama.test.com/models',
      expect.objectContaining({
        timeout: 20000,
      }),
    );
  });

  it('should pass custom timeout to Ollama fetchModels when specified', async () => {
    const models = await fetchModels({
      user: 'user789',
      apiKey: 'testApiKey',
      baseURL: 'https://api.ollama.test.com',
      name: 'OllamaAPI',
      timeout: 20000,
    });

    expect(models).toEqual(['Ollama-Base', 'Ollama-Advanced']);
    expect(mockedAxios.get).toHaveBeenCalledWith('https://api.ollama.test.com/api/tags', {
      headers: {},
      timeout: 20000,
    });
  });

  it('should pass headers and user object to Ollama fetchModels', async () => {
    const customHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer custom-token',
    };
    const userObject = {
      id: 'user789',
      email: 'test@example.com',
    };

    (resolveHeaders as jest.Mock).mockReturnValueOnce(customHeaders);

    const models = await fetchModels({
      user: 'user789',
      apiKey: 'testApiKey',
      baseURL: 'https://api.ollama.test.com',
      name: 'ollama',
      headers: customHeaders,
      userObject,
    });

    expect(models).toEqual(['Ollama-Base', 'Ollama-Advanced']);
    expect(resolveHeaders).toHaveBeenCalledWith({
      headers: customHeaders,
      user: userObject,
      stripUnresolved: true,
    });
    expect(mockedAxios.get).toHaveBeenCalledWith('https://api.ollama.test.com/api/tags', {
      headers: customHeaders,
      timeout: 5000,
    });
  });

  it('should handle errors gracefully when fetching Ollama models fails and fallback to OpenAI-compatible fetch', async () => {
    mockedAxios.get.mockRejectedValueOnce(new Error('Ollama API error'));
    mockedAxios.get.mockResolvedValueOnce({
      data: {
        data: [{ id: 'fallback-model-1' }, { id: 'fallback-model-2' }],
      },
    });

    const models = await fetchModels({
      user: 'user789',
      apiKey: 'testApiKey',
      baseURL: 'https://api.ollama.test.com',
      name: 'OllamaAPI',
    });

    expect(models).toEqual(['fallback-model-1', 'fallback-model-2']);
    expect(logAxiosError).toHaveBeenCalledWith({
      message:
        'Failed to fetch models from Ollama API. Attempting to fetch via OpenAI-compatible endpoint.',
      error: expect.any(Error),
    });
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('should return an empty array if no baseURL is provided', async () => {
    const models = await fetchModels({
      user: 'user789',
      apiKey: 'testApiKey',
      name: 'OllamaAPI',
    });
    expect(models).toEqual([]);
  });

  it('should not fetch Ollama models if the name does not start with "ollama"', async () => {
    mockedAxios.get.mockResolvedValue({
      data: {
        data: [{ id: 'model-1' }, { id: 'model-2' }],
      },
    });

    const models = await fetchModels({
      user: 'user789',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
    });

    expect(models).toEqual(['model-1', 'model-2']);
    expect(mockedAxios.get).toHaveBeenCalledWith('https://api.test.com/models', expect.any(Object));
  });

  it('writes Ollama models to cache with TTL', async () => {
    mockCacheGet.mockReset().mockResolvedValue(undefined);
    mockCacheSet.mockReset().mockResolvedValue(true);

    await fetchModels({
      apiKey: 'testApiKey',
      baseURL: 'https://api.ollama.test.com',
      name: 'OllamaAPI',
    });

    expect(mockCacheSet).toHaveBeenCalledWith(
      expect.any(String),
      ['Ollama-Base', 'Ollama-Advanced'],
      Time.TWO_MINUTES,
    );
  });

  it('returns Ollama models from cache without hitting server', async () => {
    mockCacheGet.mockReset().mockResolvedValue(['cached-ollama-model']);
    mockCacheSet.mockReset().mockResolvedValue(true);

    const models = await fetchModels({
      apiKey: 'testApiKey',
      baseURL: 'https://api.ollama.test.com',
      name: 'OllamaAPI',
    });

    expect(models).toEqual(['cached-ollama-model']);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });
});

describe('fetchModels URL construction with trailing slashes', () => {
  beforeEach(() => {
    mockedAxios.get.mockResolvedValue({
      data: {
        data: [{ id: 'model-1' }, { id: 'model-2' }],
      },
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should not create double slashes when baseURL has a trailing slash', async () => {
    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com/v1/',
      name: 'TestAPI',
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://api.test.com/v1/models',
      expect.any(Object),
    );
  });

  it('should handle baseURL without trailing slash normally', async () => {
    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com/v1',
      name: 'TestAPI',
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://api.test.com/v1/models',
      expect.any(Object),
    );
  });

  it('should handle baseURL with multiple trailing slashes', async () => {
    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com/v1///',
      name: 'TestAPI',
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://api.test.com/v1/models',
      expect.any(Object),
    );
  });

  it('should correctly append query params after stripping trailing slashes', async () => {
    await fetchModels({
      user: 'user123',
      apiKey: 'testApiKey',
      baseURL: 'https://api.test.com/v1/',
      name: 'TestAPI',
      userIdQuery: true,
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://api.test.com/v1/models?user=user123',
      expect.any(Object),
    );
  });
});

describe('splitAndTrim', () => {
  it('should split a string by commas and trim each value', () => {
    const input = ' model1, model2 , model3,model4 ';
    const expected = ['model1', 'model2', 'model3', 'model4'];
    expect(splitAndTrim(input)).toEqual(expected);
  });

  it('should return an empty array for empty input', () => {
    expect(splitAndTrim('')).toEqual([]);
  });

  it('should return an empty array for null input', () => {
    expect(splitAndTrim(null)).toEqual([]);
  });

  it('should return an empty array for undefined input', () => {
    expect(splitAndTrim(undefined)).toEqual([]);
  });

  it('should filter out empty values after trimming', () => {
    const input = 'model1,,  ,model2,';
    const expected = ['model1', 'model2'];
    expect(splitAndTrim(input)).toEqual(expected);
  });
});

describe('getAnthropicModels', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.clearAllMocks();
  });

  it('returns default models when ANTHROPIC_MODELS is not set', async () => {
    delete process.env.ANTHROPIC_MODELS;
    const models = await getAnthropicModels();
    expect(models).toEqual(defaultModels[EModelEndpoint.anthropic]);
  });

  it('returns models from ANTHROPIC_MODELS when set', async () => {
    process.env.ANTHROPIC_MODELS = 'claude-1, claude-2 ';
    const models = await getAnthropicModels();
    expect(models).toEqual(['claude-1', 'claude-2']);
  });

  it('should use Anthropic-specific headers when fetching models', async () => {
    delete process.env.ANTHROPIC_MODELS;
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';

    mockedAxios.get.mockResolvedValue({
      data: {
        data: [{ id: 'claude-3' }, { id: 'claude-4' }],
      },
    });

    await fetchModels({
      user: 'user123',
      apiKey: 'test-anthropic-key',
      baseURL: 'https://api.anthropic.com/v1',
      name: EModelEndpoint.anthropic,
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/models',
      expect.objectContaining({
        headers: {
          'x-api-key': 'test-anthropic-key',
          'anthropic-version': expect.any(String),
        },
      }),
    );
  });

  it('forwards custom headers for the Anthropic endpoint alongside managed auth', async () => {
    const customHeaders = {
      'X-Custom-Header': 'custom-value',
    };

    mockedAxios.get.mockResolvedValue({
      data: {
        data: [{ id: 'claude-3' }],
      },
    });

    await fetchModels({
      user: 'user123',
      apiKey: 'test-anthropic-key',
      baseURL: 'https://api.anthropic.com/v1',
      name: EModelEndpoint.anthropic,
      headers: customHeaders,
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: {
          'X-Custom-Header': 'custom-value',
          'x-api-key': 'test-anthropic-key',
          'anthropic-version': expect.any(String),
        },
      }),
    );
  });

  it('threads configured headers through getAnthropicModels to the fetch', async () => {
    delete process.env.ANTHROPIC_MODELS;
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    mockedAxios.get.mockResolvedValue({ data: { data: [{ id: 'claude-3' }] } });

    await getAnthropicModels({
      user: 'user123',
      headers: { 'cf-aig-token': 'tok' },
      userObject: { id: 'user123' },
    });

    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ 'cf-aig-token': 'tok' }),
      }),
    );
  });

  it('uses Authorization: Bearer without x-api-key for custom Anthropic endpoints with bearerAuth and separates cache keys', async () => {
    mockedAxios.get.mockResolvedValue({
      data: { data: [{ id: 'claude-sonnet-4-5' }] },
    });

    await fetchModels({
      apiKey: 'user-bearer-key',
      baseURL: 'https://gateway.example.com',
      name: 'Claude-Gateway',
      provider: EModelEndpoint.anthropic,
      bearerAuth: true,
      headers: {
        Authorization: 'Bearer static-ignored',
        'X-Api-Key': 'static-ignored',
        'X-Tenant': 'acme',
      },
    });

    expect(mockedAxios.get).toHaveBeenLastCalledWith(
      'https://gateway.example.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer user-bearer-key',
          'X-Tenant': 'acme',
          'anthropic-version': expect.any(String),
        }),
      }),
    );
    const bearerCallHeaders = mockedAxios.get.mock.calls[mockedAxios.get.mock.calls.length - 1]?.[1]
      ?.headers as Record<string, string>;
    expect(bearerCallHeaders['x-api-key']).toBeUndefined();
    expect(bearerCallHeaders['X-Api-Key']).toBeUndefined();

    const bearerCacheKey = mockCacheSet.mock.calls[mockCacheSet.mock.calls.length - 1]?.[0];

    await fetchModels({
      apiKey: 'user-bearer-key',
      baseURL: 'https://gateway.example.com',
      name: 'Claude-Gateway',
      provider: EModelEndpoint.anthropic,
      bearerAuth: false,
    });

    const apiKeyCacheKey = mockCacheSet.mock.calls[mockCacheSet.mock.calls.length - 1]?.[0];
    expect(bearerCacheKey).toBeDefined();
    expect(apiKeyCacheKey).toBeDefined();
    expect(bearerCacheKey).not.toBe(apiKeyCacheKey);
  });

  it('does not cache a 401 failure or fall back to x-api-key when retrying a bearerAuth custom Anthropic discovery', async () => {
    mockedAxios.get
      .mockRejectedValueOnce(new Error('401 Unauthorized'))
      .mockResolvedValueOnce({ data: { data: [{ id: 'claude-sonnet-4-5' }] } });

    const first = await fetchModels({
      apiKey: 'bad-bearer-key',
      baseURL: 'https://gateway.example.com',
      name: 'Claude-Gateway',
      provider: EModelEndpoint.anthropic,
      bearerAuth: true,
    });
    expect(first).toEqual([]);
    expect(mockCacheSet).not.toHaveBeenCalled();

    const retry = await fetchModels({
      apiKey: 'good-bearer-key',
      baseURL: 'https://gateway.example.com',
      name: 'Claude-Gateway',
      provider: EModelEndpoint.anthropic,
      bearerAuth: true,
    });
    expect(retry).toEqual(['claude-sonnet-4-5']);
    const retryHeaders = mockedAxios.get.mock.calls[mockedAxios.get.mock.calls.length - 1]?.[1]
      ?.headers as Record<string, string>;
    expect(retryHeaders.Authorization).toBe('Bearer good-bearer-key');
    expect(retryHeaders['x-api-key']).toBeUndefined();
  });
});

describe('getGoogleModels', () => {
  let originalEnv: NodeJS.ProcessEnv;
  const defaults = defaultModels[EModelEndpoint.google];
  const listing = (...ids: string[]) => ({
    data: { data: ids.map((id) => ({ id: `models/${id}` })) },
  });

  beforeEach(() => {
    originalEnv = { ...process.env };
    delete process.env.GOOGLE_MODELS;
    delete process.env.GOOGLE_REVERSE_PROXY;
    process.env.GOOGLE_KEY = 'test-google-key';
    mockedAxios.get.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns default models without discovery unless fetch is enabled', async () => {
    await expect(getGoogleModels()).resolves.toEqual(defaults);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it('returns models from GOOGLE_MODELS even when fetch is enabled', async () => {
    process.env.GOOGLE_MODELS = 'gemini-pro, bard ';
    await expect(getGoogleModels({ fetch: true })).resolves.toEqual(['gemini-pro', 'bard']);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it.each([
    ['no GOOGLE_KEY', { GOOGLE_KEY: '' }],
    ['a user-provided key', { GOOGLE_KEY: 'user_provided' }],
    ['GOOGLE_REVERSE_PROXY', { GOOGLE_REVERSE_PROXY: 'https://proxy.example.com' }],
  ])('returns default models without discovery with %s', async (_label, env) => {
    Object.assign(process.env, env);
    await expect(getGoogleModels({ fetch: true })).resolves.toEqual(defaults);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it('discovers Helium independently of the defaults without accepting non-chat IDs', async () => {
    const catalog = jest.replaceProperty(defaultModels, EModelEndpoint.google, []);
    try {
      const models = await getGoogleModels({
        fetch: true,
        fetchModels: async () => [
          'models/gemini-helium',
          'gemini-helium',
          'gemini-helium-tts',
          'gemini-embedding-2',
          'imagen-4.0-generate-001',
          'gemini-flash-latest',
        ],
      });
      expect(models).toEqual(['gemini-helium']);
    } finally {
      catalog.restore();
    }
  });

  it('appends discovered versioned Gemini chat models to the defaults', async () => {
    process.env.OPENAI_ORGANIZATION = 'org-openai-only';
    mockedAxios.get.mockResolvedValueOnce(
      listing(
        'gemini-2.5-flash',
        'gemini-2.5-flash-preview-tts',
        'gemini-2.5-computer-use-preview-10-2025',
        'gemini-3.1-pro-preview-customtools',
        'gemini-3.1-flash-image',
        'gemini-3.5-live-translate-preview',
        'gemini-3.8-live',
        'gemini-embedding-2',
        'gemini-flash-latest',
        'gemini-omni-1.2-flash',
        'gemini-4-argon',
        'gemini-4-xenon',
        'gemini-4-xenon',
        'gemma-4-31b-it',
      ),
    );
    // Unlisted defaults stay: Vertex agents validate against this same catalog.
    await expect(getGoogleModels({ fetch: true })).resolves.toEqual([
      ...defaults,
      'gemini-4-xenon',
    ]);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://generativelanguage.googleapis.com/v1beta/openai/models',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-google-key' }),
      }),
    );
    expect(mockedAxios.get.mock.calls[0]?.[1]?.headers).not.toHaveProperty('OpenAI-Organization');
  });

  it('falls back to default models when discovery fails', async () => {
    mockedAxios.get.mockRejectedValueOnce(new Error('network down'));
    await expect(getGoogleModels({ fetch: true })).resolves.toEqual(defaults);
  });

  it('returns default models when no listed model can chat', async () => {
    mockedAxios.get.mockResolvedValueOnce(
      listing(
        'gemini-embedding-2',
        'gemini-2.5-embedding',
        'gemini-2.5-flash-TTS',
        'gemma-4-31b-it',
      ),
    );
    await expect(getGoogleModels({ fetch: true })).resolves.toEqual(defaults);
  });

  it('ignores non-string entries in malformed listings without losing default models', async () => {
    mockedAxios.get.mockResolvedValueOnce({
      data: { data: [{ id: null }, {}, { id: 'models/gemini-4-xenon' }] },
    });
    await expect(getGoogleModels({ fetch: true })).resolves.toEqual([
      ...defaults,
      'gemini-4-xenon',
    ]);
  });

  it('treats whitespace-only GOOGLE_REVERSE_PROXY as unset', async () => {
    process.env.GOOGLE_REVERSE_PROXY = '   ';
    mockedAxios.get.mockResolvedValueOnce(listing('gemini-4-xenon'));
    await expect(getGoogleModels({ fetch: true })).resolves.toEqual([
      ...defaults,
      'gemini-4-xenon',
    ]);
  });

  it('uses caller-supplied discovery config and fetch client without reading process.env', async () => {
    process.env.GOOGLE_MODELS = 'env-should-not-win';
    process.env.GOOGLE_KEY = 'env-key';
    process.env.GOOGLE_REVERSE_PROXY = 'https://env-proxy.example.com';
    const customFetch = jest.fn().mockResolvedValue(['models/gemini-4-xenon']);

    await expect(
      getGoogleModels({
        fetch: true,
        apiKey: 'injected-key',
        reverseProxyUrl: undefined,
        envModels: undefined,
        fetchModels: customFetch,
      }),
    ).resolves.toEqual([...defaults, 'gemini-4-xenon']);

    expect(customFetch).toHaveBeenCalledWith({
      apiKey: 'injected-key',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      name: EModelEndpoint.google,
      createTokenConfig: false,
    });
    expect(mockedAxios.get).not.toHaveBeenCalled();

    // Explicit undefined apiKey suppresses discovery even when process.env.GOOGLE_KEY is set.
    customFetch.mockClear();
    await expect(
      getGoogleModels({
        fetch: true,
        apiKey: undefined,
        reverseProxyUrl: undefined,
        envModels: undefined,
        fetchModels: customFetch,
      }),
    ).resolves.toEqual(defaults);
    expect(customFetch).not.toHaveBeenCalled();
  });

  it('propagates discovery outages under strictDiscovery and preserves saved Google models', async () => {
    const config: AppConfig = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      endpoints: { google: { fetch: true } },
      modelSpecs: {
        list: [
          {
            name: 'google-spec',
            preset: { endpoint: EModelEndpoint.google, model: 'gemini-2.5-flash' },
          },
        ],
      },
    };
    const getAppConfig = async () => config;
    const modelService = createModelsService({
      getAppConfig,
      loadDefaultModels: async () => ({}),
      loadConfigModels: async () => ({}),
      defaultEndpointsConfig: {},
      loadAsyncEndpoints: async () => ({}),
    });
    const resolve = createSavedSpecTargetResolver({
      getAppConfig,
      getEndpointsConfig: async () => ({ [EModelEndpoint.google]: { order: 0 } }),
      getEndpointModelsConfig: modelService.getEndpointModelsConfig,
    });
    const stored = {
      endpoint: 'retired-endpoint',
      spec: 'google-spec',
      model: 'gemini-4-xenon',
    };
    const outage = new Error('Gemini timed out');

    mockedAxios.get.mockRejectedValueOnce(outage);
    await expect(resolve({ config, user: { id: 'owner' } } as ServerRequest, stored)).rejects.toBe(
      outage,
    );

    mockedAxios.get.mockResolvedValueOnce(listing('gemini-4-xenon'));
    await expect(
      resolve({ config, user: { id: 'owner' } } as ServerRequest, stored),
    ).resolves.toMatchObject({
      endpoint: EModelEndpoint.google,
      model: 'gemini-4-xenon',
    });
  });
});

describe('getBedrockModels', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns default models when BEDROCK_AWS_MODELS is not set', () => {
    delete process.env.BEDROCK_AWS_MODELS;
    const models = getBedrockModels();
    expect(models).toEqual(defaultModels[EModelEndpoint.bedrock]);
  });

  it('returns models from BEDROCK_AWS_MODELS when set', () => {
    process.env.BEDROCK_AWS_MODELS = 'anthropic.claude-v2, ai21.j2-ultra ';
    const models = getBedrockModels();
    expect(models).toEqual(['anthropic.claude-v2', 'ai21.j2-ultra']);
  });
});

describe('fetchModels caching behavior', () => {
  beforeEach(() => {
    mockCacheGet.mockReset().mockResolvedValue(undefined);
    mockCacheSet.mockReset().mockResolvedValue(true);
    mockedAxios.get.mockResolvedValue({
      data: { data: [{ id: 'cached-model-1' }, { id: 'cached-model-2' }] },
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('writes fetched models to cache with TTL', async () => {
    await fetchModels({
      apiKey: 'key',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
    });

    expect(mockCacheSet).toHaveBeenCalledWith(
      expect.any(String),
      ['cached-model-1', 'cached-model-2'],
      Time.TWO_MINUTES,
    );
  });

  it.each(['read', 'write', 'token read', 'token write', 'ollama write'])(
    'returns provider models after a cache %s failure',
    async (operation) => {
      const secret = 'sk-CANARY-cache-error';
      const failure = Object.assign(new Error(`Redis unavailable: ${secret}`), {
        status: 503,
        config: { headers: { Authorization: secret } },
      });
      const warn = jest.spyOn(logger, 'warn');
      if (operation === 'read') mockCacheGet.mockRejectedValue(failure);
      if (operation === 'write' || operation === 'ollama write')
        mockCacheSet.mockRejectedValue(failure);
      if (operation === 'token read') {
        mockCacheGet.mockResolvedValue(['stale-model']);
        mockTokenConfigGet.mockRejectedValue(failure);
      }
      if (operation === 'token write') {
        mockTokenConfigSet.mockRejectedValue(failure);
        mockedAxios.get.mockResolvedValue({
          data: {
            data: ['cached-model-1', 'cached-model-2'].map((id) => ({
              id,
              pricing: { prompt: '0.002', completion: '0.001' },
              context_length: 1024,
            })),
          },
        });
      }
      const ollama = operation === 'ollama write';
      if (ollama) {
        mockedAxios.get.mockResolvedValue({ data: { models: [{ name: 'ollama-model' }] } });
      }

      await expect(
        fetchModels({
          apiKey: secret,
          baseURL: 'https://api.test.com',
          name: ollama ? 'Ollama' : 'TestAPI',
          tokenKey: 'test-token-key',
        }),
      ).resolves.toEqual(ollama ? ['ollama-model'] : ['cached-model-1', 'cached-model-2']);
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[fetchModels]'), {
        type: 'Error',
        status: 503,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
      expect(logAxiosError).not.toHaveBeenCalled();
    },
  );

  it('returns cached result without making HTTP request', async () => {
    mockCacheGet.mockResolvedValue(['from-cache']);

    const models = await fetchModels({
      apiKey: 'key',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
    });

    expect(models).toEqual(['from-cache']);
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(mockCacheSet).not.toHaveBeenCalled();
  });

  it('does not read or write cache when skipCache is true', async () => {
    await fetchModels({
      apiKey: 'key',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      skipCache: true,
    });

    expect(mockCacheGet).not.toHaveBeenCalled();
    expect(mockCacheSet).not.toHaveBeenCalled();
  });

  it('does not write to cache when fetch returns empty models', async () => {
    mockedAxios.get.mockResolvedValue({ data: { data: [] } });

    await fetchModels({
      apiKey: 'key',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
    });

    expect(mockCacheSet).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.any(Number),
    );
  });

  it('skips MODEL_QUERIES cache when both headers and userObject are supplied (user-scoped response)', async () => {
    await fetchModels({
      apiKey: 'key',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      headers: { Authorization: 'Bearer some-user-token' },
      userObject: { id: 'user-1' },
    });

    expect(mockCacheGet).not.toHaveBeenCalled();
    expect(mockCacheSet).not.toHaveBeenCalled();
  });

  it('still uses cache when headers are supplied without a userObject (no per-user resolution)', async () => {
    await fetchModels({
      apiKey: 'key',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      headers: { 'X-Static-Header': 'static-value' },
    });

    expect(mockCacheGet).toHaveBeenCalled();
    expect(mockCacheSet).toHaveBeenCalled();
  });

  it('still uses cache when userObject is supplied without headers', async () => {
    await fetchModels({
      apiKey: 'key',
      baseURL: 'https://api.test.com',
      name: 'TestAPI',
      userObject: { id: 'user-1' },
    });

    expect(mockCacheGet).toHaveBeenCalled();
    expect(mockCacheSet).toHaveBeenCalled();
  });
});

describe('configured model lists skip provider discovery', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    delete process.env.OPENAI_MODELS;
    delete process.env.ANTHROPIC_MODELS;
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    mockedAxios.get.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns the configured OpenAI list without requesting /models', async () => {
    const models = await getOpenAIModels({ user: 'user-1', configuredModels: ['gpt-a', 'gpt-b'] });
    expect(models).toEqual(['gpt-a', 'gpt-b']);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it('returns the configured Anthropic list without requesting /models', async () => {
    const models = await getAnthropicModels({ user: 'user-1', configuredModels: ['claude-a'] });
    expect(models).toEqual(['claude-a']);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it('returns the configured Google list without requesting /models', async () => {
    process.env.GOOGLE_KEY = 'test-google-key';
    const models = await getGoogleModels({ configuredModels: ['gemini-a'], fetch: true });
    expect(models).toEqual(['gemini-a']);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it('still discovers models when no list is configured', async () => {
    mockedAxios.get.mockResolvedValue({ data: { data: [{ id: 'gpt-discovered' }] } });
    await getOpenAIModels({ user: 'user-1' });
    expect(mockedAxios.get).toHaveBeenCalled();
  });
});

describe('fetchModels in-flight sharing', () => {
  type ModelsResponse = { data: { data: Array<Record<string, unknown>> } };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  /** Lets every caller pass its cache lookup and reach the provider request. */
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const listing = (...ids: string[]): ModelsResponse => ({
    data: { data: ids.map((id) => ({ id })) },
  });

  beforeEach(() => {
    mockedAxios.get.mockReset();
  });

  afterAll(() => {
    mockedAxios.get.mockReset().mockResolvedValue(listing('model-1', 'model-2'));
  });

  it('sends one provider request for concurrent callers that miss the shared cache', async () => {
    const gate = deferred<ModelsResponse>();
    mockedAxios.get.mockReturnValue(gate.promise);
    const params = { apiKey: 'key', baseURL: 'https://shared.test/v1', name: 'Shared' };

    const calls = Array.from({ length: 5 }, () => fetchModels(params));
    await flush();
    gate.resolve(listing('model-a', 'model-b'));
    const results = await Promise.all(calls);

    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    expect(results).toEqual(Array.from({ length: 5 }, () => ['model-a', 'model-b']));
  });

  it('keeps each caller storing the token config under its own key', async () => {
    const gate = deferred<ModelsResponse>();
    mockedAxios.get.mockReturnValue(gate.promise);
    const params = { apiKey: 'key', baseURL: 'https://pricing.test/v1', name: 'Pricing' };
    const priced = {
      id: 'model-a',
      pricing: { prompt: '0.002', completion: '0.001' },
      context_length: 1024,
    };

    const calls = ['token-a', 'token-b'].map((tokenKey) => fetchModels({ ...params, tokenKey }));
    await flush();
    gate.resolve({ data: { data: [priced] } });
    await expect(Promise.all(calls)).resolves.toEqual([['model-a'], ['model-a']]);

    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    for (const tokenKey of ['token-a', 'token-b']) {
      expect(mockTokenConfigSet).toHaveBeenCalledWith(
        tokenKey,
        expect.objectContaining({ 'model-a': expect.objectContaining({ context: 1024 }) }),
      );
    }
  });

  it.each<[string, Partial<FetchModelsParams>]>([
    ['another base URL', { baseURL: 'https://other.test/v1' }],
    ['another API key', { apiKey: 'other-key' }],
    ['another native provider', { provider: EModelEndpoint.anthropic }],
    ['another timeout', { timeout: 25_000 }],
  ])('does not share requests that differ by %s', async (_label, other) => {
    const gate = deferred<ModelsResponse>();
    mockedAxios.get.mockReturnValue(gate.promise);
    const params = { apiKey: 'key', baseURL: 'https://keyed.test/v1', name: 'Keyed' };

    const calls = [fetchModels(params), fetchModels({ ...params, ...other })];
    await flush();
    gate.resolve(listing('model-a'));
    await Promise.all(calls);

    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'headers resolved for a user',
      { headers: { Authorization: 'Bearer user-token' }, userObject: { id: 'user-1' } },
    ],
    ['a user query parameter', { userIdQuery: true, user: 'user-1' }],
    ['a skipped cache', { skipCache: true }],
  ])('never shares a request made with %s', async (_label, scoped) => {
    const gate = deferred<ModelsResponse>();
    mockedAxios.get.mockReturnValue(gate.promise);
    const params = { apiKey: 'key', baseURL: 'https://scoped.test/v1', name: 'Scoped', ...scoped };

    const calls = [fetchModels(params), fetchModels(params)];
    await flush();
    gate.resolve(listing('model-a'));
    await Promise.all(calls);

    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('does not remember a failed request for later callers', async () => {
    const gate = deferred<ModelsResponse>();
    mockedAxios.get.mockReturnValueOnce(gate.promise);
    const params = { apiKey: 'key', baseURL: 'https://failing.test/v1', name: 'Failing' };

    const calls = Array.from({ length: 3 }, () => fetchModels(params));
    await flush();
    gate.reject(new Error('provider unavailable'));
    await expect(Promise.all(calls)).resolves.toEqual([[], [], []]);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);

    mockedAxios.get.mockResolvedValueOnce(listing('recovered'));
    await expect(fetchModels(params)).resolves.toEqual(['recovered']);
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('does not keep a finished request for later callers', async () => {
    mockedAxios.get.mockResolvedValue(listing('model-a'));
    const params = { apiKey: 'key', baseURL: 'https://settled.test/v1', name: 'Settled' };

    await fetchModels(params);
    await fetchModels(params);

    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('shares one Ollama request, and one fallback request when it fails', async () => {
    const tags = deferred<{ data: { models: Array<{ name: string }> } }>();
    const models = deferred<ModelsResponse>();
    mockedAxios.get.mockImplementation((url: string) =>
      url.endsWith('/api/tags') ? tags.promise : models.promise,
    );
    const params = { apiKey: 'key', baseURL: 'https://ollama.test/v1', name: 'ollama' };

    const calls = [fetchModels(params), fetchModels(params), fetchModels(params)];
    await flush();
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    tags.reject(new Error('no tags endpoint'));
    await flush();
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    models.resolve(listing('llama3'));

    await expect(Promise.all(calls)).resolves.toEqual([['llama3'], ['llama3'], ['llama3']]);
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('shares a successful Ollama request between concurrent callers', async () => {
    const tags = deferred<{ data: { models: Array<{ name: string }> } }>();
    mockedAxios.get.mockReturnValue(tags.promise);
    const params = { apiKey: 'key', baseURL: 'https://ollama-ok.test/v1', name: 'ollama-local' };

    const calls = [fetchModels(params), fetchModels(params)];
    await flush();
    tags.resolve({ data: { models: [{ name: 'llama3' }] } });

    await expect(Promise.all(calls)).resolves.toEqual([['llama3'], ['llama3']]);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://ollama-ok.test/api/tags',
      expect.any(Object),
    );
  });

  it('shares one request when one caller omits timeout and another explicitly sets the default', async () => {
    const gate = deferred<ModelsResponse>();
    mockedAxios.get.mockReturnValue(gate.promise);
    const params = { apiKey: 'key', baseURL: 'https://same-timeout.test/v1', name: 'SameTimeout' };

    const calls = [
      fetchModels(params),
      fetchModels({ ...params, timeout: DEFAULT_MODEL_FETCH_TIMEOUT_MS }),
    ];
    await flush();
    gate.resolve(listing('model-a'));

    await expect(Promise.all(calls)).resolves.toEqual([['model-a'], ['model-a']]);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
  });
});
