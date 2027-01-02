import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { ProgramStart } from '~/mcp/types';
import type { Places } from './places';
import { createServiceStarter, placePrograms, readServicePlace } from './settings';
import { createProgramService } from './service';
import { createPlaces } from './places';
import { PROGRAM_PATHS } from './wire';
import { readLaunch } from './launch';

const token = 'token-of-the-service';
const folder = mkdtempSync(join(tmpdir(), 'service-'));
const tokenFile = join(folder, 'token');
writeFileSync(tokenFile, `${token}\n`);
const script = join(folder, 'where.mjs');
/** Says where it runs and what it was given. */
writeFileSync(
  script,
  `import { createInterface } from 'node:readline';
if (process.argv.includes('--verbose')) {
  await new Promise((resolve) => process.stderr.write('private diagnostic'.repeat(131072), resolve));
}
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') say({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'where', version: '1' } } });
  if (method !== 'tools/call') return;
  const text = JSON.stringify({ env: process.env, folder: process.cwd(), args: process.argv.slice(2) });
  say({ id, result: { content: [{ type: 'text', text }] } });
});`,
);

interface Seen {
  env: Record<string, string>;
  folder: string;
  args: string[];
}

let root: string;
let server: Server;
let places: Places;
let stop: () => Promise<void>;
let warnings: string[];

async function serve(address?: string): Promise<string> {
  const verifiers = [createHash('sha256').update(token).digest('hex')];
  places = createPlaces({ root, separate: false, keepMs: 1000 });
  warnings = [];
  const service = createProgramService({ verifiers, places, warn: (text) => warnings.push(text) });
  stop = service.stop;
  server = createServer(service.app);
  await new Promise<void>((resolve) =>
    address ? server.listen(address, resolve) : server.listen(0, '127.0.0.1', resolve),
  );
  return address ? `unix:${address}` : `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const starterFor = (url: string) => {
  const place = readServicePlace({ url, tokenFile, pingMs: 1000, idleMs: 3000 }, {});
  if (!place) throw new Error('There is a service');
  return createServiceStarter(place);
};

const start = (url: string, given: Partial<ProgramStart> = {}) =>
  starterFor(url)({
    serverName: 'where',
    personal: false,
    values: { signIn: {} },
    server: { command: process.execPath, args: [script], env: { NOT: 'sent' } },
    ...given,
  });

async function ask(url: string, given?: Partial<ProgramStart>): Promise<Seen> {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(start(url, given));
  const { content } = await client.callTool({ name: 'where', arguments: {} });
  await client.close();
  return JSON.parse((content as { text: string }[])[0].text);
}

beforeEach(() => {
  root = mkdtempSync(join(folder, 'root-'));
});
afterEach(async () => {
  await stop();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe('a program in the service', () => {
  it('can finish writing a large stderr pipe before answering without logging its contents', async () => {
    const url = await serve();
    const server = {
      command: process.execPath,
      args: [script, '--verbose'],
      stderr: 'pipe' as const,
    };
    const seen = await ask(url, { server });
    expect(seen.args).toEqual(['--verbose']);
    expect(warnings.join('\n')).toContain('stderr');
    expect(warnings.join('\n')).not.toContain('private diagnostic');
  });

  it('gets the command, its own variables, and nothing of the process that asks', async () => {
    process.env.ONLY_HERE = 'a secret';
    const args = [script, '--flag'];
    const { env, ...seen } = await ask(await serve(), {
      env: { OWN: 'a value' },
      server: { command: process.execPath, args, env: { ONLY_HERE: 'a secret' } },
    });
    delete process.env.ONLY_HERE;
    expect(seen.args).toEqual(['--flag']);
    expect(env).toMatchObject({ OWN: 'a value', PATH: expect.any(String) });
    expect(env).not.toHaveProperty('ONLY_HERE');
    expect(env.HOME).not.toBe(homedir());
    expect(seen.folder.endsWith(env.HOME.split(/[\\/]/).slice(-1)[0])).toBe(true);
    expect(existsSync(env.TMPDIR)).toBe(true);
  });

  it('has one folder for everybody, and one for each person whose values it gets', async () => {
    const url = await serve();
    const homeOf = async (given?: Partial<ProgramStart>) => (await ask(url, given)).env.HOME;
    const [one, two] = [{ id: 'person-one' }, { id: 'person-two' }];
    const shared = await homeOf();
    expect(await homeOf({ user: one })).toBe(shared);
    const own = await homeOf({ user: one, personal: true });
    expect(own).not.toBe(shared);
    expect(await homeOf({ user: one, personal: true })).toBe(own);
    expect(await homeOf({ user: two, personal: true })).not.toBe(own);
    expect(await homeOf({ user: one, personal: true, serverName: 'other' })).not.toBe(own);
    expect(own).not.toContain('person-one');
  });

  it('is asked for with a token', async () => {
    const url = await serve();
    const post = (headers: Record<string, string>) =>
      fetch(`${url}${PROGRAM_PATHS.open}`, { method: 'POST', headers, body: '{}' });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: 'Bearer another' })).status).toBe(401);
    const right = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    expect((await post(right)).status).toBe(400);
    expect((await fetch(`${url}/readyz`)).status).toBe(200);
  });

  it('says that it could not be started, and quotes nothing in the log', async () => {
    const url = await serve();
    const server = { command: process.execPath, cwd: join(folder, 'private-name') };
    await expect(start(url, { server }).start()).rejects.toThrow(
      'could not be started, see the log of the program service',
    );
    expect(warnings).toEqual([expect.stringContaining('program_not_started')]);
    expect(warnings[0]).not.toContain('private-name');
  });

  it('is reached through a socket as well', async () => {
    const name = `programs-${process.pid}`;
    const url = await serve(process.platform === 'win32' ? `//./pipe/${name}` : join(root, name));
    expect((await ask(url)).args).toEqual([]);
  });
});

