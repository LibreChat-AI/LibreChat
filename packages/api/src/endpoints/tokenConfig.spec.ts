import mongoose from 'mongoose';
import { createTxMethods } from '@librechat/data-schemas';
import { AuthKeys, ErrorTypes, EModelEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { TokenomicsDeps } from './pricing';
import type { ServerRequest } from '~/types';

const mockCacheGet = jest.fn();
jest.mock('~/cache', () => ({
  tokenConfigCache: jest.fn(() => ({ get: (key: string) => mockCacheGet(key) })),
}));

import {
  resolveTokenConfigMap,
  createTokenConfigController,
  getGoogleBillingConfig,
} from './tokenConfig';
import { matchModelName, findMatchingPattern } from '~/utils';
import { createLoadConfigModels } from './config/models';
import { createModelsService } from './config/service';
import { SCOPED_TOKEN_CONFIG_KEY_PREFIX } from './keys';

const { getValueKey, getMultiplier, getCacheMultiplier } = createTxMethods(mongoose, {
  matchModelName: (model, endpoint) => matchModelName(model, endpoint as EModelEndpoint),
  findMatchingPattern: (model, values) => findMatchingPattern(model, values) ?? undefined,
});

const deps: TokenomicsDeps = { getValueKey, getMultiplier, getCacheMultiplier };

function appConfigWith(custom: unknown[], contextCost = true): AppConfig {
  return {
    interfaceConfig: { contextCost },
    endpoints: { [EModelEndpoint.custom]: custom },
  } as unknown as AppConfig;
}

describe('resolveTokenConfigMap', () => {
  beforeEach(() => mockCacheGet.mockReset().mockResolvedValue(null));

  it.each([false, true])(
    'keeps Developer and Cloud estimates distinct with googleUsesVertex=%s',
    async (googleUsesVertex) => {
      const model = 'gemini-4-hydrogen';
      const neon = 'gemini-4-neon';
      const carbon = 'gemini-4-carbon';
      const argon = 'gemini-4-argon';
      const map = await resolveTokenConfigMap(
        {
          appConfig: appConfigWith([]),
          modelsConfig: { google: [model, neon, carbon, argon] },
          userId: 'user-1',
          googleUsesVertex,
          googleLocation: 'eu',
        },
        deps,
      );
      expect(map.google[carbon]).toMatchObject({
        prompt: googleUsesVertex ? 4.4 : 4,
        completion: googleUsesVertex ? 22 : 20,
        cacheRead: googleUsesVertex ? 0.22 : 0.2,
      });
      expect(map.google[argon]).toEqual(map.google[carbon]);
      expect(map.google[neon]).toMatchObject({
        prompt: googleUsesVertex ? 3.3 : 3,
        completion: googleUsesVertex ? 16.5 : 15,
        cacheRead: googleUsesVertex ? 0.165 : 0.15,
      });
      expect(map.vertexai[neon]).toMatchObject({ prompt: 3.3, completion: 16.5, cacheRead: 0.165 });
      expect(map.google[model]).toMatchObject({
        prompt: googleUsesVertex ? 1.65 : 1.5,
        completion: googleUsesVertex ? 8.25 : 7.5,
        cacheRead: googleUsesVertex ? 0.0825 : 0.075,
      });
      expect(map.vertexai[model]).toMatchObject({
        prompt: 1.65,
        completion: 8.25,
        cacheRead: 0.0825,
      });
    },
  );

  it('shows native Google rate overrides without replacing the model context window', async () => {
    const appConfig = appConfigWith([]);
    appConfig.endpoints = {
      google: {
        tokenConfig: {
          'gemini-2.5-flash': { prompt: 0, completion: 0, cacheRead: 0 },
        },
      },
    };
    const model = 'models/gemini-2.5-flash';
    const map = await resolveTokenConfigMap(
      { appConfig, modelsConfig: { google: [model] }, userId: 'user-1' },
      deps,
    );
    expect(map.google[model]).toEqual({
      context: 1000000,
      prompt: 0,
      completion: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('keeps unconfigured Google models on their default rates and hides prices when disabled', async () => {
    const appConfig = appConfigWith([]);
    appConfig.endpoints = {
      google: { tokenConfig: { 'gemini-2.5-flash': { prompt: 0, completion: 0, cacheRead: 0 } } },
    };
    const params = {
      appConfig,
      modelsConfig: { google: ['gemini-2.5-flash', 'gemini-2.5-pro'] },
      userId: 'user-1',
    };
    const map = await resolveTokenConfigMap(params, deps);
    expect(map.google['gemini-2.5-pro']).toMatchObject({ prompt: 1.25, completion: 10 });
    appConfig.interfaceConfig = { ...appConfig.interfaceConfig, contextCost: false };
    const hidden = await resolveTokenConfigMap(params, deps);
    expect(hidden.google['gemini-2.5-flash']).toEqual({ context: 1000000 });
  });

  it('uses a static tokenConfig override without consulting the cache', async () => {
    const appConfig = appConfigWith([
      {
        name: 'MyProxy',
        tokenConfig: { 'custom-model': { prompt: 1.5, completion: 4.5, context: 32000 } },
      },
    ]);

    const map = await resolveTokenConfigMap(
      { appConfig, modelsConfig: { MyProxy: ['custom-model'] }, userId: 'user-1' },
      deps,
    );

    expect(map.MyProxy['custom-model']).toEqual({ context: 32000, prompt: 1.5, completion: 4.5 });
    expect(mockCacheGet).not.toHaveBeenCalled();
  });

  it('falls back to the cached fetched config when no static override exists', async () => {
    mockCacheGet.mockResolvedValue({ 'custom-model': { prompt: 2, completion: 6, context: 8000 } });
    const appConfig = appConfigWith([{ name: 'MyProxy', models: { fetch: true } }]);

    const map = await resolveTokenConfigMap(
      { appConfig, modelsConfig: { MyProxy: ['custom-model'] }, userId: 'user-1' },
      deps,
    );

    expect(mockCacheGet).toHaveBeenCalled();
    expect(map.MyProxy['custom-model'].context).toBe(8000);
    expect(map.MyProxy['custom-model'].prompt).toBe(2);
  });

  it('uses a tenant-scoped cache key for fetched custom endpoint token config', async () => {
    mockCacheGet.mockImplementation(async (key: string) => {
      if (key.startsWith(SCOPED_TOKEN_CONFIG_KEY_PREFIX)) {
        return { 'custom-model': { prompt: 2, completion: 6, context: 16000 } };
      }
      if (key === 'MyProxy') {
        return { 'custom-model': { prompt: 12, completion: 24, context: 111111 } };
      }
      return null;
    });
    const appConfig = appConfigWith([{ name: 'MyProxy', models: { fetch: true } }]);

    const map = await resolveTokenConfigMap(
      {
        appConfig,
        modelsConfig: { MyProxy: ['custom-model'] },
        userId: 'user-2',
        tenantId: 'tenant-b',
      },
      deps,
    );

    const tokenKey = mockCacheGet.mock.calls[0][0];
    expect(tokenKey.startsWith(SCOPED_TOKEN_CONFIG_KEY_PREFIX)).toBe(true);
    expect(tokenKey).not.toBe('tenant:tenant-b:MyProxy');
    expect(tokenKey).not.toContain('tenant-b');
    expect(tokenKey).not.toContain('MyProxy');
    expect(map.MyProxy['custom-model'].context).toBe(16000);
    expect(map.MyProxy['custom-model'].prompt).toBe(2);
  });

  it('uses the legacy cache key when tenant context is unavailable or empty', async () => {
    mockCacheGet.mockResolvedValue({ 'custom-model': { prompt: 2, completion: 6, context: 8000 } });
    const appConfig = appConfigWith([{ name: 'MyProxy', models: { fetch: true } }]);
    const tenantIds = [undefined, null, '', '   '] as Array<string | null | undefined>;

    for (const tenantId of tenantIds) {
      mockCacheGet.mockClear();
      const map = await resolveTokenConfigMap(
        {
          appConfig,
          modelsConfig: { MyProxy: ['custom-model'] },
          userId: 'user-1',
          tenantId,
        },
        deps,
      );

      expect(mockCacheGet).toHaveBeenCalledWith('MyProxy');
      expect(mockCacheGet.mock.calls.every(([key]) => key === 'MyProxy')).toBe(true);
      expect(map.MyProxy['custom-model'].context).toBe(8000);
    }
  });

  it('omits pricing when contextCost is disabled', async () => {
    const appConfig = appConfigWith(
      [
        {
          name: 'MyProxy',
          tokenConfig: { 'custom-model': { prompt: 1.5, completion: 4.5, context: 32000 } },
        },
      ],
      false,
    );

    const map = await resolveTokenConfigMap(
      { appConfig, modelsConfig: { MyProxy: ['custom-model'] }, userId: 'user-1' },
      deps,
    );

    expect(map.MyProxy['custom-model'].context).toBe(32000);
    expect(map.MyProxy['custom-model'].prompt).toBeUndefined();
    expect(map.MyProxy['custom-model'].completion).toBeUndefined();
  });

  it('reports zero rates for freeOfCharge custom endpoints while preserving context windows', async () => {
    const appConfig = appConfigWith([
      {
        name: 'LocalOllama',
        freeOfCharge: true,
        tokenConfig: { 'local-model': { prompt: 5, completion: 15, context: 65536 } },
      },
    ]);

    const map = await resolveTokenConfigMap(
      {
        appConfig,
        modelsConfig: { LocalOllama: ['local-model', 'gpt-4o'] },
        userId: 'user-1',
      },
      deps,
    );

    expect(map.LocalOllama['local-model']).toEqual({
      context: 65536,
      prompt: 0,
      completion: 0,
      cacheWrite: 0,
      cacheRead: 0,
    });
    expect(map.LocalOllama['gpt-4o']).toMatchObject({
      prompt: 0,
      completion: 0,
      cacheWrite: 0,
      cacheRead: 0,
    });
    expect(map.LocalOllama['gpt-4o'].context).toBeGreaterThan(100000);
  });

  it('omits pricing for freeOfCharge endpoints when contextCost is disabled', async () => {
    const appConfig = appConfigWith([{ name: 'LocalOllama', freeOfCharge: true }], false);

    const map = await resolveTokenConfigMap(
      {
        appConfig,
        modelsConfig: { LocalOllama: ['gpt-4o'] },
        userId: 'user-1',
      },
      deps,
    );

    expect(map.LocalOllama['gpt-4o'].context).toBeGreaterThan(100000);
    expect(map.LocalOllama['gpt-4o'].prompt).toBeUndefined();
    expect(map.LocalOllama['gpt-4o'].completion).toBeUndefined();
  });

  it('preserves cached context windows without mutating the cache for freeOfCharge endpoints', async () => {
    const cached = { 'cached-model': { prompt: 3, completion: 9, context: 24000 } };
    mockCacheGet.mockResolvedValue(cached);
    const appConfig = appConfigWith([
      { name: 'FreeProxy', freeOfCharge: true, models: { fetch: true } },
    ]);

    const map = await resolveTokenConfigMap(
      {
        appConfig,
        modelsConfig: { FreeProxy: ['cached-model', 'unlisted-model'] },
        userId: 'user-1',
      },
      deps,
    );

    expect(map.FreeProxy['cached-model']).toEqual({
      context: 24000,
      prompt: 0,
      completion: 0,
      cacheWrite: 0,
      cacheRead: 0,
    });
    expect(map.FreeProxy['unlisted-model']).toEqual({
      prompt: 0,
      completion: 0,
      cacheWrite: 0,
      cacheRead: 0,
    });
    expect(cached['cached-model']).toEqual({ prompt: 3, completion: 9, context: 24000 });
  });
});

describe('scoped token config controller', () => {
  const originalEndpoints = process.env.ENDPOINTS;
  beforeEach(() => {
    delete process.env.ENDPOINTS;
    mockCacheGet.mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    if (originalEndpoints == null) delete process.env.ENDPOINTS;
    else process.env.ENDPOINTS = originalEndpoints;
  });

  function setup(
    endpoint?: unknown,
    googleBillingConfig?: ReturnType<typeof getGoogleBillingConfig>,
  ) {
    const config = appConfigWith([
      {
        name: 'Selected',
        apiKey: 'admin-key',
        baseURL: 'https://selected.example/v1',
        models: { fetch: true, default: ['model'] },
        tokenConfig: { model: { context: 32000, prompt: 1, completion: 2 } },
      },
      {
        name: 'Unrelated',
        apiKey: 'user_provided',
        baseURL: 'https://unrelated.example/v1',
        models: { fetch: true },
      },
    ]);
    const getAppConfig = jest.fn().mockResolvedValue(config);
    const getUserKeyValues = jest.fn();
    const fetchModels = jest.fn().mockResolvedValue(['model']);
    const loadDefaultModels = jest.fn().mockResolvedValue({ openAI: ['gpt-4o'] });
    const loadAsyncEndpoints = jest.fn();
    const service = createModelsService({
      getAppConfig,
      loadConfigModels: createLoadConfigModels({ getAppConfig, getUserKeyValues, fetchModels }),
      loadDefaultModels,
      loadAsyncEndpoints,
      defaultEndpointsConfig: { openAI: { userProvide: false } },
    });
    const controller = createTokenConfigController({
      ...deps,
      getRequestModelsConfig: service.getRequestModelsConfig,
      googleBillingConfig,
    });
    const req = {
      user: { id: 'user-1', tenantId: 'tenant-1' },
      config,
      query: endpoint === undefined ? {} : { endpoint },
    } as ServerRequest;
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    return {
      controller,
      req,
      res,
      http: res as unknown as Response,
      getAppConfig,
      getUserKeyValues,
      fetchModels,
      loadDefaultModels,
      loadAsyncEndpoints,
    };
  }

  it.each([
    [
      { [AuthKeys.GOOGLE_SERVICE_KEY]: JSON.stringify({ project_id: 'user-project' }) },
      3.3,
      16.5,
      0.165,
    ],
    [{ [AuthKeys.GOOGLE_API_KEY]: 'user-key' }, 3, 15, 0.15],
    [
      {
        [AuthKeys.GOOGLE_API_KEY]: 'user-key',
        [AuthKeys.GOOGLE_SERVICE_KEY]: { project_id: 'project' },
      },
      3,
      15,
      0.15,
    ],
  ] as const)(
    'prices the Google catalog for the stored credential mode',
    async (credentials, prompt, completion, cacheRead) => {
      const getUserKey = jest.fn().mockResolvedValue(JSON.stringify(credentials));
      const test = setup(
        'google',
        getGoogleBillingConfig({ GOOGLE_KEY: 'user_provided', GOOGLE_LOC: 'eu' }, getUserKey),
      );
      test.loadAsyncEndpoints.mockResolvedValue({ google: { userProvide: true } });
      await test.controller(test.req, test.http);
      expect(test.res.json).toHaveBeenCalledWith({
        google: expect.objectContaining({
          'gemini-4-neon': expect.objectContaining({ prompt, completion, cacheRead }),
        }),
      });
      expect(getUserKey).toHaveBeenCalledWith({
        userId: 'user-1',
        name: 'google',
        activeOnly: true,
      });
    },
  );

  it('keeps Google estimates available before a user supplies a key', async () => {
    const getUserKey = jest
      .fn()
      .mockRejectedValue(new Error(JSON.stringify({ type: ErrorTypes.NO_USER_KEY })));
    const test = setup(
      'google',
      getGoogleBillingConfig({ GOOGLE_KEY: 'user_provided', GOOGLE_LOC: 'us' }, getUserKey),
    );
    test.loadAsyncEndpoints.mockResolvedValue({ google: { userProvide: true } });
    await test.controller(test.req, test.http);
    expect(test.res.json).toHaveBeenCalledWith({
      google: expect.objectContaining({ 'gemini-4-neon': expect.objectContaining({ prompt: 3 }) }),
    });
  });

  it('skips stored Google credentials for an explicit Vertex estimate', async () => {
    const getUserKey = jest.fn();
    const test = setup(
      'vertexai',
      getGoogleBillingConfig({ GOOGLE_KEY: 'user_provided', GOOGLE_LOC: 'us' }, getUserKey),
    );
    test.loadAsyncEndpoints.mockResolvedValue({ google: { userProvide: true } });
    await test.controller(test.req, test.http);
    expect(test.res.json).toHaveBeenCalledWith({
      vertexai: expect.objectContaining({
        'gemini-4-neon': expect.objectContaining({ prompt: 3.3 }),
      }),
    });
    expect(getUserKey).not.toHaveBeenCalled();
  });

  it('discovers native Vertex models through Google while preserving its pricing identity', async () => {
    const test = setup(
      'vertexai',
      getGoogleBillingConfig({ GOOGLE_KEY: 'developer-key', GOOGLE_LOC: 'eu' }),
    );
    test.loadAsyncEndpoints.mockResolvedValue({ google: { userProvide: false } });
    await test.controller(test.req, test.http);
    expect(test.res.status).not.toHaveBeenCalled();
    expect(test.res.json).toHaveBeenCalledWith({
      vertexai: expect.objectContaining({
        'gemini-4-hydrogen': expect.objectContaining({
          prompt: 1.65,
          completion: 8.25,
          cacheRead: 0.0825,
        }),
      }),
    });
    expect(test.req.query.endpoint).toBe('vertexai');
  });

  it('keeps an exact custom Vertex name on its own model catalog and rates', async () => {
    const test = setup('vertexai');
    test.req.config?.endpoints?.custom?.push({
      name: 'vertexai',
      apiKey: 'custom-key',
      baseURL: 'https://custom.example/v1',
      models: { fetch: false, default: ['custom-model'] },
      tokenConfig: { 'custom-model': { prompt: 3, completion: 6, context: 32000 } },
    });
    await test.controller(test.req, test.http);
    expect(test.res.json).toHaveBeenCalledWith({
      vertexai: { 'custom-model': { prompt: 3, completion: 6, context: 32000 } },
    });
    expect(test.loadAsyncEndpoints).not.toHaveBeenCalled();
  });

  it('discovers only the selected endpoint and skips unrelated token-cache and credential reads', async () => {
    const test = setup('Selected');
    await test.controller(test.req, test.http);
    expect(test.res.json).toHaveBeenCalledWith({
      Selected: { model: { context: 32000, prompt: 1, completion: 2 } },
    });
    expect(test.fetchModels).toHaveBeenCalledTimes(1);
    expect(test.fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Selected', userObject: test.req.user }),
    );
    expect(test.getUserKeyValues).not.toHaveBeenCalled();
    expect(test.loadDefaultModels).not.toHaveBeenCalled();
    expect(test.loadAsyncEndpoints).not.toHaveBeenCalled();
    expect(test.getAppConfig).not.toHaveBeenCalled();
    expect(mockCacheGet).not.toHaveBeenCalled();
  });

  it('keeps aggregate discovery and response fields without a selector', async () => {
    const test = setup();
    await test.controller(test.req, test.http);
    expect(test.loadDefaultModels).toHaveBeenCalledWith(test.req);
    expect(test.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        openAI: expect.any(Object),
        Selected: { model: { context: 32000, prompt: 1, completion: 2 } },
      }),
    );
  });

  it.each(['', ['Selected', 'Unrelated'], { name: 'Selected' }])(
    'rejects malformed selectors before discovery: %p',
    async (endpoint) => {
      const test = setup(endpoint);
      await test.controller(test.req, test.http);
      expect(test.res.status).toHaveBeenCalledWith(400);
      expect(test.fetchModels).not.toHaveBeenCalled();
      expect(test.loadDefaultModels).not.toHaveBeenCalled();
      expect(mockCacheGet).not.toHaveBeenCalled();
    },
  );

  it('rejects an endpoint absent from the principal config before discovery', async () => {
    const test = setup('Hidden');
    await test.controller(test.req, test.http);
    expect(test.res.status).toHaveBeenCalledWith(404);
    expect(test.fetchModels).not.toHaveBeenCalled();
    expect(test.getUserKeyValues).not.toHaveBeenCalled();
  });

  it('does not leak model-resolution failures', async () => {
    const test = setup('Selected');
    const controller = createTokenConfigController({
      ...deps,
      getRequestModelsConfig: jest.fn().mockRejectedValue(new Error('secret-provider-key')),
    });
    await controller(test.req, test.http);
    expect(test.res.status).toHaveBeenCalledWith(500);
    expect(test.res.json).toHaveBeenCalledWith({ error: 'Failed to resolve token config' });
  });

  it('reads a fetched token override only under the selected tenant/user scope', async () => {
    const appConfig = appConfigWith([
      {
        name: 'Selected',
        apiKey: 'user_provided',
        baseURL: 'https://selected.example/v1',
        models: { fetch: true },
      },
      { name: 'Unrelated', models: { fetch: true } },
    ]);
    mockCacheGet.mockResolvedValue({ model: { context: 16000 } });
    const map = await resolveTokenConfigMap(
      { appConfig, modelsConfig: { Selected: ['model'] }, userId: 'user-1', tenantId: 'tenant-1' },
      deps,
    );
    expect(map).toEqual({ Selected: { model: expect.objectContaining({ context: 16000 }) } });
    expect(mockCacheGet).toHaveBeenCalledTimes(1);
    expect(mockCacheGet.mock.calls[0][0].startsWith(SCOPED_TOKEN_CONFIG_KEY_PREFIX)).toBe(true);
  });
});

it.each([
  [undefined, true],
  ['', true],
  [' ', true],
  ['developer-key', false],
  ['user_provided', false],
] as const)(
  'resolves billing identity from injected Google key configuration %s',
  (GOOGLE_KEY, googleUsesVertex) => {
    expect(getGoogleBillingConfig({ GOOGLE_KEY, GOOGLE_LOC: 'eu' })).toEqual({
      googleUsesVertex,
      googleLocation: 'eu',
    });
  },
);
