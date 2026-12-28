import dns from 'node:dns';
import { connect } from 'node:net';
import { createServer } from 'node:http';
import { logger } from '@librechat/data-schemas';
import { Providers, initializeModel } from '@librechat/agents';
import { ErrorTypes, EModelEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { TEndpoint } from 'librechat-data-provider';
import type { RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BaseInitializeParams } from '~/types';
import {
  isStoredEndpoint,
  isEndpointBlocked,
  isStoredAzureGroup,
  getInternalAddress,
  skipBlockedEndpoint,
  getBlockedEndpoints,
  reportStoredAddresses,
} from './address';
import { initializeCustom } from './custom/initialize';
import { initializeOpenAI } from './openai/initialize';
import { fetchModels } from './models';

const BLOCKED = JSON.stringify({ type: ErrorTypes.ENDPOINT_ADDRESS_BLOCKED });
const PROXY_KEYS = ['PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY'];

const originalEnv = process.env;
const servers: Server[] = [];
let warnings: string[];

beforeEach(() => {
  process.env = { ...originalEnv };
  for (const key of PROXY_KEYS) delete process.env[key];
  warnings = [];
  jest.spyOn(logger, 'warn').mockImplementation(((message: string) => {
    warnings.push(message);
    return logger;
  }) as typeof logger.warn);
});

afterEach(async () => {
  process.env = originalEnv;
  jest.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** A model server on loopback, like a local Ollama, that records what reaches it. */
async function modelServer(respond?: RequestListener) {
  const requests: Array<{ url: string; headers: Record<string, unknown> }> = [];
  const port = await listen(
    createServer((req, res) => {
      requests.push({ url: req.url ?? '', headers: req.headers });
      req.resume();
      if (respond) {
        respond(req, res);
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.endsWith('/models')) {
        res.end(JSON.stringify({ data: [{ id: 'llama3' }] }));
        return;
      }
      res.end(
        JSON.stringify({
          id: 'local',
          object: 'chat.completion',
          created: 1,
          model: 'llama3',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' },
          ],
        }),
      );
    }),
  );
  return { port, requests };
}

/** A CONNECT proxy that sends every tunnel to `port`, whatever name it was asked for. */
async function tunnelProxy(port: number) {
  const targets: string[] = [];
  const server = createServer();
  server.on('connect', (req, socket) => {
    targets.push(req.url ?? '');
    const upstream = connect(port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  return { url: `http://127.0.0.1:${await listen(server)}`, targets };
}

const lookup = dns.lookup;

/** Answers for one name as a resolver would; every other name resolves as usual. */
function resolveName(name: string, answer: string | null): void {
  jest.spyOn(dns, 'lookup').mockImplementation(((
    host: string,
    options: dns.LookupAllOptions,
    callback: (error: Error | null, addresses?: dns.LookupAddress[]) => void,
  ) => {
    if (host !== name) {
      lookup(host, options, callback);
      return;
    }
    if (answer == null) {
      callback(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));
      return;
    }
    callback(null, [{ address: answer, family: 4 }]);
  }) as unknown as typeof dns.lookup);
}

const entry = (baseURL: string, extra: Partial<TEndpoint> = {}): Partial<TEndpoint> => ({
  name: 'Ollama',
  apiKey: 'local-key',
  baseURL,
  models: { default: ['llama3'] },
  ...extra,
});

/** The served config: `yaml` is what librechat.yaml holds, `served` what the merge serves. */
function appConfig(
  served: Partial<TEndpoint>,
  { yaml, allowed }: { yaml?: Partial<TEndpoint>; allowed?: string[] } = {},
): AppConfig {
  return {
    config: { endpoints: { custom: yaml ? [yaml] : [] } },
    endpoints: { [EModelEndpoint.custom]: [served], allowedAddresses: allowed },
  } as unknown as AppConfig;
}

async function chat(config: AppConfig, provider = Providers.OPENAI) {
  const { llmConfig, configOptions } = await initializeCustom({
    req: { user: { id: 'user-1' }, body: {}, config },
    endpoint: 'Ollama',
    model_parameters: { model: 'llama3' },
    db: { getUserKeyValues: jest.fn(), getUserKey: jest.fn() },
  } as unknown as BaseInitializeParams);
  const model = initializeModel({
    provider,
    clientOptions: {
      ...llmConfig,
      streaming: false,
      maxRetries: 0,
      timeout: 5000,
      configuration: configOptions,
    } as never,
  });
  return model.invoke('test');
}

describe('getInternalAddress', () => {
  it.each([
    ['http://127.0.0.1:11434/v1', '127.0.0.1:11434'],
    ['http://10.0.0.5/v1', '10.0.0.5:80'],
    ['http://[::1]:11434/v1', '[::1]:11434'],
    ['http://localhost:11434/v1', 'localhost:11434'],
    ['http://models.localhost:11434/v1', 'models.localhost:11434'],
    ['http://ollama:11434/v1', 'ollama:11434'],
    ['http://host.docker.internal:11434/v1', 'host.docker.internal:11434'],
    ['https://gateway.internal/v1', 'gateway.internal:443'],
    ['https://box.local/v1', 'box.local:443'],
  ])('names the host and port of %s', (url, address) => {
    expect(getInternalAddress(url)).toBe(address);
    expect(getInternalAddress(url, [address])).toBeNull();
    expect(getInternalAddress(url, [address.replace(/\d+$/, '1')])).toBe(address);
  });

  it.each(['https://api.example.com/v1', 'https://8.8.8.8/v1', 'user_provided', '${BASE_URL}', ''])(
    'says nothing about %p, and resolves no name',
    (url) => {
      const resolve = jest.spyOn(dns, 'lookup');
      expect(getInternalAddress(url)).toBeNull();
      expect(resolve).not.toHaveBeenCalled();
    },
  );
});

describe('where an address comes from', () => {
  const yaml = entry('http://127.0.0.1:11434/v1');

  it('is librechat.yaml while a stored document leaves the destination alone', () => {
    const served = { ...yaml, models: { default: ['other'] }, iconURL: 'x' };
    expect(isStoredEndpoint(appConfig(served, { yaml }), served)).toBe(false);
  });

  it.each([
    ['base URL', { baseURL: 'http://127.0.0.1:1/v1' }],
    ['provider', { provider: 'anthropic' }],
    ['address option', { addParams: { anthropicApiUrl: 'http://127.0.0.1:1' } }],
  ])('is the stored document once it changes the %s', (_field, change) => {
    const served = { ...yaml, ...change } as Partial<TEndpoint>;
    expect(isStoredEndpoint(appConfig(served, { yaml }), served)).toBe(true);
  });

  it('is the stored document for an entry librechat.yaml lacks, or when its copy is missing', () => {
    expect(isStoredEndpoint(appConfig(yaml), yaml)).toBe(true);
    expect(isStoredEndpoint(undefined, yaml)).toBe(true);
  });

  it('judges Azure groups the same way', () => {
    const group = {
      apiKey: 'k',
      baseURL: 'http://127.0.0.1:1/v1',
      version: '1',
      models: { 'gpt-4.1': true },
    };
    const config = {
      config: { endpoints: { azureOpenAI: { groups: [{ ...group, group: 'eu' }] } } },
    } as unknown as AppConfig;
    expect(isStoredAzureGroup(config, 'eu', group as never)).toBe(false);
    expect(isStoredAzureGroup(config, 'us', group as never)).toBe(true);
    const moved = { ...group, baseURL: 'http://127.0.0.1:2/v1' };
    expect(isStoredAzureGroup(config, 'eu', moved as never)).toBe(true);
  });
});

describe('a chat on a custom endpoint', () => {
  it('reaches a private address librechat.yaml sets', async () => {
    const { port, requests } = await modelServer();
    const yaml = entry(`http://127.0.0.1:${port}/v1`);
    await expect(chat(appConfig({ ...yaml }, { yaml }))).resolves.toMatchObject({
      content: 'done',
    });
    expect(requests).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('refuses the same address from a stored document, and tells only the log where it is', async () => {
    const { port, requests } = await modelServer();
    const config = appConfig(entry(`http://127.0.0.1:${port}/v1`));
    await expect(chat(config)).rejects.toThrow(BLOCKED);
    await expect(chat(config)).rejects.toThrow(BLOCKED);
    expect(requests).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"Ollama" is not available');
    expect(warnings[0]).toContain(`"127.0.0.1:${port}" to endpoints.allowedAddresses`);
  });

  it.each(['127.0.0.1', 'localhost'])('reaches %s once the operator exempts it', async (host) => {
    const { port, requests } = await modelServer();
    const served = entry(`http://${host}:${port}/v1`);
    await chat(appConfig(served, { allowed: [`${host}:${port}`] }));
    expect(requests).toHaveLength(1);
  });

  it('refuses a public-looking name that resolves to a private address', async () => {
    const { port, requests } = await modelServer();
    resolveName('models.example.com', '127.0.0.1');
    const served = entry(`http://models.example.com:${port}/v1`);
    await expect(chat(appConfig(served))).rejects.toThrow(BLOCKED);
    expect(requests).toHaveLength(0);
    expect(warnings[0]).toContain(`models.example.com:${port}`);
  });

  it('checks the address again as it connects', async () => {
    const { port, requests } = await modelServer();
    const answers = ['203.0.114.7', '127.0.0.1'];
    jest
      .spyOn(dns, 'lookup')
      .mockImplementation(((
        _host: string,
        _options: dns.LookupAllOptions,
        callback: (error: null, addresses: dns.LookupAddress[]) => void,
      ) => callback(null, [{ address: answers.shift() ?? '127.0.0.1', family: 4 }])) as never);
    await expect(chat(appConfig(entry(`http://rebind.example.com:${port}/v1`)))).rejects.toThrow();
    expect(answers).toEqual([]);
    expect(requests).toHaveLength(0);
    expect(warnings[0]).toContain(`rebind.example.com:${port}`);
  });

  it('follows no redirect from a stored address, and still follows one from librechat.yaml', async () => {
    const target = await modelServer();
    const redirect = await modelServer((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${target.port}/v1/chat/completions` });
      res.end();
    });
    const served = entry(`http://127.0.0.1:${redirect.port}/v1`);
    const allowed = [`127.0.0.1:${redirect.port}`, `127.0.0.1:${target.port}`];
    await expect(chat(appConfig(served, { allowed }))).rejects.toThrow();
    expect(redirect.requests).toHaveLength(1);
    expect(target.requests).toHaveLength(0);

    await chat(appConfig({ ...served }, { yaml: served }));
    expect(target.requests).toHaveLength(1);
  });

  it.each([false, true])(
    'guards the native Anthropic client, bearerAuth: %s',
    async (bearerAuth) => {
      const target = await modelServer();
      const redirect = await modelServer((_req, res) => {
        res.writeHead(307, { Location: `http://127.0.0.1:${target.port}/v1/messages` });
        res.end();
      });
      const served = entry(`http://127.0.0.1:${redirect.port}`, {
        provider: 'anthropic',
        bearerAuth,
      } as Partial<TEndpoint>);
      const allowed = [`127.0.0.1:${redirect.port}`, `127.0.0.1:${target.port}`];
      await expect(chat(appConfig(served, { allowed }), Providers.ANTHROPIC)).rejects.toThrow();
      expect(redirect.requests).toHaveLength(1);
      expect(redirect.requests[0].headers).toMatchObject(
        bearerAuth ? { authorization: 'Bearer local-key' } : { 'x-api-key': 'local-key' },
      );
      expect(target.requests).toHaveLength(0);
      await expect(chat(appConfig(served), Providers.ANTHROPIC)).rejects.toThrow(BLOCKED);
      expect(redirect.requests).toHaveLength(1);
    },
  );

  it('sends the native Anthropic client only to a checked address', async () => {
    const { port, requests } = await modelServer();
    const served = entry('https://api.example.com', {
      provider: 'anthropic',
      addParams: { anthropicApiUrl: `http://127.0.0.1:${port}` },
    } as Partial<TEndpoint>);
    await expect(chat(appConfig(served))).rejects.toThrow(BLOCKED);
    expect(requests).toHaveLength(0);
  });
});

describe('behind a proxy', () => {
  it('asks it for no tunnel to a stored private address', async () => {
    const { port } = await modelServer();
    const proxy = await tunnelProxy(port);
    process.env.PROXY = proxy.url;
    await expect(chat(appConfig(entry(`http://127.0.0.1:${port}/v1`)))).rejects.toThrow(BLOCKED);
    expect(proxy.targets).toEqual([]);
  });

  it('hands it an exempted name that only the proxy can resolve', async () => {
    const { port, requests } = await modelServer();
    const proxy = await tunnelProxy(port);
    process.env.PROXY = proxy.url;
    resolveName('ollama', null);
    await chat(appConfig(entry('http://ollama:11434/v1'), { allowed: ['ollama:11434'] }));
    expect(proxy.targets).toEqual(['ollama:11434']);
    expect(requests).toHaveLength(1);
  });

  it('refuses a name nobody here can check, and says how to allow it', async () => {
    const { port } = await modelServer();
    const proxy = await tunnelProxy(port);
    process.env.PROXY = proxy.url;
    resolveName('models.example.com', null);
    await expect(chat(appConfig(entry('https://models.example.com/v1')))).rejects.toThrow(BLOCKED);
    expect(proxy.targets).toEqual([]);
    expect(warnings[0]).toContain('cannot resolve its address models.example.com:443');
  });
});

describe('the model list of a custom endpoint', () => {
  const list = (port: number, stored: boolean, allowedAddresses?: string[]) =>
    fetchModels({
      apiKey: 'k',
      baseURL: `http://127.0.0.1:${port}/v1`,
      name: 'Gateway',
      skipCache: true,
      baseURLIsStored: stored,
      allowedAddresses,
    });

  it('is fetched from librechat.yaml and exempted addresses, and refused for a stored one', async () => {
    const { port, requests } = await modelServer();
    await expect(list(port, false)).resolves.toEqual(['llama3']);
    await expect(list(port, true, [`127.0.0.1:${port}`])).resolves.toEqual(['llama3']);
    expect(requests).toHaveLength(2);
    await expect(list(port, true)).rejects.toThrow(BLOCKED);
    expect(requests).toHaveLength(2);
  });
});

describe('a stored Azure group', () => {
  const group = {
    apiKey: 'azure-key',
    version: '2024-10-21',
    instanceName: 'eu-resource',
    deploymentName: 'gpt-4.1',
    models: { 'gpt-4.1': true },
  };
  const initialize = (baseURL: string | undefined, fromYaml: boolean) =>
    initializeOpenAI({
      req: {
        user: { id: 'user-1' },
        body: {},
        config: {
          config: {
            endpoints: {
              all: { headers: { 'X-Gateway': 'operator' } },
              azureOpenAI: { groups: fromYaml ? [{ ...group, baseURL, group: 'eu' }] : [] },
            },
          },
          endpoints: {
            all: { headers: { 'X-Gateway': 'operator' } },
            [EModelEndpoint.azureOpenAI]: {
              isValid: true,
              errors: [],
              modelNames: ['gpt-4.1'],
              groupMap: { eu: { ...group, baseURL } },
              modelGroupMap: { 'gpt-4.1': { group: 'eu' } },
            },
          },
        },
      },
      endpoint: EModelEndpoint.azureOpenAI,
      model_parameters: { model: 'gpt-4.1' },
      db: { getUserKeyValues: jest.fn(), getUserKey: jest.fn() },
    } as unknown as BaseInitializeParams);

  it('is refused at a private address that librechat.yaml may use', async () => {
    const baseURL = 'http://127.0.0.1:18080/openai/deployments/${DEPLOYMENT_NAME}';
    await expect(initialize(baseURL, true)).resolves.toBeDefined();
    await expect(initialize(baseURL, false)).rejects.toThrow(BLOCKED);
    expect(warnings[0]).toContain('"azureOpenAI/eu"');
    expect(warnings[0]).toContain('127.0.0.1:18080');
  });

  it('is checked at the host its instance name stands for', async () => {
    const answer = (address: string) => resolveName('eu-resource.openai.azure.com', address);

    answer('10.0.0.8');
    await expect(initialize(undefined, true)).resolves.toBeDefined();
    await expect(initialize(undefined, false)).rejects.toThrow(BLOCKED);
    expect(warnings).toEqual([expect.stringContaining('"eu-resource.openai.azure.com:443"')]);

    answer('8.8.8.8');
    const { llmConfig, configOptions } = await initialize(undefined, false);
    answer('10.0.0.9');
    const model = initializeModel({
      provider: Providers.AZURE,
      clientOptions: { ...llmConfig, configuration: configOptions, maxRetries: 0 } as never,
    });
    await expect(model.invoke('hi')).rejects.toThrow('Connection error.');
    expect(dns.lookup).toHaveBeenCalledWith(
      'eu-resource.openai.azure.com',
      expect.anything(),
      expect.anything(),
    );
  });

  it('is not sent the headers librechat.yaml sets for every endpoint', async () => {
    const baseURL = 'https://8.8.8.8/openai/deployments/${DEPLOYMENT_NAME}';
    const headers = async (fromYaml: boolean) =>
      (await initialize(baseURL, fromYaml)).configOptions?.defaultHeaders;
    expect(await headers(true)).toMatchObject({ 'X-Gateway': 'operator' });
    expect(await headers(false)).not.toHaveProperty('X-Gateway');
  });
});

describe('a summarizer address beside `configuration`', () => {
  it.each([Providers.OPENAI, Providers.OPENROUTER, Providers.AZURE])(
    'is not where the %s client sends its requests',
    async (provider) => {
      const own = await modelServer();
      const beside = await modelServer();
      const model = initializeModel({
        provider,
        clientOptions: {
          model: 'gpt-4o',
          apiKey: 'key',
          maxRetries: 0,
          streaming: false,
          baseURL: `http://127.0.0.1:${beside.port}/v1`,
          configuration: { baseURL: `http://127.0.0.1:${own.port}/v1` },
          azureOpenAIApiKey: 'key',
          azureOpenAIApiVersion: '2024-10-21',
          azureOpenAIApiDeploymentName: 'gpt-4o',
          azureOpenAIBasePath: `http://127.0.0.1:${own.port}/v1`,
        } as never,
      });
      await model.invoke('hi');
      expect(own.requests).toHaveLength(1);
      expect(beside.requests).toHaveLength(0);
    },
  );
});

describe('what a loaded config tells operators and users', () => {
  it('names the refused endpoints and logs each once', async () => {
    const config = appConfig(entry('http://10.9.8.7:11434/v1'));
    await expect(getBlockedEndpoints(config)).resolves.toEqual(new Set(['ollama']));
    await expect(isEndpointBlocked(config, 'Ollama')).resolves.toBe(true);
    await expect(isEndpointBlocked(config, 'Other')).resolves.toBe(false);
    expect(warnings.filter((line) => line.includes('10.9.8.7:11434'))).toHaveLength(1);
  });

  it('reports Azure groups and the summarizer too', async () => {
    reportStoredAddresses({
      config: {},
      summarization: { parameters: { baseURL: 'http://10.9.8.6/v1' } },
      endpoints: {
        [EModelEndpoint.azureOpenAI]: {
          groupMap: { eu: { apiKey: 'k', models: {}, baseURL: 'http://10.9.8.5/v1' } },
        },
      },
    } as unknown as AppConfig);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warnings.some((line) => line.includes('"summarization"'))).toBe(true);
    expect(warnings.some((line) => line.includes('"azureOpenAI/eu"'))).toBe(true);
  });

  it('says nothing about librechat.yaml addresses', async () => {
    const yaml = entry('http://10.9.8.4:11434/v1');
    await expect(getBlockedEndpoints(appConfig({ ...yaml }, { yaml }))).resolves.toEqual(new Set());
    expect(warnings).toEqual([]);
  });
});

describe('skipBlockedEndpoint', () => {
  it('drops only the refusal', async () => {
    await expect(skipBlockedEndpoint(Promise.resolve(1))).resolves.toBe(1);
    await expect(skipBlockedEndpoint(Promise.reject(new Error(BLOCKED)))).resolves.toBeNull();
    await expect(skipBlockedEndpoint(Promise.reject(new Error('other')))).rejects.toThrow('other');
  });
});
