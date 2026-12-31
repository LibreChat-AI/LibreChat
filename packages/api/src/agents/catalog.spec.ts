import os from 'os';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { Constants } from '@librechat/agents';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { ToolExecuteResult } from '@librechat/agents';
import type { AllMethods } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { Types } from 'mongoose';
import type { PrimeInvokedSkillsDeps } from './skillFiles';
import type { ToolExecuteOptions } from './handlers';
import type { ServerRequest } from '~/types';
import {
  mergeDeploymentSkillIds,
  getDeploymentSkillIdByName,
  initializeDeploymentSkills,
  createDeploymentSkillMethods,
} from '~/skills/deployment';
import { createSkillLearningDeps, resolveSkillLearningRun } from '~/skills/learning';
import { buildSkillPrimeContentParts, injectSkillCatalog } from './skills';
import { loadPluginsFromDirectory } from '~/plugins/deployment';
import { createToolExecuteHandler } from './handlers';
import { createSkillUseCheck } from '~/skills/access';
import { pluginSchemaId } from '~/plugins/constants';
import { primeInvokedSkills } from './skillFiles';

let mongo: MongoMemoryServer;
let methods: AllMethods;

const userId = new mongoose.Types.ObjectId();
const otherId = new mongoose.Types.ObjectId();
const me = { principalType: PrincipalType.USER, principalId: userId };

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri());
  methods = createMethods(mongoose);
  await mongoose.models.Skill.init();
}, 30000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await Promise.all(
    ['Skill', 'User', 'AclEntry'].map((name) => mongoose.models[name].deleteMany({})),
  );
  await mongoose.models.User.create({
    _id: userId,
    name: 'Person',
    email: 'person@example.com',
    provider: 'local',
    role: 'USER',
  });
});

async function createSkill(
  name: string,
  { author = userId, disabled }: { author?: Types.ObjectId; disabled?: boolean } = {},
): Promise<Types.ObjectId> {
  const { skill } = await methods.createSkill({
    name,
    description: `Description of ${name}, long enough to pass validation`,
    body: `${name} body`,
    author,
    authorName: 'Owner',
    ...(disabled && { frontmatter: { 'disable-model-invocation': true } }),
  });
  const id = skill._id as Types.ObjectId;
  await grant(id, author.equals(userId) ? PermissionBits.VIEW | PermissionBits.EDIT : undefined);
  return id;
}

async function grant(id: Types.ObjectId, bits: number = PermissionBits.VIEW): Promise<void> {
  await methods.grantPermission(PrincipalType.USER, userId, ResourceType.SKILL, id, bits, otherId);
}

async function edit(id: Types.ObjectId, update: { description?: string; name?: string }) {
  const skill = await methods.getSkillById(id);
  await methods.updateSkill({ id: id.toString(), expectedVersion: skill!.version, update });
}

async function set(id: Types.ObjectId, fields: Record<string, unknown>): Promise<void> {
  await mongoose.models.Skill.collection.updateOne({ _id: id }, { $set: fields });
}

async function setUser(fields: Record<string, unknown>): Promise<void> {
  await mongoose.models.User.collection.updateOne({ _id: userId }, { $set: fields });
}

interface RunOptions {
  maxCatalogSkills?: number;
  skillStates?: Record<string, boolean>;
  contextWindowTokens?: number;
  userId?: string;
  defaultActiveOnShare?: boolean;
  missing?: 'scope' | 'check';
}

/** The use check over the real user, roles and permissions of the test database. */
const skillCheck = () =>
  createSkillUseCheck({
    getUserById: methods.getUserById,
    getUserPrincipals: methods.getUserPrincipals,
    hasPermission: methods.hasPermission,
    findPluginSkillIds: async () => [],
    getRoleByName: async (role) => ({ permissions: { SKILLS: { USE: role !== 'RESTRICTED' } } }),
  });

