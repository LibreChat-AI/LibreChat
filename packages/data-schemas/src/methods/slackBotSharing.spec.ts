import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  AccessRoleIds,
  PrincipalModel,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type { SlackWorkspaceStorage } from './slackWorkspace';
import { settleBotManagers as olderSettle } from './olderSettle.fixture';
import { createSlackWorkspaceStorage } from './slackWorkspace';
import { tenantStorage } from '~/config/tenantContext';
import { createAclEntryMethods } from './aclEntry';
import { createModels } from '~/models';

const appId = 'A1';
const id = (letter: string) => letter.repeat(24);
const [admin, listed, member, holder, other] = ['a', 'b', 'c', 'd', 'e'].map(id);
const team = id('1');
let server: MongoMemoryServer;
let store: SlackWorkspaceStorage;
let flows = 0;

const scoped = <T>(work: () => Promise<T>, tenantId = 'org-a') =>
  tenantStorage.run({ tenantId }, work);
const rows = (name: string) => mongoose.models[name].collection;

/** Connects the team, as `installer`, and returns the workspace. */
const install = async (installer = admin, workspaceId?: string) => {
  const stateHash = `flow-${++flows}`;
  const current = workspaceId ? await store.read(workspaceId) : null;
  await store.startInstall({
    stateHash,
    userId: installer,
    appId,
    clientId: '1.2',
    expiresAt: new Date(Date.now() + 60_000),
    ...(current && { workspaceId, workspaceRevision: current.revision }),
  });
  const flow = await store.claimInstall(stateHash, installer, new Date());
  const result = await store.completeInstall(
    stateHash,
    flow!.callbackId,
    {
      appId,
      teamId: 'T1',
      teamName: 'Team',
      botUserId: 'U1',
      scopes: [],
      encryptedBotToken: 'token',
    },
    new Date(),
  );
  if (!result.ok) throw new Error(result.code);
  return result.workspace.workspaceId;
};

/** A group, a role and everyone, as the share dialog files them. */
const share = async (workspaceId: string, everyone = false) => {
  const sharing = await store.botSharing(workspaceId);
  const entry = {
    tenantId: 'org-a',
    resourceType: ResourceType.SLACK_BOT,
    resourceId: new mongoose.Types.ObjectId(sharing!.resourceId),
    permBits: 3,
    accessRoleId: AccessRoleIds.SLACK_BOT_MANAGER,
  };
  await rows('AclEntry').insertMany([
    {
      ...entry,
      principalType: PrincipalType.GROUP,
      principalModel: PrincipalModel.GROUP,
      principalId: new mongoose.Types.ObjectId(team),
    },
    {
      ...entry,
      principalType: PrincipalType.ROLE,
      principalModel: PrincipalModel.ROLE,
      principalId: 'SUPPORT',
    },
    ...(everyone ? [{ ...entry, principalType: PrincipalType.PUBLIC }] : []),
  ]);
};
const shares = () =>
  rows('AclEntry').countDocuments({
    resourceType: ResourceType.SLACK_BOT,
    principalType: { $ne: PrincipalType.USER },
  });
const manages = async (workspaceId: string, userId: string) => {
  const [view, list] = await Promise.all([
    store.metadata(workspaceId, userId),
    store.list(undefined, 50, userId),
  ]);
  const found = view?.canManageBot === true;
  expect(list.workspaces.some((entry) => entry.workspaceId === workspaceId)).toBe(found);
  return found;
};
const who = async (workspaceId: string) => {
  const found: string[] = [];
  for (const userId of [admin, listed, member, holder, other]) {
    if (await manages(workspaceId, userId)) found.push(userId);
  }
  return found;
};
const list = async (workspaceId: string, userIds: string[]) => {
  const sharing = await store.botSharing(workspaceId);
  return store.setBotManagers({
    workspaceId,
    revision: sharing!.revision,
    userIds,
    actorId: admin,
    maxManagers: 5,
  });
};

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  store = createSlackWorkspaceStorage(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  jest.restoreAllMocks();
  for (const collection of Object.values(mongoose.connection.collections)) {
    await collection.deleteMany({});
  }
  await rows('User').insertMany(
    [admin, listed, member, holder, other].map((userId) => ({
      _id: new mongoose.Types.ObjectId(userId),
      tenantId: 'org-a',
      email: `${userId}@example.test`,
      role: userId === holder ? 'SUPPORT' : 'USER',
    })),
  );
  await rows('Group').insertOne({
    _id: new mongoose.Types.ObjectId(team),
    tenantId: 'org-a',
    name: 'Team',
    memberIds: [member],
  });
  await scoped(() =>
    store.configureApp(
      { appId, clientId: '1.2', encryptedClientSecret: 's', encryptedSigningSecret: 's' },
      admin,
    ),
  );
});

