import axios from 'axios';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { AppService, logger } from '@librechat/data-schemas';
import { createSearchTool, initializeModel, Providers } from '@librechat/agents';
import {
  EModelEndpoint,
  MCPOptionsSchema,
  PrincipalType,
  extractEnvVariable,
} from 'librechat-data-provider';
import type { AppConfig, ConfigOverrideLayer } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { BaseInitializeParams, InitializeResultBase } from '~/types';
import type { RefusedReference } from './destinations';
import { fetchAnthropicModels, fetchOpenAIModels } from '~/endpoints/models';
import { initializeAnthropic } from '~/endpoints/anthropic/initialize';
import { initializeBedrock } from '~/endpoints/bedrock/initialize';
import { initializeCustom } from '~/endpoints/custom/initialize';
import { initializeGoogle } from '~/endpoints/google/initialize';
import { initializeOpenAI } from '~/endpoints/openai/initialize';
import { getProviderConfig } from '~/endpoints/config/providers';
import { prepareOpenAITTSRequest } from '~/files/speech';
import { uploadMistralOCR } from '~/files/mistral/crud';
import { createEnvReferencePolicy } from './allowlist';
import { prepareOpenAISTTRequest } from '~/files/stt';
import { createAxiosInstance } from '~/utils/axios';
import { mergeOverrideLayers } from './overrides';
import { loadWebSearchAuth } from '~/web/web';

/** The OCR client is created when its module loads: its requests end here. */
jest.mock('~/utils/axios', () => ({
  ...jest.requireActual('~/utils/axios'),
  createAxiosInstance: jest.fn(() => ({
    post: jest.fn().mockRejectedValue(new Error('not sent')),
  })),
}));

/**
 * The addresses the merge compares are worked out from settings, apart from the clients that send
 * the requests. Each test here gives both the same settings and environment, lets the real client
 * run up to the network call, and expects the same address.
 */

const REFERENCE = '${GATEWAY_KEY}';
const ADDRESS_VARIABLES = [
  'PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'OPENAI_REVERSE_PROXY',
  'OPENAI_API_BASE',
  'OPENAI_BASE_URL',
  'LANGSMITH_GATEWAY',
  'ANTHROPIC_REVERSE_PROXY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_USE_VERTEX',
  'GOOGLE_REVERSE_PROXY',
  'AZURE_OPENAI_BASEURL',
  'AZURE_OPENAI_BASE_PATH',
  'BEDROCK_REVERSE_PROXY',
  'BEDROCK_AWS_BEARER_TOKEN',
  'BEDROCK_AWS_SESSION_TOKEN',
  'BEDROCK_AWS_PROFILE',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_BEDROCK_RUNTIME',
  'OCR_BASEURL',
  'SEARXNG_INSTANCE_URL',
  'TAVILY_SEARCH_URL',
  'TAVILY_EXTRACT_URL',
  'FIRECRAWL_API_URL',
  'FIRECRAWL_BASE_URL',
  'KEENABLE_API_URL',
  'KEENABLE_FETCH_URL',
  'JINA_API_URL',
];

const originalEnv = process.env;

beforeEach(() => {
  process.env = {
    ...originalEnv,
    GATEWAY_KEY: 'gateway-key-value',
    OPENAI_API_KEY: 'openai-key-value',
    ANTHROPIC_API_KEY: 'anthropic-key-value',
    GOOGLE_KEY: 'google-key-value',
    BEDROCK_AWS_ACCESS_KEY_ID: 'bedrock-id-value',
    BEDROCK_AWS_SECRET_ACCESS_KEY: 'bedrock-key-value',
    BEDROCK_AWS_DEFAULT_REGION: 'eu-west-1',
    GATEWAY_URL: 'https://from-variable.example.com/v1',
    GATEWAY_HOST: 'eu-resource.cognitiveservices.azure.com',
  };
  for (const name of ADDRESS_VARIABLES) {
    delete process.env[name];
  }
  jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  jest.spyOn(logger, 'error').mockImplementation(() => logger);
});

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
});

