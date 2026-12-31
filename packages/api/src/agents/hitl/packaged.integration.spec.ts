import { createServer } from 'http';
import { AppService } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { agentsEndpointSchema } from 'librechat-data-provider';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import { Constants, GraphEvents, createBashProgrammaticToolCallingTool } from '@librechat/agents';
import type { ToolApprovalGrantBinding, TToolApprovalPolicy } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { PluginTools } from '~/agents/skills';
import { assertToolApprovalTransportEpoch, bindToolApproval } from '~/tools/approval';
import { createRunApprovals } from '~/agents/host/approvals';
import { createToolExecuteHandler } from '~/agents/handlers';
import { withRunTicket } from '~/agents/host/context';
import { createMCPStructuredTool } from '~/mcp/tools';
import { createRun } from '~/agents/run';

/** Whole runs in which a skill of a plugin brings `find_word` to an agent. */

const WORD = 'find_word';
/** The same as a tool of a server that people sign in to. */
const REMOTE = 'find_mcp_docs';
const REASON = 'The plugin "Kit" brings this tool';

let api: Server;
let baseUrl: string;
let base: AppConfig;
/** What a program got back for the call it made. */
let answers: { is_error: boolean; error_message?: string }[] = [];
/** The tool that programs call. */
let wanted = WORD;

