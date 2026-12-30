/**
 * A server of an older revision that asks the person while its call stays open. The servers are
 * real ones of the older SDK; "another process" is a second copy of the module on the same store.
 */
import { Keyv } from 'keyv';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  ElicitResultSchema,
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type {
  CallToolResult,
  ElicitResult,
  ServerRequest,
  ClientCapabilities,
  ServerNotification,
} from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ToolInputAnswer } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import type { MCPKeepAccess, MCPQuestionAccess } from '~/mcp/questions';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type { CallOwner } from '~/mcp/kept';
import { createKeepAccess, MCPQuestionError, MCPQuestionRefusedError } from '~/mcp/questions';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { answerKeptCall, dropKeptCall } from '~/mcp/kept';
import { getMCPOAuthLeaseId } from '~/mcp/oauth/tokens';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type Ask = (params?: Record<string, unknown>, ownStream?: boolean) => Promise<ElicitResult>;
type Tool = (ask: Ask, extra: Extra) => Promise<CallToolResult>;

const serverName = 'mailbox';
const toolName = 'read_mail';
const user = { id: '64b1f0c2a1d2e3f405162738', role: 'USER' } as IUser;
const key = 'a'.repeat(64);

const text = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
});
const FORM = {
  message: 'Which folder?',
  requestedSchema: { type: 'object', properties: { folder: { type: 'string' } } },
};
const accept = (folder: string): ToolInputAnswer => ({
  replies: { question: { action: 'accept', content: { folder } } },
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, limit = 12_000): Promise<void> {
  const end = Date.now() + limit;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out');
    await pause(20);
  }
}

/** Lets a test move the checks of a waiting call on. Everything else keeps the real time. */
const holdIntervals = () =>
  jest.useFakeTimers({
    doNotFake: [
      'Date',
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
    ],
  });

let web: http.Server;
let tool: Tool;
let calls: string[];
let cancelled: number;
let responses: unknown[];
/** What each session said it can do, in the order in which they opened. */
let sessions: (ClientCapabilities | undefined)[];
/** Refuses a session that says it can answer. */
let refusesAnswers: boolean;
const transports = new Map<string, StreamableHTTPServerTransport>();
const pending = new Set<http.ServerResponse>();