async function run(accessibleSkillIds: Types.ObjectId[], options: RunOptions = {}) {
  const { missing, contextWindowTokens = 200_000, ...catalogOptions } = options;
  const agent = { id: 'agent_catalog' } as unknown as Agent;
  /* The deployment registry is empty unless a test loads one. */
  const skills = createDeploymentSkillMethods({
    getSkillByName: methods.getSkillByName,
    listSkillsByAccess: methods.listSkillsByAccess,
    getSkillFileByPath: methods.getSkillFileByPath,
  } as Parameters<typeof createDeploymentSkillMethods>[0]);
  const catalog = await injectSkillCatalog({
    agent,
    toolDefinitions: undefined,
    toolRegistry: undefined,
    accessibleSkillIds,
    contextWindowTokens,
    listSkillsByAccess: skills.listSkillsByAccess,
    userId: userId.toString(),
    ...catalogOptions,
  });
  const text = agent.additional_instructions ?? '';
  const listed = [...text.matchAll(/^- ([a-z0-9-]+)/gm)].map((match) => match[1]);

  const req = { user: { id: userId.toString(), role: 'USER' }, config: {} };
  const configurable = {
    req,
    skillScope:
      missing === 'scope'
        ? undefined
        : { ids: accessibleSkillIds.map(String), selectedByAgent: false },
    accessibleSkillIds: catalog.activeSkillIds,
    activeSkillNames: catalog.activeSkillNames,
    codeEnvAvailable: true,
    skillAuthoringAvailable: true,
    fileAuthoringToolNames: new Set(['create_file', 'edit_file']),
  };
  const handler = createToolExecuteHandler({
    getDeploymentSkillIdByName,
    getSkillByName: skills.getSkillByName,
    getSkillFileByPath: skills.getSkillFileByPath,
    getAuthorSkillByName: ({ name }) => methods.getAuthorSkillByName({ name, author: userId }),
    createSkill: methods.createSkill,
    grantSkillOwner: ({ skillId }) =>
      grant(skillId as Types.ObjectId, PermissionBits.VIEW | PermissionBits.EDIT),
    canCreateSkill: async ({ user, req }) => (user ?? req.user).role === 'USER',
    canEditSkill: async () => true,
    checkSkillUse: missing === 'check' ? undefined : skillCheck(),
    loadTools: async () => ({ loadedTools: [], configurable }),
  } as ToolExecuteOptions);
  const call = async (name: string, args: Record<string, string>): Promise<ToolExecuteResult> => {
    const [result] = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
      void handler.handle('on_tool_execute', {
        resolve,
        reject,
        toolCalls: [{ id: 'call', name, args }],
      });
    });
    return result;
  };
  const answer = (result: ToolExecuteResult) => result.errorMessage ?? 'loaded';

  return {
    text,
    listed,
    configurable,
    call,
    skill: (skillName: string) => call('skill', { skillName }),
    read: (path: string) => call('read_file', { path }),
    /** What each way to a skill answers, in the words the model gets. */
    ways: async (name: string) => ({
      skill: answer(await call('skill', { skillName: name })),
      read: answer(await call('read_file', { path: `skills/${name}/SKILL.md` })),
      file: answer(await call('read_file', { path: `skills/${name}/references/none.md` })),
      bare: answer(await call('read_file', { path: `${name}/SKILL.md` })),
      edit: answer(
        await call('edit_file', {
          path: `skills/${name}/SKILL.md`,
          old_text: 'text that is not there',
          new_text: 'other',
        }),
      ),
    }),
  };
}

/** Allowed: every way gets to the skill's content. */
const allowed = (name: string) => ({
  skill: 'loaded',
  read: 'loaded',
  file: `File not found: "references/none.md" in skill "${name}"`,
  bare: 'loaded',
  edit: expect.stringContaining('old_text'),
});

/** Refused: one text, and a path without the prefix goes on to the sandbox. */
const refused = (name: string) => {
  const unknown = `Skill "${name}" not found or not accessible`;
  return {
    skill: unknown,
    read: unknown,
    file: unknown,
    bare: expect.stringContaining('code-execution sandbox'),
    edit: unknown,
  };
};

