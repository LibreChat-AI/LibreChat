import mongoose, { Mongoose, Types } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  logger,
  createModels,
  createMethods,
  createWatches,
  tenantStorage,
  createEventLogs,
  checkIndexesOnly,
  createEventStops,
  createTriggerRuns,
  createSubscriptions,
  createRoleChangeSource,
  createSubscriptionGrantStorage,
  createAgentKeyMCPConsentStorage,
} from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import { createRunPrivileges } from './rights';
import { logRefusals } from './refusals';

/**
 * What the recorded cases (`e2e/golden`) do not reach, done with the methods a run calls and with
 * a login that has the listed rights and no others.
 */
const web = new Mongoose();
const user = new Types.ObjectId().toString();
const day = 24 * 60 * 60 * 1000;
const drawing: Parameters<AllMethods['saveArtifactMarkup']>[0] = {
  artifactId: 'artifact_one',
  number: 1,
  user,
  size: [800, 600],
  marks: [{ type: 'pin', box: [500, 500, 0, 0] }],
};
let mongo: MongoMemoryReplSet;
type Projection = { $project: Record<string, 0> };
/** The same database twice: as the web process has it, and as the run process may use it. */
let all: AllMethods;
let run: AllMethods;
let logged: jest.SpyInstance;

const refusals = () =>
  logged.mock.calls
    .filter(([text]) => String(text).includes('has no right'))
    .map(([, { command, collection }]) => `${command} ${collection}`);
const rows = (name: string) => web.connection.collection(name);
const as = (name: string) => {
  const uri = new URL(mongo.getUri('test'));
  uri.username = name;
  uri.password = name;
  uri.searchParams.set('authSource', 'admin');
  return uri.toString();
};

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, auth: { enable: true, customRootName: 'root', customRootPwd: 'root' } },
  });
  await web.connect(as('root'));
  createModels(web);
  all = createMethods(web);
  createEventLogs(web);
  createSubscriptions(web);
  await Promise.all(Object.values(web.models).map((model) => model.init()));
  await all.buildRunStorage();
  const admin = web.connection.getClient().db('admin');
  await admin.command({ createRole: 'run', privileges: createRunPrivileges('test'), roles: [] });
  await admin.command({ createUser: 'run', pwd: 'run', roles: ['run'] });

  await mongoose.connect(as('run'), {
    autoIndex: false,
    autoCreate: false,
    monitorCommands: true,
  });
  createModels(mongoose);
  run = createMethods(mongoose);
  checkIndexesOnly();
  await run.useRunUsers();
  logRefusals(mongoose.connection.getClient());
}, 120_000);

afterAll(async () => {
  checkIndexesOnly(false);
  await mongoose.disconnect();
  await web.disconnect();
  await mongo?.stop();
}, 60_000);

beforeEach(() => {
  logged = jest.spyOn(logger, 'error');
});

