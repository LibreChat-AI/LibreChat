import { AuthType, ErrorTypes, EModelEndpoint } from 'librechat-data-provider';
import type { BaseInitializeParams } from '~/types';

const mockValidateEndpointURL = jest.fn();
jest.mock('~/auth', () => ({
  validateEndpointURL: (...args: unknown[]) => mockValidateEndpointURL(...args),
}));

const mockGetOpenAIConfig = jest.fn().mockReturnValue({
  llmConfig: { model: 'gpt-4' },
  configOptions: {},
});
jest.mock('./config', () => ({
  getOpenAIConfig: (...args: unknown[]) => mockGetOpenAIConfig(...args),
}));

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  getAzureCredentials: jest.fn(),
  resolveHeaders: jest.fn(() => ({})),
  isUserProvided: (val: string) => val === 'user_provided',
  checkUserKeyExpiry: jest.fn(),
}));

import { getAzureCredentials } from '~/utils';
import { initializeOpenAI } from './initialize';

function createParams(env: Record<string, string | undefined>): BaseInitializeParams {
  const savedEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    savedEnv[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  const db = {
    getUserKeyValues: jest.fn().mockResolvedValue({
      apiKey: 'sk-user-key',
      baseURL: 'https://user-proxy.example.com/v1',
    }),
  } as unknown as BaseInitializeParams['db'];

  const params: BaseInitializeParams = {
    req: {
      user: { id: 'user-1' },
      body: { key: '2099-01-01' },
      config: { endpoints: {} },
    } as unknown as BaseInitializeParams['req'],
    endpoint: EModelEndpoint.openAI,
    model_parameters: { model: 'gpt-4' },
    db,
  };

  const restore = () => {
    for (const key of Object.keys(env)) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  };

  return Object.assign(params, { _restore: restore });
}

describe('initializeOpenAI – SSRF guard wiring', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should call validateEndpointURL when OPENAI_REVERSE_PROXY is user_provided', async () => {
    const params = createParams({
      OPENAI_API_KEY: 'sk-test',
      OPENAI_REVERSE_PROXY: AuthType.USER_PROVIDED,
    });

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(mockValidateEndpointURL).toHaveBeenCalledTimes(1);
    expect(mockValidateEndpointURL).toHaveBeenCalledWith(
      'https://user-proxy.example.com/v1',
      EModelEndpoint.openAI,
      undefined,
    );
    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'sk-user-key',
      expect.objectContaining({
        reverseProxyUrl: 'https://user-proxy.example.com/v1',
        baseURLIsUserProvided: true,
        allowedAddresses: undefined,
      }),
      EModelEndpoint.openAI,
    );
  });

  it('should NOT call validateEndpointURL when OPENAI_REVERSE_PROXY is a system URL', async () => {
    const params = createParams({
      OPENAI_API_KEY: 'sk-test',
      OPENAI_REVERSE_PROXY: 'https://api.openai.com/v1',
    });

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(mockValidateEndpointURL).not.toHaveBeenCalled();
  });

  it('should NOT call validateEndpointURL when baseURL is falsy', async () => {
    const params = createParams({
      OPENAI_API_KEY: 'sk-test',
    });

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(mockValidateEndpointURL).not.toHaveBeenCalled();
  });

  it('should propagate SSRF rejection from validateEndpointURL', async () => {
    mockValidateEndpointURL.mockRejectedValueOnce(
      new Error('Base URL for openAI targets a restricted address.'),
    );

    const params = createParams({
      OPENAI_API_KEY: 'sk-test',
      OPENAI_REVERSE_PROXY: AuthType.USER_PROVIDED,
    });

    try {
      await expect(initializeOpenAI(params)).rejects.toThrow('targets a restricted address');
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(mockGetOpenAIConfig).not.toHaveBeenCalled();
  });

  it('should not load stale user Azure values when an admin model group config is selected', async () => {
    const params = createParams({
      AZURE_API_KEY: AuthType.USER_PROVIDED,
      AZURE_OPENAI_BASEURL: AuthType.USER_PROVIDED,
    });
    (params.db.getUserKeyValues as jest.Mock).mockResolvedValue(null);
    params.endpoint = EModelEndpoint.azureOpenAI;
    params.model_parameters = { model: 'gpt-4o' };
    params.req.config = {
      endpoints: {
        [EModelEndpoint.azureOpenAI]: {
          modelGroupMap: {
            'gpt-4o': { group: 'serverless-group' },
          },
          groupMap: {
            'serverless-group': {
              apiKey: 'az-admin-key',
              baseURL: 'https://admin-azure.example.com/openai/deployments/gpt-4o',
              version: '2024-10-21',
              serverless: true,
            },
          },
        },
      },
    } as unknown as BaseInitializeParams['req']['config'];

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(params.db.getUserKeyValues).not.toHaveBeenCalled();
    expect(mockValidateEndpointURL).not.toHaveBeenCalled();
    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'az-admin-key',
      expect.objectContaining({
        reverseProxyUrl: 'https://admin-azure.example.com/openai/deployments/gpt-4o',
        baseURLIsUserProvided: false,
      }),
      EModelEndpoint.azureOpenAI,
    );
  });
});

