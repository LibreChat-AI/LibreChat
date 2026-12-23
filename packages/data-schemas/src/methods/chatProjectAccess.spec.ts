import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  ResourceType,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
  RetentionMode,
} from 'librechat-data-provider';
import type { IAclEntry, IChatProject, IConversation, IGroup, IUser } from '~/types';
import type { AllMethods } from '~/methods';
import { tenantStorage } from '~/config/tenantContext';
import { createMethods } from '~/methods';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const VIEW = PermissionBits.VIEW;
const EDITOR = PermissionBits.VIEW | PermissionBits.EDIT;
const OWNER =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
const COLLECTIONS = ['chatprojects', 'aclentries', 'users', 'groups'];
const READS = ['find', 'findOne', 'aggregate', 'countDocuments'];

let server: InstanceType<typeof MongoMemoryServer>;
let methods: AllMethods;
let AclEntry: mongoose.Model<IAclEntry>;
let ChatProject: mongoose.Model<IChatProject>;
let Conversation: mongoose.Model<IConversation>;
let Group: mongoose.Model<IGroup>;
let User: mongoose.Model<IUser>;

const owner = new mongoose.Types.ObjectId().toString();
const member = new mongoose.Types.ObjectId().toString();
const viewer = { id: member, role: 'USER', idOnTheSource: null };

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  AclEntry = mongoose.models.AclEntry as mongoose.Model<IAclEntry>;
  ChatProject = mongoose.models.ChatProject as mongoose.Model<IChatProject>;
  Conversation = mongoose.models.Conversation as mongoose.Model<IConversation>;
  Group = mongoose.models.Group as mongoose.Model<IGroup>;
  User = mongoose.models.User as mongoose.Model<IUser>;
  methods = createMethods(mongoose);
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await User.create({ _id: member, email: 'member@test.dev', provider: 'local', role: 'USER' });
});

afterEach(async () => {
  jest.restoreAllMocks();
  mongoose.set('debug', false);
  await Promise.all([
    AclEntry.deleteMany({}),
    ChatProject.deleteMany({}),
    Conversation.deleteMany({}),
    Group.deleteMany({}),
    User.deleteMany({}),
  ]);
});

/** The reads `run` makes on the collections an access check touches, in order. */
async function reads(run: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  mongoose.set('debug', (collection: string, method: string) => {
    if (COLLECTIONS.includes(collection) && READS.includes(method)) {
      seen.push(`${collection}.${method}`);
    }
  });
  await run();
  mongoose.set('debug', false);
  return seen;
}

async function project(fields: Partial<IChatProject> = {}): Promise<string> {
  const created = await ChatProject.create({ name: 'Shared', user: owner, ...fields });
  return created._id.toString();
}

async function share(
  resourceId: string,
  permBits: number,
  principal: { principalType: PrincipalType; principalId?: string | mongoose.Types.ObjectId } = {
    principalType: PrincipalType.USER,
    principalId: new mongoose.Types.ObjectId(member),
  },
  fields: Partial<IAclEntry> = {},
): Promise<void> {
  const models: Partial<Record<PrincipalType, PrincipalModel>> = {
    [PrincipalType.USER]: PrincipalModel.USER,
    [PrincipalType.GROUP]: PrincipalModel.GROUP,
    [PrincipalType.ROLE]: PrincipalModel.ROLE,
  };
  await AclEntry.create({
    ...principal,
    principalModel: models[principal.principalType],
    resourceType: ResourceType.PROJECT,
    resourceId: new mongoose.Types.ObjectId(resourceId),
    permBits,
    ...fields,
  });
}

