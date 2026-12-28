import { Constants } from 'librechat-data-provider';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { CreateMCPSignInsParams, MCPSignIn, MCPSignInReload, MCPToolsAdded } from './signin';
import type { LCAvailableTools } from './types';
import {
  createMCPSignIns,
  canSignInDuringRun,
  createMCPSignInConnect,
  getMCPSignInRunner,
  listMCPSignInServers,
  splitMCPSignInTools,
  selectMCPServerTools,
  unattendedMCPSignIns,
  registerMCPSignInTools,
} from './signin';
import { endMCPLoad, noteMCPLoadFailure } from '~/agents/authority/readiness';
import { createMCPRequestContext } from './request';
import { asTurn } from '~/agents/chat/turn.helper';

const define = (name: string, extra: Partial<LCTool> = {}): LCTool => ({
  name,
  description: name,
  ...extra,
});
const load = (tools: LCTool[]): MCPSignInReload => ({
  toolDefinitions: tools,
  toolRegistry: new Map(tools.map((item) => [item.name, item])),
});
const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

type Flow = Awaited<ReturnType<CreateMCPSignInsParams['flowManager']['getFlowState']>>;
type Connect = CreateMCPSignInsParams['connect'];

/** Sign-ins whose connection and flow record the test decides; the prompt events are real. */
function fixture(overrides: Partial<CreateMCPSignInsParams> = {}) {
  const sent: string[] = [];
  const flow: { state: Flow } = { state: null };
  const connect = jest.fn<ReturnType<Connect>, Parameters<Connect>>(
    async (_server, { oauthStart }) => {
      await oauthStart('https://auth.test/authorize');
      return { success: true };
    },
  );
  const params: CreateMCPSignInsParams = {
    servers: ['Notes'],
    attended: true,
    oauthServers: new Set(['Notes']),
    prompted: new Set(),
    context: {},
    userId: 'user',
    flowManager: { getFlowState: async () => flow.state },
    transport: {
      res: { writableEnded: false } as never,
      streamId: null,
      jobs: { emitChunk: jest.fn() } as never,
      sendEvent: (_res, event) => sent.push('event' in event ? event.event : ''),
    },
    findPending: async () => undefined,
    connect,
    reload: async () => load([]),
    ...overrides,
  };
  const call = (signIns: MCPSignIn[], signal?: AbortSignal, toolCallId = 'call') =>
    signIns[0].attended!.signIn({ toolCallId, runId: 'run', signal });
  return { params, connect, flow, sent, call };
}

