import os from 'node:os';
import JSZip from 'jszip';
import path from 'node:path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { promises as fs, createReadStream } from 'node:fs';
import { logger, RoleBits, AppService, createModels, createMethods } from '@librechat/data-schemas';
import {
  FileSources,
  Permissions,
  ResourceType,
  PrincipalType,
  PermissionTypes,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig, IRole } from '@librechat/data-schemas';
import type { PluginServiceDeps, PluginCaller } from './service';
import type { ArtifactStorageStrategy } from '~/exhibit/store';
import type { PluginLibraryDeps } from './library';
import {
  loadSkillAccess,
  createSkillUseCheck,
  createSkillStrategies,
  pruneOrphanSkillStates,
} from '~/skills';
import { createArtifactStore } from '~/exhibit/store';
import { createPluginLibrary } from './library';
import { createPluginService } from './service';
import { namePluginSkills } from './skills';
import { isPluginSkillId } from './ids';

type Files = Record<string, string>;

const newId = () => new mongoose.Types.ObjectId().toString();
const manifest = (name: string, rest: Record<string, unknown> = {}) =>
  JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
    name,
    version: '1.0.0',
    description: 'Tools for reports',
    ...rest,
  });
const skill = (name: string, more = '', text = 'Write it well.') =>
  `---\nname: ${name}\ndescription: Writes a ${name}\n${more}---\n${text}\n`;
const kit = (more: Files = {}): Files => ({
  'plugin.json': manifest('kit'),
  'skills/report/SKILL.md': skill('report'),
  'skills/report/reference/style.md': 'Short sentences.',
  ...more,
});
async function zip(files: Files): Promise<Buffer> {
  const archive = new JSZip();
  for (const [name, text] of Object.entries(files)) {
    archive.file(name, text, { createFolders: false });
  }
  return archive.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
}

let root: string;
let db: AllMethods;
let config: AppConfig;
let server: MongoMemoryServer;
let mayUse = true;
let mayUseServers = true;
const errors = jest.fn();
const warnings = jest.fn();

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

const getRoleByName = async () =>
  ({
    permissions: {
      [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: mayUseServers },
      [PermissionTypes.SKILLS]: { [Permissions.USE]: true },
      [PermissionTypes.PLUGINS]: { [Permissions.USE]: mayUse },
    },
  }) as IRole;
const principalsOf = (userId: string) => db.getUserPrincipals({ userId, role: 'USER' });
type Deps = PluginLibraryDeps<mongoose.Types.ObjectId>;
const findAccessibleResources: Deps['findAccessibleResources'] = async ({
  userId,
  idOnTheSource,
  resourceType,
  requiredPermissions,
}) =>
  db.findAccessibleResources(
    await db.getUserPrincipals({ userId, role: 'USER', idOnTheSource }),
    resourceType,
    requiredPermissions,
  );

const service = (more: Partial<PluginServiceDeps> = {}) =>
  createPluginService({
    db,
    store,
    download: jest.fn(),
    hasCapability: async () => false,
    findServers: async () => ({}),
    clearSignIns: async () => undefined,
    logger: { error: errors },
    grantPermission: async (grant) =>
      db.grantPermission(
        grant.principalType,
        grant.principalId,
        grant.resourceType,
        grant.resourceId,
        RoleBits.OWNER,
        grant.grantedBy,
      ),
    ...more,
  });
/** What one server process has: nothing in its memory yet. */
const start = (overrides: Partial<Deps> = {}) => {
  const skills = createPluginLibrary({
    db,
    store,
    getRoleByName,
    findAccessibleResources,
    toId: (id) => new mongoose.Types.ObjectId(id),
    loadConfig: async () => config,
    logger: { warn: warnings, error: errors },
    ...overrides,
  });
  return { ...skills, methods: skills.withSkills(db) };
};

const caller = (id = newId()): PluginCaller => ({ config, user: { id, role: 'USER' } });
const userOf = ({ user }: PluginCaller) => ({ userId: user.id, role: 'USER', idOnTheSource: null });

async function add(who: PluginCaller, files: Files = kit()): Promise<string> {
  const origin = { file: await zip(files) };
  const shown = await service().preview(who, { origin });
  if (!shown.ok || shown.value.type === 'choices') {
    throw new Error('No preview');
  }
  const added = await service().add(who, { origin, checksum: shown.value.checksum });
  if (!added.ok) {
    throw new Error(added.error.code);
  }
  return added.value.id;
}
async function update(who: PluginCaller, pluginId: string, files: Files): Promise<void> {
  const origin = { file: await zip(files) };
  const shown = await service().previewUpdate(who, pluginId, { origin });
  if (!shown.ok || shown.value.type === 'choices') {
    throw new Error('No preview');
  }
  const { checksum } = shown.value;
  expect(await service().update(who, pluginId, { origin, checksum })).toMatchObject({ ok: true });
}
const share = (pluginId: string, { user }: PluginCaller) =>
  db.grantPermission(
    PrincipalType.USER,
    user.id,
    ResourceType.PLUGIN,
    pluginId,
    RoleBits.VIEWER,
    user.id,
  );
/** What a run reads for a person with plugins. The last three wait for the ones before them. */
const READS = [
  'plugininstalls.find',
  'plugins.find',
  'groups.find',
  'aclentries.distinct',
  'pluginversions.find',
];
const listed = { on: [] as string[], off: [] as string[], allOn: false };

beforeAll(async () => {
  logger.silent = true;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-skills-'));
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
  mayUse = true;
  mayUseServers = true;
  jest.clearAllMocks();
  await Promise.all(
    ['Plugin', 'PluginVersion', 'PluginInstall', 'AclEntry', 'Skill', 'User', 'Agent'].map((name) =>
      mongoose.models[name].deleteMany({}),
    ),
  );
});