describe('whether a skill may be used is decided when it is used', () => {
  type Change = (id: Types.ObjectId) => Promise<unknown>;
  const changes: Array<[string, Change]> = [
    [
      'the access is taken away',
      (id) => methods.revokePermission({ ...me, resourceId: id, resourceType: ResourceType.SKILL }),
    ],
    ['the person switches it off', (id) => setUser({ skillStates: { [id.toString()]: false } })],
    ['the stored role loses skills', () => setUser({ role: 'RESTRICTED' })],
    ['the user no longer exists', () => mongoose.models.User.deleteMany({})],
    ['it is taken down', (id) => set(id, { 'marketplace.disabled': true })],
    ['it is being deleted', (id) => set(id, { deletingAt: new Date() })],
    ['it never existed', () => mongoose.models.Skill.deleteMany({})],
  ];

  it.each(changes)('refuses every way once %s', async (_case, change) => {
    const id = await createSkill('lent');
    const agent = await run([id]);
    expect(await agent.ways('lent')).toEqual(allowed('lent'));

    await change(id);

    expect(await agent.ways('lent')).toEqual(refused('lent'));
  });

  it.each(['scope', 'check'] as const)('refuses skill use without the %s', async (missing) => {
    const agent = await run([await createSkill('lent')], { missing });
    expect(await agent.ways('lent')).toEqual(refused('lent'));
  });

  it.each(['getUserById', 'getUserPrincipals', 'hasPermission'] as const)(
    'reports a failure in %s and retries on the next call',
    async (lookup) => {
      const id = await createSkill('lent', { author: otherId });
      const skillStates = { [id.toString()]: true };
      await setUser({ skillStates });
      const read = jest.spyOn(methods, lookup);
      try {
        const agent = await run([id], { skillStates });
        read.mockRejectedValueOnce(new Error('database unavailable'));
        expect((await agent.skill('lent')).errorMessage).toBe(
          'Could not check skill access. Please try again.',
        );
        expect((await agent.skill('lent')).status).toBe('success');
      } finally {
        read.mockRestore();
      }
    },
  );

  it('follows a skill to its new name', async () => {
    const id = await createSkill('before-rename');
    const agent = await run([id]);

    await edit(id, { name: 'after-rename' });

    expect(await agent.ways('after-rename')).toEqual(allowed('after-rename'));
    expect(await agent.ways('before-rename')).toEqual(refused('before-rename'));
  });

  it('gives no skill from outside the scope that shares a name with one inside', async () => {
    const chosen = await createSkill('same-name', { author: otherId });
    await createSkill('same-name');
    await setUser({ skillStates: { [chosen.toString()]: true } });
    const agent = await run([chosen], { skillStates: { [chosen.toString()]: true } });

    await mongoose.models.Skill.deleteOne({ _id: chosen });

    expect(await agent.ways('same-name')).toEqual(refused('same-name'));
    expect((await agent.skill('same-name')).status).toBe('error');
  });

  it('treats a switched-off skill like a missing one during learning', async () => {
    const id = await createSkill('house');
    await set(id, { learning: 'review' });
    const { configurable } = await run([id]);
    const req = {
      user: configurable.req.user,
      body: {},
      config: { endpoints: { agents: { skills: { learning: { enabled: true } } } } },
    } as unknown as ServerRequest;
    const learning = resolveSkillLearningRun({
      req,
      agents: [
        { id: 'agent_catalog', skillAuthoringAvailable: true, skillScope: configurable.skillScope },
      ],
      deps: createSkillLearningDeps(methods, async () => true, { checkSkillUse: skillCheck() }),
    })!;
    const hook = learning.hook(true);
    const check = (name: string) =>
      hook(
        {
          hook_event_name: 'PreToolUse',
          runId: 'learning',
          toolName: 'edit_file',
          toolUseId: new mongoose.Types.ObjectId().toString(),
          toolInput: {
            path: `skills/${name}/SKILL.md`,
            old_text: 'house',
            new_text: 'home',
            title: 'Update skill',
          },
        },
        new AbortController().signal,
      );
    expect((await check('house')).decision).toBe('ask');
    await setUser({ skillStates: { [id.toString()]: false } });
    expect(await check('house')).toEqual(await check('missing'));
  });

  it('checks creation against the current role', async () => {
    const agent = await run([await createSkill('other')]);
    await setUser({ role: 'READER' });
    const made = await agent.call('create_file', {
      path: 'skills/fresh/SKILL.md',
      content: '---\nname: fresh\ndescription: Made while the run is going\n---\n\nfresh body',
    });
    expect(made.status).toBe('error');
  });

  it('keeps a skill made in the run usable, though no scope names it', async () => {
    const agent = await run([await createSkill('other')]);

    const made = await agent.call('create_file', {
      path: 'skills/fresh/SKILL.md',
      content: '---\nname: fresh\ndescription: Made while the run is going\n---\n\nfresh body',
    });

    expect(made.status).toBe('success');
    expect(await agent.ways('fresh')).toEqual(allowed('fresh'));
  });
});

