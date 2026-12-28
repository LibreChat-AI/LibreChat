import { tool } from '@librechat/agents/langchain/tools';
import { AgentCapabilities, Tools } from 'librechat-data-provider';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { ToolCredentialsParams } from './resolve';
import { createToolCredentials } from './resolve';
import { REDACTED } from './redact';

const agentKey = 'made-up-agent-key';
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
beforeEach(() => {
  jest.resetAllMocks();
  readAgentSecret.mockResolvedValue(null);
  for (const name of variables) process.env[name] = deploymentKey;
});
afterEach(() => {
  process.env = { ...before };
});

const create = (params: Partial<ToolCredentialsParams> = {}) =>
  createToolCredentials({
    userId: 'user-1',
    readAgentSecret,
    env: process.env,
    ...params,
  });
const using = (...secret_tools: string[]) => ({ id: 'agent_1', secret_tools });

describe('a tool that uses no secret', () => {
  it('is left as it is, and nothing is read for it', async () => {
    const credentials = create({ agent: using('google') });
    const factories = { flux: async () => ({ name: 'flux' }) };
    const { flux } = factories;
    await expect(credentials.values('flux', ['FLUX_API_KEY'])).resolves.toBeUndefined();
    expect(credentials.has('flux')).toBe(false);
    expect(credentials.guard(factories).flux).toBe(flux);
    expect(readAgentSecret).not.toHaveBeenCalled();
  });
});

describe('a built-in tool that uses a secret of the agent', () => {
  const agent = using('flux', 'image_gen_oai');

  it('gets that key alone, with one read', async () => {
    readAgentSecret.mockResolvedValue({ FLUX_API_KEY: agentKey });
    await expect(create({ agent }).values('flux', ['FLUX_API_KEY'])).resolves.toEqual({
      FLUX_API_KEY: agentKey,
    });
    expect(readAgentSecret.mock.calls).toEqual([[{ agentId: 'agent_1', tool: 'flux' }]]);
  });

  it('gets it also for an agent that runs beside another one', async () => {
    readAgentSecret.mockResolvedValue({ FLUX_API_KEY: agentKey });
    const beside = create({ agent: { ...agent, id: 'agent_1____1' } });
    await beside.values('flux', ['FLUX_API_KEY']);
    expect(readAgentSecret).toHaveBeenCalledWith({ agentId: 'agent_1', tool: 'flux' });
  });

  it('shares the secrets of its toolkit', () => {
    expect(create({ agent }).has('image_edit_oai')).toBe(true);
  });

  it.each([
    ['there is none', null],
    ['a field of it is missing', { OTHER: agentKey }],
  ])('does not fall back to another key where %s', async (_name, saved) => {
    readAgentSecret.mockResolvedValue(saved);
    await expect(create({ agent }).values('flux', ['FLUX_API_KEY'])).rejects.toMatchObject({
      code: 'key_needed',
    });
  });

  it('does not run where agent secrets are turned off', async () => {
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

describe('web search', () => {
  it('uses the keys of the agent alone', async () => {
    readAgentSecret.mockResolvedValue({ serperApiKey: agentKey, firecrawlApiKey: 'made-up-fire' });
    const credentials = create({ agent: using(Tools.web_search) });
    const { authResult } = await credentials.webSearch(webSearch);
    expect(authResult).toMatchObject({
      searchProvider: 'serper',
      serperApiKey: agentKey,
      firecrawlApiKey: 'made-up-fire',
      rerankerType: 'none',
      jinaApiKey: '',
    });
    expect(JSON.stringify(authResult)).not.toContain(deploymentKey);
  });

  it('does not run without a value', async () => {
    const credentials = create({ agent: using(Tools.web_search) });
    await expect(credentials.webSearch(webSearch)).rejects.toMatchObject({ code: 'key_needed' });
  });

  it('tells a key that could not be read from one that is missing', async () => {
    readAgentSecret.mockRejectedValue(new Error('down'));
    const credentials = create({ agent: using(Tools.web_search) });
    await expect(credentials.webSearch(webSearch)).rejects.toMatchObject({
      code: 'key_unreadable',
    });
  });

  it('takes the key of the agent out of what it streams', async () => {
    readAgentSecret.mockResolvedValue({ serperApiKey: agentKey, firecrawlApiKey: 'made-up-fire' });
    const credentials = create({ agent: using(Tools.web_search) });
    await credentials.webSearch(webSearch);
    const seen = jest.fn();
    credentials.redactArguments(Tools.web_search, seen)?.({ link: `/?key=${agentKey}` }, 'config');
    expect(seen).toHaveBeenCalledWith({ link: `/?key=${REDACTED}` }, 'config');
  });
});

describe('a guarded tool', () => {
  const agent = using('flux');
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
      /has no value.*Agent Builder/,
    );
    expect(run).not.toHaveBeenCalled();
  });
});
