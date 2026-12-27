import { tool } from '@librechat/agents/langchain/tools';
import { AgentCapabilities, Tools } from 'librechat-data-provider';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { ToolCredentialsParams } from './resolve';
import { ToolValueNotFoundError } from '~/tools/value';
import { createToolCredentials } from './resolve';
import { REDACTED } from './redact';

const agentKey = 'made-up-agent-key';
const personKey = 'made-up-person-key';
const deploymentKey = 'made-up-deployment-key';
const webSearch = {
  serperApiKey: '${SERPER_API_KEY}',
  firecrawlApiKey: '${FIRECRAWL_API_KEY}',
  firecrawlApiUrl: '${FIRECRAWL_API_URL}',
  jinaApiKey: '${JINA_API_KEY}',
  jinaApiUrl: '${JINA_API_URL}',
};
const variables = ['FLUX_API_KEY', 'SERPER_API_KEY', 'FIRECRAWL_API_KEY', 'JINA_API_KEY'];
const before = { ...process.env };

const readAgentSecret = jest.fn<
  ReturnType<ToolCredentialsParams['readAgentSecret']>,
  Parameters<ToolCredentialsParams['readAgentSecret']>
>();
const readUserValue = jest.fn<
  ReturnType<ToolCredentialsParams['readUserValue']>,
  Parameters<ToolCredentialsParams['readUserValue']>
>();

beforeEach(() => {
  jest.resetAllMocks();
  readAgentSecret.mockResolvedValue(null);
  readUserValue.mockImplementation(async (userId, field) => {
    throw new ToolValueNotFoundError(userId, field);
  });
  for (const name of variables) process.env[name] = deploymentKey;
});
afterEach(() => {
  process.env = { ...before };
});

const create = (params: Partial<ToolCredentialsParams> = {}) =>
  createToolCredentials({
    userId: 'user-1',
    readAgentSecret,
    readUserValue,
    env: process.env,
    ...params,
  });
const withKey = (tool_keys: Record<string, 'agent' | 'user'>) => ({ id: 'agent_1', tool_keys });

describe('a tool without a choice', () => {
  it('is left as it is, and nothing is read for it', async () => {
    const credentials = create({ agent: withKey({ google: 'agent' }) });
    const factories = { flux: async () => ({ name: 'flux' }) };
    const { flux } = factories;
    await expect(credentials.values('flux', ['FLUX_API_KEY'])).resolves.toBeUndefined();
    expect(credentials.has('flux')).toBe(false);
    expect(credentials.guard(factories).flux).toBe(flux);
    expect(readAgentSecret).not.toHaveBeenCalled();
    expect(readUserValue).not.toHaveBeenCalled();
  });

  it('does not take a choice from the prototype of the stored object', () => {
    expect(create({ agent: withKey({}) }).has('constructor')).toBe(false);
  });
});

describe('a built-in tool that uses the key of the agent', () => {
  const agent = withKey({ flux: 'agent', image_gen_oai: 'agent' });

  it('gets that key alone, with one read', async () => {
    readAgentSecret.mockResolvedValue({ FLUX_API_KEY: agentKey });
    await expect(create({ agent }).values('flux', ['FLUX_API_KEY'])).resolves.toEqual({
      FLUX_API_KEY: agentKey,
    });
    expect(readAgentSecret.mock.calls).toEqual([[{ agentId: 'agent_1', slot: 'flux' }]]);
    expect(readUserValue).not.toHaveBeenCalled();
  });

  it('shares the key of its toolkit', () => {
    expect(create({ agent }).has('image_edit_oai')).toBe(true);
  });

  it.each([
    ['there is none', null],
    ['a field of it is missing', { OTHER: agentKey }],
  ])('does not fall back to another key where %s', async (_name, saved) => {
    readAgentSecret.mockResolvedValue(saved);
    readUserValue.mockResolvedValue(personKey);
    await expect(create({ agent }).values('flux', ['FLUX_API_KEY'])).rejects.toMatchObject({
      code: 'key_needed',
    });
    expect(readUserValue).not.toHaveBeenCalled();
  });

  it('does not run where agent keys are turned off', async () => {
    const config = { endpoints: { agents: { capabilities: [AgentCapabilities.tools] } } };
    readAgentSecret.mockResolvedValue({ FLUX_API_KEY: agentKey });
    const credentials = create({
      agent,
      config: config as unknown as ToolCredentialsParams['config'],
    });
    await expect(credentials.values('flux', ['FLUX_API_KEY'])).rejects.toMatchObject({
      code: 'keys_disabled',
    });
    expect(readAgentSecret).not.toHaveBeenCalled();
  });

  it('says nothing of what the store wrote', async () => {
    readAgentSecret.mockRejectedValue(new Error('mongodb://name:password@db'));
    const failure = create({ agent }).values('flux', ['FLUX_API_KEY']);
    await expect(failure).rejects.toMatchObject({ code: 'key_unreadable' });
    await expect(failure).rejects.not.toThrow(/password/);
  });
});

describe('a built-in tool that uses the key of the person', () => {
  const agent = withKey({ flux: 'user' });

  it('gets their own, also where the deployment has one', async () => {
    readUserValue.mockResolvedValue(personKey);
    await expect(create({ agent }).values('flux', ['FLUX_API_KEY'])).resolves.toEqual({
      FLUX_API_KEY: personKey,
    });
    expect(readAgentSecret).not.toHaveBeenCalled();
  });

  it('does not fall back to another key where they have none', async () => {
    readAgentSecret.mockResolvedValue({ FLUX_API_KEY: agentKey });
    await expect(create({ agent }).values('flux', ['FLUX_API_KEY'])).rejects.toMatchObject({
      code: 'key_needed',
    });
    expect(readAgentSecret).not.toHaveBeenCalled();
  });
});