type Overrides = Record<string, unknown>;
type Env = Record<string, string>;

const layer = (overrides: Overrides) =>
  ({
    principalType: PrincipalType.ROLE,
    principalId: 'USER',
    priority: 10,
    configVersion: 1,
    overrides,
  }) as ConfigOverrideLayer;

/** What stored settings give, with `refused` naming every address the merge compares. */
async function serve(overrides: Overrides, yaml: Overrides = {}) {
  const base = await AppService({ config: yaml as Partial<TCustomConfig> });
  const merge = (config: AppConfig) => {
    const refused: RefusedReference[] = [];
    const merged = mergeOverrideLayers(config, [layer(overrides)], {
      rederiveEndpoints: true,
      onRefused: (reference) => refused.push(reference),
      envPolicy: createEnvReferencePolicy({
        config: config.config ?? {},
        allowlist: ['GATEWAY_KEY', 'GATEWAY_URL', 'GATEWAY_HOST', 'UNSET_URL'],
      }),
    });
    return { merged, refused };
  };
  const { refused } = merge(base);
  const compared = refused
    .filter(({ name }) => name === 'GATEWAY_KEY')
    .flatMap(({ addresses }) => [...addresses]);
  /** The same settings with every address paired, as the clients get them when nothing is refused. */
  const envDestinations: Record<string, string[]> = {};
  for (const { name, addresses } of refused) {
    envDestinations[name] = [...(envDestinations[name] ?? []), ...addresses];
  }
  const paired = await AppService({
    config: { ...yaml, envDestinations } as Partial<TCustomConfig>,
  });
  const { merged, refused: rest } = merge(paired);
  return { compared, config: merged, rest };
}

/** Whether `url` is at one of the compared addresses: same origin, at or below its path. */
function covers(address: string, url: string): boolean {
  const [parent, child] = [new URL(extractEnvVariable(address)), new URL(url)];
  const path = parent.pathname.replace(/\/+$/, '');
  return (
    parent.origin === child.origin &&
    (child.pathname === path || child.pathname.startsWith(`${path}/`))
  );
}

/** The requests at no compared address, and the compared addresses that get no request. */
function getDifference(compared: string[], sent: string[]) {
  return {
    isEmpty: compared.length === 0 || sent.length === 0,
    notCompared: sent.filter((url) => !compared.some((address) => covers(address, url))),
    notUsed: compared.filter((address) => !sent.some((url) => covers(address, url))),
  };
}

const NONE = { isEmpty: false, notCompared: [], notUsed: [] };

const params = (config: AppConfig, endpoint: string, model: string) =>
  ({
    req: { user: { id: 'user-1' }, body: {}, config },
    endpoint,
    model_parameters: { model },
    db: { getUserKeyValues: jest.fn(), getUserKey: jest.fn() },
  }) as unknown as BaseInitializeParams;

/** Runs the real model client and returns where it sends its request, which goes nowhere. */
async function getSentURLs(result: InitializeResultBase, fallback: Providers): Promise<string[]> {
  const sent: string[] = [];
  const fetch = async (input: string | URL | Request) => {
    sent.push(input instanceof Request ? input.url : String(input));
    throw new Error('not sent');
  };
  jest.spyOn(globalThis, 'fetch').mockImplementation(fetch);
  const { llmConfig, configOptions } = result;
  const options = llmConfig as { clientOptions?: object };
  const model = initializeModel({
    provider: (result.provider as Providers) ?? fallback,
    clientOptions: {
      ...llmConfig,
      streaming: fallback === Providers.ANTHROPIC,
      maxRetries: 0,
      ...(options.clientOptions && {
        clientOptions: { ...options.clientOptions, fetch, maxRetries: 0 },
      }),
      configuration: { ...configOptions, fetch },
    } as never,
  });
  await model.invoke('test').catch(() => undefined);
  expect(sent).not.toEqual([]);
  return [...new Set(sent)];
}