describe('with the rights of the run process', () => {
  afterEach(() => {
    const refused = refusals();
    if (refused.length) throw new Error(`Refused: ${refused.join(', ')}`);
  });

  it('everything runs need is found in the database', async () => {
    expect(await run.findMissingRunStorage()).toEqual([]);
  });

  it("a user's groups are read where no cache has them", async () => {
    const { insertedId } = await rows('groups').insertOne({ name: 'team', memberIds: [user] });
    const principals = await run.getUserPrincipals({ userId: user, role: 'USER' });
    expect(principals).toContainEqual({ principalType: 'group', principalId: insertedId });
  });

  it('a memory is written, replaced and deleted', async () => {
    for (const value of ['green', 'blue']) {
      await expect(run.setMemory({ userId: user, key: 'colour', value })).resolves.toEqual(
        expect.objectContaining({ ok: true }),
      );
    }
    expect(await rows('memoryentries').findOne({ key: 'colour' })).toMatchObject({ value: 'blue' });
    await run.deleteMemory({ userId: user, key: 'colour' });
    expect(await rows('memoryentries').countDocuments()).toBe(0);
  });

  it('usage is counted, also under a shorter retention', async () => {
    const item = { kind: 'agent' as const, itemId: 'agent', tenantId: undefined };
    const use = { ...item, userId: user, secret: 'secret' };
    await run.recordItemUsage(use);
    await run.recordItemUsage({ ...use, retentionDays: 30 });
    const tool = { ...use, kind: 'tool' as const };
    await run.recordItemUsage({ ...tool, itemId: 'one' }, { ...tool, itemId: 'two' });
    expect(await rows('itemusages').findOne({ kind: 'agent' })).toMatchObject({ uses: 2 });
    expect(await rows('itemusages').countDocuments({ kind: 'tool' })).toBe(2);
    await run.updateUsageCoverage(undefined, new Date(), 90);
    await run.updateUsageCoverage(undefined, new Date(), null);
  });

  it('a session is held to its budget', async () => {
    await run.openRunBudget('session', 10);
    expect(await run.reserveRunSpend('session', 'one', 8)).toBe(true);
    await run.settleRunSpend('session', 'one', 8, 5);
    expect(await run.reserveRunSpend('session', 'two', 6)).toBe(false);
  });

  it('the transcript of a subagent is stored', async () => {
    const chat = { user, conversationId: 'child', parentConversationId: 'parent', taskId: 'task' };
    await rows('conversations').insertMany([
      { conversationId: 'parent', user },
      {
        conversationId: 'child',
        user,
        subagentThread: { parentConversationId: 'parent' },
        subagentThreadLease: { taskId: 'task', expiresAt: new Date(Date.now() + day) },
      },
    ]);
    await rows('messages').insertOne({ messageId: 'task:user', conversationId: 'child', user });
    const batch = { revision: 1, fromSequence: 0, throughSequence: 0, eventsJson: '[]' };
    expect(await run.appendSubagentContentBatch({ ...chat, ...batch })).toEqual({ ok: true });
    expect(await rows('subagentcontents').countDocuments()).toBeGreaterThan(0);
  });

  it('a chat that could not be used is taken back with everything it owns', async () => {
    await run.saveConvo({ userId: user }, { conversationId: 'back', endpoint: 'agents' });
    await run.saveMessage(
      { userId: user },
      { messageId: 'first', conversationId: 'back', isCreatedByUser: true, text: 'Hi' },
    );
    await rows('conversations').updateOne({ conversationId: 'back' }, { $set: { tags: ['red'] } });
    await rows('conversationtags').insertOne({ user, tag: 'red', count: 1 });
    await rows('subagentcontents').insertOne({ user, conversationId: 'back' });
    await run.deleteConvos(user, { conversationId: 'back' });
    expect(await rows('conversations').countDocuments({ conversationId: 'back' })).toBe(0);
    expect(await rows('messages').countDocuments({ conversationId: 'back' })).toBe(0);
    expect(await rows('conversationtags').findOne({ tag: 'red' })).toMatchObject({ count: 0 });
  });

  it('a chat of a project with a tag and a link is given an end', async () => {
    const chatProjectId = new Types.ObjectId();
    await rows('chatprojects').insertOne({ _id: chatProjectId, user, name: 'Project' });
    await rows('conversationtags').insertOne({ user, tag: 'blue', count: 1 });
    await rows('sharedlinks').insertOne({ conversationId: 'short', user, shareId: 'share' });
    await run.saveConvo({ userId: user }, { conversationId: 'short', endpoint: 'agents' });
    await rows('conversations').updateOne(
      { conversationId: 'short' },
      { $set: { tags: ['blue'], chatProjectId: chatProjectId.toString() } },
    );
    await run.saveConvo(
      { userId: user, isTemporary: true, interfaceConfig: { temporaryChatRetention: 1 } },
      { conversationId: 'short', endpoint: 'agents' },
    );
    expect(await rows('conversations').findOne({ conversationId: 'short' })).toMatchObject({
      expiredAt: expect.any(Date),
    });
  });

  it('an agent is created and changed on a code environment', async () => {
    await rows('codeenvironments').insertOne({ environmentId: 'machine' });
    const agent = await run.createAgent({
      id: 'agent_built',
      name: 'Built',
      provider: 'openAI',
      model: 'model',
      author: new Types.ObjectId(user),
      code_environment_id: 'machine',
    });
    expect(agent.code_environment_id).toBe('machine');
    const changed = await run.updateAgent({ id: agent.id }, { name: 'Rebuilt' });
    expect(changed?.name).toBe('Rebuilt');
  });

  it('a skill is written, and changed with a revision', async () => {
    const { skill } = await run.createSkill({
      name: 'written',
      description: 'A skill under test.',
      body: 'Body',
      author: user,
      authorName: 'Author',
    });
    const id = String(skill._id);
    const { attemptId } = await run.createPendingSkillRevision({
      skillId: id,
      author: user,
      fromVersion: 1,
      preImage: {
        name: 'written',
        description: 'A skill under test.',
        body: 'Body',
        frontmatter: {},
        alwaysApply: false,
      },
      actor: 'agent',
      userId: user,
      mode: 'review',
      expiresAt: new Date(Date.now() + day),
    });
    const updated = await run.updateSkill({ id, expectedVersion: 1, update: { body: 'New' } });
    expect(updated.status).toBe('updated');
    expect(await run.commitSkillRevision({ skillId: id, attemptId, toVersion: 2 })).toBe(true);
    await run.trimSkillRevisions({ skillId: id, keep: 1 });
  });

  it('an artifact is published again until its oldest version goes', async () => {
    const limits = {
      fileSize: 1000,
      versionSize: 10_000,
      files: 5,
      versions: 2,
      labelled: 1,
      uploads: 1,
    };
    const files = (content: string) => [{ path: 'index.html', content }];
    const made = await run.createArtifact(
      { author: user, title: 'Report', kind: 'html', files: files('1') },
      limits,
    );
    if (!made.ok) throw new Error(made.error.code);
    const { artifactId } = made.value.artifact;
    for (const baseVersion of [1, 2, 3]) {
      const next = { artifactId, baseVersion, user, files: files(`${baseVersion + 1}`) };
      expect(await run.publishArtifact(next, limits)).toMatchObject({ ok: true });
    }
    expect(await rows('artifactversions').countDocuments()).toBeLessThan(4);
  });

  it('a drawing is read, stays with the chat that names it, and goes with it', async () => {
    const conversationId = '11111111-1111-4111-8111-111111111111';
    const markupId = await all.saveArtifactMarkup(drawing);
    expect(await run.getArtifactMarkup({ markupId, user })).toMatchObject({ marks: drawing.marks });
    await run.saveConvo({ userId: user }, { conversationId, endpoint: 'agents' });
    const text = `1. Bigger (markup ${markupId})`;
    await run.saveMessage(
      { userId: user },
      { messageId: 'drawing', conversationId, isCreatedByUser: true, text },
    );
    expect(await rows('artifactmarkups').findOne({ markupId })).toMatchObject({
      chats: [conversationId],
    });
    await run.deleteConvos(user, { conversationId });
    expect(await rows('artifactmarkups').countDocuments({ markupId })).toBe(0);
  });

  it('an item is followed, renewed and let go, and a Stop is looked for', async () => {
    const watches = createWatches(mongoose);
    const draft = {
      conversationId: 'chat',
      agentId: 'agent',
      subscription: 'sub',
      connection: 'conn',
      item: 'github:pr:1#7',
      label: 'acme/widgets#7',
    };
    const bounds = { max: 5, ttlMs: day };
    await tenantStorage.run({ tenantId: 'tenant' }, async () => {
      expect(await watches.add(user, draft, bounds)).toMatchObject({ ok: true, created: true });
      expect(await watches.add(user, draft, bounds)).toMatchObject({ ok: true, created: false });
      expect(await watches.drop(user, 'chat', draft.item)).toBe(true);
    });
    expect(await createEventStops(mongoose).covers({ id: 'conn' }, draft.item, 1)).toBe(false);
  });

  it("an event's run is recorded, counted and settled", async () => {
    const id = 'sub_1';
    const at = new Date();
    await rows('agenteventsubscriptions').insertOne({
      id,
      user: new Types.ObjectId(user),
      tenantId: null,
      agentId: 'agent',
      enabled: true,
      revision: 1,
    });
    const subscriptions = createSubscriptions(mongoose);
    await tenantStorage.run({}, async () => {
      expect(await subscriptions.take(id, user, 5, 1)).toBe('taken');
      await subscriptions.tally(id, user, { key: 'delivery', failed: true, revision: 1 }, 1);
      const runs = createTriggerRuns(mongoose);
      const ref = {
        owner: user,
        subject: { kind: 'subscription' as const, id },
        delivery: { key: 'delivery', event: { id: 'event', type: 'ready', occurredAt: +at } },
      };
      const reserved = await runs.reserve(ref, { user: new Types.ObjectId(user), firedAt: at });
      expect(reserved).toMatchObject({ run: { status: 'started' } });
      await runs.finish(ref, { status: 'success' });
      await runs.settled(ref);
      await createEventLogs(mongoose).settle([
        { key: 'entry', outcome: 'skipped', delivery: 'delivery' },
      ]);
    });
  });

  it('a grant is used where the server that a run asks is approved', async () => {
    const use = { expectedConfigRevision: 1, revision: 'grant', consentId: 'consent' };
    const subscription = createSubscriptionGrantStorage(mongoose);
    const owner = { ownerId: user, tenantId: null, agentId: 'agent' };
    const identity = { ...owner, subscriptionId: 'sub_1', invocationMode: 'delegated' as const };
    expect(await subscription.admitRunGrant({ ...use, identity })).toBe(false);
    const keys = createAgentKeyMCPConsentStorage(mongoose);
    const key = {
      ...owner,
      agentId: 'agent_1',
      keyId: new Types.ObjectId().toString(),
      invocationMode: 'delegated' as const,
    };
    expect(await keys.admitRunGrant({ ...use, identity: key })).toBe(false);
  });

  it('changes of roles are followed', async () => {
    const cursor = createRoleChangeSource(mongoose)({ maxAwaitTimeMs: 100 });
    try {
      await expect(cursor.tryNext()).resolves.toBeNull();
    } finally {
      await cursor.close();
    }
  });
});

