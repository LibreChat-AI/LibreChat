import express from 'express';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, request } from 'node:http';
import { Client } from '@modelcontextprotocol/client';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { MCPOptions } from 'librechat-data-provider';
import type { IncomingMessage, Server } from 'node:http';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { ProgramStart } from '~/mcp/types';
import type { ProgramRunner } from './runner';
import { createProgramStarter, PROGRAM_PATHS } from './program';
import { createProgramRunner } from './runner';
import { requireServiceToken } from './intake';

const token = 'service-token-'.repeat(4);
const folder = mkdtempSync(join(tmpdir(), 'programs-'));
const script = join(folder, 'echo.mjs');
/** Leaves its id behind, says what it was given, and answers `echo` with what it got. */
writeFileSync(
  script,
  `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(process.env.FOLDER + '/' + process.pid + '.pid', '');
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let calls = 0;
if (process.argv.includes('noisy')) console.log('starting up\\n{"level":"info"}');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') say({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1' } } });
  if (method !== 'tools/call') return;
  if (params.name === 'exit') process.exit(0);
  calls++;
  const { given = String(calls) } = params.arguments;
  const text = params.name === 'env' ? JSON.stringify({ own: process.env.OWN, args: process.argv.slice(2) }) : given;
  say({ id, result: { content: [{ type: 'text', text }] } });
});`,
);

