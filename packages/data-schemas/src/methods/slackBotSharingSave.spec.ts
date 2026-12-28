import mongoose from 'mongoose';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalModel, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { ClientSession } from 'mongoose';
import type { SlackBotShare, SlackBotShareJoin } from './slackBotAccess';
import type { SlackWorkspaceStorage } from './slackWorkspace';
import { createSlackWorkspaceStorage } from './slackWorkspace';
import { tenantStorage } from '~/config/tenantContext';
import { createAclEntryMethods } from './aclEntry';
import { createModels } from '~/models';

const sessionOf = (join: SlackBotShareJoin) =>
  join({ session: undefined as ClientSession | undefined }).session;

const appId = 'A1';
const id = (letter: string) => letter.repeat(24);
/** Before the save: a person on the list, a group member and a role holder. */
const [admin, listed, member, holder] = ['a', 'b', 'c', 'd'].map(id);
/** After the save: another person on the list and the holder of another role. */
const [chosen, auditor] = ['e', 'f'].map(id);
const everybody = [admin, listed, member, holder, chosen, auditor];
const team = id('1');

const role = (name: string): SlackBotShare => ({ type: PrincipalType.ROLE, id: name });
const group: SlackBotShare = { type: PrincipalType.GROUP, id: team };
const rows = (name: string) => mongoose.models[name].collection;
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId: 'org-a' }, work);

