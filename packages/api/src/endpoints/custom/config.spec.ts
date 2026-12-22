import { AuthType, EModelEndpoint, ReasoningParameterFormat } from 'librechat-data-provider';
import type { TCustomEndpoints } from 'librechat-data-provider';
import {
  usesOpenRouterCatalog,
  loadCustomEndpointsConfig,
  resolveServedCustomEndpoints,
} from './config';

const baseEndpoint = {
  apiKey: 'sk-test',
  baseURL: 'https://gateway.example.com',
  models: { default: ['claude-sonnet-4-5'] },
};

describe('loadCustomEndpointsConfig – native provider param set', () => {
  it('synthesizes defaultParamsEndpoint from provider so the UI shows the right params', () => {
    const config = loadCustomEndpointsConfig([
      { ...baseEndpoint, name: 'Claude-Compatible', provider: EModelEndpoint.anthropic },
    ] as unknown as TCustomEndpoints);

    expect(config?.['Claude-Compatible']?.customParams?.defaultParamsEndpoint).toBe(
      EModelEndpoint.anthropic,
    );
  });

  it('does not set defaultParamsEndpoint for endpoints without a provider', () => {
    const config = loadCustomEndpointsConfig([
      { ...baseEndpoint, name: 'My-LLM' },
    ] as unknown as TCustomEndpoints);

    expect(config?.['My-LLM']?.customParams).toBeUndefined();
  });

  it('respects an explicit non-default defaultParamsEndpoint over the provider', () => {
    const config = loadCustomEndpointsConfig([
      {
        ...baseEndpoint,
        name: 'Claude-Compatible',
        provider: EModelEndpoint.anthropic,
        customParams: { defaultParamsEndpoint: EModelEndpoint.google },
      },
    ] as unknown as TCustomEndpoints);

    expect(config?.['Claude-Compatible']?.customParams?.defaultParamsEndpoint).toBe(
      EModelEndpoint.google,
    );
  });
});