describe('the skills of the plugins a person has', () => {
  it('are found, listed, read and streamed like stored ones', async () => {
    const who = caller();
    await add(who);
    const { findSkillIds, methods, openFile } = start();
    const ids = await findSkillIds(userOf(who));
    expect(ids).toHaveLength(1);
    expect(isPluginSkillId(ids[0])).toBe(true);
    expect(disk.getDownloadStream).not.toHaveBeenCalled();

    const page = await methods.listSkillsByAccess({
      accessibleIds: ids,
      limit: 10,
      listed: { ...listed, on: [ids[0].toString()] },
    });
    expect(page.skills).toEqual([
      expect.objectContaining({ name: 'kit-report', source: 'plugin', deployment: false }),
    ]);
    const found = await methods.getSkillByName('kit-report', ids);
    expect(found).toMatchObject({ name: 'kit-report', version: 1, authorName: 'kit' });
    expect(found?.body).toContain('Write it well.');
    expect(await methods.getSkillByName('kit-report', [])).toBeNull();

    const files = await methods.listSkillFiles(ids[0]);
    expect(files.map(({ relativePath }) => relativePath)).toEqual(['reference/style.md']);
    const file = await methods.getSkillFileByPath(ids[0], 'reference/style.md');
    expect(file).toMatchObject({ source: 'plugin', content: undefined });
    const chunks: Buffer[] = [];
    for await (const chunk of await openFile(files[0].filepath)) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString()).toBe('Short sentences.');
    expect(await methods.getSkillFileByPath(ids[0], '../../plugin.json')).toBeNull();
    /** Unpacked once, however often it is used. */
    expect(disk.getDownloadStream).toHaveBeenCalledTimes(1);
  });

  it('refuses to open a path that is not the file of a plugin', async () => {
    const { openFile } = start();
    await expect(openFile(__filename)).rejects.toThrow('not the file of a plugin');
    const who = caller();
    await add(who);
    const process = start();
    const [id] = await process.findSkillIds(userOf(who));
    const [file] = await process.methods.listSkillFiles(id);
    const outside = path.join(path.dirname(file.filepath), ...Array(8).fill('..'), 'etc', 'hosts');
    await expect(process.openFile(outside)).rejects.toThrow('not the file of a plugin');
  });

  it('are gone when the role, the switch, the share or the plugin is', async () => {
    const [owner, other] = [caller(), caller()];
    const pluginId = await add(owner);
    const { findSkillIds } = start();
    const count = async (who: PluginCaller) => (await findSkillIds(userOf(who))).length;
    expect(await count(other)).toBe(0);

    await share(pluginId, other);
    /** Shared is not added. */
    expect(await count(other)).toBe(0);
    await service().saveInstall(other, pluginId, { enabled: true, accept: 1 });
    expect(await count(other)).toBe(1);
    await service().saveInstall(other, pluginId, { enabled: false });
    expect(await count(other)).toBe(0);
    await service().saveInstall(other, pluginId, { enabled: true, accept: 1 });
    mayUse = false;
    expect(await count(other)).toBe(0);
    mayUse = true;
    await mongoose.models.AclEntry.deleteMany({
      principalId: new mongoose.Types.ObjectId(other.user.id),
    });
    expect(await count(other)).toBe(0);
    expect(await count(owner)).toBe(1);
    await service().remove(owner, pluginId);
    expect(await count(owner)).toBe(0);
  });

  it('reads nothing about plugins where the role may not use them', async () => {
    mayUse = false;
    const listPluginInstalls = jest.spyOn(db, 'listPluginInstalls');
    expect(await start().findSkillIds(userOf(caller()))).toEqual([]);
    expect(listPluginInstalls).not.toHaveBeenCalled();
    listPluginInstalls.mockRestore();
  });

  it('keep their ids through an update, and stay as agreed when it brings something new', async () => {
    const [owner, other] = [caller(), caller()];
    const pluginId = await add(owner);
    await share(pluginId, other);
    await service().saveInstall(other, pluginId, { enabled: true, accept: 1 });
    const { findSkillIds, methods } = start();
    const textFor = async (who: PluginCaller) => {
      const ids = await findSkillIds(userOf(who));
      return { ids, body: (await methods.getSkillByName('kit-report', ids))?.body ?? '' };
    };
    const first = await textFor(other);

    await update(owner, pluginId, kit({ 'skills/report/SKILL.md': skill('report', '', 'Second') }));
    const second = await textFor(other);
    expect(second.ids).toEqual(first.ids);
    expect(second.body).toContain('Second');

    const more = skill('report', 'allowed-tools: web_search\n', 'Third');
    await update(owner, pluginId, kit({ 'skills/report/SKILL.md': more }));
    const waiting = await textFor(other);
    expect(waiting.ids).toEqual(first.ids);
    expect(waiting.body).toContain('Second');
    const agreed = await textFor(owner);
    expect(agreed.ids).not.toEqual(first.ids);
    expect(agreed.body).toContain('Third');
  });

  it('come after stored ones where the model gets only some', async () => {
    const who = caller();
    await add(
      who,
      Object.fromEntries([
        ['plugin.json', manifest('kit')],
        ...['a', 'b', 'c'].map((name) => [`skills/${name}/SKILL.md`, skill(name)]),
      ]),
    );
    const { skill: mine } = await db.createSkill({
      name: 'zebra',
      description: 'My own skill',
      body: 'Mine',
      author: new mongoose.Types.ObjectId(who.user.id),
      authorName: 'Me',
    });
    const { findSkillIds, methods } = start();
    const ids = await findSkillIds(userOf(who));
    const page = await methods.listSkillsByAccess({
      limit: 2,
      accessibleIds: [...ids, mine._id],
      listed: { ...listed, author: who.user.id, on: ids.map(String) },
    });
    expect(page.skills.map(({ name }) => name)).toEqual(['zebra', 'kit-a']);
    expect(page.has_more).toBe(true);
    const some = await methods.listSkillsByAccess({
      limit: 10,
      accessibleIds: ids,
      listed: { ...listed, on: ids.map(String).slice(1), without: ['kit-b'] },
    });
    expect(some.skills.map(({ name }) => name)).toEqual(['kit-c']);
  });

  it('leave the others working when one package cannot be read', async () => {
    const who = caller();
    await add(who);
    await add(who, { 'plugin.json': manifest('art'), 'skills/draw/SKILL.md': skill('draw') });
    const { findSkillIds, methods } = start();
    const ids = await findSkillIds(userOf(who));
    disk.getDownloadStream.mockRejectedValueOnce(new Error('storage is away'));
    const list = async () =>
      (await methods.listSkillsByAccess({ accessibleIds: ids, limit: 10 })).skills.length;
    expect(await list()).toBe(1);
    expect(errors).toHaveBeenCalledTimes(1);
    /** And it is tried again. */
    expect(await list()).toBe(2);
  });

  it('never hand their names to stored skills while their package cannot be read', async () => {
    const who = caller();
    const away = await add(who);
    await add(who, { 'plugin.json': manifest('art'), 'skills/draw/SKILL.md': skill('draw') });
    const [mine, other] = await Promise.all(
      ['kit-report', 'zebra'].map((name) =>
        db.createSkill({
          name,
          description: 'My own skill',
          body: 'Mine',
          author: new mongoose.Types.ObjectId(who.user.id),
          authorName: 'Me',
        }),
      ),
    );
    const { findSkillIds, methods } = start({
      store: {
        ...store,
        read: async (stored, app) => {
          if ('pluginId' in stored && stored.pluginId === away) {
            throw new Error('storage is away');
          }
          return store.read(stored, app);
        },
      },
    });
    const ids = [...(await findSkillIds(userOf(who))), mine.skill._id, other.skill._id];
    expect(await methods.getSkillByName('kit-report', ids)).toBeNull();
    expect((await methods.getSkillByName('art-draw', ids))?.body).toContain('draw');
    expect((await methods.getSkillByName('zebra', ids))?.body).toBe('Mine');
    const rows = [
      await methods.listSkillsByAccess({ accessibleIds: ids, limit: 10 }),
      await methods.listSkillsByAccess({
        accessibleIds: ids,
        limit: 10,
        listed: { ...listed, author: who.user.id, on: ids.map(String) },
      }),
    ];
    for (const { skills } of rows) {
      expect(skills.map(({ name }) => name).sort()).toEqual(['art-draw', 'zebra']);
    }
  });

  it('refuses a stored package that was changed', async () => {
    const who = caller();
    await add(who);
    const [name] = (await fs.readdir(root, { recursive: true })).filter((file) =>
      file.endsWith('.zip'),
    );
    await fs.writeFile(
      path.join(root, name),
      await zip(kit({ 'skills/report/SKILL.md': skill('report', '', 'Other text') })),
    );
    const { findSkillIds, methods } = start();
    const ids = await findSkillIds(userOf(who));
    expect(await methods.getSkillByName('kit-report', ids)).toBeNull();
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('are left out, and nothing fails, while the login may not read them', async () => {
    const refuse = async () => {
      throw Object.assign(new Error('not authorized'), { code: 13 });
    };
    const refused = start({ db: { ...db, listPluginInstalls: refuse } });
    expect(await refused.findSkillIds(userOf(caller()))).toEqual([]);
    expect(await refused.findSkillIds(userOf(caller()))).toEqual([]);
    /** Once per process, not once per chat. */
    expect(warnings).toHaveBeenCalledTimes(1);
    const { Plugin, PluginVersion, PluginInstall } = mongoose.models;
    for (const model of [Plugin, PluginVersion, PluginInstall]) {
      expect(warnings.mock.calls[0][0]).toContain(model.collection.name);
    }
    const broken = start({
      db: { ...db, listPluginInstalls: () => Promise.reject(new Error('gone')) },
    });
    await expect(broken.findSkillIds(userOf(caller()))).rejects.toThrow('gone');
  });

  it('are unpacked again when a file is gone or cut off', async () => {
    const who = caller();
    await add(who);
    const { findSkillIds, methods, openFile } = start();
    const [id] = await findSkillIds(userOf(who));
    const [{ filepath }] = await methods.listSkillFiles(id);
    const read = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of await openFile(filepath)) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString();
    };
    await fs.truncate(filepath, 5);
    expect(await read()).toBe('Short sentences.');
    /** As a clean-up of the temporary folder does it. */
    await fs.rm(path.resolve(filepath, '../../../../..'), { recursive: true });
    expect(await read()).toBe('Short sentences.');
    const [next] = await methods.listSkillFiles(id);
    expect(next.filepath).not.toBe(filepath);
  });

  it('keep a skill and its files in one version while a newer one arrives', async () => {
    const who = caller();
    const styled = (text: string) => kit({ 'skills/report/reference/style.md': text });
    const pluginId = await add(who, styled('First'));
    const { findSkillIds, methods, openFile } = start();
    const ids = await findSkillIds(userOf(who));
    const held = await methods.getSkillByName('kit-report', ids);
    await update(who, pluginId, styled('Second'));
    /** The access is checked again between looking a skill up and reading its files. */
    expect(await findSkillIds(userOf(who))).toEqual(ids);

    const read = async (version?: number) => {
      const [listed] = await methods.listSkillFiles(ids[0], version);
      const file = await methods.getSkillFileByPath(ids[0], 'reference/style.md', version);
      expect(file?.filepath).toBe(listed.filepath);
      const chunks: Buffer[] = [];
      for await (const chunk of await openFile(listed.filepath)) {
        chunks.push(Buffer.from(chunk));
      }
      return { text: Buffer.concat(chunks).toString(), id: file?.file_id };
    };
    const old = await read(held?.version);
    expect(old.text).toBe('First');
    expect((await read()).text).toBe('Second');

    /** A text that was read from the old version is not kept as one of the new version. */
    const kept = { content: 'First', isBinary: false };
    await methods.updateSkillFileContent(ids[0], 'reference/style.md', kept, old.id);
    const now = await methods.getSkillFileByPath(ids[0], 'reference/style.md');
    expect(now?.content).toBeUndefined();

    const codeEnvRef = {
      id: ids[0].toString(),
      kind: 'skill' as const,
      version: 1,
      file_id: 'stored',
      storage_session_id: 'session',
    };
    await methods.updateSkillFileCodeEnvIds([
      { skillId: ids[0], relativePath: 'reference/style.md', codeEnvRef },
    ]);
    const refs = async (version?: number) =>
      (await methods.getSkillFileByPath(ids[0], 'reference/style.md', version))?.codeEnvRef;
    expect(await refs(1)).toEqual(codeEnvRef);
    expect(await refs()).toBeUndefined();
  });

  it('are unpacked a few at a time', async () => {
    const who = caller();
    for (const name of ['one', 'two', 'three', 'four', 'five']) {
      await add(who, { ...kit(), 'plugin.json': manifest(name) });
    }
    let running = 0;
    let most = 0;
    const slow: Deps['store'] = {
      read: async (stored, used) => {
        most = Math.max(most, ++running);
        try {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return await store.read(stored, used);
        } finally {
          running--;
        }
      },
    };
    const { findSkillIds, methods } = start({ store: slow });
    const ids = await findSkillIds(userOf(who));
    const { skills } = await methods.listSkillsByAccess({ accessibleIds: ids, limit: 10 });
    expect(skills).toHaveLength(5);
    expect(most).toBe(2);
  });

  it('are read through the plugin and never through a file storage', async () => {
    const [stored, opened] = [{ getDownloadStream: jest.fn() }, createReadStream(__filename)];
    const openPluginFile = jest.fn(async () => opened);
    const strategies = createSkillStrategies({
      openPluginFile,
      getStrategyFunctions: () => stored,
    });
    expect(await strategies('plugin').getDownloadStream(undefined, '/a')).toBe(opened);
    expect(openPluginFile).toHaveBeenCalledWith('/a');
    expect(strategies('local')).toBe(stored);
    expect(strategies('deployment')).not.toBe(stored);
    opened.destroy();
  });

  it('need no folder but the temporary one', async () => {
    const who = caller();
    await add(who);
    const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'only-')));
    const temporary = jest.spyOn(os, 'tmpdir').mockReturnValue(folder);
    try {
      const { findSkillIds, methods } = start();
      const [id] = await findSkillIds(userOf(who));
      const files = await methods.listSkillFiles(id);
      expect(files).toHaveLength(1);
      expect(files[0].filepath.startsWith(folder + path.sep)).toBe(true);
      expect(await fs.readdir(folder)).toEqual([expect.stringMatching(/^librechat-plugins-/)]);
    } finally {
      temporary.mockRestore();
      await fs.rm(folder, { recursive: true });
    }
  });

  it('are unpacked once for all who ask at the same time', async () => {
    const who = caller();
    await add(who);
    const { findSkillIds, methods } = start();
    const [id] = await findSkillIds(userOf(who));
    const found = await Promise.all(Array.from({ length: 5 }, () => methods.getSkillById(id)));
    expect(found.every((one) => one?.name === 'kit-report')).toBe(true);
    expect(disk.getDownloadStream).toHaveBeenCalledTimes(1);
  });

  it('work without the programs of the package, which nothing here starts', async () => {
    const who = caller();
    await add(
      who,
      kit({
        'mcp.json': JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
          mcpServers: { local: { type: 'stdio', command: 'node', args: ['server.js'] } },
        }),
        'server.js': 'process.exit(1);',
      }),
    );
    const { findSkillIds, methods, openFile } = start();
    const ids = await findSkillIds(userOf(who));
    const { skills } = await methods.listSkillsByAccess({ accessibleIds: ids, limit: 10 });
    expect(skills.map(({ name }) => name)).toEqual(['kit-report']);
    const [{ filepath }] = await methods.listSkillFiles(ids[0]);
    const program = path.resolve(filepath, '../../../../server.js');
    expect(await fs.readFile(program, 'utf8')).toBe('process.exit(1);');
    await expect(openFile(program)).rejects.toThrow('not the file of a plugin');
  });

  it('cost the same few reads for one plugin and for ten, and none without the permission', async () => {
    const who = caller();
    const queries: string[] = [];
    const count = async () => {
      queries.length = 0;
      const { findSkillIds, findServerNames } = start();
      /** As a run does it. */
      await Promise.all([findSkillIds(userOf(who)), findServerNames(userOf(who))]);
      return queries.length;
    };
    mongoose.set('debug', (name: string, method: string) => {
      /** The models of this test still build their indexes. */
      if (method !== 'createIndex') {
        queries.push(`${name}.${method}`);
      }
    });
    try {
      mayUse = false;
      expect(await count()).toBe(0);
      mayUse = true;
      await count();
      expect(queries).toEqual(READS.slice(0, 1));
      await add(who);
      const one = await count();
      for (let number = 1; number < 10; number++) {
        await add(who, { ...kit(), 'plugin.json': manifest(`kit${number}`) });
      }
      expect(await count()).toBe(one);
      expect(queries).toEqual(READS);
    } finally {
      mongoose.set('debug', false);
    }
  });

  describe('over the limit of the folder', () => {
    async function setup(cacheBytes: number) {
      const who = caller();
      const text = 'Long. '.repeat(400);
      await add(who, kit({ 'skills/report/reference/style.md': text }));
      await add(who, {
        'plugin.json': manifest('art'),
        'skills/draw/SKILL.md': skill('draw', '', text),
      });
      const app = await AppService({ config: { agentPlugins: { library: { cacheBytes } } } });
      const skills = start({ loadConfig: async () => app });
      const ids = await skills.findSkillIds(userOf(who));
      const readAll = async () => {
        for (const id of ids) {
          expect(await skills.methods.getSkillById(id)).not.toBeNull();
        }
      };
      return { ...skills, ids, readAll };
    }

    it('takes up a dropped package again for as long as its files are there', async () => {
      const { readAll } = await setup(4000);
      await readAll();
      await readAll();
      await readAll();
      expect(disk.getDownloadStream).toHaveBeenCalledTimes(2);
    });

    it('deletes the files at once where the dropped ones take too much', async () => {
      const { ids, methods, openFile, readAll } = await setup(1024);
      const files = (await Promise.all(ids.map((id) => methods.listSkillFiles(id)))).flat();
      await readAll();
      await readAll();
      expect(disk.getDownloadStream.mock.calls.length).toBeGreaterThanOrEqual(4);
      const [{ filepath }] = files;
      const base = path.resolve(filepath, '../../../../..');
      for (let tries = 0; (await fs.readdir(base)).length > 1 && tries < 100; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await fs.readdir(base)).toHaveLength(1);
      /** A file that was listed before is still found. */
      const chunks: Buffer[] = [];
      for await (const chunk of await openFile(filepath)) {
        chunks.push(Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks).toString()).toContain('Long.');
    });
  });
});