describe('getChatProjectGrant', () => {
  it('gives the owner everything after one read, whatever grants exist', async () => {
    const id = await project();
    await share(id, VIEW, {
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(owner),
    });
    const seen = await reads(async () => {
      await expect(methods.getChatProjectGrant({ id: owner }, id)).resolves.toMatchObject({
        owner: true,
        permissions: OWNER,
      });
    });
    expect(seen).toEqual(['chatprojects.findOne']);
  });

  it('reads the grants of a member without reading the user again', async () => {
    const id = await project();
    await share(id, EDITOR);
    const seen = await reads(async () => {
      await expect(methods.getChatProjectGrant(viewer, id)).resolves.toMatchObject({
        owner: false,
        permissions: EDITOR,
        project: { user: owner },
      });
    });
    expect(seen).toEqual(['chatprojects.findOne', 'groups.find', 'aclentries.find']);
  });

  it('honors a grant to a group, a role and everyone', async () => {
    const [byGroup, byRole, byAll] = await Promise.all([project(), project(), project()]);
    const group = await Group.create({ name: 'Team', source: 'local', memberIds: [member] });
    await share(byGroup, EDITOR, { principalType: PrincipalType.GROUP, principalId: group._id });
    await share(byRole, VIEW, { principalType: PrincipalType.ROLE, principalId: 'USER' });
    await share(byAll, VIEW, { principalType: PrincipalType.PUBLIC });

    const bits = async (id: string) => (await methods.getChatProjectGrant(viewer, id))?.permissions;
    await expect(bits(byGroup)).resolves.toBe(EDITOR);
    await expect(bits(byRole)).resolves.toBe(VIEW);
    await expect(bits(byAll)).resolves.toBe(VIEW);
  });

  it('never lets a grant give more than viewing and editing', async () => {
    const id = await project();
    await share(id, OWNER);
    await expect(methods.getChatProjectGrant(viewer, id)).resolves.toMatchObject({
      owner: false,
      permissions: EDITOR,
    });
  });

  it('ignores a grant on another kind of resource with the same id', async () => {
    const id = await project();
    await share(id, EDITOR);
    await AclEntry.updateMany({}, { $set: { resourceType: ResourceType.AGENT } });
    await expect(methods.getChatProjectGrant(viewer, id)).resolves.toMatchObject({
      permissions: 0,
    });
  });

  it('answers null for another tenant, also to the owner', async () => {
    const id = await project({ tenantId: 'tenant-a' });
    await share(id, EDITOR);
    await expect(methods.getChatProjectGrant(viewer, id)).resolves.toBeNull();
    await expect(
      methods.getChatProjectGrant({ ...viewer, tenantId: 'tenant-b' }, id),
    ).resolves.toBeNull();
    await expect(
      methods.getChatProjectGrant({ id: owner, tenantId: 'tenant-b' }, id),
    ).resolves.toBeNull();
    await expect(
      methods.getChatProjectGrant({ ...viewer, tenantId: 'tenant-a' }, id),
    ).resolves.toMatchObject({ permissions: EDITOR });
  });

  it('answers null for an unknown or malformed id', async () => {
    const unknown = new mongoose.Types.ObjectId().toString();
    await expect(methods.getChatProjectGrant(viewer, unknown)).resolves.toBeNull();
    await expect(methods.getChatProjectGrant(viewer, 'nope')).resolves.toBeNull();
  });

  it('throws when the grants cannot be read', async () => {
    const id = await project();
    jest.spyOn(AclEntry, 'find').mockImplementation(() => {
      throw new Error('grants down');
    });
    await expect(methods.getChatProjectGrant(viewer, id)).rejects.toThrow('grants down');
  });

  it('reconciles expired conversations on owner grant reads after RetentionMode.ALL backfill, but not for members', async () => {
    const t0 = new Date('2026-06-01T00:00:00.000Z');
    jest.useFakeTimers({
      now: t0,
      doNotFake: [
        'nextTick',
        'setImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
      ],
    });
    try {
      const created = await methods.createChatProject(owner, { name: 'Retained' });
      const id = created._id!.toString();
      await share(id, VIEW);

      await methods.saveConvo(
        { userId: owner },
        { conversationId: 'chat-1', endpoint: 'openAI', chatProjectId: id },
      );

      // Enabling RetentionMode.ALL backfills expiredAt even when preserveUpdatedAt is true (e.g. pin).
      await methods.saveConvo(
        {
          userId: owner,
          interfaceConfig: { retentionMode: RetentionMode.ALL, generalChatRetention: 1 },
        },
        { conversationId: 'chat-1', pinned: true },
        { preserveUpdatedAt: true },
      );

      // Advance past the 1-hour retention deadline and simulate MongoDB TTL removal.
      jest.setSystemTime(new Date(t0.getTime() + 2 * 60 * 60_000));
      await Conversation.deleteOne({ user: owner, conversationId: 'chat-1' });

      // A shared member does not trigger owner stats reconciliation.
      const memberGrant = await methods.getChatProjectGrant(viewer, id);
      expect(memberGrant?.owner).toBe(false);
      expect(memberGrant?.project).not.toHaveProperty('nextConversationExpiryAt');
      const stillStale = await ChatProject.findById(id).lean<IChatProject>();
      expect(stillStale?.conversationCount).toBe(1);

      // The owner's grant read reconciles the stale count to 0.
      const ownerGrant = await methods.getChatProjectGrant({ id: owner }, id);
      expect(ownerGrant?.owner).toBe(true);
      expect(ownerGrant?.project.conversationCount).toBe(0);
      expect(ownerGrant?.project.lastConversationId).toBeNull();
      expect(ownerGrant?.project).not.toHaveProperty('nextConversationExpiryAt');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('filterFilingProjects', () => {
  it('keeps own and shared projects and drops the rest', async () => {
    const [own, shared, foreign, tenant] = await Promise.all([
      project({ user: member }),
      project(),
      project(),
      project({ tenantId: 'tenant-a' }),
    ]);
    await share(shared, VIEW);
    await share(tenant, EDITOR);
    const ids = [own, shared, foreign, tenant, 'nope'];
    await expect(methods.filterFilingProjects(member, ids)).resolves.toEqual(
      new Set([own, shared]),
    );
  });

  it('reads once for own projects and once per kind for many shared ones', async () => {
    const own = await Promise.all([project({ user: member }), project({ user: member })]);
    expect(await reads(() => methods.filterFilingProjects(member, own))).toEqual([
      'chatprojects.find',
    ]);

    const shared = await Promise.all([project(), project(), project()]);
    await Promise.all(shared.map((id) => share(id, VIEW)));
    expect(await reads(() => methods.filterFilingProjects(member, shared))).toEqual([
      'chatprojects.find',
      'users.findOne',
      'groups.find',
      'aclentries.find',
    ]);
  });

  it('reuses a decision already made, but only while the project exists', async () => {
    const id = await project();
    const seen = await reads(async () => {
      await expect(methods.filterFilingProjects(member, [id], { opened: id })).resolves.toEqual(
        new Set([id]),
      );
    });
    expect(seen).toEqual(['chatprojects.find']);

    const other = await project();
    await expect(methods.filterFilingProjects(member, [other], { opened: id })).resolves.toEqual(
      new Set(),
    );
    await ChatProject.deleteOne({ _id: id });
    await expect(methods.filterFilingProjects(member, [id], { opened: id })).resolves.toEqual(
      new Set(),
    );
  });

  it('requires the named tenant, also of the owner', async () => {
    const id = await project({ user: member, tenantId: 'tenant-a' });
    const inTenant = (tenantId: string | null) =>
      methods.filterFilingProjects(member, [id], { tenantId });
    await expect(inTenant('tenant-a')).resolves.toEqual(new Set([id]));
    await expect(inTenant('tenant-b')).resolves.toEqual(new Set());
    await expect(inTenant(null)).resolves.toEqual(new Set());
  });

  it('throws when the grants cannot be read', async () => {
    const id = await project();
    jest.spyOn(AclEntry, 'find').mockImplementation(() => {
      throw new Error('grants down');
    });
    await expect(methods.filterFilingProjects(member, [id])).rejects.toThrow('grants down');
  });
});

describe('listSharedChatProjects', () => {
  const names = async (search?: string, who = viewer) =>
    (await methods.listSharedChatProjects(who, { search })).projects.map(({ name }) => name);

  it('lists what others share, by name and whichever way it was shared', async () => {
    const group = await Group.create({ name: 'Team', source: 'local', memberIds: [member] });
    const [direct, team, everyone, own, editOnly] = await Promise.all([
      project({ name: 'Charlie' }),
      project({ name: 'Alpha' }),
      project({ name: 'Bravo' }),
      project({ name: 'Own', user: member }),
      project({ name: 'Edit only' }),
      project({ name: 'Private' }),
    ]);
    await share(direct, EDITOR);
    await share(team, VIEW, { principalType: PrincipalType.GROUP, principalId: group._id });
    await share(everyone, VIEW, { principalType: PrincipalType.PUBLIC });
    await share(own, VIEW);
    await share(editOnly, PermissionBits.EDIT);
    expect(await names()).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  it('finds by name or description, and takes a search literally', async () => {
    const ids = await Promise.all([
      project({ name: 'Launch' }),
      project({ name: 'Other', description: 'for the launch' }),
      project({ name: 'Third' }),
    ]);
    await Promise.all(ids.map((id) => share(id, VIEW)));
    expect(await names('LAUNCH')).toEqual(['Launch', 'Other']);
    expect(await names('.*')).toEqual([]);
  });

  it('stops at the limit, and a search finds the rest', async () => {
    const ids = await Promise.all(['C', 'A', 'B'].map((name) => project({ name })));
    await Promise.all(ids.map((id) => share(id, VIEW)));
    const some = await methods.listSharedChatProjects(viewer, { limit: 2 });
    expect(some.projects.map(({ name }) => name)).toEqual(['A', 'B']);
    expect(some.hasMore).toBe(true);
    const all = await methods.listSharedChatProjects(viewer, { limit: 3 });
    expect(all.projects).toHaveLength(3);
    expect(all.hasMore).toBe(false);
    const found = await methods.listSharedChatProjects(viewer, { limit: 2, search: 'c' });
    expect(found.projects.map(({ name }) => name)).toEqual(['C']);
    expect(found.hasMore).toBe(false);
  });

  it('leaves out a project whose only grant has run out', async () => {
    const [over, running] = await Promise.all(['Over', 'Running'].map((name) => project({ name })));
    await share(over, VIEW, undefined, { expiredAt: new Date(Date.now() - 1000) });
    await share(running, VIEW, undefined, { expiredAt: new Date(Date.now() + 60_000) });
    expect(await names()).toEqual(['Running']);
    expect(await methods.countChatProjectShares(over)).toBe(0);
    expect(await methods.countChatProjectShares(running)).toBe(1);
  });

  it('stays inside the tenant', async () => {
    const [tenantless, inTenant] = await Promise.all([
      project({ name: 'Tenantless' }),
      project({ name: 'In tenant', tenantId: 'tenant-a' }),
    ]);
    await share(tenantless, VIEW);
    await share(inTenant, VIEW);
    expect(await names()).toEqual(['Tenantless']);
    const tenanted = { ...viewer, tenantId: 'tenant-a' };
    expect(await names(undefined, tenanted)).toEqual(['In tenant']);
  });

  it('gives neither the content nor the activity of the owner', async () => {
    const id = await project({ name: 'Plan', instructions: 'secret', conversationCount: 4 });
    await share(id, EDITOR);
    const [listed] = (await methods.listSharedChatProjects(viewer)).projects;
    expect(Object.keys(listed).sort()).toEqual(['_id', 'createdAt', 'description', 'name', 'user']);
  });

  it('does not take an outage for an empty list', async () => {
    jest.spyOn(AclEntry, 'find').mockImplementation(() => {
      throw new Error('grants down');
    });
    await expect(methods.listSharedChatProjects(viewer)).rejects.toThrow('grants down');
  });
});

describe('findLostProjects', () => {
  const gone = new mongoose.Types.ObjectId().toString();
  const lost = (ids: string[]) => methods.findLostProjects(member, ids);

  it('names what is gone and what nobody shares with the user any more', async () => {
    const [own, open, closed] = await Promise.all([
      project({ user: member }),
      project(),
      project(),
      project(),
    ]);
    await share(open, VIEW);
    await share(closed, VIEW, undefined, { expiredAt: new Date(Date.now() - 1000) });
    expect(await lost([own, open, closed, gone, 'no-id'])).toEqual([closed, gone, 'no-id']);
    expect(await lost([])).toEqual([]);
  });

  it('never names a project of another tenant, nor anything for a request of another one', async () => {
    const inTenant = await project({ tenantId: 'tenant-a' });
    expect(await lost([inTenant])).toEqual([]);

    const tenantless = await project();
    expect(await lost([tenantless])).toEqual([tenantless]);
    await User.updateOne({ _id: member }, { tenantId: 'tenant-b' });
    for (const tenantId of ['tenant-a', 'tenant-b']) {
      const found = await tenantStorage.run({ tenantId }, async () => lost([inTenant, tenantless]));
      expect(found).toEqual([]);
    }
  });

  it('names nothing for a user who is not there', async () => {
    await User.deleteMany({});
    expect(await lost([gone])).toEqual([]);
  });

  it('throws when the grants cannot be read', async () => {
    const id = await project();
    jest.spyOn(AclEntry, 'find').mockImplementation(() => {
      throw new Error('grants down');
    });
    jest.spyOn(AclEntry, 'aggregate').mockImplementation(() => {
      throw new Error('grants down');
    });
    await expect(lost([id])).rejects.toThrow('grants down');
  });
});

describe('filing a chat in a project of another owner', () => {
  const stats = { conversationCount: 4, lastConversationId: 'owners-chat' };
  const save = (chatProjectId: string, context = {}) =>
    methods.saveConvo(
      { userId: member, ...context },
      { conversationId: 'members-chat', endpoint: 'openAI', chatProjectId },
    );
  const stored = async () =>
    (await Conversation.findOne({ conversationId: 'members-chat' }).lean())?.chatProjectId ?? null;

  it('saves a new chat there for a member and leaves the owner statistics alone', async () => {
    const id = await project(stats);
    await share(id, VIEW);
    await save(id);
    await expect(stored()).resolves.toBe(id);
    await expect(ChatProject.findById(id).lean()).resolves.toMatchObject(stats);
  });

  it('saves the chat outside the project without a grant', async () => {
    await save(await project());
    await expect(stored()).resolves.toBeNull();
  });

  it('takes the decision of the turn instead of checking again', async () => {
    const id = await project();
    const seen = await reads(() => save(id, { openedProjectId: id }));
    await expect(stored()).resolves.toBe(id);
    expect(seen.filter((read) => /^(users|groups|aclentries)/.test(read))).toEqual([]);
  });

  it('admits an event run only with a grant in its tenant', async () => {
    const id = await project({ tenantId: 'tenant-a' });
    await User.deleteMany({});
    await User.create({
      _id: member,
      email: 'member@test.dev',
      provider: 'local',
      role: 'USER',
      tenantId: 'tenant-a',
    });
    const initialProject = {
      id,
      conversationId: 'members-chat',
      tenantId: 'tenant-a',
      verify: async () => true,
    };
    await expect(save(id, { initialProject })).rejects.toThrow('Project context unavailable');
    await share(id, VIEW);
    await save(id, { initialProject });
    await expect(stored()).resolves.toBe(id);
  });

  it('moves an existing chat in for a member and refuses anybody else', async () => {
    const id = await project(stats);
    await Conversation.create({ conversationId: 'members-chat', user: member, endpoint: 'openAI' });
    const move = () => methods.assignConversationToProject(member, 'members-chat', id);
    await expect(move()).rejects.toThrow('Project not found');
    await share(id, VIEW);
    await expect(move()).resolves.toMatchObject({ projectId: id });
    await expect(ChatProject.findById(id).lean()).resolves.toMatchObject(stats);
  });

  it('keeps shared projects and drops foreign ones in a bulk save', async () => {
    const [shared, foreign] = await Promise.all([project(stats), project()]);
    await share(shared, VIEW);
    await methods.bulkSaveConvos(
      [shared, foreign].map((chatProjectId, index) => ({
        conversationId: `bulk-${index}`,
        user: member,
        endpoint: 'openAI',
        chatProjectId,
      })),
    );
    const rows = await Conversation.find({ user: member }).sort({ conversationId: 1 }).lean();
    expect(rows.map((row) => row.chatProjectId ?? null)).toEqual([shared, null]);
    await expect(ChatProject.findById(shared).lean()).resolves.toMatchObject(stats);
  });
});
