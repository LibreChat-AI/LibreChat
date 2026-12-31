import { AppService } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { agentsEndpointSchema } from 'librechat-data-provider';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Constants,
  GraphEvents,
  HookRegistry,
  executeHooks,
  InMemorySubagentTaskStore,
} from '@librechat/agents';
import type { PreToolUseHookOutput, CodeEnvFile, HookCallback } from '@librechat/agents';
import { ARTIFACT_WRITE_TOOL_NAMES } from '~/exhibit/tools/names';
import { registerPluginHooks } from '~/agents/hooks/runtime';
import { setPluginHookSource } from '~/agents/hooks/source';
import { createToolExecuteHandler } from '../handlers';
import { isCodeFileToolName } from '~/agents/tools';
import { applyReadRulesToCopies } from './copies';
import { createRun } from '../run';

const schema = { type: 'object' as const, properties: {}, additionalProperties: true };
const allowed = ['create_artifact', 'update_artifact'];
const copying = (...paths: string[]) => ({ from_workspace: paths.map((path) => ({ path })) });

interface Turn {
  name?: string;
  args?: Record<string, unknown>;
  rules?: Record<string, unknown>;
  hooks?: Parameters<typeof createRun>[0]['resolvedToolApprovalHooks'];
  /** Whether a person follows the run and can answer. */
  attended?: boolean;
  /** Files that reach the sandbox only when a call needs them. */
  waiting?: CodeEnvFile[];
  /** Tools that the person always allows in this chat. */
  always?: string[];
  /** The call is made by a subagent, which the agent may start and not wait for. */
  child?: 'awaited' | 'background';
}

const CHILD_TASK = 'Write the page of the child';
let threads = 0;

/** One turn in which the model writes an artifact. The tool only notes what it was called with. */
function startTurn({
  name = 'create_artifact',
  args = copying('a.txt'),
  rules,
  hooks,
  attended = false,
  waiting = [],
  always,
  child,
}: Turn) {
  const ran: unknown[] = [];
  const given: unknown[] = [];
  const thread_id = `copies-${threads++}`;
  const store = new InMemorySubagentTaskStore();
  const build = async () => {
    const write = tool(
      async (input, config) => {
        ran.push(input);
        given.push(config.toolCall?._injected_files);
        return 'saved';
      },
      { name, description: 'Writes an artifact', schema },
    );
    const definition = { name, description: 'Writes an artifact', parameters: schema };
    const base = await AppService({ config: {} });
    const toolApproval = { enabled: true, mode: 'default', allow: allowed, ...rules };
    const agents = agentsEndpointSchema.parse({ toolApproval, checkpointer: { type: 'memory' } });
    const messages = [new HumanMessage('Make a page')];
    const writer = (id: string) => ({
      id,
      name: id,
      provider: 'openAI',
      endpoint: 'openAI',
      model: 'scripted',
      tools: [],
      toolContextMap: {},
      toolDefinitions: [definition],
      toolRegistry: new Map([[name, definition]]),
      maxContextTokens: 100_000,
      model_parameters: { model: 'scripted', apiKey: 'unused' },
    });
    const run = await createRun({
      runId: thread_id,
      toolApprovalAllows: always,
      subagentTasks: { store, scopeId: thread_id },
      messages,
      signal: new AbortController().signal,
      streaming: false,
      hitlCapable: attended,
      conversationId: thread_id,
      resolvedToolApprovalHooks: hooks,
      appConfig: { ...base, endpoints: { ...base.endpoints, agents } },
      customHandlers: {
        [GraphEvents.ON_TOOL_EXECUTE]: createToolExecuteHandler({
          loadTools: async () => ({ loadedTools: [write] }),
          provisionFiles: async (names) => (names.some(isCodeFileToolName) ? waiting : []),
        }),
      },
      agents: [
        {
          ...writer('agent_writer'),
          ...(child && {
            subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
            subagentAgentConfigs: [writer('agent_child')],
          }),
        },
      ],
    } as never);
    if (run.Graph == null) throw new Error('Missing graph');
    const writeIt = { id: 'call', name, args };
    const startChild = {
      id: 'task',
      name: Constants.SUBAGENT,
      args: {
        description: CHILD_TASK,
        subagent_type: 'agent_child',
        ...(child === 'background' && { run_in_background: true }),
      },
    };
    const model = {
      invoke: async (sent: { content: unknown; getType: () => string }[]) => {
        if (sent.some((message) => message.getType() === 'tool')) {
          return new AIMessageChunk('Done.');
        }
        const isParent = child && !JSON.stringify(sent.map((m) => m.content)).includes(CHILD_TASK);
        return new AIMessageChunk({ content: '', tool_calls: [isParent ? startChild : writeIt] });
      },
    } as never;
    run.Graph.overrideModel = model;
    run.Graph.setSubagentModelOverride(model);
    return run;
  };
  const config = { configurable: { thread_id }, version: 'v2' as const };
  const started = build();
  return {
    ran,
    given,
    /** Waits for the subagents that nobody waits for, and gives their number. */
    async settled() {
      const isRunning = () => store.list(thread_id).some(({ status }) => status === 'running');
      while (isRunning()) await new Promise((resolve) => setTimeout(resolve, 5));
      return store.list(thread_id).length;
    },
    async play() {
      const run = await started;
      await run.processStream({ messages: [new HumanMessage('Make a page')] }, config);
      return run;
    },
    async answer(decision: object) {
      const run = await started;
      await run.resume({ call: decision } as never, config);
      return run;
    },
  };
}

