import { createServer } from 'http';
import { AppService } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { agentsEndpointSchema } from 'librechat-data-provider';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import { Constants, GraphEvents, createBashProgrammaticToolCallingTool } from '@librechat/agents';
import type { PreToolUseHookOutput } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { setPluginHookSource } from '~/agents/hooks/source';
import { createToolExecuteHandler } from './handlers';
import { createRun } from './run';

const AGENT = 'agent_code';
const CHILD = 'agent_child';
const INNER = 'remove_note';

interface ToolResult {
  call_id: string;
  is_error: boolean;
  error_message?: string;
  result: unknown;
}

let api: Server;
let baseUrl: string;
let base: AppConfig;
/** What the sandbox got back for the calls its program made. */
let answers: ToolResult[] = [];

/** Stands in for the Code API: every program calls one tool and then ends. */
beforeAll(async () => {
  base = await AppService({ config: {} });
  api = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { tool_results: results } = JSON.parse(body);
      response.setHeader('content-type', 'application/json');
      if (results) {
        answers.push(...results);
        response.end(JSON.stringify({ status: 'completed', session_id: 's', stdout: 'done' }));
        return;
      }
      response.end(
        JSON.stringify({
          status: 'tool_call_required',
          continuation_token: 'next',
          session_id: 's',
          tool_calls: [{ id: 'inner-1', name: INNER, input: { id: 'note-1' } }],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => api.close(resolve)));

beforeEach(() => {
  answers = [];
});

afterEach(() => setPluginHookSource(undefined));

const schema = {
  type: 'object' as const,
  properties: { id: { type: 'string' as const } },
  required: ['id'],
};

const callable = {
  name: INNER,
  description: 'Removes a note',
  parameters: schema,
  allowed_callers: ['code_execution'],
};

/** An agent whose code may call `remove_note`. */
const agent = (id: string) => ({
  id,
  name: id,
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'scripted',
  tools: [],
  toolContextMap: {},
  toolDefinitions: [
    {
      name: Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
      description: 'Runs code',
      parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    },
    callable,
  ],
  toolRegistry: new Map([[INNER, callable]]),
  maxContextTokens: 100_000,
  model_parameters: { model: 'scripted', apiKey: 'unused' },
});

const runCode = {
  id: 'outer-1',
  name: Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
  args: { code: `${INNER} '{"id":"note-1"}'` },
};

/** Runs one turn in which code calls the tool, and says what the tool received. */
async function runTurn({
  toolApproval,
  inSubagent = false,
}: { toolApproval?: Record<string, unknown>; inSubagent?: boolean } = {}) {
  const removed: string[] = [];
  const inner = tool(
    async ({ id }: { id: string }) => {
      removed.push(id);
      return `removed ${id}`;
    },
    { name: INNER, description: 'Removes a note', schema },
  );
  const handler = createToolExecuteHandler({
    loadTools: async () => ({
      loadedTools: [createBashProgrammaticToolCallingTool({ baseUrl }), inner],
      configurable: {
        toolRegistry: new Map([[INNER, callable]]),
      },
    }),
  });
  const agents = toolApproval && agentsEndpointSchema.parse({ toolApproval });
  const messages = [new HumanMessage('Tidy up.')];
  const run = await createRun({
    runId: 'run-code',
    messages,
    signal: new AbortController().signal,
    streaming: false,
    appConfig: agents ? { ...base, endpoints: { ...base.endpoints, agents } } : base,
    customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: handler },
    agents: [
      {
        ...agent(AGENT),
        ...(inSubagent && {
          subagents: { enabled: true, allowSelf: false, agent_ids: [CHILD] },
          subagentAgentConfigs: [agent(CHILD)],
        }),
      },
    ],
  } as never);
  if (run.Graph == null) throw new Error('Missing graph');
  const task = {
    id: 'task-1',
    name: Constants.SUBAGENT,
    args: { description: 'Tidy up.', subagent_type: CHILD },
  };
  const steps = inSubagent ? [task, runCode] : [runCode];
  run.Graph.overrideModel = {
    invoke: async () => {
      const call = steps.shift();
      return call
        ? new AIMessageChunk({ content: '', tool_calls: [call] })
        : new AIMessageChunk('Done.');
    },
  } as never;
  await run.processStream(
    { messages },
    { configurable: { thread_id: 'thread-code' }, version: 'v2' },
  );
  return removed;
}

/** A plugin whose guard gives this answer about `remove_note`. */
function guardNotes(answer: PreToolUseHookOutput) {
  const seen = jest.fn();
  setPluginHookSource({
    hasHooks: () => true,
    register: ({ registry }) => {
      registry.register('PreToolUse', {
        hooks: [
          async (input) => {
            if (input.toolName !== INNER) return {};
            seen(input);
            return answer;
          },
        ],
      });
      return 1;
    },
  });
  return seen;
}

describe('a tool called from code', () => {
  it('runs where nobody has made rules', async () => {
    expect(await runTurn()).toEqual(['note-1']);
    expect(answers).toMatchObject([{ is_error: false, result: 'removed note-1' }]);
  });

  it('is refused when the policy denies it', async () => {
    const removed = await runTurn({
      toolApproval: { enabled: true, mode: 'bypass', deny: [INNER] },
    });
    expect(answers).toMatchObject([{ call_id: 'inner-1', is_error: true }]);
    expect(removed).toEqual([]);
  });

  it.each([
    ['runs when a rule allows it', { mode: 'default', allow: [INNER, 'run_tools_*'] }, true],
    ['is refused when the policy would ask', { mode: 'bypass', ask: [INNER] }, false],
    ['ignores rules that are switched off', { enabled: false, deny: [INNER] }, true],
  ])('%s', async (_what, rules, runs) => {
    const removed = await runTurn({ toolApproval: { enabled: true, ...rules } });
    expect(answers).toMatchObject([{ is_error: !runs }]);
    expect(removed).toEqual(runs ? ['note-1'] : []);
  });

  it('is refused when the policy denies it to a subagent', async () => {
    const removed = await runTurn({
      inSubagent: true,
      toolApproval: { enabled: true, mode: 'bypass', deny: [INNER] },
    });
    expect(answers).toMatchObject([{ call_id: 'inner-1', is_error: true }]);
    expect(removed).toEqual([]);
  });

  it('is refused when the guard of a plugin denies it', async () => {
    const seen = guardNotes({ decision: 'deny', reason: 'Notes stay.' });
    const removed = await runTurn();
    expect(seen).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-code',
        threadId: 'thread-code',
        executingAgentId: AGENT,
        toolInput: { id: 'note-1' },
      }),
    );
    expect(answers).toMatchObject([{ is_error: true, error_message: 'Notes stay.' }]);
    expect(removed).toEqual([]);
  });

  it('runs with the arguments a guard put in', async () => {
    guardNotes({ updatedInput: { id: 'note-2' } });
    expect(await runTurn()).toEqual(['note-2']);
  });
});
