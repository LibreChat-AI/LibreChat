import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { probeRequest } from '@librechat/agents/decisions';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Providers, initializeModel } from '@librechat/agents';
import { AppService, logger, getPlatformSectionFingerprint } from '@librechat/data-schemas';
import {
  ErrorTypes,
  EModelEndpoint,
  PrincipalType,
  toolRatingSchema,
  listConfiguredSpeechProviders,
} from 'librechat-data-provider';
import type { AppConfig, ConfigOverrideLayer } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { RefusedReference } from './destinations';
import type { BaseInitializeParams } from '~/types';
import type { MCPOptions } from '~/mcp/types';
import { mergeOverrideLayers, resolveOverrideLayers } from './overrides';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { createLoadConfigModels } from '~/endpoints/config/models';
import { initializeCustom } from '~/endpoints/custom/initialize';
import { initializeOpenAI } from '~/endpoints/openai/initialize';
import { createRatingModel } from '~/agents/rating/model';
import { isEndpointBlocked } from '~/endpoints/address';
import { reportRefusedReference } from './destinations';
import { uploadMistralOCR } from '~/files/mistral/crud';
import { generateAgentTitle } from '~/titles/generate';
import { createEnvReferencePolicy } from './allowlist';
import { resolveMemoryAgent } from '~/agents/memory';
import { loadWebSearchAuth } from '~/web/web';

jest.mock('~/mcp/registry/db/ServerConfigsDB', () => ({
  ServerConfigsDB: jest.fn().mockImplementation(() => ({
    get: jest.fn().mockResolvedValue(undefined),
    getAll: jest.fn().mockResolvedValue({}),
    reset: jest.fn().mockResolvedValue(undefined),
  })),
}));

const BLOCKED = JSON.stringify({ type: ErrorTypes.ENDPOINT_ADDRESS_BLOCKED });
const KEY = 'gateway-key-value';
const REFERENCE = '${GATEWAY_KEY}';