describe('a custom endpoint', () => {
  it.each([['https://gateway.example.com/v1'], ['${GATEWAY_URL}']])(
    'is compared at the address its client is given: %s',
    async (baseURL) => {
      const entry = { name: 'Gateway', apiKey: REFERENCE, baseURL, models: { default: ['m'] } };
      const { compared, config } = await serve({ endpoints: { custom: [entry] } });
      const result = await initializeCustom(params(config, 'Gateway', 'm'));
      expect(getDifference(compared, await getSentURLs(result, Providers.OPENAI))).toEqual(NONE);
    },
  );
});

describe('an Azure group', () => {
  const sent = async (group: Overrides, env: Env) => {
    Object.assign(process.env, env);
    const groups = [
      {
        group: 'eu',
        apiKey: REFERENCE,
        version: '2024-10-21',
        deploymentName: 'gpt-4.1',
        models: { 'gpt-4.1': true },
        ...group,
      },
    ];
    const { compared, config } = await serve({ endpoints: { azureOpenAI: { groups } } });
    const given = () => params(config, EModelEndpoint.azureOpenAI, 'gpt-4.1');
    const responses = given();
    Object.assign(responses.model_parameters ?? {}, { useResponsesApi: true });
    const chat = await getSentURLs(await initializeOpenAI(given()), Providers.AZURE);
    const other = await getSentURLs(await initializeOpenAI(responses), Providers.OPENAI);
    return { compared, sent: [...chat, ...other] };
  };

  it.each<[string, Overrides, Env]>([
    ['a resource name', { instanceName: 'eu-resource' }, {}],
    ['a full hostname', { instanceName: 'eu-resource.cognitiveservices.azure.com' }, {}],
    ['a variable that holds a full hostname', { instanceName: '${GATEWAY_HOST}' }, {}],
    ['a base URL', { baseURL: 'https://gw.example.com/${INSTANCE_NAME}', instanceName: 'eu' }, {}],
    [
      'the base URL of the environment',
      { instanceName: 'eu' },
      { AZURE_OPENAI_BASEURL: 'https://shared.example.com/${INSTANCE_NAME}' },
    ],
    [
      'its own instance when each user enters the base URL of the environment',
      { instanceName: 'eu' },
      { AZURE_OPENAI_BASEURL: 'user_provided' },
    ],
    [
      'the base path the client reads',
      { instanceName: 'eu' },
      { AZURE_OPENAI_BASE_PATH: 'https://path.example.com/deployments' },
    ],
    [
      'a full hostname before that base path',
      { instanceName: 'eu-resource.openai.azure.com' },
      { AZURE_OPENAI_BASE_PATH: 'https://path.example.com/deployments' },
    ],
    [
      'a base URL with deployments',
      {
        baseURL: 'https://gw.example.com/azure/deployments/${DEPLOYMENT_NAME}',
        instanceName: 'eu',
      },
      {},
    ],
  ])('is compared at the address its client is given: %s', async (_kind, group, env) => {
    const result = await sent(group, env);
    expect(getDifference(result.compared, result.sent)).toEqual(NONE);
  });
});