async function serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = body ? JSON.parse(body) : undefined;
  if (req.method === 'POST' && message && 'result' in message) responses.push(message.result);
  if (message?.method === 'tools/call') {
    pending.add(res);
    res.on('close', () => pending.delete(res));
  }
  if (message?.method === 'server/discover') {
    res.writeHead(400, { 'content-type': 'application/json' }).end('{}');
    return;
  }
  const known = transports.get(String(req.headers['mcp-session-id']));
  if (known) return known.handleRequest(req, res, message);
  if (message?.method !== 'initialize') {
    res.writeHead(404).end();
    return;
  }
  if (refusesAnswers && message.params.capabilities.elicitation) {
    res.writeHead(500).end();
    return;
  }
  sessions.push(message.params.capabilities);
  const server = new Server(
    { name: serverName, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: toolName, inputSchema: { type: 'object' as const } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (_request, extra) => {
    calls.push(extra.sessionId ?? '');
    extra.signal.addEventListener('abort', () => (cancelled += 1));
    const ask: Ask = (params = FORM, ownStream = true) => {
      const question = { method: 'elicitation/create', params } as ServerRequest;
      const send = ownStream ? extra.sendRequest : server.request.bind(server);
      return send(question, ElicitResultSchema, { signal: extra.signal, timeout: 60_000 });
    };
    return tool(ask, extra);
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    onsessioninitialized: (id) => void transports.set(id, transport),
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, message);
}

let flows: FlowStateManager<string>;
let flowManager: FlowStateManager<MCPOAuthTokens | null>;
let manager: MCPManager;
let config: ParsedServerConfig;
/** What the registry finds now. */
let stored: ParsedServerConfig | undefined;
const readStored = jest.fn(async () => stored);
let number = 0;
const { CREDS_KEY } = process.env;

const createKeep = (more: Partial<MCPKeepAccess> = {}): MCPKeepAccess => ({
  callId: `call-${(number += 1)}`,
  rounds: 5,
  maxMs: 60_000,
  maxCalls: 5,
  maxResultBytes: 1_000_000,
  ...more,
});

function call(question?: MCPQuestionAccess, signal?: AbortSignal) {
  return manager.callTool({
    user,
    toolName,
    question,
    serverName,
    flowManager,
    keptCalls: flows,
    provider: 'openai',
    serverConfig: config,
    toolArguments: {},
    options: { signal },
    findPluginAuthsByKeys: async () => [],
  });
}

/** Calls the tool up to its question, and gives back the error that carries it. */
async function open(keep = createKeep(), reply?: MCPQuestionAccess['reply'], signal?: AbortSignal) {
  const error: unknown = await call({ keep, reply }, signal).then(
    (result) => result,
    (thrown) => thrown,
  );
  if (!(error instanceof MCPQuestionError)) {
    throw new Error(`No question: ${error instanceof Error ? error.stack : JSON.stringify(error)}`);
  }
  return error;
}

const readText = (result: Awaited<ReturnType<typeof call>>): string => JSON.stringify(result);

beforeAll(async () => {
  web = http.createServer((req, res) => void serve(req, res));
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
});

beforeEach(() => {
  readStored.mockImplementation(async () => stored);
  process.env.CREDS_KEY = key;
  calls = [];
  cancelled = 0;
  responses = [];
  sessions = [];
  refusesAnswers = false;
  tool = async (ask) => text(await ask());
  const store = new Keyv();
  flows = new FlowStateManager<string>(store, { ttl: 600_000, ci: true });
  flowManager = new FlowStateManager<MCPOAuthTokens | null>(store, { ttl: 600_000, ci: true });
  const host = `127.0.0.1:${(web.address() as AddressInfo).port}`;
  config = {
    type: 'streamable-http',
    url: `http://${host}/mcp`,
    protocol: 'auto',
    source: 'yaml',
    requiresOAuth: false,
  };
  stored = config;
  manager = new MCPManager();
  manager.appConnections = {
    has: jest.fn(async () => false),
    getConnectionCount: jest.fn(() => 0),
  } as unknown as ConnectionsRepository;
  jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
    isAppServerConfig: async () => false,
    isHiddenFromPrincipal: async () => false,
    getServerConfig: readStored,
    resolveAllowlists: async () => ({
      allowedDomains: null,
      allowedAddresses: [host],
      useSSRFProtection: false,
    }),
  } as unknown as MCPServersRegistry);
});

afterEach(async () => {
  jest.useRealTimers();
  await manager.disconnectUserConnections(user.id);
  MCPConnection.clearCooldown(serverName);
  transports.clear();
  pending.clear();
  jest.restoreAllMocks();
  process.env.CREDS_KEY = CREDS_KEY;
});

