import { FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';
import { createDefaultModelsLoader, loadDefaultEndpointModels } from './defaults';

function loaders() {
  return {
    getOpenAIModels: jest.fn().mockResolvedValue(['gpt']),
    getAnthropicModels: jest.fn().mockResolvedValue(['claude']),
    getGoogleModels: jest.fn().mockResolvedValue(['gemini']),
    getBedrockModels: jest.fn().mockReturnValue(['nova']),
  };
}
const req = { user: { id: 'user-1', tenantId: 'tenant-1' } } as ServerRequest;
const config: AppConfig = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: 'png',
  endpoints: {},
};

describe('scoped default model discovery', () => {
  it.each([
    ['openAI', 'getOpenAIModels', 'gpt'],
    ['anthropic', 'getAnthropicModels', 'claude'],
    ['google', 'getGoogleModels', 'gemini'],
    ['bedrock', 'getBedrockModels', 'nova'],
    ['azureOpenAI', 'getOpenAIModels', 'gpt'],
  ])('invokes only the %s source', async (endpoint, source, model) => {
    const deps = loaders();
    await expect(
      loadDefaultEndpointModels(req, config, endpoint, undefined, deps),
    ).resolves.toEqual({
      [endpoint]: [model],
    });
    for (const [name, loader] of Object.entries(deps)) {
      expect(loader).toHaveBeenCalledTimes(name === source ? 1 : 0);
    }
  });

  it('layers endpoint headers over global headers and forwards the authenticated user', async () => {
    const deps = loaders();
    const configured = Object.assign({}, config, {
      endpoints: {
        all: { headers: { authorization: 'global', 'X-Gateway': 'trusted' } },
        openAI: {
          headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}' },
          models: ['narrowed'],
        },
      },
    });
    await loadDefaultEndpointModels(req, configured, 'openAI', undefined, deps);
    expect(deps.getOpenAIModels).toHaveBeenCalledWith({
      user: 'user-1',
      userObject: req.user,
      configuredModels: ['narrowed'],
      headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}', 'X-Gateway': 'trusted' },
    });
  });

  it('retains configured Anthropic and Vertex precedence', async () => {
    const deps = loaders();
    const configured = Object.assign({}, config, {
      endpoints: {
        anthropic: {
          models: ['configured'],
          vertexConfig: { region: 'us-central1', modelNames: ['vertex'] },
        },
      },
    });
    await loadDefaultEndpointModels(req, configured, 'anthropic', undefined, deps);
    expect(deps.getAnthropicModels).toHaveBeenCalledWith(
      expect.objectContaining({ configuredModels: ['configured'], vertexModels: ['vertex'] }),
    );
  });

  it('forwards the configured Google list, discovery opt-in, env, and fetch client', async () => {
    const customFetch = jest.fn();
    const deps = { ...loaders(), fetchModels: customFetch };
    const configured = Object.assign({}, config, {
      endpoints: { google: { models: ['configured'], fetch: true } },
    });
    await loadDefaultEndpointModels(
      req,
      configured,
      'google',
      {
        env: {
          GOOGLE_KEY: 'server-key',
          GOOGLE_REVERSE_PROXY: 'https://proxy.example.test',
          GOOGLE_MODELS: 'env-gemini',
        },
      },
      deps,
    );
    expect(deps.getGoogleModels).toHaveBeenCalledWith({
      configuredModels: ['configured'],
      fetch: true,
      apiKey: 'server-key',
      reverseProxyUrl: 'https://proxy.example.test',
      envModels: 'env-gemini',
      fetchModels: customFetch,
    });
  });

  it('forwards strictDiscovery to Google model discovery and propagates failures', async () => {
    const customFetch = jest.fn();
    const deps = { ...loaders(), fetchModels: customFetch };
    const failure = new Error('gemini unavailable');
    deps.getGoogleModels.mockRejectedValue(failure);
    const configured = Object.assign({}, config, {
      endpoints: { google: { fetch: true } },
    });
    await expect(
      loadDefaultEndpointModels(
        req,
        configured,
        'google',
        { strictDiscovery: true, env: { GOOGLE_KEY: 'server-key' } },
        deps,
      ),
    ).rejects.toBe(failure);
    expect(deps.getGoogleModels).toHaveBeenCalledWith({
      configuredModels: undefined,
      fetch: true,
      apiKey: 'server-key',
      reverseProxyUrl: undefined,
      envModels: undefined,
      fetchModels: customFetch,
      strictDiscovery: true,
    });
  });

  it('forwards endpoints.google.baseURL as reverseProxyUrl to Google model discovery', async () => {
    const customFetch = jest.fn();
    const deps = { ...loaders(), fetchModels: customFetch };
    const configured = Object.assign({}, config, {
      endpoints: {
        google: { fetch: true, baseURL: '${GOOGLE_GATEWAY}/${GOOGLE_API_PATH}' },
      },
    });
    await loadDefaultEndpointModels(
      req,
      configured,
      'google',
      {
        env: {
          GOOGLE_KEY: 'server-key',
          GOOGLE_GATEWAY: 'https://yaml-google-proxy.example.test',
          GOOGLE_API_PATH: 'gemini',
          GOOGLE_REVERSE_PROXY: 'https://env-proxy.example.test',
        },
      },
      deps,
    );
    expect(deps.getGoogleModels).toHaveBeenCalledWith({
      configuredModels: undefined,
      fetch: true,
      apiKey: 'server-key',
      reverseProxyUrl: 'https://yaml-google-proxy.example.test/gemini',
      envModels: undefined,
      fetchModels: customFetch,
    });
  });

  it('orchestrates default model loading with injected env in createDefaultModelsLoader', async () => {
    const deps = loaders();
    const customFetch = jest.fn();
    const loadDefaultModels = createDefaultModelsLoader({
      getAppConfig: jest.fn(),
      fetchModels: customFetch,
      ...deps,
      env: {
        GOOGLE_KEY: 'injected-key',
        GOOGLE_GATEWAY: 'https://injected-gw.example.test',
        GOOGLE_API_PATH: 'v1beta',
      },
    });
    const configured = Object.assign({}, config, {
      endpoints: {
        google: { fetch: true, baseURL: '${GOOGLE_GATEWAY}/${GOOGLE_API_PATH}' },
      },
    });

    await loadDefaultModels({ ...req, config: configured });

    expect(deps.getGoogleModels).toHaveBeenCalledWith({
      configuredModels: undefined,
      fetch: true,
      apiKey: 'injected-key',
      reverseProxyUrl: 'https://injected-gw.example.test/v1beta',
      envModels: undefined,
      fetchModels: customFetch,
    });
  });

  it('keeps the existing empty-list fallback when a provider fails', async () => {
    const deps = loaders();
    deps.getOpenAIModels.mockRejectedValue(new Error('private upstream failure'));
    await expect(
      loadDefaultEndpointModels(req, config, 'openAI', undefined, deps),
    ).resolves.toEqual({
      openAI: [],
    });
    expect(deps.getAnthropicModels).not.toHaveBeenCalled();
  });

  it('propagates a provider failure for strict discovery', async () => {
    const deps = loaders();
    const failure = new Error('provider unavailable');
    deps.getOpenAIModels.mockRejectedValue(failure);
    await expect(
      loadDefaultEndpointModels(req, config, 'openAI', { strictDiscovery: true }, deps),
    ).rejects.toBe(failure);
  });

  it.each(['custom', '__proto__', 'constructor'])(
    'does not discover unknown source %s',
    async (endpoint) => {
      const deps = loaders();
      await expect(
        loadDefaultEndpointModels(req, config, endpoint, undefined, deps),
      ).resolves.toEqual({});
      for (const loader of Object.values(deps)) {
        expect(loader).not.toHaveBeenCalled();
      }
    },
  );
});
