/**
 * What `MCPConnection` sends to MCP servers of the older protocol revisions, of 2026-07-28 and of
 * both, for each step of a connection's life. The servers are real programs; see
 * `helpers/revisionServer.mts`.
 *
 * `MCP_REVISION_REPORT=<file>` also writes the times and sizes of every case, and
 * `MCP_REVISION_ROUNDS=<n>` repeats the timed steps, so two versions of the client can be compared.
 */
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { ChildProcess } from 'child_process';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type { MCPOptions } from '~/mcp/types';
import { MCPConnection } from '~/mcp/connection';
import { mcpConfig } from '~/mcp/mcpConfig';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type Transport = 'stdio' | 'streamable-http' | 'sse';
type Revision = 'old' | 'both' | 'new';
type Protocol = NonNullable<MCPOptions['protocol']>;
type Counts = Record<string, number>;

interface Entry {
  event?: 'start' | 'listening' | 'stopped';
  method?: string;
  bytes?: number;
  status?: number;
  port?: number;
  pid?: number;
}

interface Step {
  requests: Counts;
  bytes: number;
  ms: number[];
}

const PROGRAM = join(__dirname, 'helpers', 'revisionServer.mts');
const ROUNDS = Number(process.env.MCP_REVISION_ROUNDS ?? 1);
const TOKEN = 'token-of-the-person';
const QUIET = 150;

const folder = mkdtempSync(join(tmpdir(), 'mcp-revisions-'));
const report: Record<string, Record<string, Step>> = {};
const programs = new Set<ChildProcess>();
const connections = new Set<MCPConnection>();

/** Every health check asks the server, instead of once a minute, and no reconnect is held back. */
beforeEach(() => {
  jest.replaceProperty(mcpConfig, 'CONNECTION_CHECK_TTL', 0);
  jest.replaceProperty(mcpConfig, 'CB_MAX_CYCLES', 1000);
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => T | undefined, limit = 10_000): Promise<T> {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const value = read();
    if (value !== undefined) return value;
    await pause(10);
  }
  throw new Error('Timed out');
}

/** The log of one server, read from where the last step ended. */
function openLog(path: string) {
  let position = 0;
  const all = (): Entry[] =>
    existsSync(path)
      ? readFileSync(path, 'utf8')
          .split('\n')
          .slice(0, -1)
          .map((line): Entry => JSON.parse(line))
      : [];
  return {
    all,
    skip: () => (position = all().length),
    /** What arrived since the last step, once nothing more does. */
    async take(): Promise<Entry[]> {
      let count = -1;
      while (count !== all().length) {
        count = all().length;
        await pause(QUIET);
      }
      const entries = all().slice(position);
      position += entries.length;
      return entries;
    },
  };
}

