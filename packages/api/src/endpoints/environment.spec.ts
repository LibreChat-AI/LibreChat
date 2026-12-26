import { Providers, getChatModelClass } from '@librechat/agents';
import { AuthType, EModelEndpoint } from 'librechat-data-provider';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { TEndpoint } from 'librechat-data-provider';
import type { BaseInitializeParams } from '~/types';
import { withoutAnthropicVariables, withoutOpenAIVariables } from './environment';
import { initializeAnthropic } from '~/endpoints/anthropic/initialize';
import { initializeCustom } from '~/endpoints/custom/initialize';
import { initializeOpenAI } from '~/endpoints/openai/initialize';
import { createSafeUser, resolveConfigHeaders } from '~/utils';
import { prepareTitleClientOptions } from '~/agents/client';

const PERSON = 'https://203.0.113.7/v1';
const FIXED = 'https://gateway.example.com/v1';
const AZURE = {
  azureOpenAIApiKey: 'user-key',
  azureOpenAIApiInstanceName: 'person',
  azureOpenAIApiDeploymentName: 'gpt-4o',
  azureOpenAIApiVersion: '2024-10-21',
};

/** Everything the client libraries read from the environment. */
const SERVER = {
  OPENAI_ORG_ID: 'server-org-id',
  OPENAI_PROJECT_ID: 'server-project',
  OPENAI_ORGANIZATION: 'server-organization',
  OPENAI_CUSTOM_HEADERS: 'X-Server: server-header\nAuthorization: Bearer server-openai',
  ANTHROPIC_AUTH_TOKEN: 'server-token',
  ANTHROPIC_CUSTOM_HEADERS:
    'X-Server: server-header\nx-api-key: server-anthropic\nanthropic-version: server-version',
};

const original = process.env;
let env: Record<string, string>;
let requests: Request[];

beforeEach(() => {
  env = {};
  requests = [];
  process.env = { ...original, ...SERVER };
  for (const name of ['PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
    delete process.env[name];
  }
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    requests.push(new Request(String(url), { headers: init?.headers }));
    return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
  });
});

afterEach(() => {
  process.env = original;
  jest.restoreAllMocks();
});

type Initialize = typeof initializeCustom;

/** Sends one message, or its title, with the client an endpoint gives an agent. */
async function send(
  initialize: Initialize,
  endpoint: string,
  { endpoints = {}, title = false }: { endpoints?: AppConfig['endpoints']; title?: boolean } = {},
  record: Record<string, string> = { apiKey: 'user-key', baseURL: PERSON },
): Promise<Headers> {
  Object.assign(process.env, env);
  const { provider, llmConfig, configOptions } = await initialize({
    req: { user: { id: 'user' }, body: {}, config: { endpoints } },
    endpoint,
    model_parameters: { model: 'gpt-4o' },
    db: { getUserKeyValues: async () => record },
  } as unknown as BaseInitializeParams);
  const isAnthropic = (provider ?? endpoint) === Providers.ANTHROPIC;
  const isAzure = endpoint === EModelEndpoint.azureOpenAI;
  const compatible = isAzure ? Providers.AZURE : Providers.OPENAI;
  const Model = getChatModelClass(isAnthropic ? Providers.ANTHROPIC : compatible);
  const options = title
    ? prepareTitleClientOptions({
        llmConfig: { ...llmConfig },
        configOptions: { ...configOptions },
      })
    : { ...llmConfig, ...(configOptions && { configuration: configOptions }) };
  resolveConfigHeaders({ llmConfig: options, user: createSafeUser({ id: 'user' } as IUser) });
  const model = new Model({ ...options, maxRetries: 0 } as never);
  await expect(model.invoke([new HumanMessage('Hello')])).rejects.toThrow();
  expect(requests).toHaveLength(1);
  return requests[0].headers;
}

const custom = (entry: Partial<TEndpoint>) =>
  ({
    custom: [{ name: 'Gateway', apiKey: AuthType.USER_PROVIDED, models: {}, ...entry }],
  }) as unknown as AppConfig['endpoints'];

const own = (headers: Headers) => JSON.stringify([...headers]);

