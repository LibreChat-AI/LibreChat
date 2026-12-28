/**
 * A model that calls an MCP tool by its short name, against the real SDK graph, the real
 * definition loader and tool handler, and a local OpenAI-compatible provider.
 */
import { z } from 'zod';
import { createServer } from 'http';
import { HumanMessage } from '@langchain/core/messages';
import { tool } from '@librechat/agents/langchain/tools';
import { GraphEvents, Providers } from '@librechat/agents';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Constants, EModelEndpoint } from 'librechat-data-provider';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { IncomingMessage, ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { createToolExecuteHandler } from '~/agents/handlers';
import { loadToolDefinitions } from '~/tools/definitions';
import { formatMCPServerTools } from '~/mcp/tools';
import { createRun } from '~/agents/run';

type ProviderMessage = {
  role: string;
  content?: unknown;
  tool_calls?: Array<{ function: { name: string } }>;
};

/** Which tool the model calls, by a marker in the calling agent's instructions. */
type Script = Record<string, { name: string; args: Record<string, unknown> }>;

interface Provider {
  baseURL: string;
  requests: ProviderMessage[][];
  close: () => Promise<void>;
}

async function startProvider(script: Script): Promise<Provider> {
  const requests: ProviderMessage[][] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parts: Buffer[] = [];
    req.on('data', (part: Buffer) => parts.push(part));
    req.on('end', () => {
      const { messages } = JSON.parse(Buffer.concat(parts).toString('utf8')) as {
        messages: ProviderMessage[];
      };
      requests.push(messages);
      const instructions = JSON.stringify(messages[0].content);
      const marker = Object.keys(script).find((key) => instructions.includes(key));
      const call =
        marker != null && messages[messages.length - 1].role !== 'tool' ? script[marker] : null;
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${requests.length}`,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          }
        : { role: 'assistant', content: 'Done.' };
      const chunk = (choice: object) =>
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'gpt-4.1-mini',
          choices: [{ index: 0, ...choice }],
        })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ delta, finish_reason: null }));
      res.write(chunk({ delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Lists a server's tools through a real MCP SDK client/server pair. */
async function listCatalog(serverName: string, toolNames: string[]) {
  const server = new Server(
    { name: serverName, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolNames.map((name) => ({
      name,
      description: name,
      inputSchema: { type: 'object' as const, properties: {} },
    })),
  }));
  const client = new Client({ name: 'librechat-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    return formatMCPServerTools(serverName, tools);
  } finally {
    await client.close();
    await server.close();
  }
}

/** An agent holding every tool of each server, as `initializeAgent` loads it. */
async function buildAgent(
  id: string,
  servers: Record<string, string[]>,
  baseURL: string,
): Promise<Record<string, unknown>> {
  const { toolDefinitions, toolRegistry, mcpToolAliases } = await loadToolDefinitions(
    {
      userId: 'user-1',
      agentId: id,
      tools: Object.keys(servers).map(
        (server) => `${Constants.mcp_all}${Constants.mcp_delimiter}${server}`,
      ),
    },
    {
      isBuiltInTool: () => false,
      getOrFetchMCPServerTools: (_userId, server) => listCatalog(server, servers[server]),
    },
  );
  return {
    id,
    name: id,
    provider: Providers.OPENAI,
    endpoint: Providers.OPENAI,
    instructions: `You are ${id}.`,
    tools: [],
    toolDefinitions,
    toolRegistry,
    mcpToolAliases,
    maxContextTokens: 20_000,
    model_parameters: {
      model: 'gpt-4.1-mini',
      apiKey: 'test-key',
      streaming: true,
      maxRetries: 0,
      configuration: { baseURL },
    },
  };
}

async function runTurn(agent: Record<string, unknown>, deny?: string[]) {
  const executed: string[] = [];
  const run = await createRun({
    agents: [agent] as never,
    runId: `names-${Date.now()}`,
    signal: new AbortController().signal,
    appConfig: {
      endpoints: {
        [EModelEndpoint.agents]: { toolApproval: { enabled: true, mode: 'bypass', deny } },
      },
    } as never,
    customHandlers: {
      [GraphEvents.ON_TOOL_EXECUTE]: createToolExecuteHandler({
        loadTools: async (names) => ({
          loadedTools: names
            .filter((name) => name.includes(Constants.mcp_delimiter))
            .map((name) =>
              tool(
                async () => {
                  executed.push(name);
                  return 'found';
                },
                { name, description: name, schema: z.object({}) },
              ),
            ),
        }),
      }),
    },
  });
  await run.processStream(
    { messages: [new HumanMessage('Search.')] },
    { configurable: { thread_id: `names-${Date.now()}` }, recursionLimit: 25, version: 'v2' },
  );
  return executed;
}

/** The tool results and calls the provider was sent back. */
function history(provider: Provider) {
  const messages = provider.requests[provider.requests.length - 1];
  return {
    calls: messages.flatMap((message) => message.tool_calls?.map((c) => c.function.name) ?? []),
    results: JSON.stringify(messages.filter((message) => message.role === 'tool')),
  };
}

describe('createRun short MCP tool names', () => {
  jest.setTimeout(30_000);
  let provider: Provider;

  afterEach(async () => {
    await provider.close();
  });

  /** `docs_search` on the server `docs` is keyed `search_mcp_docs`, so both are short for it. */
  it.each(['search', 'docs_search'])('runs the tool a model calls %s', async (called) => {
    provider = await startProvider({ 'You are solo': { name: called, args: {} } });
    const agent = await buildAgent('solo', { docs: ['docs_search'] }, provider.baseURL);

    expect(await runTurn(agent)).toEqual(['search_mcp_docs']);
    expect(history(provider).calls).toEqual(['search_mcp_docs']);
  });

  it.each(['search', 'docs_search'])(
    'keeps a tool denied by its full name blocked when called %s',
    async (called) => {
      provider = await startProvider({ 'You are solo': { name: called, args: {} } });
      const agent = await buildAgent('solo', { docs: ['docs_search'] }, provider.baseURL);

      expect(await runTurn(agent, ['mcp:docs:search'])).toEqual([]);
      expect(history(provider).calls).toEqual(['search_mcp_docs']);
      expect(history(provider).results).toContain('Blocked');
    },
  );

  it('never guesses a short name two servers share', async () => {
    provider = await startProvider({ 'You are solo': { name: 'search', args: {} } });
    const agent = await buildAgent(
      'solo',
      { docs: ['search'], wiki: ['search'] },
      provider.baseURL,
    );

    expect(await runTurn(agent)).toEqual([]);
    expect(history(provider).results).toContain('Tool search not found');
  });

  it("translates a subagent's short names from the subagent's own tools", async () => {
    provider = await startProvider({
      'You are lead': {
        name: 'subagent',
        args: { description: 'Search.', subagent_type: 'helper' },
      },
      'You are helper': { name: 'search', args: {} },
    });
    const lead = await buildAgent('lead', { docs: ['search'] }, provider.baseURL);
    const helper = await buildAgent('helper', { wiki: ['search'] }, provider.baseURL);

    expect(
      await runTurn({
        ...lead,
        subagents: { enabled: true, allowSelf: false },
        subagentAgentConfigs: [helper],
      }),
    ).toEqual(['search_mcp_wiki']);
  });
});