describe.each([
  ['a standalone server', () => MongoMemoryServer.create()],
  ['a replica set', () => MongoMemoryReplSet.create({ replSet: { count: 1 } })],
])('saving who manages a bot on %s', (kind, start) => {
  const atomic = kind === 'a replica set';
  let server: MongoMemoryServer | MongoMemoryReplSet;
  let store: SlackWorkspaceStorage;
  let workspaceId: string;
  let resourceId: mongoose.Types.ObjectId;

  const entry = ({ type, id }: SlackBotShare) => ({
    tenantId: 'org-a',
    resourceType: ResourceType.SLACK_BOT,
    resourceId,
    permBits: 3,
    principalType: type,
    principalModel: type === PrincipalType.GROUP ? PrincipalModel.GROUP : PrincipalModel.ROLE,
    principalId: type === PrincipalType.GROUP ? new mongoose.Types.ObjectId(id!) : id,
  });
  const put = (share: SlackBotShare, session?: ClientSession) =>
    rows('AclEntry').insertOne(entry(share), { session });
  const drop = (held: SlackBotShare[], session?: ClientSession) =>
    Promise.all(
      held.map((share) =>
        rows('AclEntry').deleteMany(
          { resourceId, principalId: entry(share).principalId },
          { session },
        ),
      ),
    );

  const who = async () => {
    const found: string[] = [];
    for (const userId of everybody) {
      if ((await store.metadata(workspaceId, userId))?.canManageBot === true) found.push(userId);
    }
    return found;
  };
  const revision = async () => (await store.botSharing(workspaceId))!.revision;
  const list = async (userIds: string[]) =>
    store.setBotManagers({
      workspaceId,
      revision: await revision(),
      userIds,
      actorId: admin,
      maxManagers: 5,
    });
  /** The list becomes `chosen`; the group and the role give way to another role. */
  const replace = async (
    write: (held: SlackBotShare[], session?: ClientSession) => Promise<void>,
    seen?: string,
  ) =>
    store.setBotManagers({
      workspaceId,
      revision: seen ?? (await revision()),
      userIds: [chosen],
      actorId: admin,
      maxManagers: 5,
      granted: [role('AUDIT')],
      revoked: [group, role('SUPPORT')],
      write: (held, join) =>
        write(held, join({ session: undefined as ClientSession | undefined }).session),
    });
  const apply = async (held: SlackBotShare[], session?: ClientSession) => {
    await drop(held, session);
    await put(role('AUDIT'), session);
  };

  beforeAll(async () => {
    server = await start();
    await mongoose.connect(server.getUri());
    createModels(mongoose);
    await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
    store = createSlackWorkspaceStorage(mongoose);
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    for (const collection of Object.values(mongoose.connection.collections)) {
      await collection.deleteMany({});
    }
    const roles: Record<string, string> = { [holder]: 'SUPPORT', [auditor]: 'AUDIT' };
    await rows('User').insertMany(
      everybody.map((userId) => ({
        _id: new mongoose.Types.ObjectId(userId),
        tenantId: 'org-a',
        email: `${userId}@example.test`,
        role: roles[userId] ?? 'USER',
      })),
    );
    await rows('Group').insertOne({
      _id: new mongoose.Types.ObjectId(team),
      tenantId: 'org-a',
      name: 'Team',
      memberIds: [member],
    });
    await scoped(async () => {
      await store.configureApp(
        { appId, clientId: '1.2', encryptedClientSecret: 's', encryptedSigningSecret: 's' },
        admin,
      );
      await store.startInstall({
        stateHash: 'flow',
        userId: admin,
        appId,
        clientId: '1.2',
        expiresAt: new Date(Date.now() + 60_000),
      });
      const flow = await store.claimInstall('flow', admin, new Date());
      const installed = await store.completeInstall(
        'flow',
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
      if (!installed.ok) throw new Error(installed.code);
      workspaceId = installed.workspace.workspaceId;
      resourceId = new mongoose.Types.ObjectId((await store.botSharing(workspaceId))!.resourceId);
      await list([listed]);
      await put(group);
      await put(role('SUPPORT'));
    });
  });

  it('gives exactly what was chosen', () =>
    scoped(async () => {
      expect(await who()).toEqual([listed, member, holder]);
      expect(await replace(apply)).toMatchObject({ ok: true });
      expect(await who()).toEqual([chosen, auditor]);
    }));

  it('lets one of two administrators save at the same moment, and the other change nothing', () =>
    scoped(async () => {
      const seen = await revision();
      const second = jest.fn(
        async (held: SlackBotShare[], join: SlackBotShareJoin) =>
          void (await drop(held, sessionOf(join))),
      );
      const results = await Promise.all([
        replace(apply, seen),
        store.setBotManagers({
          workspaceId,
          revision: seen,
          userIds: [listed, holder],
          actorId: admin,
          maxManagers: 5,
          revoked: [group],
          write: second,
        }),
      ]);

      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toMatchObject([{ code: 'workspace_changed' }]);
      if (results[0].ok) {
        expect(second).not.toHaveBeenCalled();
        expect(await who()).toEqual([chosen, auditor]);
      } else {
        expect(await who()).toEqual([listed, holder]);
      }
    }));

  const stopped = new Error('stopped');
  const stops: Record<string, () => Parameters<typeof replace>[0]> = {
    'before any entry is written': () => async () => {
      throw stopped;
    },
    'after entries are removed': () => async (held, session) => {
      await drop(held, session);
      throw stopped;
    },
    'after entries are added': () => async (held, session) => {
      await apply(held, session);
      throw stopped;
    },
    'before people are added': () => async (held, session) => {
      await apply(held, session);
      jest.spyOn(mongoose.models.SlackWorkspace, 'updateOne').mockImplementationOnce(() => {
        throw stopped;
      });
    },
  };

  it.each(Object.keys(stops))('never leaves more than was chosen after a stop %s', (point) =>
    scoped(async () => {
      await expect(replace(stops[point]())).rejects.toThrow();

      const left = await who();
      if (atomic) {
        expect(left).toEqual([listed, member, holder]);
        return;
      }
      /* What was taken away is gone, and nothing new took effect. */
      expect(left).toEqual([]);

      /* A later save of the list alone brings nothing back. */
      expect(await list([chosen])).toMatchObject({ ok: true });
      expect(await who()).toEqual([chosen]);
    }),
  );

  it('keeps what a stopped save held out of effect after its roles are renamed', () =>
    scoped(async () => {
      const rename = async (from: string, to: string) => {
        await createAclEntryMethods(mongoose).moveAclEntriesToPrincipal(
          PrincipalType.ROLE,
          from,
          to,
        );
        await rows('User').updateMany({ role: from }, { $set: { role: to } });
      };
      /* A role the save does not touch. */
      await rows('User').updateOne(
        { _id: new mongoose.Types.ObjectId(admin) },
        { $set: { role: 'OPS' } },
      );
      await put(role('OPS'));
      /* One role is still to be taken off, and the other is written but not yet in effect. */
      await expect(
        replace(async (_held, session) => {
          await put(role('AUDIT'), session);
          throw stopped;
        }),
      ).rejects.toThrow();

      await rename('SUPPORT', 'HELPDESK');
      await rename('AUDIT', 'REVIEW');
      await rename('OPS', 'OPERATIONS');
      expect(await who()).toEqual(atomic ? [admin, listed, member, holder] : [admin]);

      expect(
        await store.setBotManagers({
          workspaceId,
          revision: await revision(),
          userIds: [chosen],
          actorId: admin,
          maxManagers: 5,
          write: async (held, join) => void (await drop(held, sessionOf(join))),
        }),
      ).toMatchObject({ ok: true });

      expect(await who()).toEqual(atomic ? [admin, member, holder, chosen] : [admin, chosen]);
      const left = await rows('AclEntry').distinct('principalId', {
        resourceId,
        principalType: PrincipalType.ROLE,
      });
      expect(left.sort()).toEqual(atomic ? ['HELPDESK', 'OPERATIONS'] : ['OPERATIONS']);
    }));

  it('removes a revoked role even when it is renamed between the hold and the delete', () =>
    scoped(async () => {
      await rows('Role').insertMany([
        { tenantId: 'org-a', name: 'SUPPORT' },
        { tenantId: 'org-a', name: 'AUDIT' },
      ]);
      const roleExists = async (name: string) =>
        Boolean(await rows('Role').findOne({ tenantId: 'org-a', name }));
      const rename = async (from: string, to: string) => {
        await rows('Role').updateOne({ tenantId: 'org-a', name: from }, { $set: { name: to } });
        await createAclEntryMethods(mongoose).moveAclEntriesToPrincipal(
          PrincipalType.ROLE,
          from,
          to,
        );
        await rows('User').updateMany({ role: from }, { $set: { role: to } });
      };
      const attempt = store.setBotManagers({
        workspaceId,
        revision: await revision(),
        userIds: [chosen],
        actorId: admin,
        maxManagers: 5,
        granted: [role('AUDIT')],
        revoked: [group, role('SUPPORT')],
        roleExists,
        write: async (held, join) => {
          const session = sessionOf(join);
          await rename('SUPPORT', 'HELPDESK');
          await apply(held, session);
        },
      });

      if (atomic) {
        await expect(attempt).rejects.toMatchObject({ code: 'workspace_changed' });
        expect(await who()).toEqual([listed, member, holder]);
        return;
      }
      await expect(attempt).resolves.toMatchObject({ ok: true });
      expect(await who()).toEqual([chosen, auditor]);
      const left = await rows('AclEntry').distinct('principalId', {
        resourceId,
        principalType: PrincipalType.ROLE,
      });
      expect(left).toEqual(['AUDIT']);
    }));

  it('never succeeds with a dead entry when an added role is renamed, and drops a stray write for a kept role', () =>
    scoped(async () => {
      await rows('Role').insertMany([
        { tenantId: 'org-a', name: 'SUPPORT' },
        { tenantId: 'org-a', name: 'AUDIT' },
        { tenantId: 'org-a', name: 'OPS' },
      ]);
      await rows('User').updateOne(
        { _id: new mongoose.Types.ObjectId(admin) },
        { $set: { role: 'OPS' } },
      );
      await put(role('OPS'));
      const roleExists = async (name: string) =>
        Boolean(await rows('Role').findOne({ tenantId: 'org-a', name }));
      const rename = async (from: string, to: string) => {
        await rows('Role').updateOne({ tenantId: 'org-a', name: from }, { $set: { name: to } });
        await createAclEntryMethods(mongoose).moveAclEntriesToPrincipal(
          PrincipalType.ROLE,
          from,
          to,
        );
        await rows('User').updateMany({ role: from }, { $set: { role: to } });
      };

      /* Kept role re-submitted in granted and renamed mid-save: stray old-name entry is removed. */
      await expect(
        store.setBotManagers({
          workspaceId,
          revision: await revision(),
          userIds: [listed],
          actorId: admin,
          maxManagers: 5,
          granted: [role('OPS')],
          roleExists,
          write: async (_held, join) => {
            const session = sessionOf(join);
            await rename('OPS', 'OPERATIONS');
            await put(role('OPS'), session);
          },
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(await who()).toEqual([admin, listed, member, holder]);
      const afterKept = await rows('AclEntry').distinct('principalId', {
        resourceId,
        principalType: PrincipalType.ROLE,
      });
      expect(afterKept.sort()).toEqual(['OPERATIONS', 'SUPPORT']);

      /* Added role renamed between hold and insert: dead old-name entry is removed and save fails. */
      const adding = store.setBotManagers({
        workspaceId,
        revision: await revision(),
        userIds: [chosen],
        actorId: admin,
        maxManagers: 5,
        granted: [role('AUDIT')],
        revoked: [group, role('SUPPORT')],
        roleExists,
        write: async (held, join) => {
          const session = sessionOf(join);
          await rename('AUDIT', 'REVIEW');
          await apply(held, session);
        },
      });
      if (atomic) {
        await expect(adding).resolves.toMatchObject({ ok: false, code: 'workspace_changed' });
        expect(await who()).toEqual([admin, listed, member, holder]);
      } else {
        await expect(adding).rejects.toMatchObject({ code: 'incomplete' });
        expect(await who()).toEqual([admin]);
      }
      const afterAdded = await rows('AclEntry').distinct('principalId', {
        resourceId,
        principalType: PrincipalType.ROLE,
      });
      expect(afterAdded).not.toContain('AUDIT');
    }));

  it('stops an expired standalone save after its successor finishes', async () => {
    if (atomic) return;
    await scoped(async () => {
      let reached!: () => void;
      let resume!: () => void;
      const paused = new Promise<void>((resolve) => (reached = resolve));
      const released = new Promise<void>((resolve) => (resume = resolve));
      const collection = mongoose.models.SlackWorkspace.collection;
      const update = collection.updateOne.bind(collection);
      jest.spyOn(collection, 'updateOne').mockImplementationOnce(async (...args) => {
        const result = await update(...args);
        reached();
        await released;
        return result;
      });
      const first = replace(apply);
      // Attach rejection handling before resuming the obsolete writer.
      const stopped = first.then(
        () => null,
        (error: unknown) => error,
      );
      await paused;
      try {
        await rows('ResourceLock').updateOne(
          { key: `slack-bot-managers:${workspaceId}` },
          { $set: { expiresAt: new Date(0) } },
        );
        expect(
          await store.setBotManagers({
            workspaceId,
            revision: await revision(),
            userIds: [listed],
            actorId: admin,
            maxManagers: 5,
            write: async (held, join) => void (await drop(held, sessionOf(join))),
          }),
        ).toMatchObject({ ok: true });
      } finally {
        resume();
      }
      await expect(stopped).resolves.toMatchObject({ code: 'incomplete' });
      expect(await who()).toEqual([listed]);
      expect(await rows('AclEntry').countDocuments({ resourceId })).toBe(0);
    });
  });

  it('lets no save build on one that is still writing', () =>
    scoped(async () => {
      let halfway: (() => void) | undefined;
      let proceed: (() => void) | undefined;
      const reached = new Promise<void>((resolve) => (halfway = resolve));
      const released = new Promise<void>((resolve) => (proceed = resolve));
      const first = replace(async (held, session) => {
        await apply(held, session);
        halfway!();
        await released;
      });
      await reached;

      /* What a screen loaded now would send: the list alone, or the list and a share. */
      const seen = await revision();
      const second = jest.fn(async () => undefined);
      const change = { workspaceId, revision: seen, userIds: [holder], actorId: admin };
      /* In a transaction the revision still reads as before, and the plain write waits for it. */
      const plain = store.setBotManagers({ ...change, maxManagers: 5 });
      const shared = await store.setBotManagers({ ...change, maxManagers: 5, write: second });
      proceed!();
      const answers = [await plain, shared];

      expect(answers).toMatchObject([{ code: 'workspace_changed' }, { code: 'workspace_changed' }]);
      expect(second).not.toHaveBeenCalled();
      expect(await first).toMatchObject({ ok: true });
      expect(await who()).toEqual([chosen, auditor]);
    }));

  it('gives nothing to an account that is being deleted, by the list or by a share', () =>
    scoped(async () => {
      await rows('User').updateMany(
        { _id: { $in: [listed, member].map((userId) => new mongoose.Types.ObjectId(userId)) } },
        { $set: { agentTriggerDeletionStartedAt: new Date() } },
      );
      expect(await who()).toEqual([holder]);
      expect(await store.list(undefined, 50, listed)).toMatchObject({ workspaces: [] });
    }));
});