describe('a built-in endpoint', () => {
  const headers = (endpoint: string) => ({
    endpoints: { [endpoint]: { headers: { 'X-Key': REFERENCE } } },
  });

  it.each<[string, Env]>([
    ['its own address', {}],
    ['OPENAI_BASE_URL', { OPENAI_BASE_URL: 'https://sdk.example.com/v1' }],
    [
      'OPENAI_API_BASE before OPENAI_BASE_URL',
      { OPENAI_API_BASE: 'https://base.example.com', OPENAI_BASE_URL: 'https://sdk.example.com' },
    ],
    [
      'the proxy before both',
      {
        OPENAI_REVERSE_PROXY: 'https://proxy.example.com/v1',
        OPENAI_API_BASE: 'https://b.example',
      },
    ],
  ])('sends the OpenAI key and headers where they are compared: %s', async (_kind, env) => {
    Object.assign(process.env, env);
    const { compared, config } = await serve(headers('openAI'));
    const get = jest.spyOn(axios, 'get').mockRejectedValue(new Error('not sent'));
    const result = await initializeOpenAI(params(config, EModelEndpoint.openAI, 'gpt-4.1'));
    const sent = await getSentURLs(result, Providers.OPENAI);
    await fetchOpenAIModels({ headers: config.endpoints?.openAI?.headers, skipCache: true });
    expect(getDifference(compared, [...sent, ...get.mock.calls.map(([url]) => url)])).toEqual(NONE);
  });

  it.each<[string, Env]>([
    ['its own address', {}],
    ['ANTHROPIC_BASE_URL', { ANTHROPIC_BASE_URL: 'https://sdk.example.com' }],
    [
      'the proxy before it',
      {
        ANTHROPIC_REVERSE_PROXY: 'https://proxy.example.com',
        ANTHROPIC_BASE_URL: 'https://sdk.example.com',
      },
    ],
  ])('sends the Anthropic key and headers where they are compared: %s', async (_kind, env) => {
    Object.assign(process.env, env);
    const { compared, config } = await serve(headers('anthropic'));
    const get = jest.spyOn(axios, 'get').mockRejectedValue(new Error('not sent'));
    const model = 'claude-sonnet-4-5';
    const result = await initializeAnthropic(params(config, EModelEndpoint.anthropic, model));
    const sent = await getSentURLs(result, Providers.ANTHROPIC);
    await fetchAnthropicModels({ headers: config.endpoints?.anthropic?.headers, skipCache: true });
    expect(getDifference(compared, [...sent, ...get.mock.calls.map(([url]) => url)])).toEqual(NONE);
  });

  it.each<[string, Overrides, Env]>([
    ['its own address', {}, {}],
    ['the proxy', {}, { GOOGLE_REVERSE_PROXY: ' https://proxy.example.com ' }],
    [
      'librechat.yaml before it',
      { endpoints: { google: { baseURL: '${GATEWAY_URL}' } } },
      { GOOGLE_REVERSE_PROXY: 'https://proxy.example.com' },
    ],
  ])('sends the Google headers where they are compared: %s', async (_kind, yaml, env) => {
    Object.assign(process.env, env);
    const { compared, config } = await serve(headers('google'), yaml);
    const result = await initializeGoogle(params(config, EModelEndpoint.google, 'gemini-2.5-pro'));
    expect(getDifference(compared, await getSentURLs(result, Providers.GOOGLE))).toEqual(NONE);
  });

  it('has no address to compare where settings do not decide it', async () => {
    const unknown = async (endpoint: string, env: Env, yaml: Overrides = {}) => {
      const before = { ...process.env };
      Object.assign(process.env, env);
      const { compared } = await serve(headers(endpoint), yaml);
      process.env = before;
      return compared;
    };
    for (const [endpoint, env] of [
      ['anthropic', { ANTHROPIC_USE_VERTEX: 'true' }],
      ['openAI', { LANGSMITH_GATEWAY: 'true' }],
      ['google', { GOOGLE_KEY: '' }],
    ] as const) {
      const [address, ...others] = await unknown(endpoint, env);
      expect(address).toMatch(/^setting:/);
      expect(others).toEqual([]);
    }
  });

  it.each<[string, Env, string]>([
    ['its region', {}, 'https://bedrock-runtime.eu-west-1.amazonaws.com'],
    ['the proxy', { BEDROCK_REVERSE_PROXY: 'proxy.example.com' }, 'https://proxy.example.com'],
    [
      'the variable its SDK reads',
      { AWS_ENDPOINT_URL_BEDROCK_RUNTIME: 'https://sdk.example.com' },
      'https://sdk.example.com',
    ],
    [
      'the proxy before that variable',
      { BEDROCK_REVERSE_PROXY: 'proxy.example.com', AWS_ENDPOINT_URL: 'https://sdk.example.com' },
      'https://proxy.example.com',
    ],
  ])('pairs the Bedrock names with the address in use: %s', async (_kind, env, address) => {
    Object.assign(process.env, env);
    const entry = (baseURL: string) => ({
      endpoints: {
        custom: [
          {
            name: 'Bedrock compatible',
            apiKey: '${BEDROCK_AWS_SECRET_ACCESS_KEY}',
            baseURL,
            models: { default: ['m'] },
          },
        ],
      },
    });
    expect((await serve(entry(`${address}/openai/v1`))).rest).toEqual([]);
    const base = await AppService({ config: {} });
    const result = await initializeBedrock(params(base, EModelEndpoint.bedrock, 'm'));
    const hosts: string[] = [];
    const model = initializeModel({
      provider: Providers.BEDROCK,
      clientOptions: { ...result.llmConfig, maxRetries: 0 } as never,
    }) as unknown as {
      client: { config: { requestHandler: unknown } };
      invoke: (text: string) => Promise<unknown>;
    };
    model.client.config.requestHandler = {
      handle: async ({ hostname }: { hostname: string }) => {
        hosts.push(`https://${hostname}`);
        throw new Error('not sent');
      },
    };
    await model.invoke('test').catch(() => undefined);
    expect(hosts[0]).toBe(address);
  });
});