const program = (rest: object = {}): MCPOptions => ({
  type: 'stdio',
  command: process.execPath,
  args: [script],
  env: { FOLDER: folder },
  ...rest,
});
const servers: Record<string, MCPOptions> = {
  echo: program(),
  noisy: program({ args: [script, 'noisy'] }),
  missing: program({ cwd: join(folder, 'no-such-folder') }),
  remote: { type: 'streamable-http', url: 'https://example.com/mcp' },
  personal: program({
    args: [script, '{{LIBRECHAT_USER_EMAIL}}'],
    env: { FOLDER: folder, OWN: '{{MINE}} {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
    customUserVars: { MINE: { title: 'Mine', description: '' } },
  }),
};

const started = (): number[] => readdirSync(folder).flatMap((name) => parseInt(name, 10) || []);
const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('It did not happen');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const noneLeft = () => until(() => !started().some(isAlive));

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const limits = { programPingMs: 200, programIdleMs: 1000 };
const findUser = jest.fn(async () => ({ email: 'person@example.com' }) as IUser);
let open: Server[];
let runners: ProgramRunner[];
/** The addresses that messages reached, one for each. */
let reached: string[];

async function startHost(times = limits): Promise<string> {
  const runner = createProgramRunner(
    { tokens: [token], ...times },
    { servers: () => servers, findUser },
  );
  const server = createServer(
    express()
      .use((req, _res, next) => {
        reached.push(`${req.method} ${req.socket.localPort} ${req.path}`);
        next();
      })
      .use(requireServiceToken([token]))
      .use(runner.router),
  );
  open.push(server);
  runners.push(runner);
  return listen(server);
}

/** Sends each request to the next of the addresses. `cut` loses the answer to some of them. */
async function startBalancer(urls: string[], cut: (count: number) => boolean = () => false) {
  let count = 0;
  const server = createServer((req, res) => {
    const { hostname, port } = new URL(urls[count % urls.length]);
    const isLost = cut(count++);
    const { method, headers, url: path } = req;
    const next = request({ hostname, port, path, method, headers, agent: false }, (answer) => {
      if (isLost) return void answer.resume().once('end', () => res.destroy());
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    next.once('error', () => res.destroy());
    res.once('close', () => next.destroy());
    req.pipe(next);
  });
  open.push(server);
  return listen(server);
}

const start = (
  url: string,
  serverName: string,
  { user, values = { signIn: {} }, server }: Partial<ProgramStart> = {},
  times = limits,
) => {
  const starter = createProgramStarter({ host: { url, token }, ...times });
  if (!starter) throw new Error('There is a host');
  return starter({ serverName, user, values, server: { command: 'not sent', ...server } });
};

async function connect(...given: Parameters<typeof start>) {
  const client = new Client({ name: 'test', version: '1' });
  const errors: Error[] = [];
  client.onerror = (error) => void errors.push(error);
  await client.connect(start(...given));
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const { content } = await client.callTool({ name, arguments: args });
    return (content as { text: string }[])[0].text;
  };
  return { client, call, errors };
}

beforeEach(() => {
  open = [];
  runners = [];
  reached = [];
  findUser.mockClear();
});
afterEach(async () => {
  await Promise.all(runners.map((runner) => runner.stop()));
  for (const server of open) {
    server.closeAllConnections();
    server.close();
  }
  await noneLeft();
  for (const pid of started()) rmSync(join(folder, `${pid}.pid`));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe('a program in the agent host', () => {
  it('is there without a host only in this process', () => {
    expect(createProgramStarter(undefined)).toBeUndefined();
  });

  it('answers through any replica, in order, also with more than one request takes', async () => {
    const url = await startBalancer([await startHost(), await startHost()]);
    const { call, client } = await connect(url, 'echo');
    const long = 'é'.repeat(1_500_000);
    const texts = [...Array.from({ length: 20 }, (_, index) => `message ${index}`), long];
    expect(await Promise.all(texts.map((given) => call('echo', { given })))).toEqual(texts);
    expect(started()).toHaveLength(1);
    const ports = new Set(
      reached.filter((line) => line.endsWith('messages')).map((line) => line.split(' ')[1]),
    );
    expect(ports.size).toBe(2);
    await client.close();
    expect(started().filter(isAlive)).toEqual([]);
  });

  it('writes a message once when the answer to it was lost', async () => {
    let lost = 0;
    const url = await startBalancer([await startHost()], (count) => count % 3 === 2 && !!++lost);
    const { call, client } = await connect(url, 'echo');
    for (let index = 0; index < 12; index++) {
      expect(await call('echo', { given: `once ${index}` })).toBe(`once ${index}`);
    }
    expect(await call('count')).toBe('13');
    expect(lost).toBeGreaterThan(3);
    await client.close();
  });

  it('gets from the web process only what its settings name', async () => {
    const url = await startHost();
    const { call, client } = await connect(url, 'personal', {
      user: { id: 'person' },
      values: { saved: { MINE: 'a value' }, signIn: { LIBRECHAT_OPENID_ACCESS_TOKEN: 'a token' } },
    });
    expect(JSON.parse(await call('env'))).toEqual({
      own: 'a value a token',
      args: ['person@example.com'],
    });
    expect(findUser.mock.calls).toEqual([['person']]);
    await client.close();
  });

  it.each<[string, string, ProgramStart['values'], string]>([
    ['a name it does not know', 'other', { signIn: {} }, 'no program of this name'],
    ['a name every object has', 'toString', { signIn: {} }, 'no program of this name'],
    ['a server that is no program', 'remote', { signIn: {} }, 'no program of this name'],
    [
      'a sign-in only the web process names',
      'echo',
      { signIn: { LIBRECHAT_OPENID_ACCESS_TOKEN: 'secret' } },
      'different settings',
    ],
    ['a sign-in only the host names', 'personal', { signIn: {} }, 'different settings'],
    [
      'a value that is not listed',
      'echo',
      { saved: { PATH: 'secret' }, signIn: {} },
      'different settings',
    ],
    [
      'one that every object has a property for',
      'echo',
      { saved: { toString: 'secret' }, signIn: {} },
      'different settings',
    ],
    ['one that cannot be started', 'missing', { signIn: {} }, 'could not be started'],
  ])('refuses %s and starts nothing', async (_case, name, values, message) => {
    const url = await startHost();
    const error = await start(url, name, { values })
      .start()
      .catch((reason: Error) => reason);
    expect(error).toMatchObject({
      name: 'ProgramError',
      message: expect.stringContaining(message),
    });
    expect(String(error)).not.toContain('secret');
    expect(started()).toEqual([]);
  });

  it('refuses a caller without the token, and an address that nobody signed', async () => {
    const url = await startHost();
    const post = (headers: Record<string, string>, path: string = PROGRAM_PATHS.open) =>
      fetch(`${url}${path}`, { method: 'POST', headers, body: '{}' });
    expect((await post({})).status).toBe(401);
    const authorization = `Bearer ${token}`;
    const address = Buffer.from('127.0.0.1:1').toString('base64url');
    const forged = { authorization, 'x-librechat-program': `id.${address}.c2lnbmF0dXJl` };
    expect((await post(forged, PROGRAM_PATHS.messages)).status).toBe(403);
    expect((await post({ authorization, 'content-type': 'application/json' })).status).toBe(400);
  });

  it('says that a host is away', async () => {
    await expect(start('http://127.0.0.1:9', 'echo').start()).rejects.toThrow(
      'could not be reached',
    );
  });

  it('skips a line of text, reports what is not a message without quoting it, and goes on', async () => {
    const { call, client, errors } = await connect(await startHost(), 'noisy');
    expect(await call('echo', { given: 'still here' })).toBe('still here');
    expect(errors.map(String)).toEqual([expect.stringContaining('not a message')]);
    await client.close();
  });

  it('applies the size limit of the server', async () => {
    const server = { command: '', maxBufferSize: 5000 };
    const { call, client } = await connect(await startHost(), 'echo', { server });
    const closed = new Promise<void>((resolve) => (client.onclose = resolve));
    await expect(call('echo', { given: 'x'.repeat(9000) })).rejects.toThrow();
    await closed;
  });
});

describe('the end of a program', () => {
  it('leaves none after 50 opens and closes', async () => {
    const url = await startBalancer([await startHost(), await startHost()]);
    for (let round = 0; round < 10; round++) {
      const clients = await Promise.all(Array.from({ length: 5 }, () => connect(url, 'echo')));
      await Promise.all(clients.map(({ client }) => client.close()));
      expect(started().filter(isAlive)).toEqual([]);
    }
    expect(started()).toHaveLength(50);
  });

  it('is reported when it ends by itself, and when its host stops', async () => {
    const url = await startHost();
    for (const stop of [
      (call: (name: string) => Promise<string>) => call('exit'),
      () => runners[0].stop(),
    ]) {
      const { client, call } = await connect(url, 'echo');
      const closed = new Promise<void>((resolve) => (client.onclose = resolve));
      Promise.resolve(stop(call)).catch(() => undefined);
      await closed;
      await noneLeft();
    }
    await expect(start(url, 'echo').start()).rejects.toThrow('could not be reached');
  });

  /** Opens one as the web process does, which then does nothing more. */
  const openRaw = (url: string) =>
    new Promise<{ answer: IncomingMessage; leave: () => void }>((resolve, reject) => {
      const raw = request(new URL(PROGRAM_PATHS.open, url), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      });
      raw.once('error', reject);
      raw.once('response', (answer) => {
        answer.on('error', () => undefined);
        resolve({ answer: answer.resume(), leave: () => raw.destroy() });
      });
      raw.end(JSON.stringify({ server: 'echo', values: { signIn: {} } }));
    });

  it('comes when the web process is cut off, and when it hangs', async () => {
    const url = await startHost();
    const { leave } = await openRaw(url);
    await until(() => started().some(isAlive));
    leave();
    await expect(noneLeft()).resolves.toBeUndefined();
    const hung = await openRaw(url);
    await new Promise((resolve) => hung.answer.once('end', resolve));
    await noneLeft();
    expect(started()).toHaveLength(2);
  });

  it('comes when it was dropped before the first line', async () => {
    const url = await startHost();
    for (let index = 0; index < 5; index++) {
      const transport = start(url, 'echo');
      const opening = transport.start().catch((error: Error) => error);
      await new Promise((resolve) => setTimeout(resolve, index * 15));
      await transport.close?.();
      await opening;
    }
    await expect(noneLeft()).resolves.toBeUndefined();
  });

  it('is reported when its host stops while it is starting', async () => {
    const url = await startHost();
    const { start: begin } = StdioClientTransport.prototype;
    const stopping = jest
      .spyOn(StdioClientTransport.prototype, 'start')
      .mockImplementationOnce(async function (this: StdioClientTransport) {
        const running = begin.call(this);
        void runners[0].stop();
        return running;
      });
    const error = await start(url, 'echo')
      .start()
      .catch((reason: Error) => reason);
    stopping.mockRestore();
    expect(error).toMatchObject({ code: 'program_unavailable' });
    await noneLeft();
  });

  it('does not come to a quiet one that both sides hear of', async () => {
    const { call, client } = await connect(await startHost(), 'echo');
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(await call('echo', { given: 'after a pause' })).toBe('after a pause');
    await client.close();
  });

  it('is noticed when the host hangs', async () => {
    const quiet = { programPingMs: 60_000, programIdleMs: 120_000 };
    const { client } = await connect(await startHost(quiet), 'echo');
    const closed = new Promise<void>((resolve) => (client.onclose = resolve));
    await expect(closed).resolves.toBeUndefined();
  });
});