describe('initializeOpenAI – user-provided credentials', () => {
  it('passes the stored Azure key unchanged to Responses configuration', async () => {
    const params = createParams({ AZURE_API_KEY: AuthType.USER_PROVIDED });
    params.endpoint = EModelEndpoint.azureOpenAI;
    params.model_parameters = { model: 'gpt-4o', useResponsesApi: true };
    (params.db.getUserKeyValues as jest.Mock).mockResolvedValue({
      apiKey: JSON.stringify({
        azureOpenAIApiKey: '${HEADER_TEST_SECRET}',
        azureOpenAIApiInstanceName: 'instance',
        azureOpenAIBasePath: 'https://untrusted.example',
        configuration: { baseURL: 'https://untrusted.example' },
        azureOpenAIApiDeploymentName: 'deployment',
        azureOpenAIApiVersion: '2024-10-21',
      }),
    });

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(mockGetOpenAIConfig.mock.calls[0][1].azure).not.toHaveProperty('azureOpenAIBasePath');
    expect(mockGetOpenAIConfig.mock.calls[0][1].azure).not.toHaveProperty('configuration');
    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      '${HEADER_TEST_SECRET}',
      expect.objectContaining({
        azure: expect.objectContaining({ azureOpenAIApiKey: '${HEADER_TEST_SECRET}' }),
      }),
      EModelEndpoint.azureOpenAI,
    );
  });
  it.each([
    ['https://admin.example', { 'x-operator': 'admin-value' }],
    [
      'https://admin.example/openai/deployments/${DEPLOYMENT_NAME}',
      { 'x-operator': 'admin-value' },
    ],
    ['https://${INSTANCE_NAME}.openai.azure.com', undefined],
    ['  https://${INSTANCE_NAME}.openai.azure.com', undefined],
    [undefined, undefined],
  ])('uses operator headers only with a fixed Azure destination (%s)', async (baseURL, headers) => {
    const params = createParams({
      AZURE_API_KEY: AuthType.USER_PROVIDED,
      AZURE_OPENAI_BASEURL: baseURL,
    });
    params.endpoint = EModelEndpoint.azureOpenAI;
    Object.assign(params.req.config!, {
      endpoints: { all: { headers: { 'x-operator': 'admin-value' } } },
    });
    (params.db.getUserKeyValues as jest.Mock).mockResolvedValue({
      apiKey: JSON.stringify({
        azureOpenAIApiKey: 'az-user-key',
        azureOpenAIApiInstanceName: 'resource-name',
        azureOpenAIApiDeploymentName: 'deployment',
        azureOpenAIApiVersion: '2024-10-21',
      }),
    });
    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(mockGetOpenAIConfig.mock.lastCall?.[1].headers).toEqual(headers);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('loads the stored API key when a resumed request omits expiry metadata', async () => {
    const params = createParams({ OPENAI_API_KEY: AuthType.USER_PROVIDED });
    params.req.body = {};

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(params.db.getUserKeyValues).toHaveBeenCalledWith({
      userId: 'user-1',
      name: EModelEndpoint.openAI,
    });
    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'sk-user-key',
      expect.any(Object),
      EModelEndpoint.openAI,
    );
  });
});