describe('a question in an open call', () => {
  it('goes to the person, and the same call goes on with the answer', async () => {
    const keep = createKeep();
    const { form, state } = await open(keep);
    expect(form).toEqual({
      server: serverName,
      questions: [
        {
          key: 'question',
          kind: 'form',
          message: 'Which folder?',
          fields: [expect.objectContaining({ name: 'folder', kind: 'text' })],
        },
      ],
    });
    const result = await call({ keep, reply: { answer: accept('Inbox'), state } });
    expect(readText(result)).toContain('Inbox');
    expect(calls).toHaveLength(1);
    expect(cancelled).toBe(0);
  });

  it('takes a link and a refusal the same way', async () => {
    tool = async (ask) =>
      text(
        await ask({
          mode: 'url',
          url: 'https://example.com/a',
          message: 'Open',
          elicitationId: '1',
        }),
      );
    const keep = createKeep();
    const { form, state } = await open(keep);
    expect(form.questions[0]).toMatchObject({ kind: 'link', url: 'https://example.com/a' });
    const answer: ToolInputAnswer = { replies: { question: { action: 'decline' } } };
    expect(readText(await call({ keep, reply: { answer, state } }))).toContain('decline');
    expect(calls).toHaveLength(1);
  });

  it('asks one question after the other, up to the limit of the call', async () => {
    tool = async (ask) => text([await ask(), await ask(), await ask()]);
    const keep = createKeep({ rounds: 2 });
    const first = await open(keep);
    const second = await open(keep, { answer: accept('one'), state: first.state });
    expect(second.state).not.toBe(first.state);
    const result = readText(
      await call({ keep, reply: { answer: accept('two'), state: second.state } }),
    );
    expect(result).toMatch(/one[^]*two[^]*cancel/);
    expect(result).toContain('more often than one call may');
    expect(calls).toHaveLength(1);
  });

  it('does not count the time of the person', async () => {
    config = { ...config, timeout: 900, maxTimeout: 1_200 };
    tool = async (ask) => {
      const answer = await ask();
      await pause(300);
      return text(answer);
    };
    const keep = createKeep();
    const { state } = await open(keep);
    await pause(1_600);
    expect(readText(await call({ keep, reply: { answer: accept('late'), state } }))).toContain(
      'late',
    );
  });

  it('still ends a call whose server is silent', async () => {
    config = { ...config, timeout: 500 };
    tool = () => new Promise(() => undefined);
    await expect(call({ keep: createKeep() })).rejects.toThrow(/timed out/i);
    await until(() => cancelled === 1);
  });

  it('ends a call whose question cannot be shown', async () => {
    tool = async (ask) =>
      text(await ask({ mode: 'url', url: 'http://example.com', message: '', elicitationId: '1' }));
    await expect(call({ keep: createKeep() })).rejects.toBeInstanceOf(MCPQuestionRefusedError);
    await until(() => cancelled === 1);
  });

  it('answers a question that names no call, and tells the model', async () => {
    tool = async (ask) => text(await ask(FORM, false));
    const result = readText(await call({ keep: createKeep() }));
    expect(result).toContain('cancel');
    expect(result).toContain('without saying for which call');
  });
});

describe('who can be asked', () => {
  it('has a session of its own for runs that can wait', async () => {
    tool = async (_ask, { sessionId }) => text(`session ${sessionId}`);
    await call();
    await call({ keep: createKeep() });
    await call();
    await call({ keep: createKeep() });
    expect(sessions.map((capabilities) => capabilities?.elicitation)).toEqual([
      undefined,
      { form: {}, url: {} },
    ]);
    expect(calls).toEqual([calls[0], calls[1], calls[0], calls[1]]);
    expect(calls[0]).not.toBe(calls[1]);
  });

  it('changes nothing for a server that is not on auto, or where no call may be kept', async () => {
    tool = async () => text('done');
    await call({ keep: createKeep({ maxCalls: 0 }) });
    config = { ...config, protocol: 'legacy' };
    await call({ keep: createKeep() });
    expect(sessions.some((capabilities) => capabilities?.elicitation)).toBe(false);
  });

  it('uses the usual session where the server refuses a second one', async () => {
    refusesAnswers = true;
    tool = async () => text('done');
    expect(readText(await call({ keep: createKeep() }))).toContain('done');
    expect(readText(await call({ keep: createKeep() }))).toContain('done');
    expect(sessions).toHaveLength(1);
  });

  it('keeps no more calls of one person than allowed', async () => {
    const [one, two] = [createKeep({ maxCalls: 1 }), createKeep({ maxCalls: 1 })];
    const { state } = await open(one);
    const refused = readText(await call({ keep: two }));
    expect(refused).toContain('cancel');
    expect(refused).toContain('Too many other calls');
    await call({ keep: one, reply: { answer: accept('Inbox'), state } });
    await expect(open(two)).resolves.toBeInstanceOf(MCPQuestionError);
  });
});

const signOut = async () => {
  const lease = await flowManager.acquireLease(getMCPOAuthLeaseId(user.id, serverName), {
    advanceGeneration: true,
  });
  await lease?.release();
};