/** Stands in for the Code API: every program calls the tool once and then ends. */
beforeAll(async () => {
  base = await AppService({ config: {} });
  api = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { tool_results: results } = JSON.parse(body);
      response.setHeader('content-type', 'application/json');
      answers.push(...(results ?? []));
      response.end(
        JSON.stringify(
          results
            ? { status: 'completed', session_id: 's', stdout: 'done' }
            : {
                status: 'tool_call_required',
                continuation_token: 'next',
                session_id: 's',
                tool_calls: [{ id: 'inner-1', name: wanted, input: { word: 'blue' } }],
              },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => api.close(resolve)));
beforeEach(() => {
  answers = [];
  wanted = WORD;
});

const schema = {
  type: 'object' as const,
  properties: { word: { type: 'string' as const } },
  required: ['word'],
};
const callable = {
  name: WORD,
  description: 'Finds a word',
  parameters: schema,
  allowed_callers: ['direct' as const, 'code_execution' as const],
};
const remote = bindToolApproval(
  { ...callable, name: REMOTE, serverName: 'docs' },
  'here',
  undefined,
  undefined,
  undefined,
  'oauth',
);
const code = {
  name: Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
  description: 'Runs code',
  parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
};

const brought: PluginTools = {
  added: new Map([[WORD, { group: WORD, plugin: 'Kit', skills: [{ id: 's', pluginId: 'kit' }] }]]),
  own: [],
};

/** An agent with the tool: its own, or `brought` by a plugin. */
const agent = (id: string, more: object = {}) => ({
  id,
  name: id,
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'scripted',
  tools: [],
  toolContextMap: {},
  toolDefinitions: [code, callable],
  toolRegistry: new Map([[WORD, callable]]),
  maxContextTokens: 100_000,
  model_parameters: { model: 'scripted', apiKey: 'unused' },
  ...more,
});

const broughtRemote: PluginTools = {
  added: new Map([
    [REMOTE, { group: REMOTE, plugin: 'Kit', skills: [{ id: 's', pluginId: 'kit' }] }],
  ]),
  own: [],
};

let calls = 0;
const find = (name = WORD) => ({ id: `find-${++calls}`, name, args: { word: 'blue' } });
const program = () => ({ id: `code-${++calls}`, name: code.name, args: { code: WORD } });
const delegate = (type: string) => ({
  id: `task-${++calls}`,
  name: Constants.SUBAGENT,
  args: { description: 'Find it.', subagent_type: type },
});
type Call = ReturnType<typeof find> | ReturnType<typeof program> | ReturnType<typeof delegate>;

interface Turn {
  agents: object[];
  /** What the models of the run call, one after the other. */
  steps: (Call | { id: string; name: string; args: object })[];
  toolApproval?: TToolApprovalPolicy;
  canAsk?: boolean;
  /** Whether the person chose "Always allow" before. */
  isKept?: boolean;
  /** The account that the connection to the server uses. The store always knows `first`. */
  account?: string;
  /** Whether the run is in a process of its own, which asks the web process about approvals. */
  isHosted?: boolean;
}

/** What the store answers. */
const readGrants = (grants: ToolApprovalGrantBinding[], isKept: boolean) =>
  grants.map(({ binding, serverName }) => ({
    binding,
    approved: isKept,
    oauthEpoch: serverName ? 'first' : null,
  }));

async function play({ isHosted = false, ...turn }: Turn) {
  if (!isHosted) {
    return playTurn(turn);
  }
  const ask = jest.fn(async (_path: string, body: object) => {
    const { grants } = JSON.parse(JSON.stringify(body));
    return readGrants(grants, turn.isKept === true);
  });
  const lent = { secrets: { approvals: createRunApprovals(ask as never) } } as never;
  const played = await withRunTicket('ticket', () => playTurn(turn), lent);
  expect(ask).toHaveBeenCalled();
  return played;
}

async function playTurn({
  agents,
  steps,
  toolApproval,
  canAsk = true,
  isKept = false,
  account,
}: Omit<Turn, 'isHosted'>) {
  const found: (string | undefined)[] = [];
  const handler = createToolExecuteHandler({
    loadTools: async (_names, agentId) => ({
      loadedTools: [
        createBashProgrammaticToolCallingTool({ baseUrl }),
        tool(
          async () => {
            found.push(agentId);
            return 'found';
          },
          { name: WORD, description: 'Finds a word', schema },
        ),
        Object.assign(
          createMCPStructuredTool(
            async () => {
              /** As a connection does right before it sends. */
              await assertToolApprovalTransportEpoch('docs', account ?? null, true);
              found.push(agentId);
              return ['found', undefined];
            },
            { name: REMOTE, description: 'Finds', schema, responseFormat: 'content_and_artifact' },
          ),
          { mcp: true, schema },
        ),
      ],
      configurable: {
        toolRegistry: new Map([
          [WORD, callable],
          [REMOTE, remote],
        ]),
      },
    }),
  });
  const endpoint = agentsEndpointSchema.parse({
    ...(toolApproval && { toolApproval }),
    checkpointer: { type: 'memory' },
  });
  const messages = [new HumanMessage('Find the word.')];
  const run = await createRun({
    runId: `run-${++calls}`,
    messages,
    signal: new AbortController().signal,
    streaming: false,
    hitlCapable: canAsk,
    user: { id: 'ann' },
    conversationId: 'chat',
    toolApprovalStorage: {
      getToolApprovalGrants: async (_scope: object, grants: ToolApprovalGrantBinding[]) =>
        readGrants(grants, isKept),
    },
    appConfig: { ...base, endpoints: { ...base.endpoints, agents: endpoint } },
    customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: handler },
    agents,
  } as never);
  if (run.Graph == null) {
    throw new Error('Missing graph');
  }
  const left = [...steps];
  const read: string[] = [];
  const model = {
    invoke: async (prompt: BaseMessage[]) => {
      read.push(prompt.map(({ content }) => JSON.stringify(content)).join('\n'));
      const call = left.shift();
      return call
        ? new AIMessageChunk({ content: '', tool_calls: [call] })
        : new AIMessageChunk('Done.');
    },
  } as never;
  run.Graph.overrideModel = model;
  run.Graph.setSubagentModelOverride(model);
  await run.processStream(
    { messages },
    { configurable: { thread_id: `thread-${++calls}` }, version: 'v2' },
  );
  expect(left).toEqual([]);
  return { found, read, asked: run.getInterrupt() != null };
}

const main = (more: object = {}) => agent('agent_main', { pluginTools: brought, ...more });

describe('a tool that a plugin brings, in a whole run', () => {
  const asks = { found: [], asked: true };

  it('is asked about for the agent it was brought to', async () => {
    expect(await play({ agents: [main()], steps: [find()] })).toMatchObject(asks);
  });

  it('is asked about for a copy that the agent starts of itself', async () => {
    const agents = [main({ subagents: { enabled: true, allowSelf: true } })];
    expect(await play({ agents, steps: [delegate('self'), find()] })).toMatchObject(asks);
  });

  describe('and a listed subagent', () => {
    const withChild = (child: object) => [
      main({
        subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
        subagentAgentConfigs: [child],
      }),
    ];
    const steps = () => [delegate('agent_child'), find()];

    it('is asked about if it was brought to that one as well', async () => {
      const agents = withChild(agent('agent_child', { pluginTools: brought }));
      expect(await play({ agents, steps: steps() })).toMatchObject(asks);
    });

    it('is not asked about if that one has the tool itself', async () => {
      const agents = withChild(agent('agent_child'));
      expect(await play({ agents, steps: steps() })).toMatchObject({
        found: ['agent_child'],
        asked: false,
      });
    });

    it('is refused with that one if it brings the first one during the run', async () => {
      const child = agent('agent_child', { pluginTools: brought });
      const agents = [
        agent('agent_main', {
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          lazySubagentConfigs: [{ ...child, configId: 'child-1', resolve: async () => child }],
        }),
      ];
      const turn = await play({ agents, steps: [delegate('agent_child')] });
      expect(turn).toMatchObject({ found: [], asked: false });
      expect(turn.read[1]).toContain('subagent');
    });

    it('is not asked about if that one has it itself and is loaded during the run', async () => {
      const child = agent('agent_child');
      const agents = [
        main({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          lazySubagentConfigs: [{ ...child, configId: 'child-1', resolve: async () => child }],
        }),
      ];
      expect(await play({ agents, steps: steps() })).toMatchObject({
        found: ['agent_child'],
        asked: false,
      });
    });
  });

  it('is asked about for a second agent of the chat, while the first has the tool itself', async () => {
    const agents = [agent('agent_main'), agent('agent_main____1', { pluginTools: brought })];
    expect(await play({ agents, steps: [find(), find()] })).toMatchObject({
      found: ['agent_main'],
      asked: true,
    });
  });

  it('is asked about for an agent that takes over', async () => {
    const edges = [{ from: 'agent_main', to: 'agent_next', edgeType: 'handoff' }];
    const agents = [agent('agent_main', { edges }), agent('agent_next', { pluginTools: brought })];
    const handoff = { id: 'over-1', name: `${Constants.LC_TRANSFER_TO_}agent_next`, args: {} };
    expect(await play({ agents, steps: [handoff, find()] })).toMatchObject(asks);
  });

  it.each([
    ['of the agent', {}, []],
    ['of a copy of the agent', { subagents: { enabled: true, allowSelf: true } }, ['self']],
  ])('is refused to a program %s, which cannot wait', async (_whose, more, tasks) => {
    const agents = [main(more)];
    const turn = await play({ agents, steps: [...tasks.map(delegate), program()] });
    expect(turn).toMatchObject({ found: [], asked: false });
    expect(answers).toMatchObject([{ is_error: true }]);
  });

  describe.each([
    ['one process', false],
    ['a process of its own', true],
  ])('and that belongs to a server with a sign-in, in %s', (_form, isHosted) => {
    const subagents = { enabled: true, allowSelf: true };
    const agents = () => [
      agent('agent_main', {
        subagents,
        pluginTools: broughtRemote,
        toolDefinitions: [code, remote],
        toolRegistry: new Map([[REMOTE, remote]]),
      }),
    ];
    const cases: [string, () => Turn['steps']][] = [
      ['the agent', () => [find(REMOTE)]],
      ['a copy of the agent', () => [delegate('self'), find(REMOTE)]],
      ['a program', () => [program()]],
    ];

    it.each(cases)(
      'is sent for %s only with the account it was allowed for',
      async (who, steps) => {
        wanted = REMOTE;
        const options = { agents: agents(), isKept: true, isHosted };
        const same = await play({ ...options, steps: steps(), account: 'first' });
        expect(same.found).toHaveLength(1);
        const other = await play({ ...options, steps: steps(), account: 'second' });
        expect(other.found).toEqual([]);
        const said = who === 'a program' ? JSON.stringify(answers) : other.read.join('\n');
        expect(said).toContain('The sign-in to this server has changed');
      },
    );

    it('is refused to a program before it was allowed, also with the right account', async () => {
      wanted = REMOTE;
      const options = { agents: agents(), account: 'first', isHosted };
      const turn = await play({ ...options, steps: [program()] });
      expect(turn).toMatchObject({ found: [], asked: false });
      expect(answers).toMatchObject([{ is_error: true }]);
    });

    it('is sent for a program of an agent that has it itself, with any account', async () => {
      wanted = REMOTE;
      const [bringing] = agents();
      const own = { ...bringing, id: 'agent_own', name: 'agent_own', pluginTools: undefined };
      const turn = await play({
        agents: [own, bringing],
        steps: [program(), program()],
        isKept: true,
        account: 'second',
        isHosted,
      });
      expect(turn.found).toEqual(['agent_own']);
    });
  });

  describe('where nobody can answer', () => {
    const modes: (TToolApprovalPolicy | undefined)[] = [
      undefined,
      { enabled: true, mode: 'default' },
      { enabled: true, mode: 'dontAsk' },
      { enabled: true, mode: 'bypass' },
    ];

    it.each(modes)('is refused with the reason, and the run ends: %j', async (toolApproval) => {
      const turn = await play({ agents: [main()], steps: [find()], toolApproval, canAsk: false });
      expect(turn).toMatchObject({ found: [], asked: false });
      expect(turn.read).toHaveLength(2);
      /** There the rule of the operator refuses it already, as every tool that is not allowed. */
      if (toolApproval?.mode !== 'dontAsk') {
        expect(turn.read[1]).toContain(JSON.stringify(REASON).slice(1, -1));
      }
    });

    it('is used if the person allowed it for good before', async () => {
      const options = { agents: [main()], canAsk: false, isKept: true };
      expect(await play({ ...options, steps: [find()] })).toMatchObject({
        found: ['agent_main'],
        asked: false,
      });
      await play({ ...options, steps: [program()] });
      expect(answers).toMatchObject([{ is_error: false }]);
    });
  });
});