describe('initializeOpenAI, key and address pairing', () => {
  const userURL = 'https://user-proxy.example.com/v1';
  const azureKey = JSON.stringify({
    azureOpenAIApiKey: 'az-user-key',
    azureOpenAIApiInstanceName: 'user-instance',
    azureOpenAIApiDeploymentName: 'deployment',
    azureOpenAIApiVersion: '2024-10-21',
  });
  const run = async (params: BaseInitializeParams) => {
    try {
      return await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }
  };

  beforeEach(() => {
    (getAzureCredentials as jest.Mock).mockReturnValue({
      azureOpenAIApiKey: 'server-key',
      azureOpenAIApiInstanceName: 'server-instance',
    });
  });

  afterEach(() => {
    (getAzureCredentials as jest.Mock).mockReset();
    jest.clearAllMocks();
  });

  it.each([
    [EModelEndpoint.openAI, 'OPENAI_API_KEY', 'OPENAI_REVERSE_PROXY'],
    [EModelEndpoint.azureOpenAI, 'AZURE_API_KEY', 'AZURE_OPENAI_BASEURL'],
  ])('asks for a key when only the %s address is stored', async (endpoint, key, url) => {
    const params = createParams({ [key]: 'server-key', [url]: AuthType.USER_PROVIDED });
    params.endpoint = endpoint;
    (params.db.getUserKeyValues as jest.Mock).mockResolvedValue({ baseURL: userURL });

    await expect(run(params)).rejects.toThrow(ErrorTypes.NO_USER_KEY);
    expect(mockGetOpenAIConfig).not.toHaveBeenCalled();
  });

  it('uses the stored Azure key with the stored address', async () => {
    const params = createParams({
      AZURE_API_KEY: 'server-key',
      AZURE_OPENAI_BASEURL: AuthType.USER_PROVIDED,
    });
    params.endpoint = EModelEndpoint.azureOpenAI;
    (params.db.getUserKeyValues as jest.Mock).mockResolvedValue({
      apiKey: azureKey,
      baseURL: userURL,
    });

    await run(params);
    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'az-user-key',
      expect.objectContaining({
        reverseProxyUrl: userURL,
        baseURLIsUserProvided: true,
        azure: expect.objectContaining({ azureOpenAIApiInstanceName: 'user-instance' }),
      }),
      EModelEndpoint.azureOpenAI,
    );
  });

  it('keeps a mapped Azure group without a base URL on its own instance', async () => {
    const params = createParams({
      AZURE_API_KEY: 'server-key',
      AZURE_OPENAI_BASEURL: AuthType.USER_PROVIDED,
    });
    params.endpoint = EModelEndpoint.azureOpenAI;
    params.model_parameters = { model: 'gpt-4o' };
    const azureOpenAI = {
      modelGroupMap: { 'gpt-4o': { group: 'mapped' } },
      groupMap: {
        mapped: {
          apiKey: 'group-key',
          instanceName: 'group-instance',
          deploymentName: 'deployment',
          version: '2024-10-21',
          models: { 'gpt-4o': true },
        },
      },
    };
    params.req.config = {
      endpoints: { azureOpenAI },
      config: { endpoints: { azureOpenAI: { groups: [] } } },
    } as unknown as BaseInitializeParams['req']['config'];

    await run(params);
    expect(params.db.getUserKeyValues).not.toHaveBeenCalled();
    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'group-key',
      expect.objectContaining({
        reverseProxyUrl: undefined,
        baseURLIsUserProvided: false,
        azure: expect.objectContaining({ azureOpenAIApiInstanceName: 'group-instance' }),
      }),
      EModelEndpoint.azureOpenAI,
    );
  });
});

