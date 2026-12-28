import { GraphEvents } from '@librechat/agents';
import { AppService } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { agentsEndpointSchema } from 'librechat-data-provider';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import { registerPluginHooks } from '~/agents/hooks/runtime';
import { setPluginHookSource } from '~/agents/hooks/source';
import { createToolExecuteHandler } from './handlers';
import { createRun } from './run';

/** The two names of one function of an action. An agent lists it by either. */
const OLDER = 'getStock_action_aHR0cHM6Ly';
const PRESENT = 'getStock_action_YXBpLmV4YW';
const both: Array<[string, string]> = [
  [OLDER, PRESENT],
  [PRESENT, OLDER],
];

const schema = { type: 'object' as const, properties: { sku: { type: 'string' as const } } };

interface Turn {
  listed: string;
  rules?: Record<string, unknown>;
  hooks?: Parameters<typeof createRun>[0]['resolvedToolApprovalHooks'];
}

/** Runs one turn in which the model calls the function. Returns how often it ran. */
async function playTurn({ listed, rules, hooks }: Turn): Promise<number> {
  let ran = 0;
  const stock = tool(
    async () => {
      ran++;
      return 'ten';
    },
    { name: listed, description: 'Reads the stock', schema },
  );
  const definition = { name: listed, description: 'Reads the stock', parameters: schema };
  const base = await AppService({ config: {} });
  const toolApproval = { enabled: true, mode: 'bypass', ...rules };
  const agents = agentsEndpointSchema.parse({ toolApproval, checkpointer: { type: 'memory' } });
  const messages = [new HumanMessage('How many?')];
  const run = await createRun({
    runId: 'run-names',
    messages,
    signal: new AbortController().signal,
    streaming: false,
    resolvedToolApprovalHooks: hooks,
    appConfig: { ...base, endpoints: { ...base.endpoints, agents } },
    customHandlers: {
      [GraphEvents.ON_TOOL_EXECUTE]: createToolExecuteHandler({
        loadTools: async () => ({ loadedTools: [stock] }),
      }),
    },
    agents: [
      {
        id: 'agent_stock',
        name: 'Stock',
        provider: 'openAI',
        endpoint: 'openAI',
        model: 'scripted',
        tools: [],
        toolContextMap: {},
        toolDefinitions: [definition],
        toolRegistry: new Map([[listed, definition]]),
        mcpToolAliases: [
          { name: listed, aliasName: listed === OLDER ? PRESENT : OLDER, present: PRESENT },
        ],
        maxContextTokens: 100_000,
        model_parameters: { model: 'scripted', apiKey: 'unused' },
      },
    ],
  } as never);
  if (run.Graph == null) throw new Error('Missing graph');
  const answers = [
    new AIMessageChunk({
      content: '',
      tool_calls: [{ id: 'c', name: listed, args: { sku: 'a' } }],
    }),
  ];
  run.Graph.overrideModel = {
    invoke: async () => answers.shift() ?? new AIMessageChunk('Done.'),
  } as never;
  await run.processStream({ messages }, { configurable: { thread_id: 't' }, version: 'v2' });
  return ran;
}

afterEach(() => setPluginHookSource(undefined));

describe.each(both)('a function of an action that the agent lists as %s', (listed, other) => {
  it('runs without a rule', async () => {
    expect(await playTurn({ listed })).toBe(1);
  });

  it.each([listed, other])('does not run when a rule denies %s', async (name) => {
    expect(await playTurn({ listed, rules: { deny: [name] } })).toBe(0);
  });

  it('is not allowed by a rule that allows the other name', async () => {
    expect(await playTurn({ listed, rules: { mode: 'dontAsk', allow: [other] } })).toBe(0);
    expect(await playTurn({ listed, rules: { mode: 'dontAsk', allow: [listed] } })).toBe(1);
  });

  it.each([listed, other])('meets a hook for %s once, under the present name', async (name) => {
    const hook = jest.fn(async () => ({ decision: 'deny' as const }));
    expect(await playTurn({ listed, hooks: [{ hook, matcher: `^${name}$` }] })).toBe(0);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: PRESENT }),
      expect.anything(),
    );
  });

  it.each([listed, other])('meets a plugin guard for %s once', async (name) => {
    const execute = jest.fn(async () => ({ decision: 'deny' as const }));
    setPluginHookSource({
      hasHooks: () => true,
      register: ({ registry, context, names }) =>
        registerPluginHooks({
          pluginId: 'stock',
          registry,
          context,
          names,
          document: {
            hooks: {
              PreToolUse: [
                { matcher: `^${name}$`, hooks: [{ type: 'command', command: 'check' }] },
              ],
            },
          },
          executor: {
            capabilities: {
              handlerTypes: new Set(['command']),
              translateMatcher: ({ matcher }) => matcher,
            },
            execute,
          },
        }).registered,
    });
    expect(await playTurn({ listed })).toBe(0);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ tool_name: PRESENT }) }),
      expect.anything(),
    );
  });
});