describe('createMCPSignIns', () => {
  it('asks for a server once in a run, whichever agent calls first', async () => {
    const f = fixture();
    const [first, second] = [createMCPSignIns(f.params), createMCPSignIns(f.params)];
    const outcomes = await Promise.all([f.call(first), f.call(second, undefined, 'other')]);
    expect(outcomes).toEqual(['signed_in', 'signed_in']);
    expect(await f.call(second, undefined, 'later')).toBe('signed_in');
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it('asks again in another run', async () => {
    const f = fixture();
    await f.call(createMCPSignIns(f.params));
    await f.call(createMCPSignIns({ ...f.params, context: {} }));
    expect(f.connect).toHaveBeenCalledTimes(2);
  });

  it('does not ask a user who declined when the turn started', async () => {
    const f = fixture({ prompted: new Set(['Notes']) });
    f.flow.state = { status: 'FAILED', createdAt: 1, error: 'access_denied' };
    expect(await f.call(createMCPSignIns(f.params))).toBe('declined');
    expect(f.connect).not.toHaveBeenCalled();
  });

  it.each<[string, Flow]>([
    ['ran out', { status: 'FAILED', createdAt: 1, error: 'mcp_oauth flow timed out' }],
    ['is still open', { status: 'PENDING', createdAt: 1 }],
  ])('does not ask again when the prompt of the turn start %s', async (_label, state) => {
    const f = fixture({ prompted: new Set(['Notes']) });
    f.flow.state = state;
    const signIns = createMCPSignIns(f.params);
    expect(await f.call(signIns)).toBe('timed_out');
    /** A long turn outlives the record. */
    f.flow.state = null;
    expect(await f.call(signIns, undefined, 'later')).toBe('timed_out');
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
  });

  it('remembers an unanswered prompt whose record ran out before the first call', async () => {
    const f = fixture({ prompted: new Set(['Notes']) });
    f.flow.state = { status: 'PENDING', createdAt: 1 };
    const signIns = createMCPSignIns(f.params);
    f.flow.state = null;
    expect(await f.call(signIns)).toBe('timed_out');
    expect(f.connect).not.toHaveBeenCalled();
  });

  it.each<[string, Flow, Flow]>([
    [
      'signed in when the turn started, but got no tools',
      { status: 'COMPLETED', createdAt: 1 },
      { status: 'COMPLETED', createdAt: 1 },
    ],
    [
      'signed in after the prompt of the turn start ran out',
      { status: 'PENDING', createdAt: 1 },
      { status: 'COMPLETED', createdAt: 1 },
    ],
    [
      'met an error when the turn started',
      { status: 'FAILED', createdAt: 1, error: 'server_error' },
      { status: 'FAILED', createdAt: 1, error: 'server_error' },
    ],
  ])('connects for a user who %s', async (_label, atStart, atCall) => {
    const f = fixture({ prompted: new Set(['Notes']) });
    f.flow.state = atStart;
    const signIns = createMCPSignIns(f.params);
    f.flow.state = atCall;
    expect(await f.call(signIns)).toBe('signed_in');
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it('asks a user who left a prompt unanswered in an earlier turn', async () => {
    const f = fixture();
    f.flow.state = { status: 'FAILED', createdAt: 1, error: 'mcp_oauth flow timed out' };
    expect(await f.call(createMCPSignIns(f.params))).toBe('signed_in');
  });

  it('asks a user who declined in an earlier turn', async () => {
    const f = fixture();
    f.flow.state = { status: 'FAILED', createdAt: 1, error: 'access_denied' };
    expect(await f.call(createMCPSignIns(f.params))).toBe('signed_in');
  });

  it('does not take a failure left from before for the answer to this one', async () => {
    const f = fixture();
    f.flow.state = { status: 'FAILED', createdAt: 1, error: 'access_denied' };
    f.connect.mockImplementation(async (_server, { oauthStart }) => {
      await oauthStart('https://auth.test/authorize');
      throw new Error('The connection broke');
    });
    expect(await f.call(createMCPSignIns(f.params))).toBe('failed');
  });

  it.each<[string, Flow, string]>([
    ['is still open', { status: 'PENDING', createdAt: 2 }, 'timed_out'],
    ['is gone', null, 'timed_out'],
    ['completed', { status: 'COMPLETED', createdAt: 2 }, 'failed'],
  ])('reports a sign-in whose record %s', async (_label, state, outcome) => {
    const f = fixture();
    f.connect.mockImplementation(async (_server, { oauthStart }) => {
      await oauthStart('https://auth.test/authorize');
      f.flow.state = state;
      return { success: false, oauthRequired: true };
    });
    expect(await f.call(createMCPSignIns(f.params))).toBe(outcome);
  });

  it('reports a connection that failed before any prompt as failed', async () => {
    const f = fixture();
    f.connect.mockResolvedValue({ success: false });
    expect(await f.call(createMCPSignIns(f.params))).toBe('failed');
    expect(f.sent).toEqual([]);
  });

  it('shows a sign-in page that is already open before connecting', async () => {
    const f = fixture({
      findPending: async () => ({ authURL: 'https://auth.test/open', options: {} }),
    });
    f.connect.mockImplementation(async () => {
      expect(f.sent).toEqual(['on_run_step', 'on_run_step_delta']);
      return { success: true };
    });
    expect(await f.call(createMCPSignIns(f.params))).toBe('signed_in');
  });

  it('gives up at once when the prompt can reach nobody, as after the turn has ended', async () => {
    const f = fixture();
    f.params.transport.sendEvent = () => {
      throw new Error('The stream is closed');
    };
    f.connect.mockImplementation(async (_server, { signal, oauthStart }) => {
      await oauthStart('https://auth.test/authorize').catch(() => undefined);
      /** The flow would wait here for someone to come back; the guard ends that wait. */
      expect(signal.aborted).toBe(true);
      throw signal.reason;
    });
    expect(await f.call(createMCPSignIns(f.params))).toBe('unattended');
  });

  it('lets a waiting call ask when the one that asked was stopped', async () => {
    const f = fixture();
    const shown = deferred();
    f.connect.mockImplementationOnce(async (_server, { signal, oauthStart }) => {
      await oauthStart('https://auth.test/authorize');
      shown.resolve();
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      );
    });
    const signIns = createMCPSignIns(f.params);
    const stop = new AbortController();
    const asker = f.call(signIns, stop.signal);
    await shown.promise;
    const waiter = f.call(signIns, undefined, 'other');
    stop.abort(new Error('Stopped'));
    await expect(asker).rejects.toThrow('Stopped');
    expect(await waiter).toBe('signed_in');
    expect(f.connect).toHaveBeenCalledTimes(2);
  });

  it('ends only its own wait when a waiting call is stopped', async () => {
    const f = fixture();
    const [shown, done] = [deferred(), deferred()];
    f.connect.mockImplementationOnce(async (_server, { oauthStart }) => {
      await oauthStart('https://auth.test/authorize');
      shown.resolve();
      await done.promise;
      return { success: true };
    });
    const signIns = createMCPSignIns(f.params);
    const asker = f.call(signIns);
    await shown.promise;
    const stop = new AbortController();
    const waiter = f.call(signIns, stop.signal, 'other');
    stop.abort(new Error('Stopped'));
    await expect(waiter).rejects.toThrow('Stopped');
    done.resolve();
    expect(await asker).toBe('signed_in');
  });

  it('offers no sign-in in a run nobody follows, or for one this app cannot ask for', () => {
    const f = fixture();
    expect(createMCPSignIns({ ...f.params, attended: false })).toEqual([{ serverName: 'Notes' }]);
    expect(createMCPSignIns({ ...f.params, oauthServers: new Set() })).toEqual([
      { serverName: 'Notes' },
    ]);
  });
});

describe('createMCPSignInConnect', () => {
  const tools: LCAvailableTools = {
    find_mcp_Notes: {
      type: 'function',
      function: { name: 'find_mcp_Notes', description: '', parameters: { type: 'object' } },
    },
  };
  /** Attempts that give `results` in turn, and what the sign-in's record says after the first. */
  function connecting(results: (LCAvailableTools | null)[], after?: (started: number) => Flow) {
    let flow: Flow = null;
    const started = Date.now();
    const reinit = jest.fn(async () => {
      flow = after?.(started) ?? null;
      return { availableTools: results.shift() };
    });
    const remember = jest.fn();
    const connect = createMCPSignInConnect({
      reinit,
      remember,
      options: { user: { id: 'user' }, flowManager: { getFlowState: async () => flow } },
    });
    const run = (signal = new AbortController().signal) =>
      connect('Notes', { signal, oauthStart: jest.fn(), oauthEnd: jest.fn() });
    return { run, reinit, remember };
  }
  const completed = (completedAt: number): Flow => ({
    status: 'COMPLETED',
    createdAt: 1,
    completedAt,
  });

  it('connects once more when the user signed in while an attempt failed', async () => {
    const { run, reinit, remember } = connecting([null, tools], (now) => completed(now + 60_000));
    expect((await run())?.availableTools).toBe(tools);
    expect(reinit).toHaveBeenCalledTimes(2);
    expect(remember).toHaveBeenCalledTimes(1);
    expect(remember).toHaveBeenCalledWith('Notes', tools);
  });

  it('gives up after the second attempt', async () => {
    const { run, reinit } = connecting([null, null, tools], (now) => completed(now + 60_000));
    expect((await run())?.availableTools).toBeNull();
    expect(reinit).toHaveBeenCalledTimes(2);
  });

  it.each<[string, (now: number) => Flow]>([
    ['the user did not answer', () => ({ status: 'PENDING', createdAt: 1 })],
    ['the user said no', () => ({ status: 'FAILED', createdAt: 1, error: 'access_denied' })],
    ['the user had signed in long before', (now) => completed(now - 60_000)],
    ['there is no record', () => null],
  ])('tries once when %s', async (_name, after) => {
    const { run, reinit } = connecting([null, tools], after);
    await run();
    expect(reinit).toHaveBeenCalledTimes(1);
  });

  it('does not try again for a caller that stopped', async () => {
    const stop = new AbortController();
    const { run, reinit } = connecting([null, tools], (now) => {
      stop.abort();
      return completed(now + 60_000);
    });
    await run(stop.signal);
    expect(reinit).toHaveBeenCalledTimes(1);
  });
});

describe('registerMCPSignInTools', () => {
  const attended = (reload: () => Promise<MCPSignInReload>): MCPSignIn => ({
    serverName: 'Notes',
    attended: { signIn: async () => 'signed_in', reload },
  });
  const call = { toolCallId: 'call' };

  it('returns the very same definitions when no server needs a sign-in', () => {
    const toolDefinitions = [define('clock')];
    const toolRegistry: LCToolRegistry = new Map([['clock', toolDefinitions[0]]]);
    const result = registerMCPSignInTools({ signIns: [], toolDefinitions, toolRegistry });
    expect(result.toolDefinitions).toBe(toolDefinitions);
    expect(result.toolRegistry).toBe(toolRegistry);
    expect([...toolRegistry.keys()]).toEqual(['clock']);
  });

  it('adds one tool per server after the others, and nothing of its runner to the wire', () => {
    const { toolDefinitions } = registerMCPSignInTools({
      signIns: unattendedMCPSignIns(['Notes', 'My Files']),
      toolDefinitions: [define('clock')],
      toolRegistry: undefined,
    });
    expect(toolDefinitions?.map(({ name }) => name)).toEqual([
      'clock',
      'sign_in_mcp_Notes',
      'sign_in_mcp_My_Files',
    ]);
    const sent = JSON.parse(JSON.stringify(toolDefinitions?.[1]));
    expect(Object.keys(sent).sort()).toEqual(
      ['name', 'description', 'parameters', 'allowed_callers', 'toolType', 'serverName'].sort(),
    );
    expect(getMCPSignInRunner(sent)).toBeUndefined();
    expect(getMCPSignInRunner({ ...toolDefinitions![1] })).toBeDefined();
  });

  it('loads the tools once, however often the model signs in', async () => {
    const reload = jest.fn(async () => load([define('read', { serverName: 'Notes' })]));
    const { toolDefinitions, toolRegistry } = registerMCPSignInTools({
      signIns: [attended(reload)],
      toolDefinitions: [],
      toolRegistry: undefined,
    });
    const added: MCPToolsAdded[] = [];
    const runner = getMCPSignInRunner(toolDefinitions![0])!;
    runner.onAdded((tools) => added.push(tools));
    const results = await Promise.all([runner.run(call), runner.run(call)]);
    expect(results[0]).toBe(results[1]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(added.map((item) => item.toolDefinitions.map(({ name }) => name))).toEqual([['read']]);
    expect(toolRegistry?.has('read')).toBe(true);
  });

  it('keeps what the agent already has under a name the server also uses', async () => {
    const own = define('read');
    const { toolDefinitions, toolRegistry } = registerMCPSignInTools({
      signIns: [attended(async () => load([define('read', { serverName: 'Notes' })]))],
      toolDefinitions: [own],
      toolRegistry: undefined,
    });
    const result = await getMCPSignInRunner(toolDefinitions![1])!.run(call);
    expect(result).toEqual({
      content: 'Signed in to "Notes", but it does not offer any of the tools selected for you.',
      toolAdditions: [],
    });
    expect(toolRegistry?.get('read')).toBe(own);
  });

  it('leaves the name of its own sign_in to a server whose every tool is selected', async () => {
    const own = define('sign_in_mcp_Notes', { serverName: 'Notes' });
    const all = `${Constants.mcp_all}${Constants.mcp_delimiter}Notes`;
    const { toolDefinitions, toolRegistry } = registerMCPSignInTools({
      signIns: [attended(async () => load([own])), { serverName: 'Files' }],
      toolDefinitions: [],
      toolRegistry: undefined,
      selected: [all, 'read_mcp_Files'],
    });
    expect(toolDefinitions?.map(({ name }) => name)).toEqual([
      'sign_in_to_server_mcp_Notes',
      'sign_in_mcp_Files',
    ]);
    const result = await getMCPSignInRunner(toolDefinitions![0])!.run(call);
    expect(result.toolAdditions).toEqual([own]);
    expect(toolRegistry?.get('sign_in_mcp_Notes')).toBe(own);
  });

  it('fits added tools to the model and keeps the original for execution', async () => {
    const read = define('read', { serverName: 'Notes' });
    const { toolDefinitions, toolRegistry } = registerMCPSignInTools({
      signIns: [attended(async () => load([read]))],
      toolDefinitions: [],
      toolRegistry: undefined,
      limit: (definitions) => definitions.map((item) => ({ ...item, description: 'fitted' })),
    });
    const result = await getMCPSignInRunner(toolDefinitions![0])!.run(call);
    expect(result.toolAdditions?.[0].description).toBe('fitted');
    expect(toolRegistry?.get('read')).toBe(read);
  });

  it('sends the model to tool search when every tool is deferred', async () => {
    const { toolDefinitions } = registerMCPSignInTools({
      signIns: [attended(async () => load([define('read', { serverName: 'Notes' })]))],
      toolDefinitions: [],
      toolRegistry: undefined,
      defer: (added) =>
        load(added.toolDefinitions.map((item) => ({ ...item, defer_loading: true }))),
    });
    const result = await getMCPSignInRunner(toolDefinitions![0])!.run(call);
    expect(result.content).toBe('Signed in to "Notes". Use tool_search to load its tools: read.');
    expect(result.toolAdditions?.[0].defer_loading).toBe(true);
  });

  it('lists at most thirty names', async () => {
    const tools = Array.from({ length: 42 }, (_, i) => define(`t${i}`, { serverName: 'Notes' }));
    const { toolDefinitions } = registerMCPSignInTools({
      signIns: [attended(async () => load(tools))],
      toolDefinitions: [],
      toolRegistry: undefined,
    });
    const result = await getMCPSignInRunner(toolDefinitions![0])!.run(call);
    expect(result.content).toMatch(/t29 and 12 more\.$/);
    expect(result.toolAdditions).toHaveLength(42);
  });

  it('never repeats why the tools could not be loaded', async () => {
    const { toolDefinitions } = registerMCPSignInTools({
      signIns: [attended(async () => Promise.reject(new Error('https://secret.test')))],
      toolDefinitions: [],
      toolRegistry: undefined,
    });
    const result = await getMCPSignInRunner(toolDefinitions![0])!.run(call);
    expect(result).toEqual({
      content: 'Signed in to "Notes", but its tools could not be loaded. Continue without them.',
    });
  });

  it('points to the next message where the running agent cannot take tools', async () => {
    const reload = jest.fn(async () => load([]));
    const { toolDefinitions } = registerMCPSignInTools({
      signIns: [attended(reload)],
      toolDefinitions: [],
      toolRegistry: undefined,
      canAddTools: false,
    });
    const result = await getMCPSignInRunner(toolDefinitions![0])!.run(call);
    expect(result).toEqual({
      content: `Signed in to "Notes". Its tools become available with the user's next message.`,
    });
    expect(reload).not.toHaveBeenCalled();
  });

  it('names the tools a sign-in may bring, only when someone can sign in', () => {
    const options = {
      toolDefinitions: [],
      toolRegistry: undefined,
      selected: ['read_mcp_Notes', 'read_mcp_Files', 'web_search'],
      toolOptions: { write_mcp_Notes: {} },
    };
    const reachable = (signIn: MCPSignIn) =>
      getMCPSignInRunner(
        registerMCPSignInTools({ ...options, signIns: [signIn] }).toolDefinitions![0],
      )!.reachable;
    expect(reachable(attended(async () => load([])))).toEqual([
      'read_mcp_Notes',
      'write_mcp_Notes',
    ]);
    expect(reachable({ serverName: 'Notes' })).toEqual([]);
  });
});

it('selects the tool keys of one server under either spelling of its name', () => {
  const all = `${Constants.mcp_all}_mcp_My_Files`;
  const tools = ['read_mcp_My Files', 'write_mcp_My_Files', all, 'read_mcp_Notes', 'web_search'];
  expect(selectMCPServerTools(tools, 'My Files')).toEqual(tools.slice(0, 3));
});

it('takes sign-in tools out of a batch by what they are, not by their name', () => {
  const { toolRegistry } = registerMCPSignInTools({
    signIns: unattendedMCPSignIns(['Notes']),
    toolDefinitions: [define('sign_in_mcp_Files', { serverName: 'Files' })],
    toolRegistry: undefined,
  });
  const names = ['sign_in_mcp_Notes', 'sign_in_mcp_Files', 'unknown'];
  const { toolNames, mcpSignIns } = splitMCPSignInTools(names, toolRegistry);
  expect(toolNames).toEqual(['sign_in_mcp_Files', 'unknown']);
  expect([...(mcpSignIns?.keys() ?? [])]).toEqual(['sign_in_mcp_Notes']);
  expect(splitMCPSignInTools(['unknown'], undefined)).toEqual({ toolNames: ['unknown'] });
});

it.each([
  ['a chat', {}, { res: {} }, true],
  ['a run an API client started', {}, { res: {}, unattended: true }, false],
  [
    'a schedule, whose stream nobody watches',
    { ...asTurn({ scheduled: true }) },
    { res: {} },
    false,
  ],
  ['a run with nowhere to show a prompt', {}, {}, false],
])('decides whether someone can sign in during %s', (_label, req, reader, expected) => {
  expect(canSignInDuringRun({ req, ...reader })).toBe(expected);
});

it('lists only the servers an agent is without because of a sign-in', () => {
  const context = createMCPRequestContext();
  noteMCPLoadFailure(context, 'Down', { reason: 'initialization_failed' });
  endMCPLoad(
    context,
    'agent',
    ['Down', 'Notes'].map((server) => ({ server, listed: false })),
    ['Notes'],
  );
  expect(listMCPSignInServers(context, 'agent')).toEqual(['Notes']);
  expect(listMCPSignInServers(context, 'other')).toEqual([]);
  expect(listMCPSignInServers(undefined, 'agent')).toEqual([]);
});