describe('the skill list', () => {
  it('stays byte for byte the same when a skill is edited', async () => {
    const ids = [
      await createSkill('oldest'),
      await createSkill('middle'),
      await createSkill('newest'),
    ];
    const before = await run(ids, { maxCatalogSkills: 2 });

    await edit(ids[0], { description: 'Edited after the other two were created' });
    await edit(ids[1], { description: 'Description of middle, long enough to pass validation' });
    const after = await run(ids, { maxCatalogSkills: 2 });

    expect(after.text).toBe(before.text);
    /* The two created last, read by name. */
    expect(before.listed).toEqual(['middle', 'newest']);
    ids.push(await createSkill('oldest', { author: otherId, disabled: true }));
    expect((await run(ids, { maxCatalogSkills: 2, defaultActiveOnShare: true })).text).toBe(
      before.text,
    );
  });

  it('holds only what the person may use now, and says when it was cut', async () => {
    const own = await createSkill('own-old');
    const off = await createSkill('switched-off');
    const manual = await createSkill('person-only', { disabled: true });
    const down = await createSkill('taken-down');
    const dying = await createSkill('deleting');
    await set(down, { 'marketplace.disabled': true });
    await set(dying, { deletingAt: new Date() });
    const inactive: Types.ObjectId[] = [];
    for (let i = 0; i < 1005; i++) {
      inactive.push(new mongoose.Types.ObjectId());
    }
    const { insertedIds } = await mongoose.models.Skill.collection.insertMany(
      inactive.map((_id, i) => ({
        _id,
        name: `shared-${i}`,
        description: 'x',
        author: otherId,
        updatedAt: new Date(),
      })),
    );
    const ids = [own, off, manual, down, dying, ...Object.values(insertedIds)] as Types.ObjectId[];
    const states = { [off.toString()]: false };

    const whole = await run(ids, { maxCatalogSkills: 1, skillStates: states });
    expect(whole.listed).toEqual(['own-old']);
    expect(whole.text).not.toContain('This list is partial');

    const newer = await createSkill('own-new');
    const cut = await run([...ids, newer], { maxCatalogSkills: 1, skillStates: states });
    expect(cut.listed).toEqual(['own-new']);
    expect(cut.text).toContain('can still be invoked by that exact name');
    expect((await cut.skill('own-old')).status).toBe('success');

    const none = await run([off, down, dying], { skillStates: states });
    expect(none.text).toBe('');
    expect(none.configurable.accessibleSkillIds).toEqual([]);
  });

  it('holds a shared skill only when it is on for this person', async () => {
    const id = await createSkill('shared', { author: otherId });

    expect((await run([id])).listed).toEqual([]);
    expect((await run([id], { defaultActiveOnShare: true })).listed).toEqual(['shared']);
    expect((await run([id], { skillStates: { [id.toString()]: true } })).listed).toEqual([
      'shared',
    ]);
    expect((await run([id], { defaultActiveOnShare: true, userId: undefined })).listed).toEqual([]);
  });

  it.each([
    ['the limit cuts it', { maxCatalogSkills: 2 }, '- twin: The twin edited last'],
    /* So small that only names are left. */
    [
      'the context budget cuts it',
      { maxCatalogSkills: 100, contextWindowTokens: 1500 },
      '- twin\n',
    ],
  ])('shows one line per name, for the one a call loads, when %s', async (_case, options, line) => {
    const winner = await createSkill('twin', { author: otherId });
    const ids = [winner, await createSkill('twin')];
    for (let i = 0; i < 8; i++) {
      ids.push(await createSkill(`filler-${i}`));
    }
    ids.push(await createSkill('twin', { author: new mongoose.Types.ObjectId() }));
    await grant(ids[ids.length - 1]);
    await edit(winner, { description: 'The twin edited last' });
    const states = Object.fromEntries(ids.map((id) => [id.toString(), true]));
    await setUser({ skillStates: states });

    const agent = await run(ids, { ...options, skillStates: states });

    expect(agent.listed.filter((name) => name === 'twin')).toEqual(['twin']);
    expect(agent.text).toContain(line);
    expect((await agent.skill('twin')).injectedMessages?.[0].content).toContain('twin body');
  });
});

