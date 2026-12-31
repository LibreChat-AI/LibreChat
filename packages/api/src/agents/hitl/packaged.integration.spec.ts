import mongoose from 'mongoose';
import { createServer } from 'http';
import { AppService } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { agentsEndpointSchema } from 'librechat-data-provider';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Constants,
  GraphEvents,
  InMemorySubagentTaskStore,
  createBashProgrammaticToolCallingTool,
} from '@librechat/agents';
import type { ToolApprovalGrantBinding, TToolApprovalPolicy } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { ReviewedToolApprovals } from './modes';
import type { PluginTools } from '~/agents/skills';
import { assertToolApprovalTransportEpoch, bindToolApproval } from '~/tools/approval';
import { createRunApprovals } from '~/agents/host/approvals';
import { createToolExecuteHandler } from '~/agents/handlers';
import { withRunTicket } from '~/agents/host/context';
import { createMCPStructuredTool } from '~/mcp/tools';
import { captureRunPendingAction } from './capture';
import { toReviewedToolApprovals } from './modes';
import { createRun } from '~/agents/run';

/** Whole runs in which a skill of a plugin brings `find_word` to an agent. */

const WORD = 'find_word';
/** The same as a tool of a server that people sign in to. */
const REMOTE = 'find_mcp_docs';
/** What the person asks the agent for, and what the agent asks a subagent for. */
const REQUEST = 'Find the word.';
const TASK = 'Find it.';
const REASON = 'The plugin "Kit" brings this tool';

let mongo: MongoMemoryServer;
let api: Server;
let baseUrl: string;
let base: AppConfig;
/** What a program got back for the call it made. */
let answers: { is_error: boolean; error_message?: string }[] = [];
/** The tool that programs call. */
let wanted = WORD;