/** What became of the call in a run that nobody follows: it ran, or it did not. */
async function playAlone(turn: Turn): Promise<boolean> {
  const { ran, play } = startTurn(turn);
  await play();
  return ran.length === 1;
}

afterEach(() => setPluginHookSource(undefined));

describe.each(ARTIFACT_WRITE_TOOL_NAMES)('%s with files of the workspace', (name) => {
  it('is refused, asked about or run as the rules say of reading', async () => {
    expect(await playAlone({ name, rules: { deny: ['read_file'] } })).toBe(false);
    /** Nobody can be asked in this run, such as a scheduled one. */
    expect(await playAlone({ name, rules: { ask: ['read_file'] } })).toBe(false);
    expect(await playAlone({ name, rules: { allow: [...allowed, 'read_file'] } })).toBe(true);
  });

  it('is not covered by a permission that only names the tool itself', async () => {
    expect(await playAlone({ name })).toBe(false);
  });

  it('follows its own rules as before when it copies nothing', async () => {
    for (const args of [{}, { from_attachments: [{ file: 'a.txt' }] }]) {
      expect(await playAlone({ name, args, rules: { deny: ['read_file'] } })).toBe(true);
      expect(await playAlone({ name, args, rules: { allow: [], deny: [name] } })).toBe(false);
    }
  });

  it('is still refused by its own rules when reading is allowed', async () => {
    const rules = { allow: ['read_file'], deny: [name] };
    expect(await playAlone({ name, rules })).toBe(false);
  });
});