describe('an MCP server', () => {
  it('is compared at the URL and proxy its connection is given', async () => {
    const server = {
      type: 'streamable-http',
      url: '${GATEWAY_URL}',
      proxy: 'http://proxy.example.com:8080',
      headers: { 'X-Key': REFERENCE },
    };
    const { compared } = await serve({ mcpServers: { tools: server } });
    const parsed = MCPOptionsSchema.parse(server) as { url: string; proxy: string };
    expect(getDifference(compared, [parsed.url, parsed.proxy])).toEqual(NONE);
  });
});

describe('OCR', () => {
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'ocr-'));
    writeFileSync(join(directory, 'scan.png'), 'scan');
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it.each<[string, string, Env]>([
    ['its URL', 'https://ocr.example.com/v1', {}],
    ['a variable', '${GATEWAY_URL}', {}],
    ['a blank URL', '', {}],
    ['a blank URL with OCR_BASEURL set', '', { OCR_BASEURL: 'https://ocr-env.example.com/v1' }],
    [
      'a variable that is not set, whatever OCR_BASEURL is',
      '${UNSET_URL}',
      { OCR_BASEURL: 'https://ocr-env.example.com/v1' },
    ],
  ])('is compared at the address the file is sent to: %s', async (_kind, baseURL, env) => {
    Object.assign(process.env, env);
    const { compared, config } = await serve({ ocr: { apiKey: REFERENCE, baseURL } });
    const post = jest.mocked(createAxiosInstance).mock.results[0].value.post as jest.Mock;
    post.mockClear();
    await uploadMistralOCR({
      req: { user: { id: 'user-1' }, config },
      file: { path: join(directory, 'scan.png'), originalname: 'scan.png', mimetype: 'image/png' },
      loadOCRAuthValues: async ({ authFields }: { authFields: string[] }) => ({
        values: Object.fromEntries(
          authFields.map((name) => [name, { value: process.env[name] ?? '', source: 'env' }]),
        ),
      }),
    } as never).catch(() => undefined);
    expect(
      getDifference(
        compared,
        post.mock.calls.map(([url]) => url),
      ),
    ).toEqual(NONE);
  });
});