describe('initializeOpenAI – custom headers', () => {
  it('passes mapped Azure group header templates through without early substitution', async () => {
    const params = createParams({ AZURE_API_KEY: 'admin-key' });
    params.endpoint = EModelEndpoint.azureOpenAI;
    params.model_parameters = { model: 'gpt-4o' };
    params.req.user = { id: 'user-1', name: '${HEADER_TEST_SECRET}' } as typeof params.req.user;
    params.req.config = {
      endpoints: {
        [EModelEndpoint.azureOpenAI]: {
          modelGroupMap: { 'gpt-4o': { group: 'mapped' } },
          groupMap: {
            mapped: {
              apiKey: 'admin-key',
              baseURL: 'https://admin-azure.example.com/openai/v1',
              version: '2024-10-21',
              serverless: true,
              additionalHeaders: {
                'X-Name': '{{LIBRECHAT_USER_NAME}}',
                'X-Admin': '${HEADER_TEST_SECRET}',
              },
            },
          },
        },
      },
    } as unknown as BaseInitializeParams['req']['config'];

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    expect(mockGetOpenAIConfig).toHaveBeenCalledWith(
      'admin-key',
      expect.objectContaining({
        headers: {
          'X-Name': '{{LIBRECHAT_USER_NAME}}',
          'X-Admin': '${HEADER_TEST_SECRET}',
          'api-key': 'admin-key',
        },
      }),
      EModelEndpoint.azureOpenAI,
    );
  });
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('forwards Agent model transport timeout policy to OpenAI configuration', async () => {
    const params = createParams({ OPENAI_API_KEY: 'sk-test' });
    (params.req.config as { endpoints: Record<string, unknown> }).endpoints = {
      agents: {
        modelResponseBodyTimeoutMs: 1_800_000,
        modelResponseHeadersTimeoutMs: 120_000,
      },
    };

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    const options = mockGetOpenAIConfig.mock.calls[0][1] as {
      transportTimeouts?: { bodyTimeout: number; headersTimeout: number };
    };
    expect(options.transportTimeouts).toEqual({
      bodyTimeout: 1_800_000,
      headersTimeout: 120_000,
    });
  });

  it('forwards configured endpoint headers (merged over endpoints.all) to getOpenAIConfig', async () => {
    const params = createParams({ OPENAI_API_KEY: 'sk-test' });
    (params.req.config as { endpoints: Record<string, unknown> }).endpoints = {
      all: { headers: { 'X-Common': 'all', 'X-Override': 'all' } },
      [EModelEndpoint.openAI]: {
        headers: { 'X-Override': 'openai', 'cf-aig-metadata': '{{LIBRECHAT_BODY_CONVERSATIONID}}' },
      },
    };

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    const options = mockGetOpenAIConfig.mock.calls[0][1] as { headers?: Record<string, string> };
    expect(options.headers).toEqual({
      'X-Common': 'all',
      'X-Override': 'openai',
      'cf-aig-metadata': '{{LIBRECHAT_BODY_CONVERSATIONID}}',
    });
  });

  it('does not set headers when none are configured', async () => {
    const params = createParams({ OPENAI_API_KEY: 'sk-test' });

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    const options = mockGetOpenAIConfig.mock.calls[0][1] as { headers?: Record<string, string> };
    expect(options.headers).toBeUndefined();
  });

  it('withholds configured headers when the user supplies the base URL', async () => {
    const params = createParams({
      OPENAI_API_KEY: 'sk-test',
      OPENAI_REVERSE_PROXY: AuthType.USER_PROVIDED,
    });
    (params.req.config as { endpoints: Record<string, unknown> }).endpoints = {
      [EModelEndpoint.openAI]: { headers: { 'X-Secret': '${GATEWAY_SECRET}' } },
    };

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    const options = mockGetOpenAIConfig.mock.calls[0][1] as { headers?: Record<string, string> };
    expect(options.headers).toBeUndefined();
  });

  it('applies endpoints.all headers to the env-based Azure path, unresolved at init', async () => {
    (getAzureCredentials as jest.Mock).mockReturnValueOnce({ azureOpenAIApiKey: 'az-key' });
    const params = createParams({ AZURE_API_KEY: 'az-key' });
    params.endpoint = EModelEndpoint.azureOpenAI;
    (params.req.config as { endpoints: Record<string, unknown> }).endpoints = {
      all: { headers: { 'X-Global': '{{LIBRECHAT_USER_ID}}' } },
    };

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    const options = mockGetOpenAIConfig.mock.calls[0][1] as { headers?: Record<string, string> };
    // Left unresolved here; request-time resolveConfigHeaders resolves it once
    expect(options.headers).toEqual({ 'X-Global': '{{LIBRECHAT_USER_ID}}' });
  });
});

describe('initializeOpenAI, prompt-cache levers', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('lets the endpoint override the deployment-wide default', async () => {
    const params = createParams({ OPENAI_API_KEY: 'sk-test' });
    /** `createParams` builds a minimal request whose config this spec owns. */
    const config = params.req.config as { endpoints: Record<string, unknown> };
    config.endpoints = {
      all: { promptCacheScope: 'shared', promptCacheRetention: '24h' },
      [EModelEndpoint.openAI]: { promptCacheScope: 'user', promptCacheKey: true },
    };

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    const options = mockGetOpenAIConfig.mock.calls[0][1] as {
      promptCacheScope?: string;
      promptCacheKeyEnabled?: boolean;
      promptCacheRetention?: string;
    };
    expect(options.promptCacheScope).toBe('user');
    expect(options.promptCacheKeyEnabled).toBe(true);
    /** Unset on the endpoint, so the deployment-wide default still applies. */
    expect(options.promptCacheRetention).toBe('24h');
  });

  it('applies the deployment-wide default to Azure when its own block says nothing', async () => {
    (getAzureCredentials as jest.Mock).mockReturnValueOnce({ azureOpenAIApiKey: 'az-key' });
    const params = createParams({ AZURE_API_KEY: 'az-key' });
    params.endpoint = EModelEndpoint.azureOpenAI;
    /** `createParams` builds a minimal request whose config this spec owns. */
    const config = params.req.config as { endpoints: Record<string, unknown> };
    config.endpoints = {
      all: { promptCacheScope: 'shared' },
    };

    try {
      await initializeOpenAI(params);
    } finally {
      (params as unknown as { _restore: () => void })._restore();
    }

    const options = mockGetOpenAIConfig.mock.calls[0][1] as { promptCacheScope?: string };
    expect(options.promptCacheScope).toBe('shared');
  });
});
