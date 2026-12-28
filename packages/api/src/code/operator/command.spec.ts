import yaml from 'js-yaml';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultAgentCapabilities } from 'librechat-data-provider';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { CodeSetupDependencies } from './command';
import type { Sessions } from './plan';
import { runCodeSetupCommand } from './command';

const SECRET = 'administrator-secret-0123456789abcdef';
const SIGNED = 'signed-token-0123456789';
const FLAGS = ['--code-api', 'https://code.example.com/v1', '--limit', 'run'];
const BROWSER = [...FLAGS, '--browser', 'on', '--instance', 'https://chat.example.com/'];

interface CodeApi {
  token?: string;
  /** How Code API answers a token LibreChat signed, and any other one. */
  trust?: [signed: number, unknown: number];
  recovery?: boolean;
  dynamic?: boolean;
  requests: string[];
}

function codeApi(api: CodeApi): NonNullable<CodeSetupDependencies['fetchImpl']> {
  const { token = SECRET, recovery = true, dynamic = true, trust = [200, 401], requests } = api;
  return async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.endsWith('/v1/health')) return new Response('OK');
    const sent = new Headers(init?.headers).get('Authorization');
    if (url.endsWith('/workspace-tools/capabilities')) {
      return new Response(null, { status: trust[sent === `Bearer ${SIGNED}` ? 0 : 1] });
    }
    if (sent !== `Bearer ${token}`) return Response.json({ error: 'no' }, { status: 401 });
    if (url.endsWith('/enrollments/capabilities')) {
      return recovery && dynamic
        ? Response.json({ browserEnrollmentVersion: 1, serverId: 'https://code.example.com' })
        : Response.json({ error: 'Browser enrollment is disabled' }, { status: 404 });
    }
    const error = dynamic ? 'Invalid bridge worker principal binding' : 'Invalid bridge worker ID';
    return Response.json({ error }, { status: 400 });
  };
}

let folder: string;
let configPath: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'setup-code-'));
  configPath = join(folder, 'librechat.yaml');
});

afterEach(() => rm(folder, { recursive: true, force: true }));

async function run(argv: string[], options: Partial<CodeSetupDependencies & CodeApi> = {}) {
  const lines: string[] = [];
  const requests: string[] = [];
  const code = await runCodeSetupCommand(argv, {
    configPath,
    interactive: false,
    container: false,
    readSecret: (name) => (name === 'CODE_BRIDGE_ADMIN_TOKEN' ? SECRET : undefined),
    signingEnabled: () => true,
    assertSigningReady: () => undefined,
    signToken: async () => SIGNED,
    fetchImpl: codeApi({ ...options, requests }),
    ask: () => Promise.reject(new Error('asked')),
    write: (line) => lines.push(line),
    ...options,
  });
  const output = lines.join('\n');
  expect(output).not.toContain(SECRET);
  expect(output).not.toContain(SIGNED);
  return { code, output, requests };
}

async function sessions(): Promise<Sessions> {
  const root = yaml.load(await readFile(configPath, 'utf8')) as {
    endpoints: { agents: { statefulCodeSessions: Sessions } };
  };
  return root.endpoints.agents.statefulCodeSessions;
}