describe('the view of the users', () => {
  const view = 'run_users';
  const gaps = async (methods: AllMethods) =>
    (await methods.findMissingRunStorage()).filter((name) => name.includes(view));
  const change = async (edit: (hidden: Record<string, 0>) => object) => {
    const [found] = await web.connection.db!.listCollections({ name: view }).toArray();
    const { pipeline } = ('options' in found && found.options) as { pipeline: [Projection] };
    const $project = edit({ ...pipeline[0].$project });
    await web.connection.db!.command({
      collMod: view,
      viewOn: 'users',
      pipeline: [{ $project }],
    });
  };

  afterEach(() => all.buildRunStorage());

  it('of an earlier version keeps the process from being ready until it is updated', async () => {
    await change(({ password: _password, totpSecret: _totpSecret, ...hidden }) => hidden);
    expect(await gaps(run)).toEqual([`the current view ${view} (password, totpSecret)`]);
    await all.buildRunStorage();
    expect(await gaps(run)).toEqual([]);
  });

  it('may leave out more, or a field with everything inside it', async () => {
    await change((hidden) => ({ ...hidden, recoveryKey: 0 }));
    expect(await gaps(run)).toEqual([]);
  });

  it('may not leave out what a run looks at', async () => {
    await change((hidden) => ({ ...hidden, agentTriggerDeletionStartedAt: 0 }));
    expect(await gaps(run)).toEqual([`the current view ${view} (agentTriggerDeletionStartedAt)`]);
  });

  it('is not trusted by a login that may not look at it', async () => {
    const admin = web.connection.getClient().db('admin');
    const privileges = createRunPrivileges('test').filter(({ resource }) => resource.collection);
    await admin.command({ createRole: 'blind', privileges, roles: [] });
    await admin.command({ createUser: 'blind', pwd: 'blind', roles: ['blind'] });
    const blind = new Mongoose();
    await blind.connect(as('blind'), { autoIndex: false, autoCreate: false });
    try {
      createModels(blind);
      const methods = createMethods(blind);
      await methods.useRunUsers();
      expect(await gaps(methods)).toEqual([`the right listCollections to check the view ${view}`]);
    } finally {
      await blind.disconnect();
    }
  });
});