describe('loadCustomEndpointsConfig: host-implied reasoning support', () => {
  const load = (endpoint: Record<string, unknown>) => {
    const name = typeof endpoint.name === 'string' ? endpoint.name : 'Gateway';
    return loadCustomEndpointsConfig([
      { ...baseEndpoint, name: 'Gateway', ...endpoint },
    ] as unknown as TCustomEndpoints)?.[name]?.customParams;
  };

  it('declares effort-style reasoning for OpenRouter', () => {
    expect(load({ baseURL: 'https://openrouter.ai/api/v1' })?.reasoningFormat).toBe(
      ReasoningParameterFormat.reasoningEffort,
    );
  });

  it.each(['https://api.openai.com/v1', 'https://api.x.ai/v1'])(
    'leaves %s to explicit config: its capability depends on the model',
    (baseURL) => {
      expect(load({ baseURL })).toBeUndefined();
    },
  );

  it.each([['reasoning_effort'], ['reasoning']])(
    'does not advertise reasoning that dropParams %j removes',
    (...dropParams) => {
      expect(load({ baseURL: 'https://openrouter.ai/api/v1', dropParams })).toEqual({
        defaultParamsEndpoint: 'openrouter',
        reasoningFormat: ReasoningParameterFormat.disabled,
      });
    },
  );

  describe('OpenRouter identified from the resolved host', () => {
    const envKey = 'OPENROUTER_BASE_URL_PROBE';
    afterEach(() => {
      delete process.env[envKey];
    });

    it('marks an endpoint whose URL comes from an environment variable and whose name does not say OpenRouter', () => {
      process.env[envKey] = 'https://openrouter.ai/api/v1';

      const params = load({ name: 'Gateway', baseURL: `\${${envKey}}` });

      expect(params?.defaultParamsEndpoint).toBe('openrouter');
      expect(params?.reasoningFormat).toBe(ReasoningParameterFormat.reasoningEffort);
    });

    it('marks a literal OpenRouter URL under any endpoint name', () => {
      expect(
        load({ name: 'Models', baseURL: 'https://openrouter.ai/api/v1' })?.defaultParamsEndpoint,
      ).toBe('openrouter');
    });

    it('keeps an administrator-chosen params endpoint', () => {
      expect(
        load({
          baseURL: 'https://openrouter.ai/api/v1',
          customParams: { defaultParamsEndpoint: EModelEndpoint.openAI },
        })?.defaultParamsEndpoint,
      ).toBe(EModelEndpoint.openAI);
    });

    it('replaces the generic default the schema fills in', () => {
      expect(
        load({
          baseURL: 'https://openrouter.ai/api/v1',
          customParams: { defaultParamsEndpoint: EModelEndpoint.custom },
        })?.defaultParamsEndpoint,
      ).toBe('openrouter');
    });

    it.each([ReasoningParameterFormat.reasoningEffort, ReasoningParameterFormat.reasoningObject])(
      'marks an OpenRouter endpoint that sets reasoningFormat %s and keeps the format',
      (format) => {
        const params = load({
          baseURL: 'https://openrouter.ai/api/v1',
          customParams: { reasoningFormat: format },
        });

        expect(params?.defaultParamsEndpoint).toBe('openrouter');
        expect(params?.reasoningFormat).toBe(format);
      },
    );

    it('keeps the OpenRouter cache profile when reasoning is disabled', () => {
      const params = load({
        baseURL: 'https://openrouter.ai/api/v1',
        customParams: { reasoningFormat: ReasoningParameterFormat.disabled },
      });

      expect(params?.defaultParamsEndpoint).toBe('openrouter');
      expect(params?.reasoningFormat).toBe(ReasoningParameterFormat.disabled);
    });

    it('does not mark a host that is not OpenRouter', () => {
      process.env[envKey] = 'https://api.mistral.ai/v1';

      expect(load({ name: 'Gateway', baseURL: `\${${envKey}}` })).toBeUndefined();
    });

    it('does not mark an endpoint whose URL the user provides', () => {
      expect(load({ baseURL: 'user_provided' })).toBeUndefined();
    });

    it('keeps the cache profile while dropping the effort', () => {
      expect(
        load({ baseURL: 'https://openrouter.ai/api/v1', dropParams: ['reasoning_effort'] }),
      ).toEqual({
        defaultParamsEndpoint: 'openrouter',
        reasoningFormat: ReasoningParameterFormat.disabled,
      });
    });

    it('keeps an administrator-defined reasoning_effort authoritative', () => {
      const params = load({
        baseURL: 'https://openrouter.ai/api/v1',
        customParams: { paramDefinitions: [{ key: 'reasoning_effort' }] },
      });

      expect(params?.defaultParamsEndpoint).toBe('openrouter');
      expect(params?.reasoningFormat).toBeUndefined();
    });
  });

  it('advertises reasoning for the OpenRouter params endpoint the config loader injects', () => {
    expect(
      load({
        baseURL: 'https://openrouter.ai/api/v1',
        customParams: {
          defaultParamsEndpoint: 'openrouter',
          paramDefinitions: [{ key: 'promptCache', default: true }],
        },
      }),
    ).toEqual({
      defaultParamsEndpoint: 'openrouter',
      paramDefinitions: [{ key: 'promptCache', default: true }],
      reasoningFormat: ReasoningParameterFormat.reasoningEffort,
    });
  });

  it('still advertises reasoning when dropParams removes something else', () => {
    expect(
      load({ baseURL: 'https://openrouter.ai/api/v1', dropParams: ['temperature'] })
        ?.reasoningFormat,
    ).toBe(ReasoningParameterFormat.reasoningEffort);
  });

  it('does not infer reasoning from the endpoint name alone', () => {
    expect(load({ name: 'Gateway', baseURL: 'http://localhost:8080/v1', iconURL: 'xai' })).toBe(
      undefined,
    );
  });

  it.each(['https://api.mistral.ai/v1', 'https://api.groq.com/openai/v1'])(
    'does not infer reasoning for the host %s without verified effort support',
    (baseURL) => {
      expect(load({ baseURL })).toBeUndefined();
    },
  );

  it('keeps an explicit reasoning format', () => {
    expect(
      load({
        baseURL: 'https://openrouter.ai/api/v1',
        customParams: { reasoningFormat: ReasoningParameterFormat.disabled },
      })?.reasoningFormat,
    ).toBe(ReasoningParameterFormat.disabled);
  });

  it('defers to explicit reasoning parameter definitions', () => {
    const customParams = load({
      baseURL: 'https://openrouter.ai/api/v1',
      customParams: { paramDefinitions: [{ key: 'thinkingLevel' }] },
    });
    expect(customParams?.reasoningFormat).toBeUndefined();
    expect(customParams?.paramDefinitions).toEqual([{ key: 'thinkingLevel' }]);
  });

  it('defers to an explicit non-default params endpoint', () => {
    expect(
      load({
        baseURL: 'https://openrouter.ai/api/v1',
        customParams: { defaultParamsEndpoint: EModelEndpoint.anthropic },
      })?.reasoningFormat,
    ).toBeUndefined();
  });

  it('leaves a native provider endpoint to its own param set', () => {
    expect(
      load({ baseURL: 'https://openrouter.ai/api/v1', provider: EModelEndpoint.anthropic })
        ?.reasoningFormat,
    ).toBeUndefined();
  });
});