describe('a person who follows the run', () => {
  const rules = { ask: ['read_file'] };

  it('is asked once, and is told which files are read', async () => {
    const turn = startTurn({
      attended: true,
      args: copying('a.txt', 'b.txt'),
      rules: { allow: [], ask: ['read_file', 'create_artifact'] },
    });
    const payload = (await turn.play()).getInterrupt()?.payload;
    expect(payload).toMatchObject({
      type: 'tool_approval',
      action_requests: [{ tool_call_id: 'call', arguments: copying('a.txt', 'b.txt') }],
    });
    expect(turn.ran).toEqual([]);

    const resumed = await turn.answer({ type: 'approve' });
    expect(resumed.getInterrupt()).toBeUndefined();
    expect(turn.ran).toHaveLength(1);
  });

  it('gets the files into the copy that was approved after the pause', async () => {
    const file: CodeEnvFile = {
      id: 'file-1',
      name: 'a.txt',
      kind: 'user',
      resource_id: 'user-1',
      storage_session_id: 'session-1',
    };
    const turn = startTurn({ attended: true, rules, waiting: [file] });
    await turn.play();
    expect(turn.given).toEqual([]);

    await turn.answer({ type: 'approve' });
    expect(turn.given).toEqual([[file]]);
  });

  it('is refused after the approval when a rule has changed during the pause', async () => {
    let decision: 'ask' | 'deny' = 'ask';
    const hooks = [{ hook: async () => ({ decision }), matcher: '^read_file$' }];
    const turn = startTurn({ attended: true, rules: { mode: 'bypass', allow: [] }, hooks });
    expect((await turn.play()).getInterrupt()).toBeDefined();
    decision = 'deny';
    await turn.answer({ type: 'approve' });
    expect(turn.ran).toEqual([]);
  });

  it('is told so in the question when only reading is asked about', async () => {
    const turn = startTurn({ attended: true, args: copying('a.txt', 'b.txt'), rules });
    const payload = (await turn.play()).getInterrupt()?.payload;
    expect(JSON.stringify(payload)).toContain('Reads from the workspace: a.txt, b.txt');
  });

  it('is asked nothing when both are allowed', async () => {
    const both = { allow: [...allowed, 'read_file'] };
    const turn = startTurn({ attended: true, rules: both });
    expect((await turn.play()).getInterrupt()).toBeUndefined();
    expect(turn.ran).toHaveLength(1);
  });

  describe('gets only the answers that the rules for reading allow', () => {
    type Answers = PreToolUseHookOutput['allowedDecisions'];
    const all = ['approve', 'reject', 'edit', 'respond'] as const;
    /** Rules that ask, for each file or for the call itself, and limit the answers. */
    const play = async (limits: Record<string, Answers>, own?: Answers) => {
      const read: HookCallback<'PreToolUse'> = async ({ toolInput }) => ({
        decision: 'ask',
        allowedDecisions: limits[String(toolInput.path)],
      });
      const write: HookCallback<'PreToolUse'> = async () => ({ allowedDecisions: own });
      const turn = startTurn({
        attended: true,
        rules: { mode: 'bypass', allow: [] },
        args: copying(...Object.keys(limits)),
        hooks: [
          { hook: read, matcher: '^read_file$' },
          { hook: write, matcher: '^create_artifact$' },
        ],
      });
      const payload = (await turn.play()).getInterrupt()?.payload;
      const offered =
        payload?.type === 'tool_approval' ? payload.review_configs[0].allowed_decisions : undefined;
      return { turn, offered };
    };

    it('and an approval that is sent anyway is refused', async () => {
      const { turn, offered } = await play({ 'a.txt': ['reject', 'respond'] });
      expect(offered).toEqual(['reject', 'respond']);
      await turn.answer({ type: 'approve' });
      expect(turn.ran).toEqual([]);
    });

    it('for all files together, and never more than the call itself allows', async () => {
      const some = { 'a.txt': ['approve', 'reject', 'edit'], 'b.txt': ['approve', 'reject'] };
      const limits = some as Record<string, Answers>;
      expect((await play({ ...limits, 'c.txt': undefined })).offered).toEqual([
        'approve',
        'reject',
      ]);
      expect((await play(limits, ['reject', 'respond'])).offered).toEqual(['reject']);
    });

    it('and is refused where no answer is left', async () => {
      const { turn, offered } = await play({ 'a.txt': ['approve'], 'b.txt': ['reject'] });
      expect(offered).toBeUndefined();
      expect(turn.ran).toEqual([]);
      expect((await play({ 'a.txt': ['approve'] }, ['reject'])).offered).toBeUndefined();
    });

    it('and all of them where nothing is limited', async () => {
      const { turn, offered } = await play({ 'a.txt': undefined });
      expect(offered).toEqual(all);
      await turn.answer({ type: 'approve' });
      expect(turn.ran).toHaveLength(1);
      expect((await play({ 'a.txt': undefined }, ['reject'])).offered).toEqual(['reject']);
    });
  });

  it('cannot change the paths to one that a rule refuses', async () => {
    const guard: HookCallback<'PreToolUse'> = async ({ toolInput }) =>
      toolInput.path === 'secret.txt' ? { decision: 'deny' } : {};
    const hooks = [{ hook: guard, matcher: '^read_file$' }];
    const change = async (path: string) => {
      const turn = startTurn({ attended: true, rules, hooks });
      await turn.play();
      await turn.answer({ type: 'edit', updatedInput: copying(path) });
      return turn.ran;
    };
    expect(await change('secret.txt')).toEqual([]);
    expect(await change('other.txt')).toEqual([copying('other.txt')]);
  });
});

describe('a tool that the person always allows', () => {
  const rules = { allow: [], allowAlways: true };
  const askedWith = async (always: string[], more: object = {}) => {
    const turn = startTurn({ attended: true, always, rules: { ...rules, ...more } });
    const asked = (await turn.play()).getInterrupt() !== undefined;
    return { asked, ran: turn.ran.length };
  };

  it('is still asked about when it copies a file that may not simply be read', async () => {
    expect(await askedWith(['create_artifact'])).toEqual({ asked: true, ran: 0 });
    expect(await askedWith(['create_artifact'], { ask: ['read_file'] })).toEqual({
      asked: true,
      ran: 0,
    });
  });

  it('is asked nothing where reading is allowed', async () => {
    const more = { allow: ['read_file'] };
    expect(await askedWith(['create_artifact'], more)).toEqual({ asked: false, ran: 1 });
  });

  /** Reading in a code environment has its own setting, so no chat can always allow it. */
  it('is asked like a read, which cannot be allowed always', async () => {
    const always = ['create_artifact', 'read_file'];
    expect(await askedWith(always)).toEqual({ asked: true, ran: 0 });
    const read = startTurn({
      always,
      attended: true,
      name: 'read_file',
      args: { path: 'a.txt' },
      rules,
    });
    expect((await read.play()).getInterrupt()).toBeDefined();
  });
});