describe('a tool that takes one of several fields', () => {
  const fields = ['GEMINI_API_KEY||GOOGLE_KEY||GOOGLE_SERVICE_KEY_FILE'];
  const credentials = () => create({ agent: withKey({ gemini_image_gen: 'user' }) });
  const save = (saved: Record<string, string>) =>
    readUserValue.mockImplementation(async (userId, field) => {
      if (!saved[field]) throw new ToolValueNotFoundError(userId, field);
      return saved[field];
    });

  it('uses the first one that the person saved', async () => {
    save({ GOOGLE_KEY: personKey });
    await expect(credentials().values('gemini_image_gen', fields)).resolves.toEqual({
      GOOGLE_KEY: personKey,
    });
  });

  it('does not take the name of a file on the server for a key of the person', async () => {
    save({ GOOGLE_SERVICE_KEY_FILE: '/made-up/account.json' });
    await expect(credentials().values('gemini_image_gen', fields)).rejects.toMatchObject({
      code: 'key_needed',
    });
  });
});

describe('web search', () => {
  it('uses the keys of the agent alone', async () => {
    readAgentSecret.mockResolvedValue({ serperApiKey: agentKey, firecrawlApiKey: 'made-up-fire' });
    const credentials = create({ agent: withKey({ [Tools.web_search]: 'agent' }) });
    const { authResult } = await credentials.webSearch(webSearch);
    expect(authResult).toMatchObject({
      searchProvider: 'serper',
      serperApiKey: agentKey,
      firecrawlApiKey: 'made-up-fire',
      rerankerType: 'none',
      jinaApiKey: '',
    });
    expect(JSON.stringify(authResult)).not.toContain(deploymentKey);
    expect(readUserValue).not.toHaveBeenCalled();
  });

  it.each(['agent', 'user'] as const)('does not run without a key of the %s', async (choice) => {
    const credentials = create({ agent: withKey({ [Tools.web_search]: choice }) });
    await expect(credentials.webSearch(webSearch)).rejects.toMatchObject({ code: 'key_needed' });
  });

  it('tells a key that could not be read from one that is missing', async () => {
    readUserValue.mockRejectedValue(new Error('down'));
    const credentials = create({ agent: withKey({ [Tools.web_search]: 'user' }) });
    await expect(credentials.webSearch(webSearch)).rejects.toMatchObject({
      code: 'key_unreadable',
    });
  });

  it('takes the key of the agent out of what it streams', async () => {
    readAgentSecret.mockResolvedValue({ serperApiKey: agentKey, firecrawlApiKey: 'made-up-fire' });
    const credentials = create({ agent: withKey({ [Tools.web_search]: 'agent' }) });
    await credentials.webSearch(webSearch);
    const seen = jest.fn();
    credentials.redactArguments(Tools.web_search, seen)?.({ link: `/?key=${agentKey}` }, 'config');
    expect(seen).toHaveBeenCalledWith({ link: `/?key=${REDACTED}` }, 'config');
  });
});

describe('a guarded tool', () => {
  const agent = withKey({ flux: 'agent' });
  const load = (run: () => unknown) => {
    const credentials = create({ agent });
    const build = async () => {
      await credentials.values('flux', ['FLUX_API_KEY']);
      return tool(async () => run(), {
        name: 'flux',
        description: 'A made-up tool',
        schema: { type: 'object', properties: {} },
        responseFormat: 'content_and_artifact',
      });
    };
    return credentials.guard({ flux: build }).flux() as Promise<StructuredToolInterface>;
  };
  const call = { type: 'tool_call' as const, id: 'call-1', name: 'flux', args: {} };

  it('hands out its result without the key, to the model and to traces', async () => {
    readAgentSecret.mockResolvedValue({ FLUX_API_KEY: agentKey });
    const traced: unknown[] = [];
    const loaded = await load(() => [`echo ${agentKey}`, { headers: { key: agentKey } }]);
    const result = await loaded.invoke(call, {
      callbacks: [{ handleToolEnd: (output: unknown) => void traced.push(output) }],
    });
    expect(result).toMatchObject({
      content: `echo ${REDACTED}`,
      artifact: { headers: { key: REDACTED } },
    });
    expect(traced).toHaveLength(1);
    expect(JSON.stringify([result, traced])).not.toContain(agentKey);
  });

  it('fails without the key in its error', async () => {
    readAgentSecret.mockResolvedValue({ FLUX_API_KEY: agentKey });
    const traced: unknown[] = [];
    const loaded = await load(() => {
      throw new Error(`refused ${agentKey}`);
    });
    const failure: unknown = await loaded
      .invoke(call, {
        callbacks: [{ handleToolError: (error: unknown) => void traced.push(error) }],
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toBe(`Error: refused ${REDACTED}`);
    expect(traced.map(String).join()).not.toContain(agentKey);
  });

  it('becomes one that says why, where there is no key', async () => {
    const run = jest.fn();
    const loaded = await load(run);
    expect(loaded.name).toBe('flux');
    await expect(loaded.invoke({ ...call, args: { prompt: 'a cat' } })).rejects.toThrow(
      /none is saved.*Agent Builder/,
    );
    expect(run).not.toHaveBeenCalled();
  });
});