it('sets up a file from nothing, then finds nothing left to do', async () => {
  const first = await run([...BROWSER, '--yes']);
  expect(first).toMatchObject({ code: 0 });
  expect(await sessions()).toEqual({
    allowedEnvironments: ['user', 'agent-user', 'conversation'],
    principalWorkers: {
      enabled: true,
      browserSetup: { enabled: true, instance: 'https://chat.example.com' },
    },
    environments: [
      {
        id: 'personal-computers',
        name: 'Personal computers',
        type: 'attached',
        baseURL: 'https://code.example.com/v1',
        owner: 'deployment',
        pairing: { allowPrincipalWorkers: true, tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN' },
        configSchema: {
          permissions: {
            fileWrite: { allowed: ['ask', 'allow', 'deny'], default: 'ask' },
            commandExecution: { allowed: ['ask', 'allow', 'deny'], default: 'ask' },
          },
        },
      },
    ],
  });
  const written = await readFile(configPath, 'utf8');
  expect((await run([...BROWSER, '--yes'])).output).toContain('already has these settings');
  expect((await run(['--check'])).output).toContain('People can connect their computers.');
  expect(await readFile(configPath, 'utf8')).toBe(written);
  expect(await readdir(folder)).toEqual(['librechat.yaml']);
});

describe('approval in the browser without a setting of its own', () => {
  const publicURL = 'https://chat.example.com/';

  it('is on at the public address, and adds nothing to the file', async () => {
    const { code, output } = await run([...FLAGS, '--yes'], { publicURL });
    expect(code).toBe(0);
    expect(output).toContain('approve computers in the browser at https://chat.example.com.');
    expect((await sessions()).principalWorkers).toEqual({ enabled: true });
  });

  it.each<[string, Partial<CodeSetupDependencies & CodeApi>, string]>([
    ['no public address', {}, 'DOMAIN_CLIENT is not set'],
    ['http', { publicURL: 'http://chat.example.com' }, 'DOMAIN_CLIENT is not an https:// address'],
    ['an older Code API', { publicURL, recovery: false }, 'NOTE   Code API is not ready'],
  ])('is only a note when it cannot work: %s', async (_name, options, message) => {
    const { code, output } = await run([...FLAGS, '--yes'], options);
    expect(code).toBe(0);
    expect(output).toContain(message);
    expect(output).toContain('browserSetup.enabled to false');
    expect(output).not.toContain('TO DO');
  });

  it('is switched off with --browser off, and stays off', async () => {
    await run([...FLAGS, '--browser', 'off', '--yes'], { publicURL });
    const again = await run([...FLAGS, '--yes'], { publicURL });
    expect(again.output).toContain('already has these settings');
    expect(again.output).not.toContain('in the browser at');
    expect((await sessions()).principalWorkers?.browserSetup).toEqual({ enabled: false });
  });
});

it('only looks with --check', async () => {
  await writeFile(configPath, 'version: 1.3.0\n');
  const { code, output, requests } = await run(['--check']);
  expect(code).toBe(1);
  expect(output).toContain('does not let people connect computers yet');
  expect(requests).toEqual([]);
  expect(await readdir(folder)).toEqual(['librechat.yaml']);
  expect(await readFile(configPath, 'utf8')).toBe('version: 1.3.0\n');
});

it('shows the change and writes nothing without a yes', async () => {
  await writeFile(configPath, 'version: 1.3.0\n');
  const { code, output } = await run(FLAGS);
  expect(code).toBe(1);
  expect(output).toContain('+ endpoints:');
  expect(output).toContain('Add --yes to write it.');
  expect(await readFile(configPath, 'utf8')).toBe('version: 1.3.0\n');
});

it('asks, offers the current answers, and keeps a backup', async () => {
  const source = '# ours\nversion: 1.3.0\nendpoints:\n  agents:\n    recursionLimit: 50 # calm\n';
  await writeFile(configPath, source);
  const answers = ['code.example.com', 'https://code.example.com/v1/', 'yes', '', '2', 'yes'];
  const asked: string[] = [];
  const { code, output } = await run([], {
    interactive: true,
    publicURL: 'https://chat.example.com',
    ask: async (question) => {
      asked.push(question);
      return answers.shift() ?? '';
    },
  });
  expect(code).toBe(0);
  expect(asked).toHaveLength(6);
  expect(output).toContain('must start with https://');
  const { environments, principalWorkers } = await sessions();
  expect(principalWorkers?.browserSetup?.instance).toBe('https://chat.example.com');
  expect(environments?.[0].configSchema?.permissions?.commandExecution).toEqual({
    allowed: ['deny'],
    default: 'deny',
  });
  expect(await readFile(configPath, 'utf8')).toContain('    recursionLimit: 50 # calm\n');
  const backup = (await readdir(folder)).find((name) => name.endsWith('.bak'));
  expect(await readFile(join(folder, backup ?? ''), 'utf8')).toBe(source);
});

it('keeps the other environments and the rules an admin wrote', async () => {
  const rules = { fileWrite: { allowed: ['allow'], default: 'allow' } };
  const managed = {
    id: 'managed',
    name: 'Managed',
    type: 'managed',
    baseURL: 'https://m.example.com/v1',
    default: true,
  };
  const own = {
    id: 'team',
    name: 'Team',
    type: 'attached',
    baseURL: 'https://code.example.com/v1',
    pairing: { allowPrincipalWorkers: true, tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN' },
    configSchema: { permissions: rules, limits: { maxCommandTimeoutMs: 60000 } },
  };
  const statefulCodeSessions = {
    allowedEnvironments: ['user'],
    principalWorkers: { maxPerUser: 2 },
    environments: [managed, own],
  };
  await writeFile(
    configPath,
    yaml.dump({ version: '1.3.0', endpoints: { agents: { statefulCodeSessions } } }),
  );
  const { code } = await run([...FLAGS, '--yes']);
  expect(code).toBe(0);
  expect(await sessions()).toEqual({
    allowedEnvironments: ['user'],
    principalWorkers: { maxPerUser: 2, enabled: true },
    environments: [managed, own],
  });
});

it.each([
  ['a wrong secret', { token: 'another-secret' }, 'Code API refused the admin secret.'],
  ['no recovery address', { recovery: false }, 'RECOVERY_SERVER_ID=https://code.example.com and'],
  ['dynamic workers off', { dynamic: false }, 'CODEAPI_BRIDGE_DYNAMIC_WORKERS=true'],
  ['no secret', { readSecret: () => undefined }, 'CODE_BRIDGE_ADMIN_TOKEN is not set.'],
  ['a short secret', { token: 'short', readSecret: () => 'short' }, 'is too short.'],
  ['an unknown signing key', { trust: [401, 401] }, 'refuses the requests LibreChat signs'],
  ['nobody checked', { trust: [200, 200] }, 'remove LOCAL_MODE=true'],
  ['an older Code API', { trust: [404, 401] }, 'answered 404 when asked'],
  ['a failing Code API', { trust: [503, 503] }, 'answered 503 when asked'],
  ['half an answer', { trust: [200, 429] }, 'answered 429 when asked'],
  ['unsigned requests', { signingEnabled: () => false }, 'CODEAPI_JWT_ENABLED=true'],
  [
    'a bad signing key',
    {
      assertSigningReady: () => {
        throw new Error('key: abc');
      },
    },
    'cannot be used',
  ],
  ['no answer', { fetchImpl: () => Promise.reject(new Error('down')) }, 'does not answer'],
] satisfies [string, Partial<CodeSetupDependencies & CodeApi>, string][])(
  'names what is missing: %s',
  async (_name, options, message) => {
    await run([...BROWSER, '--yes']);
    const { code, output } = await run(['--check'], options);
    expect(code).toBe(1);
    expect(output).toContain(message);
    expect(output).not.toContain('key: abc');
  },
);

it('says that localhost is the container itself in Docker', async () => {
  await writeFile(configPath, 'version: 1.3.0\n');
  const { output } = await run(['--code-api', 'http://localhost:3112/v1', '--yes'], {
    container: true,
    fetchImpl: () => Promise.reject(new Error('down')),
  });
  expect(output).toContain('In Docker, localhost is this container.');
});

it.each([
  ['ENOTFOUND', '(ENOTFOUND)'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'Its certificate is not trusted here.'],
])('says why Code API cannot be reached: %s', async (code, message) => {
  await writeFile(configPath, 'version: 1.3.0\n');
  const { output } = await run([...FLAGS, '--yes'], {
    fetchImpl: () =>
      Promise.reject(new TypeError('fetch failed: secret-detail', { cause: { code } })),
  });
  expect(output).toContain(message);
  expect(output).not.toContain('secret-detail');
});

it('gives a Docker command that also works in the image that starts in /app/api', async () => {
  const { output } = await run(['--help']);
  expect(output).toContain('npm --prefix /app run setup-code');
});

describe('the capability agents need to use a connected computer', () => {
  async function capabilities(): Promise<string[] | undefined> {
    const root = yaml.load(await readFile(configPath, 'utf8')) as {
      endpoints: { agents: { capabilities?: string[] } };
    };
    return root.endpoints.agents.capabilities;
  }

  it('starts from the list LibreChat uses when the file has none', async () => {
    await writeFile(configPath, 'version: 1.3.0\n');
    const { code, output } = await run([...FLAGS, '--yes']);
    expect(code).toBe(0);
    expect(output).toContain('still marks it as experimental');
    expect(await capabilities()).toEqual([...defaultAgentCapabilities, 'stateful_code_sessions']);
  });

  it.each([
    [
      'one line',
      '["execute_code", "tools"] # ours',
      '["execute_code", "tools", stateful_code_sessions] # ours',
    ],
    [
      'one per line',
      '\n      - execute_code\n      - tools # ours\n    recursionLimit: 50',
      '\n      - execute_code\n      - tools # ours\n      - stateful_code_sessions\n    recursionLimit: 50',
    ],
  ])('adds to the list an admin wrote: %s', async (_name, before, after) => {
    const file = (list: string) =>
      `version: 1.3.0\nendpoints:\n  agents:\n    # keep\n    capabilities: ${list}\n`.replace(
        ': \n',
        ':\n',
      );
    await writeFile(configPath, file(before));
    expect((await run([...FLAGS, '--yes'])).code).toBe(0);
    expect(await readFile(configPath, 'utf8')).toContain(file(after).split('agents:\n')[1]);
    const again = await run([...FLAGS, '--yes']);
    expect(again.output).toContain('already has these settings');
    expect(again.output).not.toContain('experimental');
  });

  it('shows what to paste when the list has no entries to add to', async () => {
    const source = 'version: 1.3.0\nendpoints:\n  agents:\n    capabilities: []\n';
    await writeFile(configPath, source);
    const { code, output } = await run([...FLAGS, '--yes']);
    expect(code).toBe(1);
    expect(output).toContain('      - stateful_code_sessions');
    expect(await readFile(configPath, 'utf8')).toBe(source);
  });

  it('is reported by --check', async () => {
    await run([...FLAGS, '--yes']);
    const source = await readFile(configPath, 'utf8');
    await writeFile(configPath, source.replace('      - stateful_code_sessions\n', ''));
    const { code, output } = await run(['--check']);
    expect(code).toBe(1);
    expect(output).toContain('add to endpoints.agents.capabilities: stateful_code_sessions');
  });
});

it('does not write over a file that changed while it asked', async () => {
  await writeFile(configPath, 'version: 1.3.0\n');
  const { code } = await run(FLAGS, {
    interactive: true,
    ask: async (question) => {
      if (!question.startsWith('Write')) return 'no';
      await writeFile(configPath, 'version: 1.3.0\ncache: true\n');
      return 'yes';
    },
  });
  expect(code).toBe(2);
  expect(await readFile(configPath, 'utf8')).toBe('version: 1.3.0\ncache: true\n');
});

it('prints the block for a file this account may not change', async () => {
  await writeFile(configPath, 'version: 1.3.0\n');
  await chmod(configPath, 0o444);
  const { code, output } = await run([...FLAGS, '--yes']);
  await chmod(configPath, 0o644);
  expect(code).toBe(1);
  expect(output).toContain('may not change librechat.yaml');
  expect(output).toContain('allowPrincipalWorkers: true');
  expect(await readFile(configPath, 'utf8')).toBe('version: 1.3.0\n');
  expect(await readdir(folder)).toEqual(['librechat.yaml']);
});

it('prints the block instead of writing where a file would be lost or is downloaded', async () => {
  const container = await run([...FLAGS, '--yes'], { container: true });
  expect(container.code).toBe(1);
  expect(container.output).toContain('allowPrincipalWorkers: true');
  expect(await readdir(folder)).toEqual([]);
  const fetchImpl = codeApi({ requests: [] });
  const remote = await run([...FLAGS, '--yes'], {
    configPath: 'https://files.example.com/librechat.yaml',
    fetchImpl: async (input, init) =>
      String(input).includes('files.') ? new Response('version: 1.3.0\n') : fetchImpl(input, init),
  });
  expect(remote.code).toBe(1);
  expect(remote.output).toContain('LibreChat downloads librechat.yaml');
});

it('names the place of a mistake in the file, never the value', async () => {
  await writeFile(configPath, 'version: 1.3.0\nendpoints:\n  agents:\n    recursionLimit: hush\n');
  const { code, output } = await run([...FLAGS, '--yes']);
  expect(code).toBe(1);
  expect(output).toContain('endpoints.agents.recursionLimit');
  expect(output).not.toContain('hush');
});

it.each([
  [['--nope']],
  [['--code-api', 'http://code.example.com/v1']],
  [['--code-api', 'https://user:pass@code.example.com/v1']],
  [[...FLAGS, '--browser', 'maybe']],
  [[...FLAGS, '--browser', 'on']],
  [['--limit', 'root', '--code-api', 'https://code.example.com/v1']],
])('refuses a wrong option before it writes: %j', async (argv) => {
  expect((await run([...argv, '--yes'])).code).toBe(2);
  expect(await readdir(folder)).toEqual([]);
});

it('keeps an address that differs only by a slash, and settings nobody asked to change', async () => {
  await run([...FLAGS, '--yes']);
  const source = (await readFile(configPath, 'utf8')).replace('.com/v1', '.com/v1/');
  await writeFile(configPath, source);
  const { output } = await run([...FLAGS, '--yes']);
  expect(output).toContain('already has these settings');
  expect(await readFile(configPath, 'utf8')).toBe(source);
});

it('keeps the configured pairing secret with its existing Code API address', async () => {
  expect((await run([...FLAGS, '--yes'])).code).toBe(0);
  const source = await readFile(configPath, 'utf8');

  const result = await run(['--code-api', 'https://another-code.example.com/v1', '--yes']);

  expect(result.code).toBe(2);
  expect(result.requests).toEqual([]);
  expect(await readFile(configPath, 'utf8')).toBe(source);
});
