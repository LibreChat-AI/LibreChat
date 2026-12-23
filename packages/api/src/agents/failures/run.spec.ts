import { logger } from '@librechat/data-schemas';
import { Constants, GraphEvents } from '@librechat/agents';
import { AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE } from '~/agents/errors';
import { endMCPSignInLoad, lacksExpectedMCPTools } from '~/mcp/signin';
import { createMCPLoad } from '~/agents/authority/readiness';
import { asMCPLoadError } from '~/agents/remote/mcp';
import { getMCPRequestContext } from '~/mcp/request';
import { createRun } from '~/agents/run';

const SERVER = 'private-notes';
const CHILD = 'agent_child';
const SENTENCE =
  'Subagent error: Required tool authentication is incomplete. Complete the sign-in prompt before retrying.';

/** The run events a chat streams to its reader. */
const STREAMED = [
  GraphEvents.ON_RUN_STEP,
  GraphEvents.ON_RUN_STEP_DELTA,
  GraphEvents.ON_RUN_STEP_COMPLETED,
  GraphEvents.ON_RUN_STEP_CLOSED,
  GraphEvents.ON_MESSAGE_DELTA,
  GraphEvents.ON_REASONING_DELTA,
  GraphEvents.ON_SUBAGENT_UPDATE,
];

const agent = (id: string) => ({
  id,
  name: id,
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'scripted',
  tools: [],
  toolContextMap: {},
  maxContextTokens: 100_000,
  model_parameters: { model: 'scripted', apiKey: 'unused' },
});

/** The end of a tool load whose only server needs a sign-in, in a run nobody can sign in for. */
function loadWithoutSignIn(prompt: Record<'connect' | 'emit' | 'getFlowState', jest.Mock>): never {
  const req = {};
  const context = getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
  const tools = [`search_mcp_${SERVER}`];
  const signIns = endMCPSignInLoad({
    load: createMCPLoad(context),
    agentId: CHILD,
    unloaded: [{ server: SERVER, listed: false }],
    attended: false,
    prompted: new Set([SERVER]),
    signInOnCall: new Set(),
    context,
    tools,
    userId: 'owner',
    serverNames: [SERVER],
    connect: prompt.connect,
    transport: {
      res: {},
      unattended: true,
      sendEvent: prompt.emit,
      jobs: { emitChunk: prompt.emit },
    },
    flowManager: { getFlowState: prompt.getFlowState },
    loadDefinitions: jest.fn(),
    approval: { attach: jest.fn() },
  } as never);
  expect(lacksExpectedMCPTools({ expected: true, resolved: 0, signIns })).toBe(true);
  throw asMCPLoadError(
    req,
    Object.assign(new Error(`${CHILD} has no tools of ${SERVER}`), {
      code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
    }),
  );
}

it('tells only the parent agent that a sign-in is missing, and waits for none', async () => {
  jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  const prompt = { connect: jest.fn(), emit: jest.fn(), getFlowState: jest.fn() };
  const events: Array<{ event: string; data: unknown }> = [];
  const record = {
    handle: (event: string, data: unknown) => {
      events.push({ event, data });
    },
  };
  const messages = [new HumanMessage('Look it up.')];
  const run = await createRun({
    runId: 'run-parent',
    messages,
    signal: new AbortController().signal,
    streaming: false,
    customHandlers: Object.fromEntries(STREAMED.map((event) => [event, record])),
    agents: [
      {
        ...agent('agent_parent'),
        subagents: { enabled: true, allowSelf: false, agent_ids: [CHILD] },
        lazySubagentConfigs: [
          {
            ...agent(CHILD),
            configId: `${CHILD}:1`,
            resolve: async () => loadWithoutSignIn(prompt),
          },
        ],
      },
    ],
  } as never);
  if (run.Graph == null) throw new Error('Missing graph');
  const calls: BaseMessage[][] = [];
  run.Graph.overrideModel = {
    invoke: async (input: BaseMessage[]) => {
      calls.push(input);
      return calls.length === 1
        ? new AIMessageChunk({
            content: '',
            tool_calls: [
              {
                id: 'call-1',
                name: Constants.SUBAGENT,
                args: { description: 'Search the notes.', subagent_type: CHILD },
              },
            ],
          })
        : new AIMessageChunk('The notes need a sign-in first.');
    },
  } as never;

  await run.processStream(
    { messages },
    { configurable: { thread_id: 'thread-parent' }, version: 'v2' },
  );

  /** The parent answered in its next turn; the subagent itself never reached a model. */
  expect(calls).toHaveLength(2);
  const results = calls[1].filter((message) => message.getType() === 'tool');
  expect(results.map((message) => message.content)).toEqual([SENTENCE]);

  expect(prompt.connect).not.toHaveBeenCalled();
  expect(prompt.emit).not.toHaveBeenCalled();
  expect(prompt.getFlowState).not.toHaveBeenCalled();

  /** The reader sees it only as the result of the parent's own call, without the server's name. */
  const carriers = events.filter(({ data }) => JSON.stringify(data)?.includes(SENTENCE));
  expect(carriers.map(({ event }) => event)).toEqual([GraphEvents.ON_RUN_STEP_COMPLETED]);
  expect(JSON.stringify(events)).not.toContain(SERVER);
});