const originalEnv = process.env;
let server: Server;
let origin: string;
let host: string;
let requests: Array<{ url: string; key: string }>;
let warnings: string[];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ url: req.url ?? '', key: JSON.stringify(req.headers) });
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.endsWith('/models')) {
      res.end(JSON.stringify({ data: [{ id: 'llama3' }] }));
      return;
    }
    const message = { role: 'assistant', content: 'done' };
    const choices = [{ index: 0, message, finish_reason: 'stop' }];
    res.end(JSON.stringify({ id: '1', object: 'chat.completion', model: 'llama3', choices }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  origin = `http://${host}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  process.env = { ...originalEnv, GATEWAY_KEY: KEY, SHARED_KEY: 'shared-key-value' };
  for (const name of [
    'PROXY',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'OPENAI_REVERSE_PROXY',
    'OPENAI_API_BASE',
    'OPENAI_BASE_URL',
    'ANTHROPIC_REVERSE_PROXY',
    'ANTHROPIC_BASE_URL',
    'AZURE_OPENAI_BASEURL',
    'OCR_BASEURL',
    'TAVILY_SEARCH_URL',
    'FIRECRAWL_API_URL',
    'FIRECRAWL_BASE_URL',
  ]) {
    delete process.env[name];
  }
  requests = [];
  warnings = [];
  jest.spyOn(logger, 'warn').mockImplementation(((message: string) => {
    warnings.push(message);
    return logger;
  }) as typeof logger.warn);
});

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
});

type Yaml = Partial<TCustomConfig>;
type Overrides = Record<string, unknown>;

const layer = (overrides: Overrides, extra: Partial<ConfigOverrideLayer> = {}) =>
  ({
    principalType: PrincipalType.ROLE,
    principalId: 'USER',
    priority: 10,
    configVersion: 1,
    overrides,
    ...extra,
  }) as ConfigOverrideLayer;

/** The same document as a platform admin saves it. */
const stamped = (overrides: Overrides): ConfigOverrideLayer =>
  layer(overrides, {
    platformSections: Object.fromEntries(
      Object.keys(overrides).map((section) => [
        section,
        `1:${getPlatformSectionFingerprint(section, { overrides, tombstones: [] })}`,
      ]),
    ),
  });

/** What librechat.yaml always holds here: a name of its own, and the exemptions for loopback. */
async function serve(
  layers: ConfigOverrideLayer[],
  yaml: Yaml = {},
): Promise<{ base: AppConfig; config: AppConfig; refused: RefusedReference[] }> {
  const { endpoints, ...rest } = yaml;
  const base = await AppService({
    config: {
      ...rest,
      endpoints: { allowedAddresses: [host], ...endpoints },
    } as Yaml,
  });
  const refused: RefusedReference[] = [];
  const options = {
    rederiveEndpoints: true,
    onRefused: (reference: RefusedReference) => refused.push(reference),
    envPolicy: createEnvReferencePolicy({
      config: base.config ?? {},
      allowlist: ['GATEWAY_KEY', 'SHARED_KEY', 'GATEWAY_HOST', 'GATEWAY_URL'],
    }),
  };
  const config = mergeOverrideLayers(base, layers, options);
  expect(resolveOverrideLayers(base, layers, { ...options, onRefused: undefined }).merged).toEqual(
    config,
  );
  return { base, config, refused };
}

const listed = (address: string): Yaml => ({ envDestinations: { GATEWAY_KEY: [address] } });

const params = (config: AppConfig, endpoint: string, model: string) =>
  ({
    req: { user: { id: 'user-1' }, body: {}, config },
    endpoint,
    model_parameters: { model },
    db: { getUserKeyValues: jest.fn(), getUserKey: jest.fn() },
  }) as unknown as BaseInitializeParams;

async function send(
  { llmConfig, configOptions }: Awaited<ReturnType<typeof initializeCustom>>,
  provider: Providers,
) {
  const clientOptions = {
    ...llmConfig,
    streaming: false,
    maxRetries: 0,
    timeout: 5000,
    configuration: configOptions,
  };
  return initializeModel({ provider, clientOptions: clientOptions as never }).invoke('test');
}

describe('a custom endpoint', () => {
  const entry = (extra: Overrides = {}) => ({
    name: 'Gateway',
    apiKey: REFERENCE,
    baseURL: `${origin}/v1`,
    models: { default: ['llama3'], fetch: true },
    ...extra,
  });
  const stored = (extra: Overrides = {}) => ({ endpoints: { custom: [entry(extra)] } });
  const chat = async (config: AppConfig) =>
    send(await initializeCustom(params(config, 'Gateway', 'llama3')), Providers.OPENAI);
  const models = (config: AppConfig) =>
    createLoadConfigModels({
      getAppConfig: async () => config,
      getUserKeyValues: jest.fn(),
    })({ user: { id: 'user-1' }, config } as never);

  it('is reached with the variable at a paired address, and at one below it', async () => {
    for (const address of [`${origin}/v1`, origin]) {
      requests = [];
      const { config, refused } = await serve([layer(stored())], listed(address));
      await expect(chat(config)).resolves.toMatchObject({ content: 'done' });
      expect(refused).toEqual([]);
      expect(requests).toHaveLength(1);
      expect(requests[0].key).toContain(KEY);
    }
  });

  it('sends nothing without a pair: no chat, no model list, and a message the user can read', async () => {
    const { config, refused } = await serve([layer(stored())]);
    await expect(chat(config)).rejects.toThrow(BLOCKED);
    await expect(isEndpointBlocked(config, 'Gateway')).resolves.toBe(true);
    await models(config);
    expect(requests).toEqual([]);
    expect(refused).toEqual([
      {
        name: 'GATEWAY_KEY',
        addresses: [`${origin}/v1`],
        segments: ['endpoints', 'custom', 'Gateway', 'apiKey'],
      },
    ]);
    expect(JSON.stringify(config.endpoints)).not.toContain('GATEWAY_KEY');
  });

  it('leaves the turn its stored memories, and the chat without a title', async () => {
    const { config } = await serve([layer(stored())]);
    const initialize = () => initializeCustom(params(config, 'Gateway', 'llama3'));
    const getFormattedMemories = jest
      .fn()
      .mockResolvedValue({ withKeys: 'k', withoutKeys: 'tea: yes', totalTokens: 3 });
    await expect(
      resolveMemoryAgent(initialize(), { req: {}, userId: 'user-1', getFormattedMemories }),
    ).resolves.toEqual({ memories: { withKeys: 'k', withoutKeys: 'tea: yes' } });

    const error = jest.fn();
    const titleConvo = jest.fn(async () => {
      await initialize();
      return 'A title';
    });
    await expect(
      generateAgentTitle(
        { logger: { ...logger, debug: jest.fn(), error } as never, env: {} },
        { user: { id: 'user-1' }, body: {}, config } as never,
        { text: 'hi', client: { titleConvo } as never },
      ),
    ).resolves.toBeUndefined();
    expect(titleConvo).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([]);
  });

  it('is refused for a variable in any field that is sent', async () => {
    const key = 'typed-key';
    for (const extra of [
      { apiKey: key, headers: { 'X-Key': `Bearer ${REFERENCE}` } },
      { apiKey: key, baseURL: `${origin}/${REFERENCE}/v1` },
      { apiKey: key, addParams: { user: REFERENCE } },
    ]) {
      const { config } = await serve([layer(stored(extra))]);
      await expect(chat(config)).rejects.toThrow(BLOCKED);
    }
    expect(requests).toEqual([]);
  });

  it('uses a key the admin typed in at any address', async () => {
    const { config } = await serve([layer(stored({ apiKey: 'typed-key' }))]);
    await chat(config);
    expect(requests).toHaveLength(1);
    expect(requests[0].key).toContain('typed-key');
  });

  it('is off as a whole when a layer changes one librechat.yaml sets', async () => {
    const yaml = {
      endpoints: { custom: [entry({ apiKey: '${SHARED_KEY}' })] },
    } as unknown as Yaml;
    const { config } = await serve([layer(stored({ baseURL: `${origin}/other` }))], yaml);
    await expect(chat(config)).rejects.toThrow(BLOCKED);
    expect(requests).toEqual([]);
    expect(config.endpoints?.custom).toHaveLength(1);
  });

  it('leaves the other endpoints working', async () => {
    const other = entry({ name: 'Other', apiKey: 'typed-key' });
    const { config } = await serve([layer({ endpoints: { custom: [entry(), other] } })]);
    await send(await initializeCustom(params(config, 'Other', 'llama3')), Providers.OPENAI);
    expect(requests).toHaveLength(1);
    await expect(isEndpointBlocked(config, 'Other')).resolves.toBe(false);
  });
});

describe('an Azure group', () => {
  const stored = () => ({
    endpoints: {
      azureOpenAI: {
        groups: [
          {
            group: 'eu',
            apiKey: REFERENCE,
            version: '2024-10-21',
            instanceName: 'eu-resource',
            deploymentName: 'gpt-4.1',
            baseURL: `${origin}/openai/deployments/\${DEPLOYMENT_NAME}`,
            models: { 'gpt-4.1': true },
          },
        ],
      },
    },
  });
  const chat = async (config: AppConfig) =>
    send(
      await initializeOpenAI(params(config, EModelEndpoint.azureOpenAI, 'gpt-4.1')),
      Providers.AZURE,
    );

  it('is reached with a pair, and sends nothing without one', async () => {
    const paired = await serve([layer(stored())], listed(`${origin}/openai`));
    expect(paired.refused).toEqual([]);
    await chat(paired.config);
    expect(requests).toHaveLength(1);
    expect(requests[0].key).toContain(KEY);

    const { config } = await serve([layer(stored())]);
    await expect(chat(config)).rejects.toThrow(BLOCKED);
    expect(requests).toHaveLength(1);
  });
});

describe('a built-in endpoint', () => {
  const headers = (name: string) => ({
    endpoints: { openAI: { headers: { 'X-Key': `\${${name}}` } } },
  });
  const chat = async (config: AppConfig) =>
    send(
      await initializeOpenAI(params(config, EModelEndpoint.openAI, 'gpt-4.1')),
      Providers.OPENAI,
    );

  it('takes its own key and paired ones, and drops any other header value', async () => {
    process.env.OPENAI_API_KEY = 'openai-key-value';
    process.env.OPENAI_REVERSE_PROXY = `${origin}/v1`;
    expect((await serve([layer(headers('OPENAI_API_KEY'))])).refused).toEqual([]);

    const paired = await serve([layer(headers('GATEWAY_KEY'))], listed(`${origin}/v1`));
    expect(paired.config.endpoints?.openAI?.headers).toEqual({ 'X-Key': REFERENCE });

    const { config, refused } = await serve([layer(headers('GATEWAY_KEY'))]);
    expect(refused).toHaveLength(1);
    await expect(chat(config)).resolves.toMatchObject({ content: 'done' });
    expect(requests).toHaveLength(1);
    expect(requests[0].key).not.toContain(KEY);
  });

  it('keeps its key for the proxy alone when one is set', async () => {
    const stored = layer({
      endpoints: {
        custom: [
          {
            name: 'Direct',
            apiKey: '${OPENAI_API_KEY}',
            baseURL: 'https://api.openai.com/v1',
            models: { default: ['gpt-4.1'] },
          },
        ],
      },
    });
    expect((await serve([stored])).refused).toEqual([]);
    process.env.OPENAI_REVERSE_PROXY = 'https://proxy.example.com/v1';
    expect((await serve([stored])).refused).toHaveLength(1);
  });
});

describe('an MCP server', () => {
  const entry = (extra: Overrides = {}) => ({
    type: 'streamable-http',
    url: `${origin}/mcp`,
    headers: { Authorization: `Bearer ${REFERENCE}` },
    ...extra,
  });
  const connect = async (config: AppConfig) => {
    (MCPServersRegistry as unknown as { instance: undefined }).instance = undefined;
    const registry = MCPServersRegistry.createInstance({} as never, null, [host]);
    return registry.ensureConfigServers({ ...config.mcpConfig } as Record<string, MCPOptions>);
  };

  it('is asked with a pair, and is gone without one', async () => {
    const stored = layer({ mcpServers: { tools: entry() } });
    const paired = await serve([stored], listed(`${origin}/mcp`));
    expect(paired.refused).toEqual([]);
    await connect(paired.config);
    expect(requests.some(({ key }) => key.includes(KEY))).toBe(true);

    requests = [];
    const { config } = await serve([stored]);
    expect(config.mcpConfig).not.toHaveProperty('tools');
    await expect(connect(config)).resolves.toEqual({});
    expect(requests).toEqual([]);
  });

  it.each([
    ['the query of its URL', () => entry({ headers: {}, url: `${origin}/mcp?key=${REFERENCE}` })],
    [
      'an OAuth client secret',
      () =>
        entry({
          headers: {},
          oauth: {
            client_id: 'client',
            client_secret: REFERENCE,
            token_url: `${origin}/token`,
            authorization_url: `${origin}/authorize`,
          },
        }),
    ],
    ['OAuth headers', () => entry({ headers: {}, oauth_headers: { 'X-Key': REFERENCE } })],
  ])('is refused for a variable in %s, librechat.yaml server included', async (_field, stored) => {
    const yaml = { mcpServers: { tools: { type: 'streamable-http', url: `${origin}/own` } } };
    const { config, refused } = await serve(
      [layer({ mcpServers: { tools: stored() } })],
      yaml as unknown as Yaml,
    );
    expect(refused.map(({ name }) => name)).toEqual(['GATEWAY_KEY']);
    expect(config.mcpConfig).not.toHaveProperty('tools');
  });
});

describe('OCR', () => {
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'ocr-'));
    writeFileSync(join(directory, 'scan.png'), 'scan');
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  const stored = () => layer({ ocr: { apiKey: REFERENCE, baseURL: `${origin}/v1` } });
  const upload = (config: AppConfig) =>
    uploadMistralOCR({
      req: { user: { id: 'user-1' }, config },
      file: { path: join(directory, 'scan.png'), originalname: 'scan.png', mimetype: 'image/png' },
      loadOCRAuthValues: async ({ authFields }: { authFields: string[] }) => ({
        values: Object.fromEntries(
          authFields.map((name) => [name, { value: process.env[name] ?? '', source: 'env' }]),
        ),
      }),
    } as never);

  it('gets the file with a pair, and nothing without one', async () => {
    process.env.OCR_API_KEY = 'ocr-key-value';
    const yaml = { ocr: { allowedAddresses: [host] } } as Yaml;
    const paired = await serve([stored()], { ...yaml, ...listed(`${origin}/v1`) });
    expect(paired.refused).toEqual([]);
    await expect(upload(paired.config)).rejects.toThrow();
    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0].key).toContain(KEY);

    requests = [];
    const { config } = await serve([stored()], yaml);
    await expect(upload(config)).rejects.toThrow('OCR is not available.');
    expect(requests).toEqual([]);
  });
});

describe('rating tool calls', () => {
  it('sends the key to a paired address only', async () => {
    const toolRating = {
      enabled: true,
      provider: 'typesafe',
      apiKey: REFERENCE,
      baseURL: `${origin}/rate`,
    };
    const stored = layer({ endpoints: { agents: { toolRating } } });
    const rate = async (yaml?: Yaml) => {
      const { config, refused } = await serve([stored], yaml);
      const settings = toolRatingSchema.parse(config.endpoints?.agents?.toolRating);
      const model = createRatingModel(settings, config);
      await model?.decide(probeRequest()).catch(() => undefined);
      return refused.map(({ name }) => name);
    };
    await expect(rate()).resolves.toEqual(['GATEWAY_KEY']);
    expect(requests).toEqual([]);

    await expect(rate(listed(`${origin}/rate`))).resolves.toEqual([]);
    expect(requests[0].key).toContain(KEY);
  });
});

describe('speech', () => {
  it('has no provider without a pair', async () => {
    const stored = layer({
      speech: {
        tts: {
          openai: { url: `${origin}/v1/audio`, apiKey: REFERENCE, model: 'm', voices: ['a'] },
        },
        stt: { openai: { url: `${origin}/v1/audio`, apiKey: REFERENCE, model: 'm' } },
      },
    });
    const paired = await serve([stored], listed(origin));
    expect(listConfiguredSpeechProviders(paired.config.speech?.tts)).toHaveLength(1);
    expect(listConfiguredSpeechProviders(paired.config.speech?.stt)).toHaveLength(1);

    const { config, refused } = await serve([stored]);
    expect(refused).toHaveLength(2);
    expect(listConfiguredSpeechProviders(config.speech?.tts)).toEqual([]);
    expect(listConfiguredSpeechProviders(config.speech?.stt)).toEqual([]);
  });
});

describe('web search', () => {
  const authenticate = (config: AppConfig) =>
    loadWebSearchAuth({
      userId: 'user-1',
      webSearchConfig: config.webSearch,
      throwError: false,
      loadAuthValues: async ({ authFields }) =>
        Object.fromEntries(authFields.map((name) => [name, process.env[name] ?? ''])),
    });
  const provided = async (config: AppConfig) =>
    (await authenticate(config)).gaps.every(({ category }) => category !== 'providers');

  it.each([
    ['searxng', 'searxngInstanceUrl', 'searxngApiKey'],
    ['tavily', 'tavilySearchUrl', 'tavilyApiKey'],
    ['keenable', 'keenableApiUrl', 'keenableApiKey'],
  ])(
    'is not available from %s without a pair, and uses no other key',
    async (provider, url, key) => {
      process.env.KEENABLE_API_KEY = 'keenable-key-value';
      const webSearch = { searchProvider: provider, [url]: `${origin}/search`, [key]: REFERENCE };
      const { config, refused } = await serve([layer({ webSearch })]);
      expect(refused.map(({ name }) => name)).toEqual(['GATEWAY_KEY']);
      const { authenticated, authResult } = await authenticate(config);
      expect(authenticated).toBe(false);
      await expect(provided(config)).resolves.toBe(false);
      expect(JSON.stringify(authResult)).not.toMatch(
        provider === 'keenable' ? /key-value|127\.0\.0\.1/ : /gateway-key-value|127\.0\.0\.1/,
      );
    },
  );

  it('pairs a service without a URL with the address it is reached at', async () => {
    const webSearch = { searchProvider: 'tavily', tavilyApiKey: REFERENCE };
    const paired = await serve([layer({ webSearch })], listed('https://api.tavily.com'));
    expect(paired.refused).toEqual([]);
    await expect(provided(paired.config)).resolves.toBe(true);
    expect((await serve([layer({ webSearch })])).refused).toHaveLength(1);
  });
});

describe('pairs', () => {
  const custom = (baseURL: string, apiKey = REFERENCE, name = 'Gateway') => ({
    endpoints: {
      custom: [{ name, apiKey, baseURL, models: { default: ['llama3'] } }],
    },
  });
  const isRefused = async (address: string, pair: string, layers = [layer(custom(address))]) =>
    (await serve(layers, listed(pair))).refused.length > 0;

  it.each([
    ['https://gateway.example.com/v1', false],
    ['https://GATEWAY.example.com:443/v1/', false],
    ['https://gateway.example.com/v1/team', false],
    ['https://gateway.example.com/v10', true],
    ['https://gateway.example.com/', true],
    ['http://gateway.example.com/v1', true],
    ['https://gateway.example.com:8443/v1', true],
    ['https://gateway.example.com.example.net/v1', true],
    ['https://gateway.example.com@example.net/v1', true],
    ['https://gateway.example.com/v1/../v2', true],
    ['https://gateway.example.com/v1/%2e%2e/v2', true],
    ['https://gateway.example.com/v1/..%2fv2', true],
    ['https://gateway.example.com/v1/{{LIBRECHAT_USER_ID}}', true],
  ])('compare %s with https://gateway.example.com/v1', async (address, refused) => {
    await expect(isRefused(address, 'https://gateway.example.com/v1')).resolves.toBe(refused);
  });

  it('come from anything librechat.yaml sends the name to', async () => {
    const yaml = {
      mcpServers: {
        tools: {
          type: 'streamable-http',
          url: 'https://gateway.example.com/mcp',
          headers: { Authorization: `Bearer ${REFERENCE}` },
        },
      },
    } as unknown as Yaml;
    const at = async (address: string) => (await serve([layer(custom(address))], yaml)).refused;
    expect(await at('https://gateway.example.com/mcp/v1')).toEqual([]);
    expect(await at('https://gateway.example.com/v1')).toHaveLength(1);
  });

  it('are compared with variables expanded', async () => {
    process.env.GATEWAY_URL = 'https://gateway.example.com/v1';
    await expect(isRefused('https://gateway.example.com/v1', '${GATEWAY_URL}')).resolves.toBe(
      false,
    );
    await expect(isRefused('${GATEWAY_URL}', 'https://gateway.example.com')).resolves.toBe(false);
    await expect(isRefused('${GATEWAY_URL}', 'https://other.example.com')).resolves.toBe(true);
  });

  it('do not limit a section a platform admin saved, which pairs its names for the others', async () => {
    const address = 'https://gateway.example.com/v1';
    const elsewhere = 'https://other.example.com';
    const approved = stamped(custom(address));
    await expect(isRefused(address, elsewhere, [approved])).resolves.toBe(false);
    const other = layer(custom(`${address}/team`), { principalId: 'OTHER', priority: 20 });
    await expect(isRefused(address, elsewhere, [approved, other])).resolves.toBe(false);
    const moved = layer(custom('https://third.example.com/v1'), { priority: 20 });
    await expect(isRefused(address, elsewhere, [approved, moved])).resolves.toBe(true);
  });

  it('follow the endpoint a summarizer is sent to, whoever saved that', async () => {
    const summarizer = stamped({
      summarization: { provider: 'Gateway', model: 'm', parameters: { apiKey: REFERENCE } },
    });
    const at = (address: string) => layer(custom(address, 'typed-key'), { priority: 20 });
    const elsewhere = 'https://other.example.com';
    const address = 'https://gateway.example.com/v1';
    await expect(isRefused(address, address, [summarizer, at(address)])).resolves.toBe(false);
    await expect(isRefused(address, elsewhere, [summarizer, at(address)])).resolves.toBe(true);
  });

  it.each<[string, string, string, Yaml, (address: string) => Overrides]>([
    [
      'OCR',
      'OCR_BASEURL',
      'https://api.mistral.ai/v1',
      { ocr: { apiKey: REFERENCE } } as unknown as Yaml,
      (baseURL) => ({ ocr: { apiKey: REFERENCE, baseURL } }),
    ],
    [
      'Firecrawl',
      'FIRECRAWL_BASE_URL',
      'https://api.firecrawl.dev',
      { webSearch: { firecrawlApiKey: REFERENCE } } as Yaml,
      (url) => ({ webSearch: { firecrawlApiKey: REFERENCE, firecrawlApiUrl: url } }),
    ],
    [
      'Tavily',
      'TAVILY_SEARCH_URL',
      'https://api.tavily.com/search',
      { webSearch: { tavilyApiKey: REFERENCE, tavilySearchUrl: '' } } as Yaml,
      (url) => ({ webSearch: { tavilyApiKey: REFERENCE, tavilySearchUrl: url } }),
    ],
    [
      'OpenAI',
      'OPENAI_BASE_URL',
      'https://api.openai.com',
      {},
      (address) => custom(address, '${OPENAI_API_KEY}'),
    ],
    [
      'Anthropic',
      'ANTHROPIC_BASE_URL',
      'https://api.anthropic.com',
      {},
      (address) => custom(address, '${ANTHROPIC_API_KEY}'),
    ],
  ])(
    'follow the variable %s reads its address from',
    async (_service, variable, address, yaml, stored) => {
      process.env.OPENAI_API_KEY = 'openai-key-value';
      process.env.ANTHROPIC_API_KEY = 'anthropic-key-value';
      const gateway = 'https://gateway.example.com/v1';
      const count = async (at: string) => (await serve([layer(stored(at))], yaml)).refused.length;
      await expect(count(address)).resolves.toBe(0);
      await expect(count(gateway)).resolves.toBe(1);
      process.env[variable] = gateway;
      await expect(count(address)).resolves.toBe(1);
      await expect(count(gateway)).resolves.toBe(0);
    },
  );

  it('read an Azure instance name that is a variable as the client does, and show it as written', async () => {
    process.env.GATEWAY_HOST = 'eu-resource.cognitiveservices.azure.com';
    const group = {
      group: 'eu',
      apiKey: REFERENCE,
      version: '2024-10-21',
      instanceName: '${GATEWAY_HOST}',
      deploymentName: 'gpt-4.1',
      models: { 'gpt-4.1': true },
    };
    const stored = [layer({ endpoints: { azureOpenAI: { groups: [group] } } })];
    const { refused } = await serve(stored);
    expect(refused.map(({ name }) => name).sort()).toEqual(['GATEWAY_HOST', 'GATEWAY_KEY']);
    for (const { addresses } of refused) {
      expect(addresses).toEqual([
        'https://${GATEWAY_HOST}/openai/deployments',
        'https://${GATEWAY_HOST}/openai/v1',
      ]);
    }
    const address = ['https://eu-resource.cognitiveservices.azure.com'];
    const envDestinations = { GATEWAY_KEY: address, GATEWAY_HOST: address };
    expect((await serve(stored, { envDestinations })).refused).toEqual([]);
  });

  it('cover every group the settings of the Azure endpoint are sent to', async () => {
    const group = (instanceName: string) => ({
      endpoints: {
        azureOpenAI: {
          headers: { 'X-Key': REFERENCE },
          groups: [
            {
              group: 'eu',
              apiKey: 'typed-key',
              version: '2024-10-21',
              instanceName,
              deploymentName: 'gpt-4.1',
              models: { 'gpt-4.1': true },
            },
          ],
        },
      },
    });
    const yaml = listed('https://eu-resource.openai.azure.com');
    expect((await serve([layer(group('eu-resource'))], yaml)).refused).toEqual([]);
    expect((await serve([layer(group('us-resource'))], yaml)).refused).toHaveLength(1);
  });

  it('cover the URL of an MCP server that is asked for an OAuth endpoint', async () => {
    const auth = 'https://auth.example.com';
    const stored = (extra: Overrides = {}) =>
      layer({
        mcpServers: {
          tools: {
            type: 'streamable-http',
            url: 'https://tools.example.com/mcp',
            oauth: {
              client_id: 'client',
              client_secret: REFERENCE,
              authorization_url: `${auth}/authorize`,
              token_url: `${auth}/token`,
              ...extra,
            },
          },
        },
      });
    const complete = stored({ revocation_endpoint: `${auth}/revoke` });
    expect((await serve([complete], listed(auth))).refused).toEqual([]);
    expect((await serve([stored()], listed(auth))).refused).toHaveLength(1);
    const envDestinations = { GATEWAY_KEY: [auth, 'https://tools.example.com'] };
    expect((await serve([stored()], { envDestinations })).refused).toEqual([]);
  });

  it('are compared with everything the provider name of a summarizer can resolve to', async () => {
    const summarizer = (provider: string, name: string): Overrides => ({
      summarization: { provider, model: 'm', parameters: { apiKey: `\${${name}}` } },
    });
    const gateway = (name: string, address: string) => custom(address, 'typed-key', name);
    const refusedNames = async (overrides: Overrides, yaml?: Yaml) =>
      (await serve([layer(overrides)], yaml)).refused.map(({ name }) => name);

    process.env.ANTHROPIC_API_KEY = 'anthropic-key-value';
    for (const provider of ['anthropic', 'Anthropic', 'ANTHROPIC']) {
      const stored = summarizer(provider, 'ANTHROPIC_API_KEY');
      await expect(refusedNames(stored)).resolves.toEqual(['ANTHROPIC_API_KEY']);
      await expect(refusedNames(stored, stored as Yaml)).resolves.toEqual([]);
    }
    const url = 'https://gateway.example.com/v1';
    await expect(
      refusedNames(
        { ...summarizer('openrouter', 'GATEWAY_KEY'), ...gateway('OpenRouter', url) },
        listed(url),
      ),
    ).resolves.toEqual([]);
    await expect(
      refusedNames({
        ...summarizer('Anthropic', 'ANTHROPIC_API_KEY'),
        ...gateway('Anthropic', url),
      }),
    ).resolves.toEqual(['ANTHROPIC_API_KEY']);

    process.env.AZURE_API_KEY = 'azure-key-value';
    process.env.AZURE_OPENAI_API_INSTANCE_NAME = 'eu-resource';
    const azure = (instanceName: string): Overrides => ({
      ...summarizer('azureOpenAI', 'AZURE_API_KEY'),
      endpoints: {
        azureOpenAI: {
          groups: [
            {
              group: 'eu',
              apiKey: 'typed-key',
              version: '2024-10-21',
              instanceName,
              deploymentName: 'gpt-4.1',
              models: { 'gpt-4.1': true },
            },
          ],
        },
      },
    });
    await expect(refusedNames(azure('eu-resource'))).resolves.toEqual([]);
    await expect(refusedNames(azure('us-resource'))).resolves.toEqual(['AZURE_API_KEY']);
  });

  it('do not come from a stamp the document has outgrown, or a tenant profile', async () => {
    const address = 'https://gateway.example.com/v1';
    const approved = stamped(custom(address));
    const pair = 'https://other.example.com';
    await expect(isRefused(address, pair, [{ ...approved, configVersion: 2 }])).resolves.toBe(true);
    const edited = { ...approved, overrides: custom(`${address}/team`) };
    await expect(isRefused(address, pair, [edited])).resolves.toBe(true);
    const profile = { ...approved, principalId: '__base__', tenantId: 'tenant-a' };
    await expect(isRefused(address, pair, [profile])).resolves.toBe(true);
  });

  it('are not needed for a value each user enters', async () => {
    process.env.GATEWAY_KEY = 'user_provided';
    await expect(
      isRefused('https://gateway.example.com/v1', 'https://other.example.com'),
    ).resolves.toBe(false);
  });
});

describe('librechat.yaml and the environment', () => {
  const yaml = () =>
    ({
      ocr: { apiKey: REFERENCE, baseURL: `${origin}/ocr` },
      summarization: { provider: 'openAI', parameters: { baseURL: origin, apiKey: REFERENCE } },
      webSearch: { searxngInstanceUrl: origin, searxngApiKey: REFERENCE },
      speech: { tts: { localai: { url: origin, apiKey: REFERENCE, voices: ['a'], backend: 'b' } } },
      mcpServers: {
        tools: { type: 'streamable-http', url: `${origin}/mcp?key=${REFERENCE}` },
        local: { type: 'stdio', command: 'node', args: ['x.js'], env: { KEY: REFERENCE } },
      },
      endpoints: {
        all: { headers: { 'X-All': REFERENCE } },
        openAI: { headers: { 'X-Key': REFERENCE } },
        custom: [
          { name: 'Gateway', apiKey: REFERENCE, baseURL: origin, models: { default: ['m'] } },
        ],
      },
    }) as unknown as Yaml;

  it('are served as written, with or without stored documents over them', async () => {
    const { base, config } = await serve([], yaml());
    expect(config).toEqual(base);

    const { config: merged, refused } = await serve(
      [
        layer({
          ocr: { strategy: 'mistral_ocr' },
          summarization: { model: 'gpt-4.1' },
          webSearch: { searchProvider: 'searxng' },
          speech: { speechTab: { conversationMode: true } },
          mcpServers: { tools: { startup: false }, local: { title: 'Local' } },
          endpoints: {
            all: { titleModel: 'gpt-4.1' },
            openAI: { titleModel: 'gpt-4.1' },
            custom: [{ name: 'Gateway', titleModel: 'm' }],
          },
        }),
      ],
      yaml(),
    );
    expect(refused).toEqual([]);
    expect(merged.ocr).toMatchObject(base.ocr ?? {});
    expect(merged.speech?.tts).toEqual(base.speech?.tts);
    expect(merged.mcpConfig?.tools).toMatchObject({ url: `${origin}/mcp?key=${REFERENCE}` });
    expect(merged.mcpConfig?.local).toMatchObject({ env: { KEY: REFERENCE } });
    expect(merged.webSearch).toMatchObject({
      searxngInstanceUrl: origin,
      searxngApiKey: REFERENCE,
    });
    expect(merged.summarization?.parameters).toEqual(base.summarization?.parameters);
    expect(merged.endpoints?.all?.headers).toEqual(base.endpoints?.all?.headers);
    expect(merged.endpoints?.openAI?.headers).toEqual(base.endpoints?.openAI?.headers);
    expect(merged.endpoints?.custom?.[0]).toMatchObject({ apiKey: REFERENCE, baseURL: origin });
  });
});

describe('the log line', () => {
  const report = (addresses: string[]) => {
    reportRefusedReference({
      name: 'GATEWAY_KEY',
      addresses,
      segments: ['endpoints', 'custom', 'Gateway', 'apiKey'],
    });
    return warnings[warnings.length - 1] ?? '';
  };

  it('names the entry, the variable and the yaml to add, never a value', () => {
    process.env.GATEWAY_HOST = 'internal-name.example.com';
    const line = report([
      'https://admin:secret-one@${GATEWAY_HOST}/v1?token=secret-two#secret-three',
    ]);
    expect(line).toContain('"endpoints.custom.Gateway.apiKey" is not available');
    expect(line).toContain('The whole entry is off, with anything librechat.yaml sets for it.');
    expect(line).toContain("envDestinations: { GATEWAY_KEY: ['https://${GATEWAY_HOST}/v1'] }");
    expect(line).not.toMatch(/secret|admin:|internal-name|gateway-key-value/);
  });

  it('points to librechat.yaml when no address can be listed', () => {
    for (const address of [
      'setting:["turnstile","siteKey"]',
      'https://{{USER}}.example.com/v1 x',
    ]) {
      const line = report([address]);
      expect(line).toContain('set this entry in librechat.yaml');
      expect(line).not.toContain('envDestinations');
    }
  });
});