function count(entries: Entry[]): Counts {
  const counts: Counts = {};
  for (const { method, status } of entries) {
    if (!method) continue;
    const key = status ? `${method} (${status})` : method;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

async function openServer(
  name: string,
  transport: Transport,
  revision: Revision,
  token?: string,
  protocol?: Protocol,
) {
  const path = join(folder, `${name.replace(/\W+/g, '-')}.jsonl`);
  const log = openLog(path);
  const args = [
    PROGRAM,
    ...['--revision', revision, '--log', path],
    ...['--transport', transport === 'streamable-http' ? 'http' : transport],
    ...(token ? ['--token', token] : []),
  ];
  if (transport === 'stdio') {
    const options: MCPOptions = {
      type: 'stdio',
      command: process.execPath,
      args,
      protocol,
    };
    const kill = () => {
      const pid = log
        .all()
        .filter(({ event }) => event === 'start')
        .pop()?.pid;
      if (pid) process.kill(pid);
    };
    return { log, options, restart: async () => kill() };
  }

  let program: ChildProcess;
  let port = 0;
  const start = async () => {
    const before = log.all().length;
    const child = spawn(process.execPath, [...args, '--port', String(port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    program = child;
    programs.add(program);
    let output = '';
    let ended = '';
    const keep = (chunk: Buffer) => {
      output = `${output}${chunk}`.slice(-16_000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.once('error', (error) => (ended ||= error.message));
    /** Unlike `exit`, it comes after the last output. */
    child.once('close', (code, signal) => (ended ||= `ended with ${signal ?? `code ${code}`}`));
    try {
      port = await until(() => {
        if (ended) throw new Error(ended);
        return log
          .all()
          .slice(before)
          .find(({ event }) => event === 'listening')?.port;
      });
    } catch (error) {
      const reason = ended || 'runs, but does not listen';
      throw new Error(`The server "${name}" did not start: ${reason}\n${output}`, { cause: error });
    }
  };
  await start();
  const options: MCPOptions = {
    type: transport,
    url: `http://127.0.0.1:${port}/mcp`,
    protocol,
  };
  const restart = async () => {
    const closed = new Promise((resolve) => program.once('exit', resolve));
    program.kill();
    await closed;
    await start();
  };
  return { log, options, restart };
}

function connect(serverName: string, serverConfig: MCPOptions, token?: string): MCPConnection {
  const oauthTokens: MCPOAuthTokens | null = token
    ? { access_token: token, token_type: 'Bearer', obtained_at: Date.now() }
    : null;
  const connection = new MCPConnection({ serverName, serverConfig, oauthTokens });
  connection.on('error', () => undefined);
  connections.add(connection);
  return connection;
}

const callTool = (connection: MCPConnection, name: string, signal?: AbortSignal) =>
  connection.request(
    { method: 'tools/call', params: { name, arguments: { text: 'hello' } } },
    { signal },
  );

/** Runs one step, notes it in the report and says which requests the server received. */
async function record(
  name: string,
  step: string,
  log: ReturnType<typeof openLog>,
  action: () => Promise<unknown>,
  rounds = 1,
): Promise<Counts> {
  log.skip();
  let requests: Counts = {};
  let bytes = 0;
  const ms: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const start = performance.now();
    await action();
    ms.push(Math.round((performance.now() - start) * 100) / 100);
    const entries = await log.take();
    const counts = count(entries);
    if (round > 0) expect(counts).toEqual(requests);
    requests = counts;
    bytes = entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
  }
  report[name] = { ...report[name], [step]: { requests, bytes, ms } };
  return requests;
}

afterEach(async () => {
  await Promise.all([...connections].map((connection) => connection.dispose()));
  connections.clear();
  for (const program of programs) program.kill();
  programs.clear();
});

afterAll(() => {
  const target = process.env.MCP_REVISION_REPORT;
  if (target) writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
  rmSync(folder, { recursive: true, force: true });
});

describe('MCP protocol revisions', () => {
  const greeting = { initialize: 1, 'notifications/initialized': 1, ping: 1 };
  const question = { 'server/discover': 1 };
  /** The answer to the question also says that the server is well, but here every check asks. */
  const talk = { 'server/discover': 2 };

  const servers: {
    transport: Transport;
    revision: Revision;
    token?: string;
    protocol?: Protocol;
    opened: Counts;
    /** Whether a cancelled call stops at the server. */
    stops: boolean;
    closed: Counts;
  }[] = [];

  for (const token of [undefined, TOKEN]) {
    servers.push(
      {
        transport: 'streamable-http',
        revision: 'old',
        token,
        opened: { ...greeting, GET: 1 },
        stops: true,
        closed: { DELETE: 1 },
      },
      {
        transport: 'streamable-http',
        revision: 'both',
        token,
        opened: { ...greeting, GET: 1 },
        stops: false,
        closed: {},
      },
      {
        transport: 'sse',
        revision: 'old',
        token,
        opened: { ...greeting, GET: 1 },
        stops: true,
        closed: {},
      },
      {
        transport: 'streamable-http',
        revision: 'old',
        token,
        protocol: 'auto',
        opened: { ...question, ...greeting, GET: 1 },
        stops: true,
        closed: { DELETE: 1 },
      },
      {
        transport: 'streamable-http',
        revision: 'both',
        token,
        protocol: 'auto',
        opened: talk,
        stops: true,
        closed: {},
      },
      {
        transport: 'streamable-http',
        revision: 'new',
        token,
        protocol: 'auto',
        opened: talk,
        stops: true,
        closed: {},
      },
      {
        transport: 'sse',
        revision: 'old',
        token,
        protocol: 'auto',
        opened: { ...greeting, GET: 1 },
        stops: true,
        closed: {},
      },
    );
  }
  servers.push(
    {
      transport: 'stdio',
      revision: 'old',
      protocol: 'auto',
      opened: { ...question, ...greeting },
      stops: true,
      closed: {},
    },
    ...(['both', 'new'] as const).map((revision) => ({
      transport: 'stdio' as const,
      revision,
      protocol: 'auto' as const,
      /** The SDK asks a program of its own before it starts the one that stays. */
      opened: { 'server/discover': 2 },
      stops: true,
      closed: {},
    })),
  );
  for (const revision of ['old', 'both'] as const) {
    servers.push({
      transport: 'stdio',
      revision,
      opened: greeting,
      stops: true,
      closed: {},
    });
  }

  it.each(servers)(
    'works with $transport, revision: $revision, token: $token, protocol: $protocol',
    async ({ transport, revision, token, protocol, opened, stops, closed }) => {
      const name = [transport, revision, token && 'token', protocol].filter(Boolean).join(' ');
      const { log, options, restart } = await openServer(
        name,
        transport,
        revision,
        token,
        protocol,
      );
      const isNew = protocol === 'auto' && revision !== 'old';
      /** Then closing the answer cancels the call, and there is no session to lose. */
      const isSessionless = isNew && transport === 'streamable-http';
      const connection = connect(name, options, token);

      expect(await record(name, 'connect', log, () => connection.connect())).toEqual(opened);

      let tools: string[] = [];
      const list = async () => {
        tools = (await connection.fetchTools()).map((tool) => tool.name);
      };
      expect(await record(name, 'list', log, list, ROUNDS)).toEqual({ 'tools/list': 2 });
      expect(tools).toEqual(['echo', 'wait', 'last']);

      const echo = async () =>
        expect((await callTool(connection, 'echo')).content).toEqual([
          { type: 'text', text: 'hello' },
        ]);
      expect(await record(name, 'call', log, echo, ROUNDS)).toEqual({ 'tools/call': 1 });

      const cancel = async () => {
        const controller = new AbortController();
        const before = log.all().length;
        const call = callTool(connection, 'wait', controller.signal);
        await until(() =>
          log
            .all()
            .slice(before)
            .find(({ method }) => method === 'tools/call'),
        );
        controller.abort();
        await expect(call).rejects.toThrow();
      };
      expect(await record(name, 'cancel', log, cancel)).toEqual({
        'tools/call': 1,
        ...(!isSessionless && { 'notifications/cancelled': 1 }),
      });
      expect(log.all().some(({ event }) => event === 'stopped')).toBe(stops);

      await restart();
      if (isSessionless) {
        const check = async () => expect(await connection.isConnected()).toBe(true);
        expect(await record(name, 'restart', log, check)).toEqual(question);
        await echo();
        expect(await record(name, 'close', log, () => connection.dispose())).toEqual(closed);
        return;
      }

      /**
       * No other server is taken for the same one after a restart: the old ones forgot the session,
       * and the stateless one still had the cancelled call open.
       */
      let healthy = false;
      const recover = async () => {
        healthy = await connection.isConnected();
        if (healthy) return;
        if (transport === 'stdio') await connection.connect();
        else await until(() => connection.getConnectionState() === 'connected' || undefined);
      };
      const recovered = await record(name, 'restart', log, recover);
      expect(healthy).toBe(false);
      expect(recovered).toMatchObject(isNew ? talk : { initialize: 1 });
      await echo();

      expect(await record(name, 'close', log, () => connection.dispose())).toEqual(closed);
    },
    60_000,
  );

  it.each<{ transport: Transport; requests: Counts }>([
    { transport: 'streamable-http', requests: { initialize: 1 } },
    { transport: 'stdio', requests: { initialize: 1 } },
  ])(
    'is refused by $transport of 2026-07-28 only',
    async ({ transport, requests }) => {
      const name = `${transport} new`;
      const { log, options } = await openServer(name, transport, 'new');
      const connection = connect(name, options);
      const attempt = () => expect(connection.connect()).rejects.toThrow(/protocol version/i);
      expect(await record(name, 'connect', log, attempt)).toEqual(requests);
    },
    60_000,
  );

  it.each<{ transport: Transport; revision: Revision; protocol?: Protocol; method: string }>([
    { transport: 'streamable-http', revision: 'old', method: 'initialize' },
    { transport: 'streamable-http', revision: 'both', method: 'initialize' },
    { transport: 'streamable-http', revision: 'new', method: 'initialize' },
    { transport: 'sse', revision: 'old', method: 'GET' },
    ...(['old', 'both', 'new'] as const).map((revision) => ({
      transport: 'streamable-http' as const,
      revision,
      protocol: 'auto' as const,
      method: 'server/discover',
    })),
  ])(
    'asks for a sign-in at $transport, revision: $revision, protocol: $protocol',
    async ({ transport, revision, protocol, method }) => {
      const name = `${transport} ${revision} ${protocol} refused`;
      const { log, options } = await openServer(name, transport, revision, TOKEN, protocol);
      const connection = connect(name, options);
      const asked = jest.fn(() => connection.emit('oauthFailed', new Error('Not signed in')));
      connection.on('oauthRequired', asked);
      const attempt = () => expect(connection.connect()).rejects.toThrow();
      expect(await record(name, 'connect', log, attempt)).toEqual({ [`${method} (401)`]: 1 });
      expect(asked).toHaveBeenCalledTimes(1);
    },
    60_000,
  );
});