describe('speech', () => {
  const stored = (url?: string) => ({
    speech: {
      tts: { openai: { url, apiKey: REFERENCE, model: 'tts-1', voices: ['alloy'] } },
      stt: { openai: { url, apiKey: REFERENCE, model: 'whisper-1' } },
    },
  });

  it.each([[undefined], ['https://speech.example.com/v1/audio'], ['${GATEWAY_URL}']])(
    'is compared at the address each request is sent to: %s',
    async (url) => {
      const { compared, config } = await serve(stored(url));
      const { tts, stt } = config.speech ?? {};
      expect(
        getDifference(compared, [
          prepareOpenAITTSRequest({ ...tts?.openai, headers: undefined }, 'hi', 'alloy')[0],
          prepareOpenAISTTRequest(stt?.openai as never, Buffer.from('audio') as never, '')[0],
        ]),
      ).toEqual(NONE);
    },
  );

  it('does not take a variable that is not set for the provider address', async () => {
    const { compared, config } = await serve(stored('${UNSET_URL}'));
    expect(compared).toEqual(['${UNSET_URL}', '${UNSET_URL}']);
    expect(
      prepareOpenAITTSRequest(
        { ...config.speech?.tts?.openai, headers: undefined },
        'hi',
        'alloy',
      )[0],
    ).toBe('${UNSET_URL}');
  });
});

describe('web search', () => {
  it.each<[string, Overrides, string[], Env]>([
    ['Tavily', { searchProvider: 'tavily', scraperProvider: 'tavily' }, ['tavilyApiKey'], {}],
    [
      'Tavily with the variables its client reads',
      { searchProvider: 'tavily', scraperProvider: 'tavily', tavilySearchUrl: '' },
      ['tavilyApiKey'],
      {
        TAVILY_SEARCH_URL: 'https://tavily.example.com/search',
        TAVILY_EXTRACT_URL: 'https://extract.example.com/extract',
      },
    ],
    [
      'Keenable',
      { searchProvider: 'keenable', scraperProvider: 'keenable' },
      ['keenableApiKey'],
      {},
    ],
    [
      'Keenable with an address of its own',
      {
        searchProvider: 'keenable',
        scraperProvider: 'keenable',
        keenableApiUrl: 'https://keenable.example.com/search',
      },
      ['keenableApiKey'],
      { KEENABLE_FETCH_URL: 'https://fetch.example.com/fetch' },
    ],
    [
      'Tavily, Firecrawl and Jina with addresses of their own',
      {
        searchProvider: 'tavily',
        scraperProvider: 'firecrawl',
        rerankerType: 'jina',
        tavilySearchUrl: 'https://tavily.example.com/search',
        firecrawlApiUrl: 'https://firecrawl.example.com',
        jinaApiUrl: 'https://jina.example.com/v1/rerank',
      },
      ['tavilyApiKey', 'firecrawlApiKey', 'jinaApiKey'],
      {},
    ],
    [
      'Tavily, Firecrawl and Jina at variables',
      {
        searchProvider: 'tavily',
        scraperProvider: 'firecrawl',
        rerankerType: 'jina',
        tavilySearchUrl: '${GATEWAY_URL}',
        firecrawlApiUrl: '${GATEWAY_URL}',
        jinaApiUrl: '${GATEWAY_URL}',
      },
      ['tavilyApiKey', 'firecrawlApiKey', 'jinaApiKey'],
      {},
    ],
    [
      'SearXNG and Firecrawl',
      {
        searchProvider: 'searxng',
        scraperProvider: 'firecrawl',
        searxngInstanceUrl: 'https://searxng.example.com',
      },
      ['searxngApiKey', 'firecrawlApiKey'],
      {},
    ],
    [
      'Firecrawl with the variable its client reads',
      {
        searchProvider: 'searxng',
        scraperProvider: 'firecrawl',
        searxngInstanceUrl: 'https://searxng.example.com',
      },
      ['searxngApiKey', 'firecrawlApiKey'],
      { FIRECRAWL_BASE_URL: 'https://firecrawl.example.com' },
    ],
    [
      'Jina',
      {
        searchProvider: 'searxng',
        scraperProvider: 'firecrawl',
        rerankerType: 'jina',
        searxngInstanceUrl: 'https://searxng.example.com',
      },
      ['searxngApiKey', 'firecrawlApiKey', 'jinaApiKey'],
      {},
    ],
  ])('is compared at the addresses its clients send to: %s', async (_kind, settings, keys, env) => {
    Object.assign(process.env, env);
    const webSearch = {
      rerankerType: 'none',
      ...settings,
      ...Object.fromEntries(keys.map((key) => [key, REFERENCE])),
    };
    const { compared, config } = await serve({ webSearch });
    const { gaps, authResult, authenticated } = await loadWebSearchAuth({
      userId: 'user-1',
      throwError: false,
      webSearchConfig: config.webSearch,
      loadAuthValues: async ({ authFields }) =>
        Object.fromEntries(authFields.map((name) => [name, process.env[name] ?? ''])),
    });
    expect({ authenticated, gaps }).toEqual({ authenticated: true, gaps: [] });
    const sent: string[] = [];
    const page = { url: 'https://page.example.org/a', title: 'a', content: 'text '.repeat(200) };
    const answer = async (url: string) => {
      sent.push(url);
      const markdown = page.content;
      return {
        status: 200,
        headers: {},
        data: { success: true, results: [page], data: { markdown }, ...page },
      };
    };
    jest.spyOn(axios, 'post').mockImplementation(answer as never);
    jest.spyOn(axios, 'get').mockImplementation(answer as never);
    await createSearchTool({ ...authResult, logger } as never)
      .invoke({ query: 'test' })
      .catch(() => undefined);
    const { isEmpty, notCompared, notUsed } = getDifference(compared, sent);
    expect({ isEmpty, notCompared }).toEqual({ isEmpty: false, notCompared: [] });
    /** Tavily's page fetch is compared even while another service fetches pages, and a typed URL
     *  even though a key that is a variable is not sent to it. */
    const typed = Object.values(settings).map(String);
    const unused = notUsed.filter((address) => !typed.includes(address));
    expect(unused.filter((address) => address !== 'https://api.tavily.com/extract')).toEqual([]);
  });
});