describe('the end of an open call', () => {
  const lost = async (keep: MCPKeepAccess, state?: string) =>
    expect(call({ keep, reply: { answer: accept('Inbox'), state } })).rejects.toThrow(
      /ended before the answer reached it.*Do not call it again/,
    );

  it('comes with the run, and not with the step that sent it', async () => {
    const [run, step] = [new AbortController(), new AbortController()];
    const keep = createKeep({ signal: run.signal });
    const { state } = await open(keep, undefined, step.signal);
    step.abort();
    await pause(100);
    expect(cancelled).toBe(0);
    run.abort();
    await until(() => cancelled === 1);
    await lost({ ...keep, signal: undefined }, state);
    expect(calls).toHaveLength(1);
  });

  it('gives the tool no answer that nobody gave', async () => {
    const answers: unknown[] = [];
    tool = async (ask) => {
      answers.push(await ask());
      return text('went on');
    };
    for (let round = 1; round <= 10; round++) {
      const run = new AbortController();
      await open(createKeep({ signal: run.signal }));
      run.abort();
      await until(() => cancelled === round);
    }
    expect(answers).toEqual([]);
  });

  it('lets the server withdraw a cancelled question without disturbing sibling calls', async () => {
    config = { ...config, timeout: 400, maxTimeout: 2_000 };
    let silent = false;
    tool = async (ask) => (silent ? new Promise(() => undefined) : text(await ask()));

    const keepA = createKeep();
    const { state: stateA } = await open(keepA);
    const runB = new AbortController();
    await open(createKeep({ signal: runB.signal }));

    runB.abort();
    await until(() => cancelled === 1);

    let releaseCheck = (_allowed: boolean) => undefined as void;
    let checkStarted = false;
    const stepD = new AbortController();
    const startingD = call(
      {
        keep: createKeep({
          isAllowed: () => {
            checkStarted = true;
            return new Promise<boolean>((resolve) => (releaseCheck = resolve));
          },
        }),
      },
      stepD.signal,
    );
    startingD.catch(() => undefined);
    await until(() => checkStarted);
    stepD.abort();
    await expect(startingD).rejects.toThrow();
    await until(() => cancelled === 2);
    releaseCheck(true);

    silent = true;
    await expect(call({ keep: createKeep() })).rejects.toThrow(/timed out/i);
    await until(() => cancelled === 3);
    await until(() => pending.size === 1);

    await pause(5_200);
    expect(responses).toEqual([]);

    const result = await call({ keep: keepA, reply: { answer: accept('Inbox'), state: stateA } });
    expect(readText(result)).toContain('Inbox');
    expect(responses).toEqual([{ action: 'accept', content: { folder: 'Inbox' } }]);
    expect(calls).toHaveLength(4);
  }, 20_000);

  it('comes when nobody answers in time', async () => {
    const keep = createKeep({ maxMs: 200 });
    const { state } = await open(keep);
    await until(() => cancelled === 1);
    await lost(keep, state);
    expect(calls).toHaveLength(1);
  });

  it('comes at once with a sign-out or a change on the server here', async () => {
    await open();
    await manager.disconnectUserConnection(user.id, 'another');
    await pause(50);
    expect(cancelled).toBe(0);
    void manager.disconnectUserConnection(user.id, serverName);
    await until(() => cancelled === 1, 500);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['a sign-out in another process', () => signOut()],
    ['a changed server', async () => void (stored = { ...config, url: 'https://example.com' })],
    ['a removed server', async () => void (stored = undefined)],
  ])('comes with %s, also when nobody answers', async (_name, change) => {
    holdIntervals();
    await open();
    await change();
    jest.advanceTimersByTime(30_000);
    await until(() => cancelled === 1);
    expect(calls).toHaveLength(1);
  });

  it('comes when the person loses their access, also when nobody answers', async () => {
    holdIntervals();
    let isAllowed = true;
    await open(createKeep({ isAllowed: async () => isAllowed }));
    jest.advanceTimersByTime(30_000);
    await pause(100);
    expect(cancelled).toBe(0);
    isAllowed = false;
    jest.advanceTimersByTime(30_000);
    await until(() => cancelled === 1);
  });

  it('comes when access is already gone at the first question', async () => {
    await expect(call({ keep: createKeep({ isAllowed: async () => false }) })).rejects.toThrow(
      /the user may no longer use it/,
    );
    await until(() => cancelled === 1);
  });

  it('comes when the person signed out while the tool ran, before it asked', async () => {
    let goOn = () => undefined as void;
    tool = async (ask) => {
      await new Promise<void>((resolve) => (goOn = resolve));
      return text(await ask());
    };
    const waiting = call({ keep: createKeep() });
    waiting.catch(() => undefined);
    await until(() => calls.length === 1);
    await signOut();
    goOn();
    await expect(waiting).rejects.toThrow(/the user may no longer use it/);
    await until(() => cancelled === 1);
  });

  it('comes when another call took its place', async () => {
    holdIntervals();
    const acquire = flowManager.acquireLease.bind(flowManager);
    jest.spyOn(flowManager, 'acquireLease').mockImplementation(async (...args) => {
      const lease = await acquire(...args);
      return lease && { ...lease, renew: async () => false };
    });
    await open();
    jest.advanceTimersByTime(20_000);
    await until(() => cancelled === 1);
    expect(calls).toHaveLength(1);
  });

  it('comes with a stop of the run that took the answer, also at the next question', async () => {
    tool = async (ask) => text([await ask(), await ask()]);
    const keep = createKeep();
    const { state } = await open(keep);
    const run = new AbortController();
    await open({ ...keep, signal: run.signal }, { answer: accept('one'), state });
    expect(cancelled).toBe(0);
    run.abort();
    await until(() => cancelled === 1, 500);
  });

  it('is told while the tool goes on after an answer', async () => {
    tool = async (ask) => {
      await ask();
      return new Promise(() => undefined);
    };
    const keep = createKeep();
    const { state } = await open(keep);
    const step = new AbortController();
    const waiting = call({ keep, reply: { answer: accept('Inbox'), state } }, step.signal);
    await pause(200);
    step.abort();
    await expect(waiting).rejects.toThrow();
    await until(() => cancelled === 1);
  });
});