describe.each(['awaited', 'background'] as const)('a subagent that is %s', (child) => {
  it('is refused or run as the rules say of reading', async () => {
    const seen: unknown[] = [];
    const watch: HookCallback<'PreToolUse'> = async ({ toolInput, executingAgentId }) => {
      seen.push([executingAgentId, toolInput.path]);
      return {};
    };
    const hooks = [{ hook: watch, matcher: '^read_file$' }];
    const play = async (more: Record<string, unknown>) => {
      const turn = startTurn({ child, hooks, rules: more });
      await turn.play();
      expect(await turn.settled()).toBe(child === 'background' ? 1 : 0);
      return turn.ran.length;
    };
    const allow = [...allowed, 'read_file', Constants.SUBAGENT];
    expect(await play({ allow })).toBe(1);
    expect(await play({ allow, deny: ['read_file'] })).toBe(0);
    expect(await play({ allow, ask: ['read_file'] })).toBe(0);
    expect(seen).toEqual(Array(3).fill(['agent_child', 'a.txt']));
  });
});

describe('a hook for reading', () => {
  const free = { mode: 'bypass', allow: [] };
  const matcher = '^read_file$';

  it('sees every path once, as a read, and can refuse the whole call', async () => {
    const seen: unknown[] = [];
    const hook: HookCallback<'PreToolUse'> = async ({ toolName, toolInput }) => {
      seen.push([toolName, toolInput]);
      return toolInput.path === 'b.txt' ? { decision: 'deny' } : {};
    };
    const hooks = [{ hook, matcher }];
    expect(await playAlone({ rules: free, hooks, args: copying('a.txt', 'b.txt') })).toBe(false);
    expect(seen).toEqual([
      ['read_file', { path: 'a.txt' }],
      ['read_file', { path: 'b.txt' }],
    ]);
    expect(await playAlone({ rules: free, hooks })).toBe(true);
  });

  it('refuses the copy when it fails or would read another file', async () => {
    const failing = { hook: async () => Promise.reject(new Error('down')), matcher };
    const moving = { hook: async () => ({ updatedInput: { path: 'other.txt' } }), matcher };
    expect(await playAlone({ rules: free, hooks: [failing] })).toBe(false);
    expect(await playAlone({ rules: free, hooks: [moving] })).toBe(false);
  });

  it('counts when it comes from a plugin, without any approval policy', async () => {
    const execute = jest.fn(async () => ({ decision: 'deny' as const }));
    const command = { type: 'command', command: 'check' };
    setPluginHookSource({
      hasHooks: () => true,
      register: ({ registry, context, names }) =>
        registerPluginHooks({
          pluginId: 'reads',
          registry,
          context,
          names,
          document: { hooks: { PreToolUse: [{ matcher, hooks: [command] }] } },
          executor: {
            capabilities: {
              handlerTypes: new Set(['command']),
              translateMatcher: ({ matcher }) => matcher,
            },
            execute,
          },
        }).registered,
    });
    expect(await playAlone({ rules: { enabled: false } })).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await playAlone({ rules: { enabled: false }, args: {} })).toBe(true);
  });
});

describe('the rules of a run', () => {
  /** A program's calls and those of a subagent are checked against the same registry. */
  const ask = (registry: HookRegistry, toolInput = {}) =>
    executeHooks({
      registry,
      matchQuery: 'create_artifact',
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run',
        agentId: 'agent_child',
        executingAgentId: 'agent_child',
        toolName: 'create_artifact',
        toolInput,
        toolUseId: 'inner',
      },
    });

  it.each(['deny', 'ask', 'allow'] as const)(
    'answer %s for a call of a program',
    async (decision) => {
      const registry = new HookRegistry();
      const read = jest.fn(async () => ({ decision }));
      registry.register('PreToolUse', { pattern: '^read_file$', hooks: [read] });
      applyReadRulesToCopies(registry);
      expect((await ask(registry, copying('a.txt'))).decision ?? 'allow').toBe(decision);
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({ executingAgentId: 'agent_child' }),
        expect.anything(),
      );
    },
  );

  it('say nothing of a call that copies nothing', async () => {
    const registry = new HookRegistry();
    const read = jest.fn(async () => ({ decision: 'deny' as const }));
    registry.register('PreToolUse', { pattern: '^read_file$', hooks: [read] });
    applyReadRulesToCopies(registry);
    const answer = await ask(registry);
    expect([answer.decision, answer.hasHookFailures, answer.errors]).toEqual([
      undefined,
      undefined,
      [],
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it('stay empty when there are none, so that nothing is held up', () => {
    const registry = new HookRegistry();
    applyReadRulesToCopies(registry);
    expect(registry.hasHookFor('PreToolUse')).toBe(false);
  });
});
