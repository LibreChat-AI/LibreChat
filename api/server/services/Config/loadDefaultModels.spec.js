jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  getAnthropicModels: jest.fn(),
  getAppConfigOptionsFromUser: jest.fn(),
  getBedrockModels: jest.fn(),
  getGoogleModels: jest.fn(),
  getOpenAIModels: jest.fn(),
  mergeHeaders: jest.fn(),
}));
jest.mock('./app');
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn() },
}));

const { logger } = require('@librechat/data-schemas');
const { EModelEndpoint, Providers } = require('librechat-data-provider');
const {
  fetchModels,
  getAnthropicModels,
  getBedrockModels,
  getGoogleModels,
  getOpenAIModels,
} = require('@librechat/api');
const loadDefaultModels = require('./loadDefaultModels');

describe('loadDefaultModels', () => {
  const request = { config: {}, user: { id: 'user-1' } };

  beforeEach(() => {
    jest.clearAllMocks();
    getOpenAIModels.mockResolvedValue(['gpt-5']);
    getAnthropicModels.mockResolvedValue(['claude-sonnet']);
    getBedrockModels.mockReturnValue(['amazon.nova-pro-v1:0']);
    getGoogleModels.mockResolvedValue(['gemini-3.7-flash']);
  });

  it('returns the Google catalog once under its configured endpoint', async () => {
    const models = await loadDefaultModels(request);

    expect(models).toEqual(
      expect.objectContaining({
        [EModelEndpoint.openAI]: ['gpt-5'],
        [EModelEndpoint.google]: ['gemini-3.7-flash'],
        [EModelEndpoint.anthropic]: ['claude-sonnet'],
        [EModelEndpoint.bedrock]: ['amazon.nova-pro-v1:0'],
      }),
    );
    expect(models[Providers.VERTEXAI]).toBeUndefined();
    expect(getGoogleModels).toHaveBeenCalledTimes(1);
  });

  it('forwards the configured Google list, discovery opt-in, env, and fetch client', async () => {
    const previousEnv = {
      GOOGLE_KEY: process.env.GOOGLE_KEY,
      GOOGLE_REVERSE_PROXY: process.env.GOOGLE_REVERSE_PROXY,
      GOOGLE_MODELS: process.env.GOOGLE_MODELS,
    };
    process.env.GOOGLE_KEY = 'server-google-key';
    process.env.GOOGLE_REVERSE_PROXY = 'https://proxy.example.test';
    process.env.GOOGLE_MODELS = 'env-gemini';
    try {
      const config = {
        endpoints: { [EModelEndpoint.google]: { models: ['configured'], fetch: true } },
      };
      await loadDefaultModels({ ...request, config });

      expect(getGoogleModels).toHaveBeenCalledWith({
        configuredModels: ['configured'],
        fetch: true,
        apiKey: 'server-google-key',
        reverseProxyUrl: 'https://proxy.example.test',
        envModels: 'env-gemini',
        fetchModels,
      });
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it('forwards endpoints.google.baseURL to getGoogleModels as reverseProxyUrl', async () => {
    const config = {
      endpoints: {
        [EModelEndpoint.google]: {
          fetch: true,
          baseURL: 'https://yaml-google-proxy.example.test',
        },
      },
    };
    await loadDefaultModels({ ...request, config });

    expect(getGoogleModels).toHaveBeenCalledWith(
      expect.objectContaining({
        fetch: true,
        reverseProxyUrl: 'https://yaml-google-proxy.example.test',
      }),
    );
  });

  it('keeps the configured Google catalog empty when its model source fails', async () => {
    const error = new Error('Google models unavailable');
    getGoogleModels.mockRejectedValue(error);

    const models = await loadDefaultModels(request);

    expect(models[EModelEndpoint.google]).toEqual([]);
    expect(models[Providers.VERTEXAI]).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith('Error getting Google models:', error);
  });
});
