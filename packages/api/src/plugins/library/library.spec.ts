import os from 'node:os';
import JSZip from 'jszip';
import { Keyv } from 'keyv';
import path from 'node:path';
import mongoose from 'mongoose';
import { AxiosError } from 'axios';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { promises as fs, createReadStream } from 'node:fs';
import {
  FileSources,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionBits,
} from 'librechat-data-provider';
import {
  logger,
  RoleBits,
  AppService,
  createModels,
  createMethods,
  SystemCapabilities,
} from '@librechat/data-schemas';
import type { PluginDetail, PluginPreview } from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { PluginCaller, PluginOutcome, PluginServiceDeps } from './service';
import type { ArtifactStorageStrategy } from '~/exhibit/store';
import type { SignInCleanerDeps } from './signins';
import type { PackageRequest } from './read';
import { cleanupMCPServerOAuth, MCPOAuthRevocationError } from '~/mcp/oauth/cleanup';
import { createArtifactStore } from '~/exhibit/store';
import { MCPOAuthHandler } from '~/mcp/oauth/handler';
import { MCPTokenStorage } from '~/mcp/oauth/tokens';
import { FlowStateManager } from '~/flow/manager';
import { createPluginService } from './service';
import { createSignInCleaner } from './signins';
import { createPluginCleaner } from './clear';
import { pluginGrantOwner } from './ids';

const COMMIT = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const LINK = 0o120777;
const id = () => new mongoose.Types.ObjectId().toString();

type Files = Record<string, string | { text: string; mode: number }>;

const manifest = (name = 'kit', rest: Record<string, unknown> = {}) =>
  JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
    name,
    version: '1.2.0',
    description: 'Tools for reports',
    ...rest,
  });
const skill = (name: string, more = '', text = 'Write it well.') =>
  `---\nname: ${name}\ndescription: Writes a ${name}\n${more}---\n${text}\n`;
const servers = (entries: Record<string, unknown>) =>
  JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
    mcpServers: entries,
  });
const basic: Files = {
  'plugin.json': manifest(),
  'skills/report/SKILL.md': skill('report'),
};

/** A real archive; with `commit`, wrapped and marked the way GitHub makes them. */
function zip(files: Files, commit?: string): Promise<Buffer> {
  const archive = new JSZip();
  for (const [name, file] of Object.entries(files)) {
    const { text, mode } = typeof file === 'string' ? { text: file, mode: 0o644 } : file;
    archive.file(commit ? `repo-${commit}/${name}` : name, text, {
      unixPermissions: mode,
      createFolders: false,
    });
  }
  return archive.generateAsync({ type: 'nodebuffer', platform: 'UNIX', comment: commit });
}

let root: string;
let config: AppConfig;
let db: AllMethods;
let server: MongoMemoryServer;
const download = jest.fn<Promise<Buffer>, [string, number, number]>();
const hasCapability = jest.fn(async (_user: unknown, _capability: string) => false);
const errors = jest.fn();

const onDisk = (filepath: string) => path.join(root, filepath.replace('/uploads/', ''));
const disk = {
  saveBuffer: jest.fn(async ({ userId, fileName, buffer }) => {
    await fs.mkdir(path.join(root, userId), { recursive: true });
    await fs.writeFile(path.join(root, userId, fileName), buffer);
    return `/uploads/${userId}/${fileName}`;
  }),
  getDownloadStream: jest.fn(async (_req, filepath) => createReadStream(onDisk(filepath))),
  deleteFile: jest.fn(async (_req, { filepath }) => fs.rm(onDisk(filepath), { force: true })),
} satisfies ArtifactStorageStrategy;
const store = createArtifactStore({
  getFileStrategy: () => FileSources.local,
  getStrategyFunctions: () => disk,
});

const roles: Partial<Record<AccessRoleIds, number>> = {
  [AccessRoleIds.PLUGIN_VIEWER]: RoleBits.VIEWER,
  [AccessRoleIds.PLUGIN_EDITOR]: RoleBits.EDITOR,
  [AccessRoleIds.PLUGIN_OWNER]: RoleBits.OWNER,
};
const grantPermission: PluginServiceDeps['grantPermission'] = async (grant) =>
  db.grantPermission(
    grant.principalType,
    grant.principalId,
    grant.resourceType,
    grant.resourceId,
    roles[grant.accessRoleId] ?? 0,
    grant.grantedBy,
  );
/** Stands in for the part that asks the provider, with the real tokens. */
const deleteSignIn: SignInCleanerDeps['uninstallOAuthMCP'] = async (userId, key) => {
  const identifier = key.replace('mcp_', 'mcp:');
  for (const [type, end] of [
    ['mcp_oauth_client', ':client'],
    ['mcp_oauth', ''],
    ['mcp_oauth_refresh', ':refresh'],
  ]) {
    await db.deleteTokens({ userId, type, identifier: `${identifier}${end}` });
  }
};
const uninstall = jest.fn(deleteSignIn);
const disconnect = jest.fn(async (_userId: string, _serverName: string) => undefined);
const invalidateTools = jest.fn(
  async (_holder: { userId: string; serverName: string }) => undefined,
);
const refusals = jest.fn();
const clearSignIns: PluginServiceDeps['clearSignIns'] = (...input) =>
  createSignInCleaner({
    disconnect,
    invalidateTools,
    logger: { warn: refusals },
    uninstallOAuthMCP: uninstall,
    resolveAllowlists: async () => ({}),
    findHolders: db.findMCPServerOAuthTokenUserIds,
  })(...input);
const service = (overrides: Partial<PluginServiceDeps> = {}) =>
  createPluginService({
    db,
    store,
    download,
    hasCapability,
    grantPermission,
    findServers: async () => ({}),
    clearSignIns,
    logger: { error: errors },
    ...overrides,
  });

const caller = (user = id()): PluginCaller => ({ config, user: { id: user, role: 'USER' } });
const share = (pluginId: string, to: PluginCaller, role = AccessRoleIds.PLUGIN_VIEWER) =>
  grantPermission({
    principalType: PrincipalType.USER,
    principalId: to.user.id,
    resourceType: ResourceType.PLUGIN,
    resourceId: pluginId,
    accessRoleId: role,
    grantedBy: to.user.id,
  });

function value<T>(outcome: PluginOutcome<T>): T {
  if (!outcome.ok) {
    throw new Error(JSON.stringify(outcome.error));
  }
  return outcome.value;
}
const codeOf = <T>(outcome: PluginOutcome<T>) => (outcome.ok ? 'ok' : outcome.error.code);

async function look(who: PluginCaller, input: PackageRequest): Promise<PluginPreview> {
  const shown = value(await service().preview(who, input));
  if (shown.type === 'choices') {
    throw new Error('There are several plugins');
  }
  return shown;
}
async function add(who: PluginCaller, files: Files = basic): Promise<PluginDetail> {
  const origin = { file: await zip(files) };
  const { checksum } = await look(who, { origin });
  return value(await service().add(who, { origin, checksum }));
}
async function update(who: PluginCaller, pluginId: string, files: Files) {
  const origin = { file: await zip(files) };
  const { checksum } = await look(who, { origin });
  return service().update(who, pluginId, { origin, checksum });
}
const stored = async () =>
  (await fs.readdir(root, { recursive: true })).filter((name) => name.endsWith('.zip'));