describe('loadCustomEndpointsConfig – user credential prompts', () => {
  it('requires a user key when the custom base URL is user-provided', () => {
    const config = loadCustomEndpointsConfig([
      { ...baseEndpoint, name: 'User URL', baseURL: AuthType.USER_PROVIDED },
    ] as unknown as TCustomEndpoints);

    expect(config?.['User URL']).toEqual(
      expect.objectContaining({
        userProvide: true,
        userProvideURL: true,
      }),
    );
  });

  it('requires a user key when the custom API key is user-provided', () => {
    const config = loadCustomEndpointsConfig([
      { ...baseEndpoint, name: 'User Key', apiKey: AuthType.USER_PROVIDED },
    ] as unknown as TCustomEndpoints);

    expect(config?.['User Key']).toEqual(
      expect.objectContaining({
        userProvide: true,
        userProvideURL: false,
      }),
    );
  });

  it('does not require a user key for admin-trusted credentials and base URL', () => {
    const config = loadCustomEndpointsConfig([
      { ...baseEndpoint, name: 'Admin Trusted' },
    ] as unknown as TCustomEndpoints);

    expect(config?.['Admin Trusted']).toEqual(
      expect.objectContaining({
        userProvide: false,
        userProvideURL: false,
      }),
    );
  });
});

describe('loadCustomEndpointsConfig: model labels', () => {
  it('passes a declared label map to the client', () => {
    const config = loadCustomEndpointsConfig([
      {
        ...baseEndpoint,
        name: 'Claude',
        modelLabels: { 'claude-sonnet-4-5': 'Sonnet 4.5' },
      },
    ] as unknown as TCustomEndpoints);

    expect(config?.['Claude']?.modelLabels).toEqual({ 'claude-sonnet-4-5': 'Sonnet 4.5' });
  });

  it('leaves modelLabels undefined when undeclared', () => {
    const config = loadCustomEndpointsConfig([
      {
        ...baseEndpoint,
        name: 'Claude',
      },
    ] as unknown as TCustomEndpoints);

    expect(config?.['Claude']?.modelLabels).toBeUndefined();
  });

  it('preserves modelLabels for single-endpoint lookups', () => {
    const config = loadCustomEndpointsConfig(
      [
        {
          ...baseEndpoint,
          name: 'Claude',
          modelLabels: { 'claude-sonnet-4-5': 'Sonnet 4.5' },
        },
        {
          ...baseEndpoint,
          name: 'Other',
          modelLabels: { 'other-model': 'Other Model' },
        },
      ] as unknown as TCustomEndpoints,
      'Claude',
    );

    expect(config?.['Claude']?.modelLabels).toEqual({ 'claude-sonnet-4-5': 'Sonnet 4.5' });
    expect(config?.['Other']).toBeUndefined();
  });
});

describe('loadCustomEndpointsConfig: nativeWebSearch', () => {
  it('exposes boolean addParams.web_search without leaking other addParams', () => {
    const config = loadCustomEndpointsConfig([
      {
        ...baseEndpoint,
        name: 'SearchOn',
        addParams: { web_search: true, customSecret: 'hidden' },
      },
      {
        ...baseEndpoint,
        name: 'SearchOff',
        addParams: { web_search: false },
      },
      {
        ...baseEndpoint,
        name: 'Dropped',
        addParams: { web_search: true },
        dropParams: ['web_search'],
      },
      {
        ...baseEndpoint,
        name: 'Plain',
      },
    ] as unknown as TCustomEndpoints);

    expect(config?.['SearchOn']?.nativeWebSearch).toBe(true);
    expect(config?.['SearchOff']?.nativeWebSearch).toBe(false);
    expect(config?.['Dropped']?.nativeWebSearch).toBe(false);
    expect(config?.['Plain']?.nativeWebSearch).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain('hidden');
  });
});