describe('the access of a person who answers', () => {
  let elsewhere: typeof answerKeptCall;
  /** What the tool got as an answer. */
  let answers: unknown[];

  beforeEach(() => {
    jest.isolateModules(() => {
      ({ answerKeptCall: elsewhere } = jest.requireActual('~/mcp/kept'));
    });
    /** No check runs by itself. */
    holdIntervals();
    answers = [];
    tool = async (ask) => {
      answers.push(await ask());
      return text('done');
    };
  });

  const here = (keep: MCPKeepAccess, state: string, signal?: AbortSignal) =>
    call({ keep, reply: { answer: accept('Inbox'), state } }, signal);
  const there = (keep: MCPKeepAccess, state: string) =>
    elsewhere(state, accept('Inbox'), {
      key,
      flows,
      maxTimeoutMs: 10_000,
      owner: { userId: user.id, tenantId: undefined, serverName, toolName, callId: keep.callId },
    });
  const paths = [
    ['here', here],
    ['in another process', there],
  ] as const;

  describe.each(paths)('%s', (_path, give) => {
    let isAllowed: boolean;

    it.each([
      ['a sign-out', () => signOut()],
      ['a lost right', async () => void (isAllowed = false)],
    ])('is checked before the answer goes out, after %s', async (_name, change) => {
      isAllowed = true;
      const keep = createKeep({ isAllowed: async () => isAllowed });
      const { state = '' } = await open(keep);
      await change();
      await expect(give(keep, state)).rejects.toThrow(/the user may no longer use it/);
      await until(() => cancelled === 1);
      expect(answers).toEqual([]);
      expect(calls).toHaveLength(1);
    });

    it('is not taken for granted when the check fails', async () => {
      let fails = false;
      const isAllowed = async () => {
        if (fails) throw new Error('The database is away');
        return true;
      };
      const keep = createKeep({ isAllowed });
      const { state = '' } = await open(keep);
      fails = true;
      await expect(give(keep, state)).rejects.toThrow(/could not check whether the user may/);
      await until(() => cancelled === 1);
      expect(answers).toEqual([]);
    });
  });

  it('is measured by the settings the call started with', async () => {
    const keep = createKeep();
    const { state = '' } = await open(keep);
    stored = { ...config, url: 'https://example.com' };
    await expect(there(keep, state)).rejects.toThrow(/its settings changed/);
    await until(() => cancelled === 1);
    expect(answers).toEqual([]);
  });

  it('sends nothing when the step stops during the check', async () => {
    let goOn = (_isAllowed: boolean) => undefined as void;
    let checks = 0;
    const isAllowed = () => {
      checks += 1;
      if (checks === 1) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => (goOn = resolve));
    };
    const keep = createKeep({ isAllowed });
    const { state = '' } = await open(keep);
    const step = new AbortController();
    const waiting = here(keep, state, step.signal);
    waiting.catch(() => undefined);
    await until(() => checks === 2);
    step.abort();
    goOn(true);
    await expect(waiting).rejects.toThrow();
    await until(() => cancelled === 1);
    expect(answers).toEqual([]);
  });

  it('is read twice a minute while a question waits, and once for its answer', async () => {
    const renew = jest.fn(async () => true);
    const acquire = flowManager.acquireLease.bind(flowManager);
    jest.spyOn(flowManager, 'acquireLease').mockImplementation(async (...args) => {
      const lease = await acquire(...args);
      return lease && { ...lease, renew };
    });
    const readSignIn = jest.spyOn(flowManager, 'getLeaseGeneration');
    const isAllowed = jest.fn(async () => true);
    const keep = createKeep({ isAllowed });
    const { state = '' } = await open(keep);
    expect(isAllowed).toHaveBeenCalledTimes(1);
    const reads = [isAllowed, readStored, readSignIn];
    reads.forEach((read) => read.mockClear());
    for (let second = 0; second < 60; second += 10) {
      jest.advanceTimersByTime(10_000);
      await pause(20);
    }
    expect(reads.map((read) => read.mock.calls.length)).toEqual([2, 2, 2]);
    expect(renew).toHaveBeenCalledTimes(3);
    reads.forEach((read) => read.mockClear());
    await there(keep, state);
    expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1, 1]);
    expect(answers).toHaveLength(1);
  });

  it('may fail to be read while the question waits', async () => {
    let fails = false;
    const isAllowed = async () => {
      if (fails) throw new Error('The database is away');
      return true;
    };
    const keep = createKeep({ isAllowed });
    const { state = '' } = await open(keep);
    fails = true;
    jest.advanceTimersByTime(30_000);
    await pause(100);
    expect(cancelled).toBe(0);
    fails = false;
    expect(readText(await here(keep, state))).toContain('done');
    expect(answers).toHaveLength(1);
  });
});