describe('a program with a user of its own', () => {
  beforeEach(() => serve());

  it('is found from its folder, also where its PATH names one inside of it', () => {
    const place = { folder: root, user: 10_000 };
    const fileOf = (command: string, PATH: string, cwd = folder): string =>
      JSON.parse(readLaunch({ command, cwd, env: { PATH } }, place).env?.LIBRECHAT_PROGRAM ?? '')
        .file;
    chmodSync(script, 0o755);
    for (const PATH of ['.', '', `nowhere${delimiter}.`, folder]) {
      expect(fileOf('where.mjs', PATH)).toBe(script);
    }
    expect(fileOf('./where.mjs', 'nowhere')).toBe(script);
    expect(() => fileOf('where.mjs', '.', root)).toThrow('There is no such command');
  });
});

describe('the folders', () => {
  it('of persons are deleted once nobody used them for a while', async () => {
    await serve();
    const old = new Date(Date.now() - 5000);
    for (const person of [undefined, 'left', 'back', 'here']) {
      const { folder: used } = await places.enter('where', person);
      if (person !== 'here') await places.leave('where', person);
      if (person !== 'back') utimesSync(used, old, old);
    }
    expect(readdirSync(root)).toHaveLength(4);
    await places.clean();
    expect(readdirSync(root)).toHaveLength(3);
    await places.leave('where', 'here');
  });
});

describe('where programs run', () => {
  const host = { host: { url: 'http://host', token }, programPingMs: 1000, programIdleMs: 3000 };
  const url = 'http://programs:3082';

  beforeEach(() => serve());

  it('is this process without settings, then the agent host, then the service', () => {
    expect(placePrograms(undefined, undefined, {})).toBeUndefined();
    expect(placePrograms(undefined, host, {})?.place).toBe('agent host');
    expect(placePrograms({}, host, {})?.place).toBe('program service');
    expect(placePrograms(undefined, host, { MCP_PROGRAMS_URL: url })?.place).toBe(
      'program service',
    );
    const off = { MCP_PROGRAMS_URL: url, MCP_PROGRAMS: '0' };
    const undecided = { MCP_PROGRAMS_URL: url, MCP_PROGRAMS: 'undecided' };
    expect(placePrograms(undefined, undefined, off)).toBeUndefined();
    expect(placePrograms(undefined, undefined, undecided)).toBeUndefined();
  });

  it('is what librechat.yaml says before the variables', () => {
    const env = { MCP_PROGRAMS_URL: url, MCP_PROGRAMS_TOKEN_FILE: tokenFile };
    expect(readServicePlace(undefined, env)).toMatchObject({ url, pingMs: 15000, idleMs: 45000 });
    expect(readServicePlace({ url: 'unix:/other' }, env)?.url).toBe('unix:/other');
    expect(readServicePlace(undefined, env)?.token()).toBe(token);
    expect(() => readServicePlace(undefined, { MCP_PROGRAMS_URL: 'programs' })).toThrow(
      'MCP_PROGRAMS_URL',
    );
  });

  it('waits for a token that is not there yet', async () => {
    const place = readServicePlace({ url, tokenFile: join(folder, 'later') }, {});
    if (!place) throw new Error('There is a service');
    const transport = createServiceStarter(place)({
      serverName: 'where',
      personal: false,
      values: { signIn: {} },
      server: { command: 'node' },
    });
    await expect(transport.start()).rejects.toThrow('could not be reached');
  });
});