describe('the remote servers of the plugins a person has', () => {
  const servers = (url: string): Files => ({
    'mcp.json': JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
      mcpServers: { docs: { type: 'streamable-http', url } },
    }),
  });

  it('are found for each person who has them, with nothing of the person in them', async () => {
    const [owner, other] = [caller(), caller()];
    const pluginId = await add(owner, kit(servers('https://docs.example.com/mcp')));
    await share(pluginId, other);
    const { findServers } = start();
    expect(await findServers(userOf(other))).toEqual({});
    await service().saveInstall(other, pluginId, { enabled: true, accept: 1 });
    const found = await findServers(userOf(owner));
    expect(Object.values(found)).toEqual([
      {
        pluginId,
        source: 'user',
        title: 'kit docs',
        oauthPrompt: 'on_use',
        type: 'streamable-http',
        url: 'https://docs.example.com/mcp',
      },
    ]);
    expect(await findServers(userOf(other))).toEqual(found);
    await service().saveInstall(other, pluginId, { enabled: false });
    expect(await findServers(userOf(other))).toEqual({});
  });

  it('are found only for a role that may use MCP servers', async () => {
    const who = caller();
    await add(who, kit(servers('https://docs.example.com/mcp')));
    const { findServerNames, findSkillIds } = start();
    expect(await findServerNames(userOf(who))).toHaveLength(1);
    mayUseServers = false;
    expect(await findServerNames(userOf(who))).toEqual([]);
    expect(await findSkillIds(userOf(who))).not.toEqual([]);
  });

  it('cost a run no read beside the ones for the skills', async () => {
    const who = caller();
    await add(who, kit(servers('https://docs.example.com/mcp')));
    const { findServerNames, findSkillIds } = start();
    const list = jest.spyOn(db, 'listPluginInstalls');
    const [, names] = await Promise.all([findSkillIds(userOf(who)), findServerNames(userOf(who))]);
    expect(names).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(1);
    /** Nothing is kept for the next one. */
    await findSkillIds(userOf(who));
    expect(list).toHaveBeenCalledTimes(2);
    list.mockRestore();
  });

  it('are found for a lookup that only knows who the person is', async () => {
    const who = caller();
    await mongoose.models.User.create({
      _id: who.user.id,
      role: 'USER',
      name: 'Ann',
      provider: 'local',
      email: 'ann@example.com',
    });
    await add(who, kit(servers('https://docs.example.com/mcp')));
    const { findServers } = start();
    const { userId } = userOf(who);
    expect(Object.keys(await findServers({ userId }))).toHaveLength(1);
    expect(await findServers({ userId: newId() })).toEqual({});
  });

  it('are another server, which needs agreement, once the address is another one', async () => {
    const [owner, other] = [caller(), caller()];
    const pluginId = await add(owner, kit(servers('https://docs.example.com/mcp')));
    await share(pluginId, other);
    await service().saveInstall(other, pluginId, { enabled: true, accept: 1 });
    const { findServers } = start();
    const namesFor = async (who: PluginCaller) => Object.keys(await findServers(userOf(who)));
    const [first] = await namesFor(other);

    await update(owner, pluginId, kit(servers('https://elsewhere.example.com/mcp')));
    expect(await namesFor(other)).toEqual([first]);
    const [next] = await namesFor(owner);
    expect(next).not.toBe(first);
    await service().saveInstall(other, pluginId, { enabled: true, accept: 2 });
    expect(await namesFor(other)).toEqual([next]);
  });

  it('keep their name while only the texts of the plugin change', async () => {
    const who = caller();
    const address = servers('https://docs.example.com/mcp');
    const pluginId = await add(who, kit(address));
    const { findServers } = start();
    const before = Object.keys(await findServers(userOf(who)));
    expect(before).toHaveLength(1);
    await update(who, pluginId, kit({ ...address, 'skills/report/reference/style.md': 'New' }));
    expect(Object.keys(await findServers(userOf(who)))).toEqual(before);
  });

  it('are not looked for in a package that has none', async () => {
    const who = caller();
    await add(who);
    expect(await start().findServers(userOf(who))).toEqual({});
    expect(disk.getDownloadStream).not.toHaveBeenCalled();
  });

  it('are announced when they change, and only then', async () => {
    const onChange = jest
      .fn()
      .mockRejectedValue(new Error('cache is away'))
      .mockImplementationOnce(() => {
        throw new Error('no registry yet');
      });
    const announcing = service({ onChange });
    const who = caller();
    const pluginId = await add(who);
    expect(await announcing.saveInstall(who, pluginId, { enabled: false })).toMatchObject({
      ok: true,
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(await announcing.remove(who, newId())).toMatchObject({ ok: false });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(await announcing.remove(who, pluginId)).toMatchObject({ ok: true });
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});

describe('using such a skill', () => {
  const accessDeps = (skills: ReturnType<typeof start>) => ({
    getUserById: db.getUserById,
    canUseSkills: async () => true,
    canCreateSkill: async () => false,
    findPluginSkillIds: skills.findSkillIds,
    withDeploymentSkillIds: (ids: mongoose.Types.ObjectId[]) => ids,
    findAccessibleResources: async () => [],
  });
  const makeUser = async (states: Record<string, boolean> = {}) => {
    const user = await mongoose.models.User.create({
      email: `${newId()}@example.com`,
      role: 'USER',
      provider: 'local',
      skillStates: states,
    });
    return caller(user._id.toString());
  };

  it('is on once the plugin is added, until the person switches it off', async () => {
    const who = await makeUser();
    await add(who);
    const skills = start();
    const params = { enabled: true, ...userOf(who) };
    const access = await loadSkillAccess(params, accessDeps(skills));
    const [id] = access.accessibleSkillIds.map(String);
    expect(access.skillStates).toEqual({ [id]: true });
    expect(access.editableSkillIds).toEqual([]);

    await mongoose.models.User.updateOne(
      { _id: who.user.id },
      { $set: { [`skillStates.${id}`]: false } },
    );
    expect((await loadSkillAccess(params, accessDeps(skills))).skillStates).toEqual({
      [id]: false,
    });
  });

  it('keeps its saved switch for as long as the person has the plugin', async () => {
    const who = await makeUser();
    const pluginId = await add(who);
    const { findSkillIds, findSwitchableSkillIds } = start();
    const [id] = (await findSkillIds(userOf(who))).map(String);
    const findPluginSkillIds = jest.fn(() => findSwitchableSkillIds(userOf(who)));
    const save = (states: Record<string, boolean>) =>
      pruneOrphanSkillStates(states, {
        findPluginSkillIds,
        findExistingSkillIds: async () => [],
        findAccessibleSkillIds: async () => [],
      });
    expect(await save({ [id]: false, [newId()]: false })).toEqual({ [id]: false });
    /** Also while the whole plugin is switched off. */
    await service().saveInstall(who, pluginId, { enabled: false });
    expect(await save({ [id]: false })).toEqual({ [id]: false });
    await service().remove(who, pluginId);
    expect(await save({ [id]: false })).toEqual({});
    findPluginSkillIds.mockClear();
    await save({ [newId()]: true });
    expect(findPluginSkillIds).not.toHaveBeenCalled();
  });

  it('is checked again at the moment of use', async () => {
    const who = await makeUser();
    const pluginId = await add(who);
    const skills = start();
    const [id] = await skills.findSkillIds(userOf(who));
    const hasPermission = jest.fn(async () => true);
    const check = createSkillUseCheck({
      hasPermission,
      getRoleByName,
      getUserById: db.getUserById,
      findPluginSkillIds: skills.findSkillIds,
      getUserPrincipals: ({ userId }) => principalsOf(userId),
    });
    const found = await skills.methods.getSkillById(id);
    if (!found) {
      throw new Error('No skill');
    }
    const accepts = (ids = [id.toString()]) =>
      check({
        req: { user: { id: who.user.id } },
        scopes: [{ ids, selectedByAgent: false }],
      }).accept(found);
    expect(await accepts()).toBe(true);
    /** Outside of what the agent may use. */
    expect(await accepts([])).toBe(false);
    await service().saveInstall(who, pluginId, { enabled: false });
    expect(await accepts()).toBe(false);
    await service().saveInstall(who, pluginId, { enabled: true, accept: 1 });
    expect(await accepts()).toBe(true);
    await service().remove(who, pluginId);
    expect(await accepts()).toBe(false);
    /** An entry for a skill with this id would mean nothing. */
    expect(hasPermission).not.toHaveBeenCalled();
  });
});

describe('the plugins of an agent', () => {
  const makeUser = async () => {
    const user = await mongoose.models.User.create({
      email: `${newId()}@example.com`,
      provider: 'local',
      role: 'USER',
    });
    return caller(user._id.toString());
  };
  const server = (url: string, headers?: Record<string, string>): Files => ({
    'mcp.json': JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
      mcpServers: { docs: { type: 'streamable-http', url, headers } },
    }),
  });
  const files = kit(server('https://docs.example.com/mcp'));
  const nothing = { skillIds: [], servers: [], withSkills: true };
  const source = (author: PluginCaller, id: string, version = 1) => ({
    author: author.user.id,
    plugins: [{ id, version }],
  });
  async function saveAgent(
    author: PluginCaller,
    id: string,
    users: PluginCaller[] = [],
    version = 1,
  ) {
    const agent = await db.createAgent({
      id: `agent_${newId()}`,
      provider: 'openAI',
      model: 'a-model',
      author: new mongoose.Types.ObjectId(author.user.id),
      plugins: [{ id, version }],
    });
    for (const { user } of users) {
      await db.grantPermission(
        PrincipalType.USER,
        user.id,
        ResourceType.AGENT,
        agent._id,
        RoleBits.VIEWER,
        user.id,
      );
    }
    return agent.id;
  }

  it('work for somebody who does not have them, for as long as the author does', async () => {
    const [author, reader] = [await makeUser(), await makeUser()];
    const owner = await makeUser();
    const pluginId = await add(owner, files);
    await share(pluginId, author);
    const { agents, methods } = start();
    const parts = () => agents.addParts(source(author, pluginId), userOf(reader), nothing);
    const found = await parts();
    expect(found.added).toEqual(found.skillIds.map(String));
    expect(found).toMatchObject({ servers: [expect.stringMatching(/^kit-docs-/)] });
    const [id] = found.skillIds;
    expect(await methods.getSkillByName('kit-report', [id])).toMatchObject({ _id: id });
    expect(warnings).not.toHaveBeenCalled();

    await db.revokePermission({
      principalType: PrincipalType.USER,
      principalId: author.user.id,
      resourceType: ResourceType.PLUGIN,
      resourceId: pluginId,
    });
    expect(await parts()).toEqual({ skillIds: [], servers: [], added: [] });
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('without plugins'), {
      pluginIds: [pluginId],
    });
    await share(pluginId, author);
    expect((await parts()).added).toHaveLength(1);
    await service().remove(owner, pluginId);
    expect((await parts()).added).toEqual([]);
  });

  it('give nothing that the role of the person who uses the agent does not allow', async () => {
    const [author, reader] = [await makeUser(), await makeUser()];
    const pluginId = await add(author, files);
    const { agents } = start();
    const parts = (own = nothing) => agents.addParts(source(author, pluginId), userOf(reader), own);
    mayUseServers = false;
    expect(await parts()).toMatchObject({ servers: [], added: [expect.any(String)] });
    mayUseServers = true;
    expect(await parts({ ...nothing, withSkills: false })).toMatchObject({
      servers: [expect.any(String)],
      added: [],
    });
    mayUse = false;
    expect(await parts()).toEqual({ skillIds: [], servers: [], added: [] });
  });

  it('stay in the version that was agreed to, also for a person who has a newer one', async () => {
    const author = await makeUser();
    const pluginId = await add(author, files);
    /** The new address is what needs a new agreement. */
    await update(author, pluginId, {
      ...kit(server('https://new.example.com/mcp')),
      'skills/new/SKILL.md': skill('new'),
    });
    const { agents, findSkillIds, methods } = start();
    const own = await findSkillIds(userOf(author));
    expect(own).toHaveLength(2);
    const other = new mongoose.Types.ObjectId();
    const found = await agents.addParts(source(author, pluginId), userOf(author), {
      ...nothing,
      skillIds: [other, ...own],
    });
    expect(found.skillIds).toHaveLength(2);
    expect(found.skillIds[0]).toBe(other);
    expect(await methods.getSkillByName('kit-new', found.skillIds)).toBeNull();
    expect(await methods.getSkillByName('kit-report', found.skillIds)).toMatchObject({
      version: 1,
    });
  });

  it('give their servers only to who may use the agent, and say which agent does', async () => {
    const [author, reader, stranger] = [await makeUser(), await makeUser(), await makeUser()];
    const pluginId = await add(author, files);
    const agentId = await saveAgent(author, pluginId, [author, reader]);
    const { findServers, findServerNames } = start();
    const found = await findServers(userOf(reader));
    const [name] = Object.keys(found);
    expect(found[name]).toMatchObject({ pluginId, consumeOnly: true, conveyedBy: [agentId] });
    expect(await findServers({ ...userOf(reader), name })).toEqual(found);
    expect(await findServers(userOf(stranger))).toEqual({});
    /** Only the agent has it: it is not in the person's other chats. */
    expect(await findServerNames(userOf(reader))).toEqual([]);
    /** Their own counts more, and is theirs to use anywhere. */
    expect((await findServers(userOf(author)))[name]).not.toHaveProperty('consumeOnly');
    await service().remove(author, pluginId);
    expect(await findServers(userOf(reader))).toEqual({});
  });

  it('keep the servers of two versions apart that differ only in their headers', async () => {
    const [author, reader] = [await makeUser(), await makeUser()];
    const url = 'https://docs.example.com/mcp';
    const pluginId = await add(author, kit(server(url)));
    await saveAgent(author, pluginId, [reader]);
    await update(author, pluginId, kit(server(url, { 'X-Project': 'two' })));
    await saveAgent(author, pluginId, [reader], 2);
    const { agents, findServers } = start();
    const inAgent = async (version: number) =>
      (await agents.addParts(source(author, pluginId, version), userOf(reader), nothing)).servers;
    const [[first], [second]] = [await inAgent(1), await inAgent(2)];
    const found = await findServers(userOf(reader));
    expect(Object.keys(found).sort()).toEqual([first, second].sort());
    expect(found[first]).not.toHaveProperty('headers');
    expect(found[second]).toMatchObject({ headers: { 'X-Project': 'two' } });
  });

  it('cost a lookup of any other server nothing, and one read where no agent has any', async () => {
    const who = await makeUser();
    const { findServers } = start();
    const queries: string[] = [];
    mongoose.set('debug', (model: string, method: string) => {
      if (method !== 'createIndex') {
        queries.push(`${model}.${method}`);
      }
    });
    try {
      expect(await findServers({ ...userOf(who), name: 'github' })).toEqual({});
      expect(queries).toEqual([]);
      expect(await findServers(userOf(who))).toEqual({});
      expect(queries).toEqual(['plugininstalls.find', 'agents.find']);
    } finally {
      mongoose.set('debug', false);
    }
  });

  it('are looked up for many authors with few reads, and by name only for those who fit', async () => {
    const reader = await makeUser();
    const access = { running: 0, most: 0 };
    const deps: Partial<Deps> = {
      findAccessibleResources: async (params) => {
        access.running += 1;
        access.most = Math.max(access.most, access.running);
        try {
          return await findAccessibleResources(params);
        } finally {
          access.running -= 1;
        }
      },
    };
    const addAgents = async (from: number, to: number) => {
      for (let number = from; number < to; number++) {
        const author = await makeUser();
        const named = { ...files, 'plugin.json': manifest(`kit${number}`) };
        await saveAgent(author, await add(author, named), [reader]);
      }
    };
    const queries: string[] = [];
    const count = async (name?: string) => {
      const { findServers } = start(deps);
      queries.length = 0;
      const names = Object.keys(await findServers({ ...userOf(reader), name }));
      const reads: Record<string, number> = {};
      queries.forEach((query) => (reads[query] = (reads[query] ?? 0) + 1));
      return { names, reads };
    };
    mongoose.set('debug', (model: string, method: string) => {
      if (method !== 'createIndex') {
        queries.push(`${model}.${method}`);
      }
    });
    try {
      await addAgents(0, 2);
      const [name] = (await count()).names.filter((found) => found.startsWith('kit1-'));
      const few = await count(name);
      await addAgents(2, 14);
      access.most = 0;
      const all = await count();
      expect(all.names).toHaveLength(14);
      /** The person, and each author, a few at a time. Everything else is read once for all. */
      expect(all.reads).toEqual({
        'plugininstalls.find': 1,
        'agents.find': 1,
        'users.find': 1,
        'plugins.find': 1,
        'pluginversions.find': 1,
        'groups.find': 15,
        'aclentries.distinct': 15,
      });
      expect(access.most).toBeLessThanOrEqual(4);
      expect(await count(name)).toEqual(few);
      expect(few).toEqual({
        names: [name],
        reads: {
          'plugininstalls.find': 1,
          'agents.find': 1,
          'users.find': 1,
          /** Once to see whose name fits. */
          'plugins.find': 2,
          'pluginversions.find': 1,
          'groups.find': 2,
          'aclentries.distinct': 2,
        },
      });
    } finally {
      mongoose.set('debug', false);
    }
  });

  it('go by the access of each author, also where several have the same plugin', async () => {
    const [owner, first, second, reader] = [
      await makeUser(),
      await makeUser(),
      await makeUser(),
      await makeUser(),
    ];
    const pluginId = await add(owner, files);
    await share(pluginId, first);
    const [agentId] = [
      await saveAgent(first, pluginId, [reader]),
      await saveAgent(second, pluginId, [reader]),
    ];
    const { findServers } = start();
    expect(Object.values(await findServers(userOf(reader)))).toEqual([
      expect.objectContaining({ conveyedBy: [agentId] }),
    ]);
  });

  it('cost a run the same few reads for one plugin and for ten', async () => {
    const [author, reader] = [await makeUser(), await makeUser()];
    const wanted = [{ id: await add(author, files), version: 1 }];
    const queries: string[] = [];
    const count = async () => {
      const { agents } = start();
      queries.length = 0;
      await agents.addParts({ author: author.user.id, plugins: wanted }, userOf(reader), nothing);
      return [...queries];
    };
    mongoose.set('debug', (model: string, method: string) => {
      if (method !== 'createIndex') {
        queries.push(`${model}.${method}`);
      }
    });
    try {
      const one = await count();
      expect([...one].sort()).toEqual([
        'aclentries.distinct',
        'groups.find',
        'plugins.find',
        'pluginversions.find',
        /** The author. */
        'users.find',
        /** The switches of the person, who has no skill of their own. */
        'users.findOne',
      ]);
      for (let number = 1; number < 10; number++) {
        const id = await add(author, { ...files, 'plugin.json': manifest(`kit${number}`) });
        wanted.push({ id, version: 1 });
      }
      expect((await count()).sort()).toEqual([...one].sort());
    } finally {
      mongoose.set('debug', false);
    }
  });

  it('are checked again at the moment a skill is used', async () => {
    const [author, reader] = [await makeUser(), await makeUser()];
    const pluginId = await add(author, files);
    const { agents, findSkillIds, methods } = start();
    const from = source(author, pluginId);
    const { skillIds } = await agents.addParts(from, userOf(reader), nothing);
    const found = await methods.getSkillById(skillIds[0]);
    if (!found) {
      throw new Error('No skill');
    }
    const accepts = (plugins?: typeof from, history = false) =>
      createSkillUseCheck({
        getRoleByName,
        getUserById: db.getUserById,
        findPluginSkillIds: findSkillIds,
        hasPermission: async () => true,
        findAgentSkillIds: agents.findAgentSkillIds,
        getUserPrincipals: ({ userId }) => principalsOf(userId),
      })({
        history,
        req: { user: { id: reader.user.id } },
        scopes: [{ ids: skillIds.map(String), selectedByAgent: false, plugins }],
      }).accept(found);
    expect(await accepts(from)).toBe(true);
    expect(await accepts(from, true)).toBe(true);
    /** In a chat without the agent. */
    expect(await accepts()).toBe(false);
    /** The person who uses the agent loses the permission during the run. */
    mayUse = false;
    expect(await accepts(from)).toBe(false);
    mayUse = true;
    expect(await accepts(from)).toBe(true);
    await service().remove(author, pluginId);
    expect(await accepts(from)).toBe(false);
  });

  it('can have single skills switched off by each person who may use the agent', async () => {
    const [author, reader, stranger] = [await makeUser(), await makeUser(), await makeUser()];
    const pluginId = await add(author, files);
    const agentId = await saveAgent(author, pluginId, [reader]);
    const { agents, findSwitchableSkillIds } = start();
    const { added } = await agents.addParts(source(author, pluginId), userOf(reader), nothing);
    const save = (who: PluginCaller) =>
      pruneOrphanSkillStates(
        { [added[0]]: false },
        {
          findPluginSkillIds: () => findSwitchableSkillIds(userOf(who)),
          findExistingSkillIds: async () => [],
          findAccessibleSkillIds: async () => [],
        },
      );
    expect(await save(reader)).toEqual({ [added[0]]: false });
    /** Nobody has read the switches of somebody without a skill, so they come with the agent's. */
    await db.updateUser(reader.user.id, { skillStates: { [added[0]]: false } });
    const parts = (skillIds: mongoose.Types.ObjectId[]) =>
      agents.addParts(source(author, pluginId), userOf(reader), { ...nothing, skillIds });
    expect((await parts([])).switches).toEqual({ [added[0]]: false });
    expect(await parts([new mongoose.Types.ObjectId()])).not.toHaveProperty('switches');
    expect(await save(author)).toEqual({ [added[0]]: false });
    expect(await save(stranger)).toEqual({});
    mayUse = false;
    expect(await save(reader)).toEqual({});
    mayUse = true;
    await db.deleteAgent({ id: agentId });
    expect(await save(reader)).toEqual({});
  });

  it('are given to an agent only by who has them, and only as they are now', async () => {
    const [owner, author, editor] = [await makeUser(), await makeUser(), await makeUser()];
    const pluginId = await add(owner, files);
    const { agents } = start();
    const check = (who: PluginCaller, of: PluginCaller, version = 1) =>
      agents.check([{ id: pluginId, version }], userOf(who), of.user.id);
    expect(await check(owner, owner)).toBeNull();
    expect(await check(author, author)).toBe('plugin_not_found');
    await share(pluginId, editor);
    expect(await check(editor, author)).toBe('plugin_author_access');
    await share(pluginId, author);
    expect(await check(editor, author)).toBeNull();
    await update(owner, pluginId, { ...files, 'skills/new/SKILL.md': skill('new') });
    expect(await check(editor, author)).toBe('plugin_version_conflict');
    expect(await check(editor, author, 2)).toBeNull();
    mayUse = false;
    expect(await check(owner, owner, 2)).toBe('plugin_not_found');
  });
});