describe('variables the client libraries read', () => {
  describe.each([
    ['a user', AuthType.USER_PROVIDED],
    ['the server', FIXED],
  ])('on a custom endpoint whose address is set by %s', (_label, baseURL) => {
    it.each<[string, Partial<TEndpoint>, string, string]>([
      ['OpenAI-compatible', {}, 'authorization', 'Bearer user-key'],
      [
        'with Anthropic parameters',
        { customParams: { defaultParamsEndpoint: 'anthropic' } } as Partial<TEndpoint>,
        'authorization',
        'Bearer user-key',
      ],
      ['Anthropic', { provider: EModelEndpoint.anthropic }, 'x-api-key', 'user-key'],
      [
        'Anthropic without client options',
        { provider: EModelEndpoint.anthropic, dropParams: ['clientOptions'] },
        'x-api-key',
        'user-key',
      ],
      [
        'Anthropic with bearer sign-in',
        { provider: EModelEndpoint.anthropic, bearerAuth: true },
        'authorization',
        'Bearer user-key',
      ],
    ])('do not apply, and the configured key is used: %s', async (_kind, entry, name, key) => {
      const endpoints = custom({ baseURL, ...entry });
      const headers = await send(initializeCustom, 'Gateway', { endpoints });
      expect(own(headers)).not.toContain('server-');
      expect(headers.get(name)).toBe(key);
      if (entry.provider) {
        expect(headers.get('anthropic-version')).toBe('2023-06-01');
      }
    });

    it.each<Partial<TEndpoint>>([{}, { provider: EModelEndpoint.anthropic }])(
      'do not apply to its titles: %j',
      async (entry) => {
        const endpoints = custom({ baseURL, dropParams: ['clientOptions'], ...entry });
        const headers = await send(initializeCustom, 'Gateway', { endpoints, title: true });
        expect(own(headers)).not.toContain('server-');
        expect(own(headers)).toContain('user-key');
      },
    );
  });

  it.each<Partial<TEndpoint>>([{}, { provider: EModelEndpoint.anthropic }])(
    'leave a header librechat.yaml gives the endpoint alone: %j',
    async (entry) => {
      const endpoints = custom({
        baseURL: FIXED,
        headers: { 'x-server': 'server-header' },
        ...entry,
      });
      const headers = await send(initializeCustom, 'Gateway', { endpoints });
      expect(headers.get('x-server')).toBe('server-header');
      expect(own(headers).split('server-')).toHaveLength(2);
    },
  );

  it('reach a custom endpoint that names them in its headers', async () => {
    const headers = {
      'OpenAI-Organization': '${OPENAI_ORGANIZATION}',
      'OpenAI-Project': '${OPENAI_PROJECT_ID}',
    };
    const endpoints = custom({ baseURL: FIXED, headers });
    const sent = await send(initializeCustom, 'Gateway', { endpoints });
    expect(sent.get('openai-organization')).toBe('server-organization');
    expect(sent.get('openai-project')).toBe('server-project');
    expect(own(sent).split('server-')).toHaveLength(3);
  });

  it.each([{}, { provider: EModelEndpoint.anthropic }] as Partial<TEndpoint>[])(
    'do not replace a configured header without a value for the user: %j',
    async (entry) => {
      const headers = { 'x-server': '{{LIBRECHAT_OPENID_TOKEN}}' };
      const endpoints = custom({ baseURL: FIXED, headers, ...entry });
      const sent = await send(initializeCustom, 'Gateway', { endpoints, title: true });
      expect(own(sent)).not.toContain('server-');
    },
  );

  it.each<[string, Partial<TEndpoint>]>([
    ['server-user', {}],
    ['server-user', { provider: EModelEndpoint.anthropic }],
    ['other', {}],
    ['other', { provider: EModelEndpoint.anthropic }],
  ])('leave a header with a placeholder alone, beside the value %s: %j', async (value, entry) => {
    const headers = { 'X-Server': 'server-{{LIBRECHAT_USER_ID}}' };
    const variable = `x-server: ${value}`;
    env = { OPENAI_CUSTOM_HEADERS: variable, ANTHROPIC_CUSTOM_HEADERS: variable };
    const endpoints = custom({ baseURL: FIXED, headers, ...entry });
    const sent = await send(initializeCustom, 'Gateway', { endpoints });
    expect(sent.get('x-server')).toBe('server-user');
  });

  it.each<[string, Partial<TEndpoint>]>([
    ['X-Server: first\nx-server: second', {}],
    ['X-Server: first\nx-server: second', { provider: EModelEndpoint.anthropic }],
    ['X-Server: first\nx-server: second\nX-Server: third', {}],
    ['X-Server: first\nx-server: second\nX-Server: third', { provider: EModelEndpoint.anthropic }],
  ])(
    'leave a configured header alone when they name it more than once: %j %j',
    async (variable, entry) => {
      const headers = { 'X-Server': 'configured' };
      env = { OPENAI_CUSTOM_HEADERS: variable, ANTHROPIC_CUSTOM_HEADERS: variable };
      const endpoints = custom({ baseURL: FIXED, headers, ...entry });
      const sent = await send(initializeCustom, 'Gateway', { endpoints });
      expect(sent.get('x-server')).toBe('configured');
    },
  );

  it.each([
    'X-Server: first\nx-server: second\nX-Server: third',
    'X-First: first\nX-Server: \u00a0second\u00a0',
  ])('are left out however they are written: %j', async (variable) => {
    env = { OPENAI_CUSTOM_HEADERS: variable };
    const endpoints = custom({ baseURL: FIXED });
    const sent = await send(initializeCustom, 'Gateway', { endpoints });
    expect(sent.get('x-server')).toBeNull();
  });

  it('are not read for a configured header that holds the name of one as text', async () => {
    const { fetch } = withoutAnthropicVariables(
      { defaultHeaders: { 'X-Server': '${OPENAI_ORG_ID}' } },
      {},
      'X-Server: first\nx-server: second',
    );
    await fetch?.(FIXED, { headers: { 'x-server': 'second' } });
    expect(requests[0].headers.get('x-server')).toBe('${OPENAI_ORG_ID}');
  });

  it('leave the organization LibreChat sets for the host of OpenAI', async () => {
    const endpoints = custom({ baseURL: 'https://api.openai.com/v1' });
    const headers = await send(initializeCustom, 'Gateway', { endpoints });
    expect(headers.get('openai-organization')).toBe('server-organization');
    expect(headers.get('openai-project')).toBeNull();
    expect(headers.get('authorization')).toBe('Bearer user-key');
  });

  it('give back the organization, project and key of a configuration', async () => {
    const { fetch } = withoutOpenAIVariables(
      { organization: 'own', project: 'own' },
      { authorization: 'Bearer own-\nkey' },
      'OpenAI-Organization: server-organization\nopenai-project: server-project\nauthorization: server',
    );
    await fetch?.(FIXED, {
      headers: {
        authorization: 'server',
        'openai-organization': 'server-organization',
        'openai-project': 'server-project',
      },
    });
    expect(Object.fromEntries(requests[0].headers)).toEqual({
      authorization: 'Bearer own-key',
      'openai-organization': 'own',
      'openai-project': 'own',
    });
  });

  it.each<[string, string, Record<string, string>, Record<string, string>]>([
    [
      'the OpenAI endpoint',
      'openAI',
      { OPENAI_API_KEY: 'user_provided', OPENAI_REVERSE_PROXY: 'user_provided' },
      { apiKey: 'user-key', baseURL: PERSON },
    ],
    [
      'the Azure endpoint',
      'azureOpenAI',
      {
        AZURE_API_KEY: 'user_provided',
        AZURE_OPENAI_BASEURL: 'user_provided',
        OPENAI_CUSTOM_HEADERS: 'X-Server: server-header\napi-key: user-key',
      },
      { apiKey: JSON.stringify(AZURE), baseURL: PERSON },
    ],
    [
      'the Azure endpoint, as the name of a resource',
      'azureOpenAI',
      { AZURE_API_KEY: 'user_provided', AZURE_OPENAI_BASEURL: '' },
      { apiKey: JSON.stringify(AZURE) },
    ],
  ])(
    'do not apply to an address from the settings of a user for %s',
    async (_label, endpoint, set, record) => {
      env = set;
      const headers = await send(initializeOpenAI, endpoint, {}, record);
      expect(own(headers)).not.toContain('server-');
      expect(own(headers)).toContain('user-key');
    },
  );

  it.each<[string, Initialize, string, Record<string, string>]>([
    ['OpenAI', initializeOpenAI, 'openAI', { OPENAI_API_KEY: 'key', OPENAI_REVERSE_PROXY: '' }],
    [
      'OpenAI behind a proxy',
      initializeOpenAI,
      'openAI',
      { OPENAI_API_KEY: 'key', OPENAI_REVERSE_PROXY: FIXED },
    ],
    [
      'Anthropic',
      initializeAnthropic,
      'anthropic',
      { ANTHROPIC_API_KEY: 'key', ANTHROPIC_REVERSE_PROXY: '' },
    ],
    [
      'Anthropic behind a proxy',
      initializeAnthropic,
      'anthropic',
      { ANTHROPIC_API_KEY: 'key', ANTHROPIC_REVERSE_PROXY: FIXED },
    ],
  ])('apply to the built-in endpoint: %s', async (_label, initialize, endpoint, set) => {
    env = set;
    const headers = await send(initialize, endpoint);
    expect(headers.get('x-server')).toBe('server-header');
    if (endpoint === 'openAI') {
      expect(headers.get('openai-organization')).toBe('server-organization');
      expect(headers.get('openai-project')).toBe('server-project');
      expect(headers.get('authorization')).toBe('Bearer server-openai');
    } else {
      expect(headers.get('authorization')).toBe('Bearer server-token');
      expect(headers.get('x-api-key')).toBe('server-anthropic');
    }
  });
});