describe('a command without a right', () => {
  it('is one that changes who may use something', async () => {
    const entries = mongoose.connection.collection('aclentries');
    const resourceId = new Types.ObjectId();
    const entry = { principalType: 'public', resourceType: 'agent', resourceId, permBits: 1 };
    await expect(entries.insertOne(entry)).rejects.toThrow('not authorized');
    await expect(
      entries.updateOne({ resourceId }, { $set: entry }, { upsert: true }),
    ).rejects.toThrow('not authorized');
    await expect(entries.deleteMany({ resourceId })).rejects.toThrow('not authorized');
  });

  it('leaves a skill that a run takes back hidden, for the web process to finish', async () => {
    const { skill } = await run.createSkill({
      name: 'taken-back',
      description: 'A skill under test.',
      body: 'Body',
      author: user,
      authorName: 'Author',
    });
    const id = String(skill._id);
    await run.deleteSkill(id);
    expect(await run.finalizeSkillDeletion(id)).toMatchObject({
      deleted: false,
      failedCleanupSteps: ['permissions'],
    });
    expect(await run.getSkillById(id)).toBeNull();
    expect(await all.finalizeSkillDeletion(id)).toMatchObject({
      deleted: true,
      failedCleanupSteps: [],
    });
  });

  it('is one that makes a drawing', async () => {
    await expect(run.saveArtifactMarkup(drawing)).rejects.toThrow('not authorized');
  });

  it('is one that reads or stores an approval', async () => {
    const grants = mongoose.connection.collection('toolapprovalgrants');
    const grant = { user, agentId: 'agent', toolName: 'echo_mcp_plain', conversationId: '' };
    await expect(grants.findOne({ user })).rejects.toThrow('not authorized');
    await expect(grants.insertOne(grant)).rejects.toThrow('not authorized');
    await expect(grants.updateOne({ user }, { $set: grant })).rejects.toThrow('not authorized');
  });

  it('is every look at a stored sign-in and every change of it', async () => {
    const token = { userId: user, type: 'mcp_oauth', identifier: 'mcp:other', token: 'sealed' };
    const row = { userId: user, identifier: 'mcp:other' };
    await all.createToken({ ...token, expiresIn: 60 });
    await expect(run.createToken({ ...token, expiresIn: 60 })).rejects.toThrow('not authorized');
    await expect(run.updateToken(row, { token: 'mine' })).rejects.toThrow('not authorized');
    await expect(run.deleteTokens(row)).rejects.toThrow('not authorized');
    await expect(run.findToken(row)).rejects.toThrow('not authorized');
    expect(await rows('tokens').findOne({ identifier: 'mcp:other' })).toMatchObject({
      token: 'sealed',
    });
  });

  it("is every look at the keys of people's private text", async () => {
    const record = { userId: user, sealedWith: 'one', sealedKey: 'sealed' };
    await rows('usertextkeys').insertOne({ ...record });
    await expect(run.getUserTextKey(user, 'one')).rejects.toThrow('not authorized');
    await expect(
      mongoose.connection.collection('usertextkeys').insertOne({ ...record, sealedWith: 'two' }),
    ).rejects.toThrow('not authorized');
  });

  it('is logged once, by name only', async () => {
    const secret = 'someone@example.com';
    const find = () => mongoose.connection.collection('users').findOne({ email: secret });
    await expect(find()).rejects.toThrow('not authorized');
    await expect(find()).rejects.toThrow('not authorized');
    await expect(
      mongoose.connection.collection('balances').updateOne({ user }, { $set: { tokenCredits: 9 } }),
    ).rejects.toThrow('not authorized');
    expect(refusals()).toEqual(['find users', 'update balances']);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(secret);
  });
});