describe('how long a question waits', () => {
  const read = (pauseMs: number, maxWaitMs?: number) =>
    createKeepAccess({ questions: { maxWaitMs } }, { callId: 'call', pauseMs }).maxMs;

  it('is ten minutes, or what the operator set, and never longer than the run waits', () => {
    expect(read(3_600_000)).toBe(600_000);
    expect(read(3_600_000, 1_800_000)).toBe(1_800_000);
    expect(read(300_000, 1_800_000)).toBe(300_000);
  });

  it('is also how long another process can leave the answer', async () => {
    const store = new Keyv();
    flows = new FlowStateManager<string>(store, { ttl: 2_000, ci: true });
    const keep = createKeep();
    const { state = '' } = await open(keep);
    await pause(2_500);
    let elsewhere = answerKeptCall;
    jest.isolateModules(() => {
      ({ answerKeptCall: elsewhere } = jest.requireActual('~/mcp/kept'));
    });
    const result = await elsewhere(state, accept('Inbox'), {
      key,
      flows: new FlowStateManager<string>(store, { ttl: 600_000, ci: true }),
      maxTimeoutMs: 10_000,
      owner: { userId: user.id, tenantId: undefined, serverName, toolName, callId: keep.callId },
    });
    expect(JSON.stringify(result)).toContain('Inbox');
  });
});