describe('agent settings', () => {
  const runtimes = (card: string, secret: string) => ({
    endpoints: {
      agents: {
        sdkRuntimes: {
          remote: { a2a: { card, auth: { type: 'bearer', secret }, allowedOrigins: [card] } },
        },
      },
    },
  });

  it('take the remote agents, their addresses and secrets from librechat.yaml alone', async () => {
    const own = runtimes('https://agent.example.com/card.json', '${OPENAI_API_KEY}');
    const stored = runtimes('https://other.example.com/card.json', REFERENCE);
    const { compared, config } = await serve(stored, own);
    expect(compared).toEqual([]);
    const { endpoints } = await AppService({ config: own as Partial<TCustomConfig> });
    expect(endpoints?.agents?.sdkRuntimes).toMatchObject(own.endpoints.agents.sdkRuntimes);
    expect(config.endpoints?.agents?.sdkRuntimes).toEqual(endpoints?.agents?.sdkRuntimes);

    const without = await serve(stored);
    expect(without.compared).toEqual([]);
    expect(without.config.endpoints?.agents?.sdkRuntimes).toBeUndefined();
  });

  it('do not pair a remote agent secret with an address outside librechat.yaml', async () => {
    const card = 'https://agent.example.com/card.json';
    const entry = {
      name: 'Gateway',
      apiKey: REFERENCE,
      baseURL: 'https://other.example.com/v1',
      models: { default: ['m'] },
    };
    const { compared } = await serve({ endpoints: { custom: [entry] } }, runtimes(card, REFERENCE));
    expect(compared).toEqual([entry.baseURL]);
  });

  it('have no address to compare for a variable in a token issuer', async () => {
    const issuer = `https://login.example.com/${REFERENCE}`;
    const oidc = { enabled: true, issuer, audience: 'api' };
    const { compared } = await serve({ endpoints: { agents: { remoteApi: { auth: { oidc } } } } });
    expect(compared).toEqual([expect.stringMatching(/^setting:/)]);
  });
});