describe('with the rights from before chats were cleaned of memories', () => {
  const updateRole = (privileges: ReturnType<typeof createRunPrivileges>) =>
    web.connection.getClient().db('admin').command({ updateRole: 'run', privileges });

  beforeAll(() =>
    updateRole(
      createRunPrivileges('test').filter(
        ({ resource }) => resource.collection !== 'memoryerasures',
      ),
    ),
  );
  afterAll(() => updateRole(createRunPrivileges('test')));

  it('memories still change, and chats keep nothing of them', async () => {
    const warned = jest.spyOn(logger, 'warn');
    const old = createMethods(mongoose);
    const keepsGreen = () =>
      rows('conversations').countDocuments({ 'contextAnchor.value': 'likes green' });
    for (const change of [
      () => old.setMemory({ userId: user, key: 'paint', value: 'blue', bundled: true }),
      () => old.deleteMemory({ userId: user, key: 'paint', bundled: true }),
    ]) {
      await all.setMemory({ userId: user, key: 'paint', value: 'green' });
      const conversationId = new Types.ObjectId().toString();
      await old.saveConvo({ userId: user }, { conversationId, endpoint: 'agents' });
      const { sources } = await old.getFormattedMemories({ userId: user });
      const anchor = [{ key: 'memory', value: 'likes green', sources }];
      await old.setConvoContextAnchor({ user, conversationId, anchor });
      expect(await keepsGreen()).toBe(1);
      await expect(change()).resolves.toEqual({ ok: true });
      for (let i = 0; i < 200 && (await keepsGreen()); i++) await new Promise(setImmediate);
      expect(await keepsGreen()).toBe(0);
    }
    expect(await old.hadMemoryErased(user)).toBe(true);
    const told = warned.mock.calls.filter(([text]) => String(text).includes('agent-host:rights'));
    expect(told).toHaveLength(1);
  });
});