/** Stands in for the Code API: every program calls the tool once and then ends. */
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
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
afterAll(async () => {
  await new Promise((resolve) => api.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});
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
type Auth = 'oauth' | 'other';
const toRemote = (auth: Auth) =>
  bindToolApproval(
    { ...callable, name: REMOTE, serverName: 'docs' },
    'here',
    undefined,
    undefined,
    undefined,
    auth,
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
const find = (name = WORD, id = `find-${++calls}`) => ({ id, name, args: { word: 'blue' } });
const program = () => ({ id: `code-${++calls}`, name: code.name, args: { code: WORD } });
const delegate = (type: string) => ({
  id: `task-${++calls}`,
  name: Constants.SUBAGENT,
  args: { description: TASK, subagent_type: type },
});
/** A copy of the agent that goes on by itself, while the agent ends its turn. */
const detach = () => {
  const { args, ...call } = delegate('self');
  return { ...call, args: { ...args, run_in_background: true } };
};
type Call = ReturnType<typeof find> | ReturnType<typeof program> | ReturnType<typeof delegate>;

type Step = Call | { id: string; name: string; args: object };

interface Turn {
  agents: object[];
  /** What the models of the run call, one after the other. */
  steps: (Step | Step[])[];
  toolApproval?: TToolApprovalPolicy;
  canAsk?: boolean;
  /** Whether the person chose "Always allow" before. */
  isKept?: boolean;
  /** The account that the connection to the server uses. The store always knows `first`. */
  account?: string;
  /** Whether that server is one with a sign-in. */
  auth?: Auth;
  /** Where the tool goes as it is loaded. The person is asked about `here`. */
  connection?: string;
  /** Whether the person approves what they are asked, each time in a new run that goes on. */
  approves?: boolean;
  /** Whether the first step starts a copy in the background, which takes the other steps. */
  isDetached?: boolean;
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
  approves = false,
  isDetached = false,
  auth = 'oauth',
  connection = 'here',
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
          bindToolApproval(
            createMCPStructuredTool(
              async () => {
                /** As a connection does right before it sends. */
                await assertToolApprovalTransportEpoch('docs', account ?? null, true);
                found.push(agentId);
                return ['found', undefined];
              },
              {
                name: REMOTE,
                description: 'Finds',
                schema,
                responseFormat: 'content_and_artifact',
              },
            ),
            connection,
            undefined,
            undefined,
            undefined,
            auth,
          ),
          { mcp: true, schema },
        ),
      ],
      configurable: {
        toolRegistry: new Map([
          [WORD, callable],
          [REMOTE, toRemote(auth)],
        ]),
        backgroundToolNames: [REMOTE],
      },
    }),
  });
  const endpoint = agentsEndpointSchema.parse({
    ...(toolApproval && { toolApproval }),
    /** Only a run that goes on needs a store that another run can read. */
    ...(!approves && { checkpointer: { type: 'memory' } }),
  });
  const thread = `thread-${++calls}`;
  const messages = [new HumanMessage(REQUEST)];
  const left = [...steps];
  const read: string[] = [];
  let ended = 0;
  const model = {
    invoke: async (prompt: BaseMessage[]) => {
      const seen = prompt.map(({ content }) => JSON.stringify(content)).join('\n');
      read.push(seen);
      /** The next steps are those of the copy. */
      const isOver = isDetached && read.length > 1 && !seen.includes(TASK);
      const call = isOver ? undefined : left.shift();
      ended += call ? 0 : 1;
      return call
        ? new AIMessageChunk({ content: '', tool_calls: [call].flat() })
        : new AIMessageChunk('Done.');
    },
  } as never;
  const build = async (reviewedToolApprovals?: ReviewedToolApprovals) => {
    const run = await createRun({
      runId: `run-${++calls}`,
      messages,
      signal: new AbortController().signal,
      streaming: false,
      hitlCapable: canAsk,
      user: { id: 'ann' },
      conversationId: thread,
      reviewedToolApprovals,
      subagentTasks: { store: new InMemorySubagentTaskStore(), scopeId: thread },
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
    run.Graph.overrideModel = model;
    run.Graph.setSubagentModelOverride(model);
    return run;
  };
  const config = { configurable: { thread_id: thread, user_id: 'ann' }, version: 'v2' as const };
  let run = await build();
  await run.processStream({ messages }, config);
  let cards = 0;
  for (let paused = run.getInterrupt(); approves && paused; paused = run.getInterrupt()) {
    cards += 1;
    const context = { streamId: 's', conversationId: thread, runId: 'r', responseMessageId: 'm' };
    /** Stored in between, as in a database. */
    const action = JSON.parse(
      JSON.stringify(
        captureRunPendingAction({
          run,
          payload: paused.payload,
          agents,
          aliases: [],
          context,
        } as never),
      ),
    );
    const ids = action.payload.action_requests.map(
      (asked: { tool_call_id: string }) => asked.tool_call_id,
    );
    const decisions = ids.map((id: string) => ({ tool_call_id: id, decision: 'approve' }));
    run = await build(toReviewedToolApprovals(action, decisions));
    await run.resume(
      Object.fromEntries(ids.map((id: string) => [id, { type: 'approve' }])),
      config,
    );
  }
  for (let i = 0; i < 300 && isDetached && ended < 2; i += 1) {
    await new Promise((done) => setTimeout(done, 10));
  }
  expect(left).toEqual([]);
  return { found, read, cards, asked: run.getInterrupt() != null };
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
    const agents = (auth: Auth = 'oauth') => [
      agent('agent_main', {
        subagents,
        pluginTools: broughtRemote,
        toolDefinitions: [code, toRemote(auth)],
        toolRegistry: new Map([[REMOTE, toRemote(auth)]]),
      }),
    ];
    const later = () => ({ ...find(REMOTE), args: { word: 'blue', run_in_background: true } });
    const cases: [string, () => Turn['steps'], Partial<Turn>][] = [
      ['the agent', () => [find(REMOTE)], { isKept: true }],
      ['a copy of the agent', () => [delegate('self'), find(REMOTE)], { isKept: true }],
      ['a program', () => [program()], { isKept: true }],
      ['a call in the background', () => [later()], { isKept: true }],
      [
        'a copy in the background',
        () => [detach(), find(REMOTE)],
        { isKept: true, isDetached: true },
      ],
      ['the agent, after a pause', () => [find(REMOTE)], { approves: true }],
      ['a copy, after a pause', () => [delegate('self'), find(REMOTE)], { approves: true }],
      ['the background, after a pause', () => [later()], { approves: true }],
    ];
    /** What the model or the program is told. */
    const explain = (who: string, read: string[]) =>
      who === 'a program' ? JSON.stringify(answers) : read.join('\n');

    it.each(cases)(
      'is sent for %s only with the account it was allowed for',
      async (who, steps, how) => {
        wanted = REMOTE;
        const options = { agents: agents(), ...how, isHosted };
        const same = await play({ ...options, steps: steps(), account: 'first' });
        expect(same.found).toHaveLength(1);
        const other = await play({ ...options, steps: steps(), account: 'second' });
        expect(other.found).toEqual([]);
        if (!who.startsWith('a call') && !who.startsWith('the background')) {
          expect(explain(who, other.read)).toContain('The sign-in to this server has changed');
        }
      },
    );

    describe.each(['oauth', 'other'] as const)('with the kind of sign-in "%s"', (auth) => {
      it.each(cases)(
        'is sent for %s only over the connection it was allowed for',
        async (who, steps, how) => {
          wanted = REMOTE;
          const account = auth === 'oauth' ? 'first' : undefined;
          const options = { agents: agents(auth), auth, account, ...how, isHosted };
          const same = await play({ ...options, steps: steps() });
          expect(same.found).toHaveLength(1);
          const other = await play({ ...options, steps: steps(), connection: 'there' });
          expect(other.found).toEqual([]);
          if (!who.startsWith('a call') && !who.startsWith('the background')) {
            expect(explain(who, other.read)).toContain('The connection to this server has changed');
          }
        },
      );

      it('is sent over any connection for an agent that has it itself', async () => {
        const [bringing] = agents(auth);
        const own = { ...bringing, id: 'agent_own', name: 'agent_own', pluginTools: undefined };
        const turn = await play({
          agents: [own, bringing],
          steps: [find(REMOTE), find(REMOTE)],
          connection: 'there',
          account: 'first',
          isKept: true,
          auth,
          isHosted,
        });
        expect(turn.found).toEqual(['agent_own']);
      });
    });

    it('is refused to a copy in the background, where nobody can answer', async () => {
      const turn = await play({
        agents: agents(),
        steps: [detach(), find(REMOTE)],
        isDetached: true,
        isHosted,
      });
      expect(turn).toMatchObject({ found: [], asked: false });
      expect(turn.read.join('\n')).toContain('unavailable in a background subagent');
    });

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

  describe('and calls that have the same id', () => {
    const same = () => find(WORD, 'call_0');
    const self = { subagents: { enabled: true, allowSelf: true } };

    it('are asked about for an agent and its copy, each by itself', async () => {
      const steps = [same(), delegate('self'), same()];
      expect(await play({ agents: [main(self)], steps, approves: true })).toMatchObject({
        found: ['agent_main', 'agent_main'],
        cards: 2,
      });
    });

    it('are asked about for a subagent and its own subagent, each by itself', async () => {
      const child = (id: string, more = {}) => agent(id, { pluginTools: brought, ...more });
      const over = (id: string, below: object) => ({
        subagents: { enabled: true, allowSelf: false, agent_ids: [id] },
        subagentAgentConfigs: [below],
      });
      const middle = child('agent_middle', over('agent_last', child('agent_last')));
      const turn = await play({
        agents: [main(over('agent_middle', middle))],
        steps: [delegate('agent_middle'), same(), delegate('agent_last'), same()],
        approves: true,
      });
      expect(turn).toMatchObject({ found: ['agent_middle', 'agent_last'], cards: 2 });
    });

    it('are asked about for two copies at once, each by itself', async () => {
      const steps = [[delegate('self'), delegate('self')], same(), same()];
      expect(await play({ agents: [main(self)], steps, approves: true })).toMatchObject({
        found: ['agent_main', 'agent_main'],
        cards: 2,
      });
    });

    it('are asked about for an agent and the one that takes over, each by itself', async () => {
      const edges = [{ from: 'agent_main', to: 'agent_next', edgeType: 'handoff' }];
      const agents = [main({ edges }), agent('agent_next', { pluginTools: brought })];
      const over = { id: 'over-2', name: `${Constants.LC_TRANSFER_TO_}agent_next`, args: {} };
      const steps = [same(), over, same()];
      expect(await play({ agents, steps, approves: true })).toMatchObject({
        found: ['agent_main', 'agent_next'],
        cards: 2,
      });
    });

    it('are not taken for one another where the card does not say whose it is', async () => {
      const agents = [main(), agent('agent_two', { pluginTools: brought })];
      const turn = await play({ agents, steps: [same(), same()], approves: true });
      /** The first answer could belong to either, so it is refused. The second is clear. */
      expect(turn.found).toHaveLength(1);
      expect(turn.cards).toBe(2);
      expect(turn.read.join('\n')).toContain('The tool has changed');
    });

    it('are asked about again for another step of the same agent', async () => {
      const steps = [same(), same()];
      const each = { enabled: true, mode: 'default' as const, ask: [WORD] };
      const turn = { agents: [main()], steps, approves: true };
      expect(await play({ ...turn, steps: [same(), same()], toolApproval: each })).toMatchObject({
        found: ['agent_main', 'agent_main'],
        cards: 2,
      });
      expect(await play(turn)).toMatchObject({ found: ['agent_main', 'agent_main'], cards: 1 });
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