describe('a summarizer', () => {
  const custom = (name: string) => ({
    name,
    apiKey: 'typed-key',
    baseURL: `https://${name.toLowerCase()}.example.com/v1`,
    models: { default: ['m'] },
  });

  it.each([
    ['Gateway', 'Gateway'],
    ['OpenRouter', 'openrouter'],
    ['Ollama', 'ollama'],
  ])(
    'is compared at the custom endpoint its name resolves to: %s as %s',
    async (name, provider) => {
      const { compared, config } = await serve({
        endpoints: { custom: [custom('Other'), custom(name)] },
        summarization: { provider, model: 'm', parameters: { apiKey: REFERENCE } },
      });
      const { customEndpointConfig } = getProviderConfig({ provider, appConfig: config });
      expect(getDifference(compared, [customEndpointConfig?.baseURL ?? ''])).toEqual(NONE);
    },
  );

  /** A summary on the agent's own provider is sent with the agent's client options below its own. */
  const agents: [Providers, string, Overrides][] = [
    [Providers.OPENAI, 'm', { configuration: { baseURL: 'https://agent.example.com/v1' } }],
    [Providers.ANTHROPIC, 'claude-sonnet-4-5', { anthropicApiUrl: 'https://agent.example.com' }],
  ];
  it.each(
    agents.flatMap(([provider, model, agent]) =>
      [
        {},
        { baseURL: 'https://own.example.com' },
        { anthropicApiUrl: 'https://own.example.com' },
      ].map((own) => [provider, own, model, agent] as const),
    ),
  )(
    'has an address to compare only if its client uses it: %s %j',
    async (provider, own, model, agent) => {
      const { compared } = await serve({
        summarization: { provider, model, parameters: { apiKey: REFERENCE, ...own } },
      });
      const llmConfig = { apiKey: 'k', model, ...agent, ...own };
      const result = { llmConfig, configOptions: agent.configuration } as InitializeResultBase;
      const [sent] = await getSentURLs(result, provider);
      const isInherited = sent.startsWith('https://agent.example.com');
      expect(compared.includes(`summarizer:${provider}`)).toBe(isInherited);
      if (!isInherited) {
        expect(getDifference(compared, [sent])).toEqual(NONE);
      }
    },
  );

  it.each<[string, Overrides[]]>([
    ['its key is one each user enters', [{ ...custom('openrouter'), apiKey: 'user_provided' }]],
    ['its key is not set', [{ ...custom('openrouter'), apiKey: '${UNSET_URL}' }]],
    ['two endpoints share the name', [custom('OpenRouter'), custom('OPENROUTER')]],
  ])('has no address to compare when no endpoint resolves: %s', async (_kind, entries) => {
    const { compared } = await serve({
      endpoints: { custom: entries },
      summarization: { provider: 'openrouter', model: 'm', parameters: { apiKey: REFERENCE } },
    });
    expect(compared).toContain('summarizer:openrouter');
  });

  it.each(['openAI', 'anthropic', 'Anthropic', 'vertexai', ''])(
    'has no address to compare when the agent decides it: %j',
    async (provider) => {
      const { compared } = await serve({
        summarization: { provider, model: 'm', parameters: { apiKey: REFERENCE } },
      });
      expect(compared.length).toBeGreaterThan(0);
      expect(compared.filter((address) => address.includes('://'))).toEqual([]);
    },
  );
});