/** A call the model made, as a message stores it. */
const called = (skillName: string) => ({
  type: 'tool_call',
  tool_call: { id: `toolu_${skillName}`, name: Constants.SKILL_TOOL, args: { skillName } },
});
/** The cards of the skills the person picked with `$`. */
const picked = (...names: string[]) =>
  buildSkillPrimeContentParts(
    names.map((name) => ({ name, body: `${name} body` })),
    { runId: 'message' },
  );

async function reload(
  ids: Types.ObjectId[],
  content: unknown[],
  skillNames: string[] = [],
): Promise<string[]> {
  const skills = createDeploymentSkillMethods({
    getSkillByName: methods.getSkillByName,
  } as Parameters<typeof createDeploymentSkillMethods>[0]);
  const result = await primeInvokedSkills({
    req: { user: { id: userId.toString(), role: 'USER' }, config: {} },
    payload: [{ role: 'assistant', content }],
    accessibleSkillIds: ids,
    skillNames,
    checkSkillUse: skillCheck(),
    codeEnvAvailable: false,
    getSkillByName: skills.getSkillByName,
  } as unknown as PrimeInvokedSkillsDeps);
  return [...(result.skills?.keys() ?? [])].sort();
}

describe('a skill of an earlier turn comes back only while the person may use it', () => {
  it('keeps what the person picked and what the model may still call, nothing else', async () => {
    const lent = await createSkill('lent', { author: otherId });
    const personOnly = await createSkill('person-only', { disabled: true });
    const hidden = await createSkill('hidden', { disabled: true });
    const off = await createSkill('switched-off');
    const down = await createSkill('taken-down');
    const outside = await createSkill('outside');
    await set(down, { 'marketplace.disabled': true });
    await setUser({ skillStates: { [off.toString()]: false } });
    const ids = [lent, personOnly, hidden, off, down, outside];
    const content = [
      ...picked('person-only', 'switched-off', 'taken-down', 'outside'),
      called('lent'),
      called('hidden'),
    ];

    expect(await reload(ids, content)).toEqual(['lent', 'outside', 'person-only']);
    expect(await reload(ids, [], ['hidden', 'lent', 'switched-off'])).toEqual(['hidden', 'lent']);
  });

  it('brings nothing back once the stored role loses skills', async () => {
    const ids = [await createSkill('lent')];
    const content = [called('lent'), ...picked('lent')];
    expect(await reload(ids, content)).toEqual(['lent']);

    await setUser({ role: 'RESTRICTED' });

    expect(await reload(ids, content)).toEqual([]);
  });
});