describe('resolveServedCustomEndpoints', () => {
  const endpoints = [
    { ...baseEndpoint, name: 'Ollama', iconURL: 'first.png' },
    { ...baseEndpoint, name: 'Gateway', iconURL: 'gateway.png' },
    { ...baseEndpoint, name: 'ollama', iconURL: 'last.png' },
    { name: 'Gateway', apiKey: 'sk-unserved', iconURL: 'unserved.png' },
    { name: 'Unserved', apiKey: 'sk-test' },
  ];

  it('resolves each served name to its last served definition, in first-served order', () => {
    const served = resolveServedCustomEndpoints(endpoints);
    expect([...served.keys()]).toEqual(['ollama', 'Gateway']);
    expect(served.get('ollama')?.iconURL).toBe('last.png');
    expect(served.get('Gateway')?.iconURL).toBe('gateway.png');
  });

  it('is the definition the endpoint config serves under each name', () => {
    const config = loadCustomEndpointsConfig(endpoints as TCustomEndpoints);
    const served = resolveServedCustomEndpoints(endpoints);
    expect(Object.keys(config ?? {})).toEqual([...served.keys()]);
    for (const [name, endpoint] of served) {
      expect(config?.[name]?.iconURL).toBe(endpoint.iconURL);
    }
  });
});

describe('usesOpenRouterCatalog', () => {
  const OR = 'https://openrouter.ai/api/v1';
  const uses = (endpoint: Record<string, unknown>, baseURL: string = OR) =>
    usesOpenRouterCatalog({ ...baseEndpoint, name: 'Gateway', ...endpoint } as never, baseURL);

  it('is true for an OpenRouter host, whatever the endpoint is named', () => {
    expect(uses({})).toBe(true);
  });

  it('is true for a proxy the administrator marks as OpenRouter, on any host', () => {
    expect(
      uses(
        { customParams: { defaultParamsEndpoint: 'openrouter' } },
        'https://proxy.example.com/v1',
      ),
    ).toBe(true);
  });

  it('is false for a host that is not OpenRouter and carries no marker', () => {
    expect(uses({}, 'https://api.mistral.ai/v1')).toBe(false);
  });

  it('is false when the administrator chose another params endpoint', () => {
    expect(uses({ customParams: { defaultParamsEndpoint: EModelEndpoint.openAI } })).toBe(false);
  });

  it('is false when the administrator defined reasoning_effort', () => {
    expect(uses({ customParams: { paramDefinitions: [{ key: 'reasoning_effort' }] } })).toBe(false);
  });

  it('is false when reasoning is disabled', () => {
    expect(uses({ customParams: { reasoningFormat: ReasoningParameterFormat.disabled } })).toBe(
      false,
    );
  });

  it.each([['reasoning'], ['reasoning_effort']])(
    'does not read the catalogue when reasoning is dropped: %j',
    (...dropParams) => {
      expect(uses({ dropParams })).toBe(false);
    },
  );

  it('is false for a native provider endpoint', () => {
    expect(uses({ provider: EModelEndpoint.anthropic })).toBe(false);
  });
});

describe('loadCustomEndpointsConfig: webSearchResponsesApi policy', () => {
  it('publishes true when web_search implicitly switches an OpenAI-compatible custom endpoint', () => {
    const config = loadCustomEndpointsConfig([
      { ...baseEndpoint, name: 'Gateway' },
    ] as unknown as TCustomEndpoints);

    expect(config?.Gateway?.webSearchResponsesApi).toBe(true);
  });

  it.each([
    ['addParams disables Responses API', { addParams: { useResponsesApi: false } }],
    ['addParams already enables Responses API', { addParams: { useResponsesApi: true } }],
    ['addParams disables web_search', { addParams: { web_search: false } }],
    ['dropParams drops useResponsesApi', { dropParams: ['useResponsesApi'] }],
    [
      'directEndpoint targets exact /chat/completions URL',
      { directEndpoint: true, baseURL: 'https://gateway.example.com/v1/chat/completions' },
    ],
    [
      'customParams defaults useResponsesApi to false',
      { customParams: { paramDefinitions: [{ key: 'useResponsesApi', default: false }] } },
    ],
    ['OpenRouter base URL', { baseURL: 'https://openrouter.ai/api/v1' }],
    ['native Anthropic provider', { provider: EModelEndpoint.anthropic }],
  ])('publishes false when %s', (_label, overrides) => {
    const config = loadCustomEndpointsConfig([
      { ...baseEndpoint, name: 'Gateway', ...overrides },
    ] as unknown as TCustomEndpoints);

    expect(config?.Gateway?.webSearchResponsesApi).toBe(false);
  });
});