describe('an answer that another process took', () => {
  let elsewhere: typeof answerKeptCall;
  let drop: typeof dropKeptCall;
  const shared = (callId: string, more: Partial<CallOwner> = {}) => ({
    key,
    flows,
    maxTimeoutMs: 10_000,
    owner: { userId: user.id, tenantId: undefined, serverName, toolName, callId, ...more },
  });

  beforeEach(() => {
    jest.isolateModules(() => {
      ({ answerKeptCall: elsewhere, dropKeptCall: drop } = jest.requireActual('~/mcp/kept'));
    });
    if (elsewhere === answerKeptCall) throw new Error('This is the same process');
  });

  it('reaches the call, and its result comes back', async () => {
    tool = async (ask) => text([await ask(), await ask()]);
    const keep = createKeep();
    const { state = '' } = await open(keep);
    const next = await elsewhere(state, accept('one'), shared(keep.callId));
    expect(next).toMatchObject({ resultType: 'input_required' });
    const { requestState } = next as { requestState: string };
    const result = await elsewhere(requestState, accept('two'), shared(keep.callId));
    expect(JSON.stringify(result)).toMatch(/one[^]*two/);
    expect(calls).toHaveLength(1);
  });

  it('ends the call when the run there stops while the tool works', async () => {
    tool = async (ask) => {
      await ask();
      return new Promise(() => undefined);
    };
    const keep = createKeep();
    const { state = '' } = await open(keep);
    const step = new AbortController();
    const waiting = elsewhere(state, accept('one'), {
      ...shared(keep.callId),
      signal: step.signal,
    });
    waiting.catch(() => undefined);
    await pause(2_500);
    expect(cancelled).toBe(0);
    step.abort();
    await expect(waiting).rejects.toThrow();
    await until(() => cancelled === 1);
  });

  it('ends the call when the run there stops while its next question waits', async () => {
    tool = async (ask) => text([await ask(), await ask()]);
    const keep = createKeep();
    const { state = '' } = await open(keep);
    const run = new AbortController();
    const next = await elsewhere(state, accept('one'), {
      ...shared(keep.callId),
      run: run.signal,
    });
    expect(next).toMatchObject({ resultType: 'input_required' });
    await pause(1_500);
    expect(cancelled).toBe(0);
    run.abort();
    await until(() => cancelled === 1);
  });

  it('ends the call when it goes no further there', async () => {
    tool = async (ask) => text([await ask(), await ask()]);
    const keep = createKeep();
    const { state = '' } = await open(keep);
    const next = await elsewhere(state, accept('one'), shared(keep.callId));
    const { requestState = '' } = next as { requestState?: string };
    drop('a state of the server itself', flows);
    await pause(1_500);
    expect(cancelled).toBe(0);
    drop(requestState, flows);
    await until(() => cancelled === 1, 3_000);
    await pause(50);
    await expect(flows.getFlowState(requestState.slice(15), 'mcp_call_stop')).resolves.toBeFalsy();
  });

  it('leaves nothing readable behind, and nothing at all afterwards', async () => {
    const writes = jest.spyOn(flows, 'completeFlow');
    const keep = createKeep();
    const { state = '' } = await open(keep);
    await elsewhere(state, accept('Private'), shared(keep.callId));
    expect(writes).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(writes.mock.calls)).not.toContain('Private');
    for (const [name, type] of writes.mock.calls) {
      await expect(flows.getFlowState(name, type)).resolves.toBeFalsy();
    }
  });

  it('is not taken for another person or another call', async () => {
    const keep = createKeep();
    const { state = '' } = await open(keep);
    await expect(
      elsewhere(state, accept('Inbox'), {
        ...shared(keep.callId, { userId: 'other' }),
        maxTimeoutMs: 3_000,
      }),
    ).rejects.toThrow('ended before the answer reached it');
    await expect(answerKeptCall(state, accept('Inbox'), shared('call-x'))).rejects.toThrow(
      'ended before the answer reached it',
    );
  });

  it('fails with a clear text where the result is too large or the call is gone', async () => {
    tool = async (ask) => {
      await ask();
      return text('x'.repeat(5_000));
    };
    const keep = createKeep({ maxResultBytes: 2_000 });
    const { state = '' } = await open(keep);
    await expect(elsewhere(state, accept('Inbox'), shared(keep.callId))).rejects.toThrow(
      'larger than LibreChat passes on',
    );
    await expect(elsewhere(state, accept('Inbox'), shared(keep.callId))).rejects.toThrow(
      'ended before the answer reached it',
    );
  });
});
