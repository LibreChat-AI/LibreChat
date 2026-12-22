import { GraphEvents } from '@librechat/agents';
import { MemorySaver } from '@langchain/langgraph';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { ToolExecuteBatchRequest } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import { formatMCPServerTools } from '~/mcp/tools';
import { createRun } from '~/agents/run';

jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn(async () => new MemorySaver()),
}));

const SERVER = 'arcgis-enterprise-mcp';
/** The server's own name for the tool: within the limit, unlike its key with the server suffix. */
const SHORT_NAME = 'get_search_portal_content_passthrough_instructions';
const [TOOL_NAME] = Object.keys(
  formatMCPServerTools(SERVER, [
    { name: SHORT_NAME, inputSchema: { type: 'object', properties: {} } },
  ]),
);

/** The model calls the tool by the name it was sent, or by a short one. */
const CALLS = [
  ['the name it was sent', undefined],
  ['its short name', SHORT_NAME],
] as const;

interface WireRequest {
  tools: { function: { name: string } }[];
  messages: {
    role: string;
    content?: unknown;
    tool_calls?: { function: { name: string } }[];
  }[];
}

/** An OpenAI-compatible provider that calls the one tool it is given, then answers. */
function createProvider(called?: string) {
  const requests: WireRequest[] = [];
  const fetch = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const request = JSON.parse(String(init?.body)) as WireRequest;
    requests.push(request);
    const name = called ?? request.tools[0].function.name;
    const delta =
      requests.length === 1
        ? {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name, arguments: '{}' } },
            ],
          }
        : { content: 'Done.' };
    const chunk = {
      id: 'chatcmpl_1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: 'stop' }],
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  return { requests, fetch };
}

async function chat(endpoints: Record<string, unknown>, called?: string) {
  const { requests, fetch } = createProvider(called);
  const executed: string[] = [];
  const run = await createRun({
    agents: [
      {
        id: 'agent_1',
        provider: 'openAI',
        endpoint: 'openAI',
        model: 'gpt-4o',
        tools: [],
        toolDefinitions: [
          { name: TOOL_NAME, serverName: SERVER, parameters: { type: 'object', properties: {} } },
        ],
        model_parameters: {
          model: 'gpt-4o',
          apiKey: 'offline',
          maxRetries: 0,
          configuration: { baseURL: 'https://provider.example/v1', fetch },
        },
        maxContextTokens: 100_000,
        toolContextMap: {},
      },
    ],
    appConfig: { endpoints } as unknown as AppConfig,
    signal: new AbortController().signal,
    hitlCapable: true,
    streaming: true,
    streamUsage: false,
    customHandlers: {
      [GraphEvents.ON_TOOL_EXECUTE]: {
        handle: (_event: string, data: unknown) => {
          const batch = data as ToolExecuteBatchRequest;
          executed.push(...batch.toolCalls.map(({ name }) => name));
          batch.resolve(
            batch.toolCalls.map(({ id }) => ({
              toolCallId: id as string,
              status: 'success' as const,
              content: 'ok',
            })),
          );
        },
      },
    },
  } as unknown as Parameters<typeof createRun>[0]);
  await run.processStream(
    { messages: [new HumanMessage('Search the portal.')] },
    { version: 'v2', configurable: { thread_id: 'convo_1' } },
  );
  return {
    executed,
    results: JSON.stringify(
      requests.flatMap(({ messages }) => messages.filter(({ role }) => role === 'tool')),
    ),
    sent: requests.flatMap(({ tools, messages }) => [
      ...tools.map((tool) => tool.function.name),
      ...messages.flatMap(({ tool_calls = [] }) => tool_calls.map((call) => call.function.name)),
    ]),
  };
}

describe('createRun tool name limit', () => {
  it.each(CALLS)(
    'shortens a long MCP tool name for the provider and runs it when called by %s',
    async (_, called) => {
      const { sent, executed } = await chat(
        { agents: { toolApproval: { enabled: false } } },
        called,
      );

      expect(TOOL_NAME.length).toBeGreaterThan(64);
      expect(sent).toHaveLength(3);
      expect(new Set(sent).size).toBe(1);
      expect(sent[0].length).toBeLessThanOrEqual(64);
      expect(executed).toEqual([TOOL_NAME]);
    },
  );

  it.each(CALLS)('keeps it denied by its MCP server when called by %s', async (_, called) => {
    const { sent, executed, results } = await chat(
      { agents: { toolApproval: { enabled: true, mode: 'bypass', deny: [`mcp:${SERVER}:*`] } } },
      called,
    );

    expect(sent[0].length).toBeLessThanOrEqual(64);
    expect(executed).toEqual([]);
    expect(results).toContain('Blocked');
  });

  it.each(CALLS)('keeps it denied by its own rule when called by %s', async (_, called) => {
    const { executed, results } = await chat(
      {
        agents: {
          toolApproval: { enabled: true, mode: 'bypass', deny: [`mcp:${SERVER}:${SHORT_NAME}`] },
        },
      },
      called,
    );

    expect(executed).toEqual([]);
    expect(results).toContain('Blocked');
  });

  it('sends the full name to an endpoint configured to accept it', async () => {
    const { sent } = await chat({
      openAI: { toolNameMaxLength: 128 },
      agents: { toolApproval: { enabled: false } },
    });

    expect(new Set(sent)).toEqual(new Set([TOOL_NAME]));
  });
});