describe('a stored skill named like a deployment skill', () => {
  let root: string;

  afterEach(async () => {
    if (!root) return;
    await fs.promises.rm(root, { recursive: true, force: true });
    /* A project root that is gone has no deployment skills. */
    await initializeDeploymentSkills({ projectRoot: root, env: {} });
  });

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'catalog-'));
    const folder = path.join(root, 'skill', 'shadowed');
    await fs.promises.mkdir(folder, { recursive: true });
    await fs.promises.writeFile(
      path.join(folder, 'SKILL.md'),
      '---\nname: shadowed\ndescription: A deployment skill for this test\n---\n\nDeployment body',
    );
    await initializeDeploymentSkills({ projectRoot: root, env: {} });
  });

  it('orders deployment skills by name before cutting the list', async () => {
    const folder = path.join(root, 'skill', 'alpha');
    await fs.promises.mkdir(folder);
    const file = path.join(folder, 'SKILL.md');
    await fs.promises.writeFile(
      file,
      '---\nname: alpha\ndescription: An older deployment skill\n---\n\nBody',
    );
    await fs.promises.utimes(file, 100, 100);
    await initializeDeploymentSkills({ projectRoot: root, env: {} });
    expect((await run(mergeDeploymentSkillIds([]), { maxCatalogSkills: 1 })).listed).toEqual([
      'alpha',
    ]);
  });

  it('reserves the deployment name even when switched off', async () => {
    const [deployment] = mergeDeploymentSkillIds([]);
    const skillStates = { [deployment.toString()]: false };
    await setUser({ skillStates });
    const agent = await run([deployment, await createSkill('plain')], { skillStates });
    const made = await agent.call('create_file', {
      path: 'skills/shadowed/SKILL.md',
      content: '---\nname: shadowed\ndescription: A new stored skill for this test\n---\n\nBody',
    });
    expect(made.status).toBe('error');
    expect(await mongoose.models.Skill.exists({ name: 'shadowed' })).toBeNull();
  });

  it('is neither listed nor called when the person switched the deployment one off', async () => {
    const [deployment] = mergeDeploymentSkillIds([]);
    const ids = [deployment, await createSkill('shadowed'), await createSkill('plain')];

    const on = await run(ids);
    expect(on.listed).toEqual(['plain', 'shadowed']);
    expect((await on.skill('shadowed')).injectedMessages?.[0].content).toContain('Deployment');

    await setUser({ skillStates: { [deployment.toString()]: false } });
    expect(await on.ways('shadowed')).toEqual(refused('shadowed'));
    const off = await run(ids, { skillStates: { [deployment.toString()]: false } });
    expect(off.listed).toEqual(['plain']);
    expect((await off.skill('shadowed')).errorMessage).toBe(
      'Skill "shadowed" not found or not accessible',
    );
  });
});

describe('the skills of plugins', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'plugin-skills-'));
    for (const name of ['alpha', 'beta']) {
      const folder = path.join(root, 'plugin', name);
      const skill = path.join(folder, 'skills', 'release');
      await fs.promises.mkdir(skill, { recursive: true });
      await fs.promises.writeFile(
        path.join(folder, 'plugin.json'),
        JSON.stringify({ $schema: pluginSchemaId('plugin', '1.0.0'), name }),
      );
      await fs.promises.writeFile(
        path.join(skill, 'SKILL.md'),
        `---\nname: release\ndescription: How ${name} releases\n---\n\nSteps of ${name}`,
      );
      await fs.promises.writeFile(path.join(skill, 'dates.md'), `Dates of ${name}`);
    }
    const plugins = await loadPluginsFromDirectory(path.join(root, 'plugin'), {
      projectRoot: root,
      env: {},
    });
    await initializeDeploymentSkills({
      projectRoot: root,
      env: {},
      additionalSkills: plugins.skills(),
    });
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
    await initializeDeploymentSkills({ projectRoot: root, env: {} });
  });

  it('are listed, used and read by the names they have here', async () => {
    const stored = await createSkill('release');
    const agent = await run([...mergeDeploymentSkillIds([stored]), await createSkill('plain')]);

    expect(agent.listed).toEqual(['beta-release', 'plain', 'release']);
    expect((await agent.skill('release')).injectedMessages?.[0].content).toContain(
      'Steps of alpha',
    );
    expect((await agent.skill('beta-release')).injectedMessages?.[0].content).toContain(
      'Steps of beta',
    );
    expect((await agent.read('skills/beta-release/dates.md')).content).toContain('Dates of beta');
  });

  it('come back in later turns until the person switches one off', async () => {
    const ids = mergeDeploymentSkillIds([]);
    const content = [called('beta-release'), ...picked('release')];
    expect(await reload(ids, content)).toEqual(['beta-release', 'release']);

    const off = getDeploymentSkillIdByName('beta-release') ?? '';
    const skillStates = { [off]: false };
    await setUser({ skillStates });

    expect(await reload(ids, content)).toEqual(['release']);
    const agent = await run(ids, { skillStates });
    expect(agent.listed).toEqual(['release']);
    expect((await agent.ways('beta-release')).skill).toBe(refused('beta-release').skill);
  });
});