describe('the names of such skills', () => {
  const named = (names: string[], plugin = 'kit') =>
    Object.fromEntries(namePluginSkills(names, plugin));

  it('start with the name of the plugin', () => {
    expect(named(['report', 'kit', 'kit-check', 'kitten'])).toEqual({
      report: 'kit-report',
      kit: 'kit',
      'kit-check': 'kit-check',
      kitten: 'kit-kitten',
    });
    expect(named(['report'], 'my.kit')).toEqual({ report: 'my-kit-report' });
  });

  it('are unique in the plugin whatever the order of its folders', () => {
    const names = { report: 'kit-report-2', 'kit-report': 'kit-report' };
    expect(named(['report', 'kit-report'])).toEqual(names);
    expect(named(['kit-report', 'report'])).toEqual(names);
  });

  it('keep the own name of the skill where both are too long', () => {
    const long = 'a'.repeat(60);
    expect(named([long])).toEqual({ [long]: `kit-${long}` });
    expect(named([`${long}bbbb`])).toEqual({ [`${long}bbbb`]: `${long}bbbb` });
    expect(named(['report'], 'p'.repeat(64)).report).toMatch(/^p{57}-report$/);
  });

  it('never is a word of the app', () => {
    expect(named(['help'], 'help')).toEqual({ help: 'help-help' });
  });
});