describe('who manages a shared bot', () => {
  it('returns string entry ids and only group display fields for sharing', () =>
    scoped(async () => {
      const workspaceId = await install();
      await share(workspaceId);
      await rows('Group').updateOne(
        { _id: new mongoose.Types.ObjectId(team) },
        {
          $set: {
            name: 'Team',
            email: 'team@example.test',
            description: 'Support team',
            source: 'local',
            avatar: 'team.png',
            secret: 'private',
          },
        },
      );
      const sharing = (await store.botSharing(workspaceId))!;
      const entries = await createAclEntryMethods(mongoose).findSlackBotPermissionEntries(
        sharing.resourceId,
      );
      const group = entries.find((entry) => entry.principalType === PrincipalType.GROUP)!;
      expect(typeof group.id).toBe('string');
      expect(group.principalId).toBe(team);
      expect(group.groupInfo).toEqual({
        id: team,
        name: 'Team',
        email: 'team@example.test',
        description: 'Support team',
        source: 'local',
        avatar: 'team.png',
        idOnTheSource: undefined,
      });
    }));

  it('is the list, the group and the role, as they are at each request', () =>
    scoped(async () => {
      const workspaceId = await install();
      await list(workspaceId, [listed]);
      await share(workspaceId);
      expect(await who(workspaceId)).toEqual([listed, member, holder]);

      await rows('Group').updateOne({}, { $set: { memberIds: [] } });
      await rows('User').updateOne(
        { _id: new mongoose.Types.ObjectId(holder) },
        { $set: { role: 'USER' } },
      );
      expect(await who(workspaceId)).toEqual([listed]);
    }));

  it('includes everyone of the organization and nobody of another one', () =>
    scoped(async () => {
      const workspaceId = await install();
      await share(workspaceId, true);
      expect(await manages(workspaceId, other)).toBe(true);
      expect(await scoped(() => store.metadata(workspaceId, other), 'org-b')).toBeNull();
      expect((await scoped(() => store.list(undefined, 50, other), 'org-b')).workspaces).toEqual(
        [],
      );
    }));
});

describe('an older server', () => {
  it('settles the list without removing the groups, roles and everyone', () =>
    scoped(async () => {
      const workspaceId = await install();
      await share(workspaceId, true);
      const row = await rows('SlackWorkspace').findOne({ workspaceId });
      /* An entry under the row's own id is what the older function removes: the proof it ran. */
      await rows('AclEntry').insertOne({
        tenantId: 'org-a',
        resourceType: ResourceType.SLACK_BOT,
        resourceId: row!._id,
        principalType: PrincipalType.GROUP,
        principalModel: PrincipalModel.GROUP,
        principalId: new mongoose.Types.ObjectId(team),
        permBits: 3,
      });
      /* Its own change of the list: a new revision, the entries still to be matched. */
      await rows('SlackWorkspace').updateOne(
        { workspaceId },
        {
          $set: {
            revision: 'older',
            managers: { revision: 'older', userIds: [listed] },
            unchecked: true,
          },
        },
      );

      expect(await olderSettle(mongoose, row!._id as mongoose.Types.ObjectId, admin)).toBe(true);

      expect(await rows('AclEntry').countDocuments({ resourceId: row!._id })).toBe(1);
      expect(await shares()).toBe(3);
      expect(await who(workspaceId)).toEqual([admin, listed, member, holder, other]);
    }));
});

describe('the end of a connection', () => {
  const ends = {
    'a disconnect': (workspaceId: string) => store.disconnect(workspaceId),
    'the removal of the app': async (workspaceId: string) => {
      /* As an older server leaves it: disconnected, its shares still filed. */
      await rows('SlackWorkspace').updateOne(
        { workspaceId },
        { $set: { status: 'disconnected' }, $unset: { encryptedBotToken: 1 } },
      );
      return store.removeApp(appId, (await store.app(appId))!.revision);
    },
    'a new connection after an older server disconnected': async (workspaceId: string) => {
      await rows('SlackWorkspace').updateOne(
        { workspaceId },
        { $set: { status: 'disconnected' }, $unset: { encryptedBotToken: 1 } },
      );
      await install();
    },
  };

  it.each(Object.keys(ends) as Array<keyof typeof ends>)('removes the shares at %s', (end) =>
    scoped(async () => {
      const workspaceId = await install();
      await share(workspaceId, true);
      await ends[end](workspaceId);
      expect(await shares()).toBe(0);
    }),
  );

  const link = () =>
    rows('ChannelIdentity').insertOne({
      tenantId: 'org-a',
      scope: 'workspace',
      identity: { appId, teamId: 'T1', channelId: 'U2' },
      state: 'linked',
      revision: 'v1',
    });
  const linked = () => rows('ChannelIdentity').countDocuments({ state: 'linked' });

  it.each([
    ['links', 'ChannelIdentity', 'updateMany', { links: 1, shares: 0 }],
    ['shares', 'AclEntry', 'deleteMany', { links: 0, shares: 2 }],
  ] as const)('does the rest of a removal when ending the %s fails', (_, model, write, left) =>
    scoped(async () => {
      const workspaceId = await install();
      await share(workspaceId);
      await link();
      /* As an older server disconnects: the links and the shares stay. */
      await rows('SlackWorkspace').updateOne(
        { workspaceId },
        { $set: { status: 'disconnected' }, $unset: { encryptedBotToken: 1 } },
      );
      const { revision } = (await store.read(workspaceId))!;
      jest.spyOn(mongoose.models[model], write).mockImplementationOnce(() => {
        return Promise.reject(new Error('unavailable')) as never;
      });

      await expect(store.remove(workspaceId, revision)).resolves.toBe(true);

      expect({ links: await linked(), shares: await shares() }).toEqual(left);
    }),
  );
});

describe('who set a workspace up', () => {
  it('manages it, and stays off the list once an administrator removed them', () =>
    scoped(async () => {
      const workspaceId = await install(listed);
      expect(await who(workspaceId)).toEqual([listed]);

      await list(workspaceId, []);
      await install(listed, workspaceId);
      expect(await who(workspaceId)).toEqual([]);

      await store.disconnect(workspaceId);
      const again = await install(listed);
      expect(await who(again)).toEqual([]);
      expect(await rows('SlackWorkspace').findOne({ workspaceId: again })).toMatchObject({
        createdBy: listed,
      });
    }));
});