const records = ['Plugin', 'PluginVersion', 'PluginInstall', 'AclEntry'];
const signIns = async () =>
  (await mongoose.models.Token.find({}, { userId: 1, identifier: 1 }).lean())
    .map(({ userId, identifier }) => `${userId} ${identifier}`)
    .sort();
const rows = async () =>
  Promise.all(records.map((name) => mongoose.models[name].countDocuments({})));
const clear = (region?: string, methods: Partial<AllMethods> = {}) =>
  createPluginCleaner({
    db: { ...db, ...methods },
    store,
    clearSignIns,
    logger: { error: errors },
    getRegion: () => region,
    loadConfig: async () => undefined,
  })();

beforeAll(async () => {
  logger.silent = true;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-store-'));
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  config = await AppService({ config: {} });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  await fs.rm(root, { recursive: true, force: true });
});

afterEach(async () => {
  jest.clearAllMocks();
  uninstall.mockImplementation(deleteSignIn);
  await Promise.all(
    [...records, 'Token', 'Agent', 'ToolApprovalGrant'].map((name) =>
      mongoose.models[name].deleteMany({}),
    ),
  );
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(root);
});

describe('looking at a package', () => {
  it('shows all of its parts and stores nothing', async () => {
    const files: Files = {
      ...basic,
      'plugin.json': manifest('kit', { displayName: 'Report kit', license: 'MIT' }),
      'skills/report/SKILL.md': skill('report', 'allowed-tools: web_search\n'),
      'mcp.json': servers({
        docs: { type: 'streamable-http', url: 'https://docs.example.com/mcp' },
        local: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.js', 'two words'] },
      }),
      'server.js': 'process.exit(1);',
    };
    const shown = await look(caller(), { origin: { file: await zip(files) } });
    expect(shown.contents.info).toMatchObject({ name: 'kit', displayName: 'Report kit' });
    expect(shown.contents.skills).toEqual([
      {
        name: 'report',
        description: 'Writes a report',
        path: 'skills/report',
        tools: ['web_search'],
      },
    ]);
    expect(shown.texts.report).toBe(files['skills/report/SKILL.md']);
    expect(shown.contents.servers).toEqual([
      { name: expect.any(String), type: 'streamable-http', url: 'https://docs.example.com/mcp' },
      { name: expect.any(String), type: 'stdio', command: expect.stringContaining('"two words"') },
    ]);
    expect(shown.fileCount).toBe(4);
    expect(await rows()).toEqual([0, 0, 0, 0]);
    expect(await stored()).toEqual([]);
  });

  it('names no folder of this server', async () => {
    const files: Files = {
      ...basic,
      'mcp.json': servers({
        local: {
          type: 'stdio',
          command: './bin/run',
          args: ['${PLUGIN_ROOT}', '${PLUGIN_DATA}/x'],
        },
        broken: { type: 'nothing' },
      }),
      'bin/run': { text: '#!/bin/sh', mode: 0o755 },
    };
    const shown = JSON.stringify(await look(caller(), { origin: { file: await zip(files) } }));
    expect(shown).not.toContain('librechat-plugin-');
    expect(shown).toContain('${PLUGIN_DATA}/x');
  });

  it('shows the hooks that would run, from both kinds of hook files', async () => {
    const command = { type: 'command', command: './guard.sh' };
    const files: Files = {
      ...basic,
      'hooks.json': JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
        hooks: {
          PreToolUse: [{ command: './bin/check', args: ['${PLUGIN_DATA}/log'] }],
          Stop: [{ command: 'node', args: ['${PLUGIN_ROOT}/a "b".js'] }],
        },
      }),
      'ai.librechat/hooks/hooks.json': JSON.stringify({
        hooks: { PostToolUse: [{ matcher: 'web_search', hooks: [command] }] },
      }),
      'bin/check': { text: '#!/bin/sh', mode: 0o755 },
    };
    const who = caller();
    const plugin = await add(who, files);
    expect(plugin.contents.hooks).toEqual([
      { event: 'PostToolUse', matcher: 'web_search', action: './guard.sh' },
      { event: 'PreToolUse', action: './bin/check ${PLUGIN_DATA}/log' },
      { event: 'Stop', action: String.raw`node "./a \"b\".js"` },
    ]);
    const again = value(
      await service().previewUpdate(who, plugin.id, { origin: { file: await zip(files) } }),
    );
    expect(again).toMatchObject({ isCurrent: true, added: [] });
    const version = await db.getPluginVersion(plugin.id, 1);
    expect(version?.grants).toEqual([
      { kind: 'hook', name: 'PostToolUse', value: 'web_search: ./guard.sh' },
      { kind: 'hook', name: 'PreToolUse', value: './bin/check ${PLUGIN_DATA}/log' },
      { kind: 'hook', name: 'Stop', value: String.raw`node "./a \"b\".js"` },
      { kind: 'program', name: 'files', value: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
  });

  it('leaves no folder behind, whether it works or not', async () => {
    /** Other tests that run now use the shared folder. */
    const own = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-look-'));
    const tmpdir = jest.spyOn(os, 'tmpdir').mockReturnValue(own);
    await look(caller(), { origin: { file: await zip(basic) } });
    const broken = await zip({ 'plugin.json': manifest('kit'), 'skills/a:b/SKILL.md': 'x' });
    expect(codeOf(await service().preview(caller(), { origin: { file: broken } }))).not.toBe('ok');
    expect(tmpdir).toHaveBeenCalled();
    expect(await fs.readdir(own)).toEqual([]);
    tmpdir.mockRestore();
    await fs.rm(own, { recursive: true });
  });

  it('gives the same checksum for the same files, however they were packed', async () => {
    const wrapped = Object.fromEntries(
      Object.entries(basic).map(([name, file]) => [`kit/${name}`, file]),
    );
    const [first, second, changed] = await Promise.all(
      [basic, wrapped, { ...basic, 'extra.md': 'x' }].map(async (files) =>
        look(caller(), { origin: { file: await zip(files) } }),
      ),
    );
    expect(second.checksum).toBe(first.checksum);
    expect(changed.checksum).not.toBe(first.checksum);
  });

  it('turns links inside the package into files and leaves out the others', async () => {
    const files: Files = {
      ...basic,
      'shared/guide.md': 'The guide',
      'skills/report/guide.md': { text: '../../shared/guide.md', mode: LINK },
      'skills/report/all': { text: '../../shared', mode: LINK },
      'skills/report/twice.md': { text: 'guide.md', mode: LINK },
      'skills/report/out.md': { text: '../../../secret', mode: LINK },
      'skills/report/root.md': { text: '/etc/passwd', mode: LINK },
      'loop/again': { text: '../loop', mode: LINK },
      'a.md': { text: 'b.md', mode: LINK },
      'b.md': { text: 'a.md', mode: LINK },
    };
    const who = caller();
    const plugin = await add(who, files);
    const skipped = plugin.contents.notices.filter(({ code }) => code === 'link_skipped');
    expect(skipped.map(({ location }) => location).sort()).toEqual([
      'a.md',
      'b.md',
      'loop/again',
      'skills/report/out.md',
      'skills/report/root.md',
    ]);
    const [name] = await stored();
    const packed = await JSZip.loadAsync(await fs.readFile(path.join(root, name)));
    expect(Object.keys(packed.files).sort()).toEqual([
      'plugin.json',
      'shared/guide.md',
      'skills/report/SKILL.md',
      'skills/report/all/guide.md',
      'skills/report/guide.md',
      'skills/report/twice.md',
    ]);
    expect(await packed.file('skills/report/twice.md')?.async('string')).toBe('The guide');
  });

  it.each([
    ['../plugin.json', 'invalid_archive'],
    ['/plugin.json', 'invalid_archive'],
    ['skills\\x\\SKILL.md', 'invalid_archive'],
    ['C:/x', 'invalid_archive'],
  ])('refuses an archive with the path %s', async (name, code) => {
    const file = await zip({ ...basic, [name]: 'x' });
    expect(codeOf(await service().preview(caller(), { origin: { file } }))).toBe(code);
  });

  it('takes files beside the skills, whatever they are called', async () => {
    const files: Files = { ...basic, 'SKILL.md': 'About', 'docs/Ä plan (2).md': 'x' };
    const shown = await look(caller(), { origin: { file: await zip(files) } });
    expect(shown.fileCount).toBe(4);
    const file = await zip({ ...basic, [`${'x'.repeat(300)}.md`]: 'x' });
    expect(codeOf(await service().preview(caller(), { origin: { file } }))).toBe('plugin_invalid');
  });

  it('says why a package cannot be used', async () => {
    const preview = async (files: Files) =>
      service().preview(caller(), { origin: { file: await zip(files) } });
    expect(codeOf(await preview({ 'readme.md': 'x' }))).toBe('plugin_not_found');
    expect(await preview({ 'kit/plugin.json': '{"name": 4}' })).toMatchObject({
      ok: false,
      error: {
        code: 'plugin_invalid',
        notices: expect.arrayContaining([expect.objectContaining({ location: 'kit/plugin.json' })]),
      },
    });
    const long = manifest('kit', { description: 'x'.repeat(17 * 1024 * 1024) });
    expect(codeOf(await preview({ 'plugin.json': long }))).toBe('plugin_too_large');
    const origin = { file: Buffer.from('no archive') };
    expect(codeOf(await service().preview(caller(), { origin }))).toBe('invalid_archive');
  });

  it('keeps to the configured limits', async () => {
    const limited = async (library: Record<string, number>): Promise<PluginCaller> => ({
      ...caller(),
      config: await AppService({ config: { agentPlugins: { library } } }),
    });
    const origin = { file: await zip({ ...basic, 'big.txt': 'x'.repeat(5000) }) };
    const size = await limited({ maxUnpackedBytes: 4096 });
    const count = await limited({ maxFiles: 2 });
    expect(codeOf(await service().preview(size, { origin }))).toBe('plugin_too_large');
    expect(codeOf(await service().preview(count, { origin }))).toBe('invalid_archive');
    const single = await limited({ maxPerUser: 1 });
    await add(single);
    const { checksum } = await look(single, { origin });
    expect(codeOf(await service().add(single, { origin, checksum }))).toBe('plugin_limit');
  });

  it('counts own plugins also when they are not in the list, and each only once', async () => {
    const config = await AppService({ config: { agentPlugins: { library: { maxPerUser: 2 } } } });
    const who = { ...caller(), config };
    const origin = { file: await zip(basic) };
    const { checksum } = await look(who, { origin });
    const one = value(await service().add(who, { origin, checksum }));
    value(await service().removeInstall(who, one.id));
    const shared = await add(caller());
    await share(shared.id, who);
    value(await service().saveInstall(who, shared.id, { enabled: true, accept: 1 }));
    expect(codeOf(await service().add(who, { origin, checksum }))).toBe('plugin_limit');
    /** It never stopped counting, so it needs no second place. */
    value(await service().saveInstall(who, one.id, { enabled: true, accept: 1 }));
    const other = await add(caller());
    await share(other.id, who);
    const input = { enabled: true, accept: 1 };
    expect(codeOf(await service().saveInstall(who, other.id, input))).toBe('plugin_limit');
    value(await service().remove(who, one.id));
    value(await service().saveInstall(who, other.id, input));
  });

  it('downloads only so many at once, each for the request it belongs to', async () => {
    const config = await AppService({
      config: { agentPlugins: { library: { maxDownloadsAtOnce: 2 } } },
    });
    const request = new AsyncLocalStorage<number>();
    const archive = await zip(basic, COMMIT);
    const seen: (number | undefined)[] = [];
    let [active, most] = [0, 0];
    download.mockImplementation(async () => {
      most = Math.max(most, ++active);
      seen.push(request.getStore());
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return archive;
    });
    const library = service();
    const shown = await Promise.all(
      [1, 2, 3, 4, 5].map((number) =>
        request.run(number, () =>
          library.preview({ ...caller(), config }, { origin: { address: 'acme/kits' } }),
        ),
      ),
    );
    expect(shown.map(codeOf)).toEqual(Array(5).fill('ok'));
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
  });

  it('holds the limit of a person who uploads several at once', async () => {
    const config = await AppService({
      config: { agentPlugins: { library: { maxReadsAtOnce: 1, maxPerUser: 1 } } },
    });
    const who = { ...caller(), config };
    const origin = { file: await zip(basic) };
    const { checksum } = await look(who, { origin });
    const library = service();
    const added = await Promise.all([1, 2, 3].map(() => library.add(who, { origin, checksum })));
    expect(added.map(codeOf).sort()).toEqual(['ok', 'plugin_limit', 'plugin_limit']);
  });

  it('stores only so many packages at once, whatever is still being downloaded', async () => {
    const config = await AppService({
      config: { agentPlugins: { library: { maxReadsAtOnce: 1, maxDownloadsAtOnce: 1 } } },
    });
    const who = { ...caller(), config };
    const library = service();
    let finish = (_archive: Buffer): void => undefined;
    download.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const waiting = library.preview(who, { origin: { address: 'acme/kits' } });
    const origin = { file: await zip(basic) };
    const { checksum } = await look(who, { origin });
    let [active, most] = [0, 0];
    const save = disk.saveBuffer.getMockImplementation();
    disk.saveBuffer.mockImplementation(async (params) => {
      most = Math.max(most, ++active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return save?.(params) ?? '';
    });
    const added = await Promise.all([1, 2, 3].map(() => library.add(who, { origin, checksum })));
    if (save) {
      disk.saveBuffer.mockImplementation(save);
    }
    expect(added.map(codeOf)).toEqual(['ok', 'ok', 'ok']);
    expect(most).toBe(1);
    finish(await zip(basic, COMMIT));
    expect(codeOf(await waiting)).toBe('ok');
  });

  it('checks the files against the content filters', async () => {
    const strict = {
      ...caller(),
      config: await AppService({
        config: {
          filters: { skills: { pii: { fields: ['file_text'], starterPatterns: ['us_ssn'] } } },
        },
      }),
    };
    const origin = {
      file: await zip({ ...basic, 'notes.md': 'Key AKIAIOSFODNN7EXAMPLE, SSN 123-45-6789' }),
    };
    await expect(service().preview(strict, { origin })).rejects.toThrow();
    expect(await stored()).toEqual([]);
  });
});

describe('a repository on GitHub', () => {
  const several: Files = {
    'tools/one/plugin.json': manifest('one'),
    'tools/two/plugin.json': manifest('two'),
    'other/plugin.json': manifest('other'),
    'node_modules/x/plugin.json': manifest('dependency'),
  };

  it('lists the plugins of a repository, then reads the chosen one at the same commit', async () => {
    download.mockResolvedValue(await zip(several, COMMIT));
    const who = caller();
    const origin = { address: 'https://github.com/acme/kits' };
    expect(value(await service().preview(who, { origin }))).toEqual({
      type: 'choices',
      commit: COMMIT,
      choices: [
        { path: 'other', name: 'other' },
        { path: 'tools/one', name: 'one' },
        { path: 'tools/two', name: 'two' },
      ],
    });
    const chosen = { origin, path: 'tools/two', commit: COMMIT };
    const { checksum, source } = await look(who, chosen);
    expect(source).toEqual({ type: 'github', repository: 'acme/kits', path: 'tools/two' });
    const plugin = value(await service().add(who, { ...chosen, checksum }));
    expect(plugin).toMatchObject({ name: 'two', commit: COMMIT, source });
    expect(download.mock.calls.map(([name]) => name)).toEqual([
      'acme/kits/zip/HEAD',
      `acme/kits/zip/${COMMIT}`,
      `acme/kits/zip/${COMMIT}`,
    ]);
  });

  it('looks only below the folder of the address', async () => {
    download.mockResolvedValue(await zip(several, COMMIT));
    const origin = { address: 'https://github.com/acme/kits/tree/v2/tools' };
    const shown = value(await service().preview(caller(), { origin }));
    expect(shown.type === 'choices' && shown.choices.map(({ name }) => name)).toEqual([
      'one',
      'two',
    ]);
  });

  it('takes only the state that was asked for', async () => {
    download.mockResolvedValue(await zip(basic, NEXT));
    const input = { origin: { address: 'acme/kits' }, commit: COMMIT };
    expect(codeOf(await service().preview(caller(), input))).toBe('invalid_archive');
  });

  it('explains what went wrong with the download', async () => {
    const preview = (address: string) => service().preview(caller(), { origin: { address } });
    expect(codeOf(await preview('https://example.com/acme/kits'))).toBe('invalid_source');
    expect(codeOf(await preview('acme/kits@report'))).toBe('invalid_source');
    expect(download).not.toHaveBeenCalled();
    download.mockRejectedValueOnce(new AxiosError('gone', 'ERR_CANCELED'));
    expect(codeOf(await preview('acme/kits'))).toBe('github_timeout');
    download.mockRejectedValueOnce(new Error('socket'));
    expect(codeOf(await preview('acme/kits'))).toBe('github_unavailable');
  });

  it('updates from where the plugin came from', async () => {
    const who = caller();
    const origin = { address: 'acme/kits/tree/main' };
    download.mockResolvedValue(await zip(basic, COMMIT));
    const { checksum } = await look(who, { origin });
    const plugin = value(await service().add(who, { origin, checksum, commit: COMMIT }));
    expect(value(await service().previewUpdate(who, plugin.id, {}))).toMatchObject({
      isCurrent: true,
      added: [],
    });

    download.mockResolvedValue(await zip({ ...basic, 'more.md': 'More' }, NEXT));
    const next = value(await service().previewUpdate(who, plugin.id, {}));
    if (next.type === 'choices') {
      throw new Error('There is one plugin');
    }
    expect(next).toMatchObject({ isCurrent: false, commit: NEXT });
    const order = { commit: NEXT, checksum: next.checksum };
    const updated = value(await service().update(who, plugin.id, order));
    expect(updated).toMatchObject({ version: 2, commit: NEXT, isWaiting: false });
    expect(download).toHaveBeenCalledWith(
      'acme/kits/zip/main',
      expect.any(Number),
      expect.any(Number),
    );
  });
});

describe('adding', () => {
  it('stores one archive and switches the plugin on for the person', async () => {
    const who = caller();
    const plugin = await add(who, {
      ...basic,
      'run.sh': { text: '#!/bin/sh', mode: 0o755 },
    });
    expect(plugin).toMatchObject({
      name: 'kit',
      label: '1.2.0',
      version: 1,
      isOwn: true,
      isWaiting: false,
      install: { enabled: true, version: 1 },
      counts: { skills: 1, servers: 0, hooks: 0 },
    });
    expect(plugin.permissions & PermissionBits.SHARE).toBeTruthy();
    const files = await stored();
    expect(files).toHaveLength(1);
    const packed = await JSZip.loadAsync(await fs.readFile(path.join(root, files[0])));
    expect(Number(packed.file('run.sh')?.unixPermissions) & 0o111).toBeTruthy();
    expect(value(await service().list(who)).plugins).toEqual([
      expect.objectContaining({ label: '1.2.0', counts: { skills: 1, servers: 0, hooks: 0 } }),
    ]);
    const [listed] = (await db.getCurrentPluginVersions(await db.getPlugins([plugin.id]))).values();
    expect(listed).not.toHaveProperty('contents');
    expect(listed).not.toHaveProperty('grants');
    const { text } = value(await service().getSkill(who, plugin.id, 'report'));
    expect(text).toBe(skill('report'));
    expect(codeOf(await service().getSkill(who, plugin.id, 'other'))).toBe('not_found');
  });

  it('adds only what was shown', async () => {
    const who = caller();
    const { checksum } = await look(who, { origin: { file: await zip(basic) } });
    const origin = { file: await zip({ ...basic, 'more.md': 'More' }) };
    expect(codeOf(await service().add(who, { origin, checksum }))).toBe('package_changed');
    expect(await rows()).toEqual([0, 0, 0, 0]);
  });

  it.each([
    ['the file is not written', { saveBuffer: true }],
    ['access is not given', { grant: true }],
    ['the last step fails', { publish: true }],
  ])('shows nothing and clears everything when %s', async (_name, broken) => {
    const who = caller();
    const origin = { file: await zip(basic) };
    const { checksum } = await look(who, { origin });
    const fail = () => Promise.reject(new Error('down'));
    if ('saveBuffer' in broken) {
      disk.saveBuffer.mockImplementationOnce(fail);
    }
    const failing = service({
      ...('grant' in broken && { grantPermission: fail }),
      ...('publish' in broken && { db: { ...db, publishPlugin: fail } }),
    });
    await expect(failing.add(who, { origin, checksum })).rejects.toThrow();
    expect(value(await service().list(who)).plugins).toEqual([]);
    await clear();
    expect(await rows()).toEqual([0, 0, 0, 0]);
    expect(await stored()).toEqual([]);
  });

  it('clears a plugin whose server stopped halfway, and not one that is still being added', async () => {
    const who = caller().user.id;
    const source = { type: 'upload' as const };
    await db.createPlugin({ pluginId: id(), owner: who, name: 'kit', source });
    await clear();
    expect(await rows()).toEqual([1, 0, 0, 0]);
    await mongoose.models.Plugin.updateMany({}, { $set: { expiresAt: new Date(0) } });
    await clear();
    expect(await rows()).toEqual([0, 0, 0, 0]);
  });
});

describe('sharing', () => {
  it('keeps a plugin from everybody else', async () => {
    const plugin = await add(caller());
    const stranger = caller();
    expect(value(await service().list(stranger)).plugins).toEqual([]);
    expect(codeOf(await service().get(stranger, plugin.id))).toBe('not_found');
    expect(codeOf(await service().getSkill(stranger, plugin.id, 'report'))).toBe('not_found');
    expect(codeOf(await service().remove(stranger, plugin.id))).toBe('not_found');
    const change = { enabled: true, accept: 1 };
    expect(codeOf(await service().saveInstall(stranger, plugin.id, change))).toBe('not_found');
    expect(codeOf(await service().get(stranger, 'no-id'))).toBe('not_found');
  });

  it('arrives switched off, and is switched on by agreeing to the current version', async () => {
    const plugin = await add(caller());
    const reader = caller();
    await share(plugin.id, reader);
    const [entry] = value(await service().list(reader)).plugins;
    expect(entry).toMatchObject({ isOwn: false, isWaiting: false });
    expect(entry).not.toHaveProperty('install');
    const save = (accept?: number) =>
      service().saveInstall(reader, plugin.id, { enabled: true, accept });
    expect(codeOf(await save())).toBe('agreement_required');
    expect(codeOf(await save(7))).toBe('version_conflict');
    expect(value(await save(1))).toEqual({ enabled: true, version: 1 });
    const off = await service().saveInstall(reader, plugin.id, { enabled: false });
    expect(value(off)).toEqual({ enabled: false, version: 1 });
    expect(codeOf(await update(reader, plugin.id, basic))).toBe('forbidden');
    expect(codeOf(await service().remove(reader, plugin.id))).toBe('forbidden');
    value(await service().removeInstall(reader, plugin.id));
    expect(value(await service().get(reader, plugin.id))).not.toHaveProperty('install');
    expect(codeOf(await service().removeInstall(reader, plugin.id))).toBe('not_found');
  });

  it('is open to whoever manages plugins', async () => {
    const plugin = await add(caller());
    hasCapability.mockImplementation(
      async (_user, capability) => capability === SystemCapabilities.MANAGE_PLUGINS,
    );
    const admin = caller();
    expect(codeOf(await service().get(admin, plugin.id))).toBe('ok');
    expect(codeOf(await service().remove(admin, plugin.id))).toBe('ok');
    hasCapability.mockImplementation(async () => false);
  });
});

describe('updating', () => {
  const withServer = (url: string, more: Files = {}): Files => ({
    ...basic,
    'mcp.json': servers({ docs: { type: 'streamable-http', url } }),
    ...more,
  });
  const agreed = async (pluginId: string, version: number) => {
    const plugin = await db.getPlugin(pluginId);
    return plugin && (await db.getAgreedPluginVersion(plugin, version))?.number;
  };

  it('gives new texts to everybody, and anything new only to who agreed', async () => {
    const owner = caller();
    const reader = caller();
    const plugin = await add(owner, withServer('https://one.example.com/mcp'));
    await share(plugin.id, reader);
    value(await service().saveInstall(reader, plugin.id, { enabled: true, accept: 1 }));

    const text = { 'skills/report/SKILL.md': skill('report', '', 'Write it better.') };
    value(await update(owner, plugin.id, withServer('https://one.example.com/mcp', text)));
    expect(await agreed(plugin.id, 1)).toBe(2);
    expect(value(await service().get(reader, plugin.id)).isWaiting).toBe(false);

    value(await update(owner, plugin.id, withServer('https://two.example.com/mcp', text)));
    value(await update(owner, plugin.id, withServer('https://two.example.com/mcp')));
    expect(await agreed(plugin.id, 1)).toBe(2);
    expect(await agreed(plugin.id, 3)).toBe(4);
    const waiting = value(await service().get(reader, plugin.id));
    expect(waiting).toMatchObject({ version: 4, isWaiting: true });
    expect(waiting.added).toEqual([
      {
        kind: 'server',
        name: expect.any(String),
        value: 'streamable-http https://two.example.com/mcp',
      },
    ]);
    expect(value(await service().get(owner, plugin.id)).isWaiting).toBe(false);

    value(await service().saveInstall(reader, plugin.id, { enabled: true, accept: 4 }));
    expect(value(await service().get(reader, plugin.id))).toMatchObject({
      isWaiting: false,
      added: [],
    });
  });

  it('asks nobody again for what they agreed to before something came and went', async () => {
    const [owner, reader] = [caller(), caller()];
    const mcp = (...names: string[]): Files => ({
      ...basic,
      'mcp.json': servers(
        Object.fromEntries(
          names.map((name) => [
            name,
            { type: 'streamable-http', url: `https://${name}.example.com/mcp` },
          ]),
        ),
      ),
    });
    const plugin = await add(owner, mcp('one'));
    await share(plugin.id, reader);
    value(await service().saveInstall(reader, plugin.id, { enabled: true, accept: 1 }));
    const seen = async () => {
      const { version, isWaiting, added } = value(await service().get(reader, plugin.id));
      return { version, isWaiting, added: added.map(({ name }) => name) };
    };

    value(await update(owner, plugin.id, mcp('one', 'two')));
    value(await update(owner, plugin.id, mcp('one', 'two', 'three')));
    expect(await seen()).toEqual({ version: 3, isWaiting: true, added: ['two', 'three'] });
    expect(await agreed(plugin.id, 1)).toBe(1);

    value(await update(owner, plugin.id, mcp('one')));
    expect(await seen()).toEqual({ version: 4, isWaiting: false, added: [] });
    for (const version of [1, 2, 3, 4]) {
      expect(await agreed(plugin.id, version)).toBe(4);
    }

    value(await update(owner, plugin.id, mcp('one', 'two')));
    expect(await seen()).toEqual({ version: 5, isWaiting: true, added: ['two'] });
    expect(await agreed(plugin.id, 4)).toBe(4);
    value(await service().saveInstall(reader, plugin.id, { enabled: true, accept: 5 }));

    /** Exchanged and exchanged back: what waits is named, although it was agreed to before. */
    value(await update(owner, plugin.id, mcp('one', 'three')));
    value(await update(owner, plugin.id, mcp('one', 'two')));
    expect(await agreed(plugin.id, 5)).toBe(5);
    expect(await seen()).toEqual({ version: 7, isWaiting: true, added: ['two'] });
  });

  it('asks again for a tool of a skill, and for any changed file beside a program', async () => {
    const owner = caller();
    const local = {
      'mcp.json': servers({ local: { type: 'stdio', command: 'node', args: ['server.js'] } }),
      'server.js': 'one',
    };
    const plugin = await add(owner, { ...basic, ...local });
    const texts = await add(owner);
    const added = async (files: Files, id = texts.id, kept: Files = {}) => {
      const origin = { file: await zip({ ...basic, ...kept, ...files }) };
      const shown = value(await service().previewUpdate(owner, id, { origin }));
      return shown.type === 'preview' && shown.added?.map(({ kind }) => kind);
    };
    expect(await added({ 'readme.md': 'New' })).toEqual([]);
    for (const file of ['server.js', 'readme.md']) {
      expect(await added({ [file]: 'two' }, plugin.id, local)).toEqual(['program']);
    }
    const tools = skill('report', 'allowed-tools: web_search\n');
    expect(await added({ 'skills/report/SKILL.md': tools })).toEqual(['tool']);
    const always = skill('report', 'always-apply: true\n');
    expect(await added({ 'skills/report/SKILL.md': always })).toEqual(['always']);
  });

  it('updates from the new place once the same files come from there', async () => {
    const owner = caller();
    const plugin = await add(owner);
    download.mockResolvedValue(await zip(basic, COMMIT));
    const origin = { address: 'acme/kits' };
    const { checksum } = await look(owner, { origin });
    const moved = value(await service().update(owner, plugin.id, { origin, checksum }));
    expect(moved).toMatchObject({
      version: 1,
      source: { type: 'github', repository: 'acme/kits' },
    });
    expect(value(await service().previewUpdate(owner, plugin.id, {}))).toMatchObject({
      isCurrent: true,
    });
    expect(await stored()).toHaveLength(1);
  });

  it('needs the next file for a plugin that came as one', async () => {
    const owner = caller();
    const plugin = await add(owner);
    expect(codeOf(await service().previewUpdate(owner, plugin.id, {}))).toBe('invalid_source');
    const origin = {
      file: await zip({ 'a/plugin.json': manifest(), 'b/plugin.json': manifest() }),
    };
    const shown = value(await service().previewUpdate(owner, plugin.id, { origin }));
    expect(shown.type).toBe('choices');
    const other = { file: await zip({ ...basic, 'plugin.json': manifest('other') }) };
    const refused = await service().previewUpdate(owner, plugin.id, { origin: other });
    expect(codeOf(refused)).toBe('plugin_name_changed');
    const reader = caller();
    await share(plugin.id, reader);
    expect(codeOf(await service().previewUpdate(reader, plugin.id, { origin }))).toBe('forbidden');
  });

  it('refuses another plugin, and makes no version of the same files', async () => {
    const owner = caller();
    const plugin = await add(owner);
    const other = { ...basic, 'plugin.json': manifest('other') };
    expect(codeOf(await update(owner, plugin.id, other))).toBe('plugin_name_changed');
    expect(value(await update(owner, plugin.id, basic)).version).toBe(1);
    expect(await stored()).toHaveLength(1);
  });

  it('lets one of two updates at the same time win and keeps nothing of the other', async () => {
    const owner = caller();
    const plugin = await add(owner);
    const outcomes = await Promise.all(
      ['one', 'two', 'three'].map((text) =>
        update(owner, plugin.id, { ...basic, 'more.md': text }),
      ),
    );
    const codes = outcomes.map(codeOf).sort();
    expect(codes.filter((code) => code === 'ok').length).toBeGreaterThan(0);
    expect(codes.filter((code) => code !== 'ok' && code !== 'version_conflict')).toEqual([]);
    const { version } = value(await service().get(owner, plugin.id));
    const count = await mongoose.models.PluginVersion.countDocuments({});
    expect(count).toBe(1 + codes.filter((code) => code === 'ok').length);
    expect(await stored()).toHaveLength(count);
    expect(await db.getPluginVersion(plugin.id, version)).not.toBeNull();
  });
});

describe('removing', () => {
  it('takes the plugin from everybody at once and clears its files and records', async () => {
    const owner = caller();
    const reader = caller();
    const plugin = await add(owner);
    await share(plugin.id, reader);
    value(await service().saveInstall(reader, plugin.id, { enabled: true, accept: 1 }));
    value(await service().remove(owner, plugin.id));
    expect(value(await service().list(reader)).plugins).toEqual([]);
    expect(codeOf(await service().get(owner, plugin.id))).toBe('not_found');
    expect(codeOf(await update(owner, plugin.id, { ...basic, 'a.md': 'a' }))).toBe('not_found');
    await clear();
    expect(await rows()).toEqual([0, 0, 0, 0]);
    expect(await stored()).toEqual([]);
  });

  it('takes the choices about its tools along, and no others', async () => {
    const [owner, reader] = [caller(), caller()];
    const plugin = await add(owner);
    await share(plugin.id, reader);
    const join = async () =>
      value(await service().saveInstall(reader, plugin.id, { enabled: true, accept: 1 }));
    const holders = async () =>
      (await mongoose.models.ToolApprovalGrant.find({}).sort({ _id: 1 }).lean()).map(
        ({ user, agentId }) => `${user} ${agentId}`,
      );
    const choose = async ({ user }: PluginCaller, agentId: string) =>
      db.rememberToolApprovalGrants({ userId: user.id, conversationId: 'chat' }, [
        {
          agentId,
          toolName: 'skill:web_search',
          instanceName: 'web_search',
          scope: 'always',
          authKind: 'other',
          oauthEpoch: null,
          binding: `${user.id}-${agentId}`,
        },
      ]);
    const ofPlugin = pluginGrantOwner(plugin.id);
    await join();
    await choose(owner, ofPlugin);
    await choose(reader, 'agent_1');
    await choose(reader, ofPlugin);
    value(await service().removeInstall(reader, plugin.id));
    const [byOwner, aboutAgent] = [`${owner.user.id} ${ofPlugin}`, `${reader.user.id} agent_1`];
    expect(await holders()).toEqual([byOwner, aboutAgent]);
    value(await service().remove(owner, plugin.id));
    await clear();
    expect(await holders()).toEqual([aboutAgent]);
  });

  it('keeps the records until the file is gone', async () => {
    const owner = caller();
    const [first, second] = [await add(owner), await add(owner)];
    await service().remove(owner, first.id);
    await service().remove(owner, second.id);
    disk.deleteFile.mockImplementationOnce(() => Promise.reject(new Error('down')));
    await clear();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([1, 1, 1, 1]);
    await clear();
    expect(await rows()).toEqual([0, 0, 0, 0]);
    expect(await stored()).toEqual([]);
  });

  describe('and the sign-ins to its servers', () => {
    const url = 'https://docs.example.com/mcp';
    const files: Files = {
      ...basic,
      'mcp.json': servers({ docs: { type: 'streamable-http', url } }),
    };
    const signIn = async (who: PluginCaller, name: string) => {
      for (const [type, end] of [
        ['mcp_oauth_client', ':client'],
        ['mcp_oauth', ''],
      ]) {
        const identifier = `mcp:${name}${end}`;
        await db.createToken({ userId: who.user.id, type, identifier, token: 'x', expiresIn: 600 });
      }
    };
    const heldBy = (who: PluginCaller, name: string) => [
      `${who.user.id} mcp:${name}`,
      `${who.user.id} mcp:${name}:client`,
    ];

    it('go for everybody, also those of earlier versions, and no others', async () => {
      const [owner, reader] = [caller(), caller()];
      const plugin = await add(owner, files);
      const moved = { docs: { type: 'streamable-http', url: `${url}/new` } };
      value(await update(owner, plugin.id, { ...files, 'mcp.json': servers(moved) }));
      const kept = await add(owner, files);
      const names = (await db.listPluginServers(plugin.id)).map(({ name }) => name);
      const [other] = await db.listPluginServers(kept.id);
      expect(new Set([...names, other.name]).size).toBe(3);
      await signIn(owner, names[0]);
      await signIn(reader, names[1]);
      await signIn(reader, other.name);
      await service().remove(owner, plugin.id);
      await clear();
      expect(await signIns()).toEqual(heldBy(reader, other.name));
      expect(await rows()).toEqual([1, 1, 1, 1]);
      expect(uninstall).toHaveBeenCalledTimes(2);
      expect(uninstall.mock.calls[0][3]).toMatchObject({ url, requiresOAuth: true });
      expect(disconnect.mock.calls).toEqual([
        [owner.user.id, names[0]],
        [reader.user.id, names[1]],
      ]);
      expect(invalidateTools).toHaveBeenCalledWith({
        userId: owner.user.id,
        serverName: names[0],
      });
    });

    it('keep the plugin in the queue while one of them cannot be deleted', async () => {
      const owner = caller();
      const plugin = await add(owner, files);
      const [{ name }] = await db.listPluginServers(plugin.id);
      await signIn(owner, name);
      await service().remove(owner, plugin.id);
      const deleteTokens = jest.fn(db.deleteTokens);
      deleteTokens.mockRejectedValueOnce(new Error('down'));
      uninstall.mockImplementation((userId, pluginKey, _config, server, teardown) =>
        cleanupMCPServerOAuth({
          userId,
          pluginKey,
          teardown,
          serverConfigOverride: server,
          dependencies: {
            deleteTokens,
            findToken: db.findToken,
            tokenStorage: MCPTokenStorage,
            oauthHandler: MCPOAuthHandler,
            flowManager: new FlowStateManager(new Keyv(), { ttl: 1000, ci: true }),
            getServerConfig: async () => undefined,
            ensureConfigServers: async () => ({}),
            isRegisteredOAuthServer: async () => false,
          },
        }),
      );
      await clear();
      expect(await signIns()).not.toEqual([]);
      expect(await rows()).toEqual([1, 1, 1, 1]);
      await clear();
      expect(await signIns()).toEqual([]);
      expect(await rows()).toEqual([0, 0, 0, 0]);
    });

    it('do not keep the plugin when a provider refuses to revoke one', async () => {
      const owner = caller();
      const plugin = await add(owner, files);
      const [{ name }] = await db.listPluginServers(plugin.id);
      await signIn(owner, name);
      await service().remove(owner, plugin.id);
      uninstall.mockRejectedValueOnce(new MCPOAuthRevocationError(name, ['refresh']));
      await clear();
      expect(await rows()).toEqual([0, 0, 0, 0]);
      expect(errors).not.toHaveBeenCalled();
      expect(refusals).toHaveBeenCalledWith(expect.stringContaining('did not revoke'), {
        userId: owner.user.id,
        serverName: name,
        tokenTypes: ['refresh'],
      });
    });

    it('are tried again before the plugin is forgotten', async () => {
      const owner = caller();
      const plugin = await add(owner, files);
      const [{ name }] = await db.listPluginServers(plugin.id);
      await signIn(owner, name);
      await service().remove(owner, plugin.id);
      uninstall.mockRejectedValueOnce(new Error('down'));
      await clear();
      expect(errors).toHaveBeenCalledTimes(1);
      expect(await stored()).toHaveLength(1);
      expect(await rows()).toEqual([1, 1, 1, 1]);
      await clear();
      expect(await signIns()).toEqual([]);
      expect(await rows()).toEqual([0, 0, 0, 0]);
    });

    it('go for a person who removes it from their list, unless an agent still has it', async () => {
      const [owner, reader] = [caller(), caller()];
      const plugin = await add(owner, files);
      const [{ name }] = await db.listPluginServers(plugin.id);
      await share(plugin.id, reader);
      const join = async () =>
        value(await service().saveInstall(reader, plugin.id, { enabled: true, accept: 1 }));
      await join();
      await signIn(owner, name);
      await signIn(reader, name);
      const both = [...heldBy(owner, name), ...heldBy(reader, name)].sort();

      value(await service().saveInstall(reader, plugin.id, { enabled: false }));
      expect(await signIns()).toEqual(both);

      const options = { type: 'streamable-http' as const, url, source: 'user' as const };
      const findServers: PluginServiceDeps['findServers'] = async ({ name: asked = '' }) => ({
        [asked]: { ...options, pluginId: plugin.id, oauthPrompt: 'on_use', consumeOnly: true },
      });
      value(await service({ findServers }).removeInstall(reader, plugin.id));
      expect(await signIns()).toEqual(both);

      await join();
      value(await service().removeInstall(reader, plugin.id));
      expect(await signIns()).toEqual(heldBy(owner, name));
    });

    it('do not keep a person from removing it when they cannot be cleared', async () => {
      const owner = caller();
      const plugin = await add(owner, files);
      const [{ name }] = await db.listPluginServers(plugin.id);
      await signIn(owner, name);
      uninstall.mockRejectedValueOnce(new Error('down'));
      value(await service().removeInstall(owner, plugin.id));
      expect(errors).toHaveBeenCalledTimes(1);
      expect(await db.getPluginInstall(owner.user.id, plugin.id)).toBeNull();
    });
  });

  describe('and the versions that an update replaced', () => {
    const url = 'https://docs.example.com/mcp';
    /** Each address needs a new agreement; a text does not. */
    const at = (path: string, text = 'one'): Files => ({
      ...basic,
      'notes.md': text,
      'mcp.json': servers({ docs: { type: 'streamable-http', url: `${url}/${path}` } }),
    });
    const later = (days: number) => {
      const real = Date.now();
      return jest.spyOn(Date, 'now').mockReturnValue(real + days * 86_400_000);
    };
    /** The passes of some days, with the database's own clock left alone. */
    const pass = async (days: number, methods?: Partial<AllMethods>, region?: string) => {
      const time = later(days);
      await mongoose.models.Plugin.updateMany(
        { pruneAt: { $lte: new Date(Date.now()) } },
        { $set: { pruneAt: new Date(0) } },
      );
      await clear(region, methods);
      time.mockRestore();
    };
    const numbers = async (pluginId: string) =>
      (await db.listStoredPluginVersions(pluginId)).map(({ number, clearedAt }) =>
        clearedAt ? -number : number,
      );
    const join = async (who: PluginCaller, pluginId: string, accept: number) =>
      value(await service().saveInstall(who, pluginId, { enabled: true, accept }));
    const agreedBy = async (who: PluginCaller, pluginId: string) => {
      const [plugin, install] = await Promise.all([
        db.getPlugin(pluginId),
        db.getPluginInstall(who.user.id, pluginId),
      ]);
      return plugin && install
        ? (await db.getAgreedPluginVersion(plugin, install.version))?.number
        : undefined;
    };

    it('stay for a day, and then only while somebody gets them', async () => {
      const [owner, slow] = [caller(), caller()];
      const { id: pluginId } = await add(owner, at('one'));
      await share(pluginId, slow);
      await join(slow, pluginId, 1);
      value(await update(owner, pluginId, at('one', 'two')));
      value(await update(owner, pluginId, at('two')));
      value(await update(owner, pluginId, at('three')));
      await pass(0);
      expect(await numbers(pluginId)).toEqual([1, 2, 3, 4]);

      await pass(2);
      /** The first was replaced without a new agreement, the third by nobody who has it. */
      expect(await numbers(pluginId)).toEqual([2, -3, 4]);
      expect(await stored()).toHaveLength(2);
      expect(await agreedBy(slow, pluginId)).toBe(2);
      expect(await agreedBy(owner, pluginId)).toBe(4);

      await join(slow, pluginId, 4);
      /** A run of theirs may just have started with it. */
      await pass(4);
      expect(await numbers(pluginId)).toEqual([2, -3, 4]);
      await pass(6);
      expect(await numbers(pluginId)).toEqual([-2, -3, 4]);
      expect(await stored()).toHaveLength(1);
      expect((await db.listPluginsToPrune(9)).length).toBe(0);
      expect((await mongoose.models.Plugin.findOne({ pluginId }).lean())?.pruneAt).toBeUndefined();

      value(await update(owner, pluginId, at('four')));
      expect(value(await service().get(slow, pluginId)).added).toEqual([
        expect.objectContaining({ kind: 'server', value: expect.stringContaining('/four') }),
      ]);
      await service().remove(owner, pluginId);
      await clear();
      expect(await rows()).toEqual([0, 0, 0, 0]);
      expect(await stored()).toEqual([]);
    });

    it('stay while an agent has them, and never come back as something older', async () => {
      const owner = caller();
      const { id: pluginId } = await add(owner, at('one'));
      value(await update(owner, pluginId, at('two')));
      const agent = await db.createAgent({
        id: `agent_${id()}`,
        provider: 'openAI',
        model: 'a-model',
        author: new mongoose.Types.ObjectId(owner.user.id),
        plugins: [{ id: pluginId, version: 2 }],
      });
      value(await update(owner, pluginId, at('three')));
      await pass(0);
      await pass(2);
      expect(await numbers(pluginId)).toEqual([-1, 2, 3]);
      const give = (version: number) =>
        db.updateAgent({ id: agent.id }, { plugins: [{ id: pluginId, version }] });
      await give(3);
      await pass(4);
      /** Set back in time: the day starts anew. */
      await give(2);
      await pass(6);
      await give(3);
      await pass(8);
      expect(await numbers(pluginId)).toEqual([-1, 2, 3]);
      await pass(10);
      expect(await numbers(pluginId)).toEqual([-1, -2, 3]);
      const plugin = await db.getPlugin(pluginId);
      /** As an old state of the agent would ask for it. */
      expect(plugin && (await db.getAgreedPluginVersion(plugin, 2))).toBeNull();
      expect(plugin && (await db.getAgreedPluginVersion(plugin, 1))).toBeNull();
    });

    it('take the sign-ins to servers that only they had', async () => {
      const [owner, reader] = [caller(), caller()];
      const { id: pluginId } = await add(owner, at('one'));
      value(await update(owner, pluginId, at('one', 'two')));
      value(await update(owner, pluginId, at('two')));
      const [first, second] = (await db.listPluginServers(pluginId)).map(({ name }) => name);
      const keep = async (name: string) =>
        db.createToken({
          userId: reader.user.id,
          type: 'mcp_oauth',
          identifier: `mcp:${name}`,
          token: 'x',
          expiresIn: 600,
        });
      await keep(first);
      await keep(second);
      await pass(0);
      await pass(2);
      expect(await numbers(pluginId)).toEqual([-2, 3]);
      expect(await signIns()).toEqual([`${reader.user.id} mcp:${second}`]);
    });

    it('are looked at again when an update comes while others are cleared', async () => {
      const owner = caller();
      const { id: pluginId } = await add(owner, at('one'));
      value(await update(owner, pluginId, at('one', 'two')));
      const remove = disk.deleteFile.getMockImplementation();
      disk.deleteFile.mockImplementationOnce(async (...file) => {
        value(await update(owner, pluginId, at('one', 'three')));
        await remove?.(...file);
      });
      await pass(0);
      await pass(2);
      expect(await numbers(pluginId)).toEqual([2, 3]);
      await pass(4);
      await pass(6);
      expect(await numbers(pluginId)).toEqual([3]);
      expect(await stored()).toHaveLength(1);
    });

    it('stay for a day after an update that gave their people something newer', async () => {
      const [owner, slow] = [caller(), caller()];
      const { id: pluginId } = await add(owner, at('one'));
      await share(pluginId, slow);
      await join(slow, pluginId, 1);
      const docs = (path: string) => ({ type: 'streamable-http', url: `${url}/${path}` });
      const both = servers({ docs: docs('one'), more: docs('two') });
      value(await update(owner, pluginId, { ...at('one'), 'mcp.json': both }));
      await pass(0);
      await pass(3);
      expect(await agreedBy(slow, pluginId)).toBe(1);
      /** Without what waited for a yes, so that it reaches everybody at once. */
      value(await update(owner, pluginId, at('one', 'two')));
      expect(await agreedBy(slow, pluginId)).toBe(3);
      await pass(4);
      expect((await numbers(pluginId))[0]).toBe(1);
      await pass(6);
      expect(await numbers(pluginId)).toEqual([3]);
    });

    it('leave the sign-ins to a server that an update brings back at that moment', async () => {
      const owner = caller();
      const { id: pluginId } = await add(owner, at('one'));
      value(await update(owner, pluginId, at('two')));
      const [{ name }] = await db.listPluginServers(pluginId);
      await db.createToken({
        userId: owner.user.id,
        type: 'mcp_oauth',
        identifier: `mcp:${name}`,
        token: 'x',
        expiresIn: 600,
      });
      await pass(0);
      await pass(2, {
        setPluginVersionsUnused: async (...input) => {
          await db.setPluginVersionsUnused(...input);
          if (input[2]) {
            value(await update(owner, pluginId, at('one', 'three')));
          }
        },
      });
      expect(await numbers(pluginId)).toEqual([-1, 2, 3]);
      expect(await signIns()).toEqual([`${owner.user.id} mcp:${name}`]);
    });

    it('leave no sign-in behind when servers of two regions clear them at once', async () => {
      const owner = caller();
      const { id: pluginId } = await add(owner, at('one'));
      value(await update(owner, pluginId, at('one', 'two')));
      value(await update(owner, pluginId, at('two')));
      for (const [number, storageRegion] of [
        [1, 'eu'],
        [2, 'us'],
      ] as const) {
        await mongoose.models.PluginVersion.updateOne(
          { pluginId, number },
          { $set: { 'storage.storageRegion': storageRegion } },
        );
      }
      const [{ name }] = await db.listPluginServers(pluginId);
      await db.createToken({
        userId: owner.user.id,
        type: 'mcp_oauth',
        identifier: `mcp:${name}`,
        token: 'x',
        expiresIn: 600,
      });
      await pass(0);
      await pass(
        2,
        {
          dropPluginVersion: async (...input) => {
            await clear('us');
            await db.dropPluginVersion(...input);
          },
        },
        'eu',
      );
      expect(await numbers(pluginId)).toEqual([-2, 3]);
      expect(await signIns()).toEqual([]);
    });

    it('are tried again later when one cannot be cleared', async () => {
      const owner = caller();
      const { id: pluginId } = await add(owner, at('one'));
      value(await update(owner, pluginId, at('two')));
      await pass(0);
      disk.deleteFile.mockImplementationOnce(() => Promise.reject(new Error('down')));
      await pass(2);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(await numbers(pluginId)).toEqual([1, 2]);
      await pass(3);
      expect(await numbers(pluginId)).toEqual([-1, 2]);
      expect(await stored()).toHaveLength(1);
    });
  });

  it('leaves the files of another region to its servers', async () => {
    const owner = caller();
    const plugin = await add(owner);
    await mongoose.models.PluginVersion.updateMany({}, { 'storage.storageRegion': 'eu' });
    await service().remove(owner, plugin.id);
    await clear('us');
    expect(await stored()).toHaveLength(1);
    await clear('eu');
    expect(await stored()).toEqual([]);
    expect(await rows()).toEqual([0, 0, 0, 0]);
  });

  it('goes with the account, except what somebody else owns too', async () => {
    const owner = caller();
    const other = caller();
    const alone = await add(owner);
    const both = await add(owner);
    const foreign = await add(other);
    await share(both.id, other, AccessRoleIds.PLUGIN_OWNER);
    await share(foreign.id, owner);
    value(await service().saveInstall(owner, foreign.id, { enabled: true, accept: 1 }));
    await db.deleteUserPlugins(owner.user.id);
    await clear();
    expect(await db.getPlugin(alone.id)).toBeNull();
    expect(await db.getPlugin(both.id)).not.toBeNull();
    expect(await db.getPlugin(foreign.id)).not.toBeNull();
    expect(await db.listPluginInstalls(owner.user.id)).toEqual([]);
    expect(await stored()).toHaveLength(2);
  });
});
