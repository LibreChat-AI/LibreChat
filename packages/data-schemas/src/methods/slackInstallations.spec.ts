import mongoose from 'mongoose';
import { ResourceType, PermissionBits, PrincipalType } from 'librechat-data-provider';
import type { ClientSession } from 'mongoose';
import type { SlackWorkspaceInstallResult, SlackWorkspaceStorage } from './slackWorkspace';
import type { SlackWorkspaceRecord } from '~/models/slackWorkspace';
import type { ChannelRunStorage } from './channelRun';
import {
  interceptWrites,
  overtaken,
  pauseAt,
  snapshotCollections,
  stopAfter,
  topologies,
} from './test-helpers';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { eraseChannelPersistenceForUser } from './channelErasure';
import { createResponseScopeModel } from '~/models/responseScope';
import { createChannelScopeModel } from '~/models/channelScope';
import { createSlackWorkspaceStorage } from './slackWorkspace';
import { createChannelRunStorage } from './channelRun';
import { createSlackRouteStorage } from './slackRoute';
import { closeResponseScopes } from './responseScope';
import { createModels } from '~/models';

jest.setTimeout(180_000);

const appId = 'A1';
const admin = 'c'.repeat(24);
const [anna, ben] = ['a'.repeat(24), 'b'.repeat(24)];
const scoped = <T>(work: () => Promise<T>, tenantId = 'org-a') =>
  tenantStorage.run({ tenantId }, work);
let store: SlackWorkspaceStorage;
let runs: ChannelRunStorage;
const rows = (name: string) => mongoose.models[name].collection;

const start = (stateHash: string, extra = {}) =>
  store.startInstall({
    stateHash,
    userId: admin,
    appId,
    clientId: '1.2',
    expiresAt: new Date(Date.now() + 60_000),
    ...extra,
  });
const claim = async (stateHash: string) => {
  const flow = await store.claimInstall(stateHash, admin, new Date());
  if (!flow) throw new Error('Install unavailable');
  return flow.callbackId;
};
const complete = (stateHash: string, callbackId: string, teamId = 'T1', token = stateHash) =>
  store.completeInstall(
    stateHash,
    callbackId,
    { appId, teamId, teamName: 'Team', botUserId: 'U1', scopes: [], encryptedBotToken: token },
    new Date(),
  );
const install = async (stateHash: string, teamId = 'T1') => {
  await start(stateHash);
  return complete(stateHash, await claim(stateHash), teamId);
};
const workspace = async (filter: object = {}) => {
  const found = await rows('SlackWorkspace').findOne<SlackWorkspaceRecord>(filter);
  if (!found) throw new Error('Workspace missing');
  return found;
};
const setManagers = async (userIds: string[], revision?: string) => {
  const current = await workspace();
  return store.setBotManagers({
    workspaceId: current.workspaceId,
    revision: revision ?? current.revision,
    userIds,
    actorId: admin,
    maxManagers: 5,
  });
};
/** Who manages the bot according to every reader, which all have to agree. */
const managers = async () => {
  const { workspaceId, status } = await workspace();
  const found: string[] = [];
  for (const userId of [anna, ben, admin]) {
    const [view, list] = await Promise.all([
      store.metadata(workspaceId, userId),
      store.list(undefined, 50, userId),
    ]);
    expect(list.workspaces).toHaveLength(view?.canManageBot ? 1 : 0);
    if (view?.canManageBot) found.push(userId);
  }
  const named = (await store.botManagers(workspaceId))?.managers.map(({ id }) => id).sort();
  if (status === 'active') expect(named).toEqual(found);
  return found;
};
const entries = async () =>
  (await rows('AclEntry').find({ resourceType: ResourceType.SLACK_BOT }).toArray())
    .map(({ principalId }) => String(principalId))
    .sort();
const grant = async (userId: string) =>
  rows('AclEntry').insertOne({
    tenantId: 'org-a',
    resourceType: ResourceType.SLACK_BOT,
    resourceId: (await mongoose.models.SlackWorkspace.findOne({}).lean<{ _id: object }>())?._id,
    principalType: PrincipalType.USER,
    principalId: new mongoose.Types.ObjectId(userId),
    permBits: PermissionBits.VIEW | PermissionBits.EDIT,
  });
/** What an older server does when it changes the managers, without its transaction. */
const olderChange = async (userId: string, session?: ClientSession) => {
  const { revision } = await workspace();
  const found = await mongoose.models.SlackWorkspace.findOne({}).lean<{ _id: object }>();
  const _id = found?._id;
  const changed = await rows('SlackWorkspace').updateOne(
    { _id, revision },
    { $set: { revision: `older-${userId}` } },
    { session },
  );
  expect(changed.matchedCount).toBe(1);
  await rows('AclEntry').deleteMany({ resourceId: _id }, { session });
  await rows('AclEntry').insertOne(
    {
      tenantId: 'org-a',
      resourceType: ResourceType.SLACK_BOT,
      resourceId: _id,
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(userId),
      permBits: PermissionBits.VIEW | PermissionBits.EDIT,
    },
    { session },
  );
};
/** Runs each event right behind the read or write of the work with its number. */
const behind = async (events: Map<number, () => Promise<void>>, work: () => Promise<unknown>) => {
  let count = 0;
  let busy = false;
  const restore = interceptWrites(
    mongoose,
    {
      after: async () => {
        if (busy) return;
        busy = true;
        await events
          .get(++count)?.()
          .finally(() => {
            busy = false;
          });
        busy = false;
      },
    },
    ['findOne', 'insertMany', 'updateOne', 'updateMany', 'findOneAndUpdate', 'deleteMany'],
  );
  await work().catch((error: Error) => {
    if (error.message !== 'Server stopped') throw error;
  });
  restore();
  return count;
};
/** No state of the database may ever hold a token of a workspace that is not connected. */
const expectNoStrayToken = async () => {
  expect(
    await rows('SlackWorkspace').countDocuments({
      status: 'disconnected',
      encryptedBotToken: { $exists: true },
    }),
  ).toBe(0);
  expect(
    await rows('SlackWorkspace').countDocuments({
      status: 'active',
      encryptedBotToken: { $exists: false },
    }),
  ).toBe(0);
};
/** Runs `event` before read or write number `index` of the work, for the same organization. */
const interleave = <T>(
  index: number,
  event: () => Promise<unknown>,
  work: () => Promise<T>,
  last = Infinity,
) => overtaken(mongoose, index, last, () => scoped(event), work, { reads: true });
const connected = () => rows('SlackWorkspace').countDocuments({ status: 'active' });

const configure = async () => {
  const app = await store.configureApp(
    { appId, clientId: '1.2', encryptedClientSecret: 'secret', encryptedSigningSecret: 'secret' },
    admin,
    (await store.app(appId))?.revision,
  );
  if (!app) throw new Error('App unavailable');
  return app.revision;
};
const eraseAccount = async (userId: string) => {
  const owner = { userId, tenantId: 'org-a' };
  await closeResponseScopes(mongoose, owner);
  await eraseChannelPersistenceForUser(mongoose, owner);
};
const maintain = () =>
  runAsSystem(async () => {
    for (let round = 0; await runs.eraseLateRows(1); round++)
      if (round > 20) throw new Error('The cleanup makes no progress');
  });
const mutableCollections = [
  'User',
  'SlackWorkspace',
  'SlackInstall',
  'SlackInstallGeneration',
  'AclEntry',
  'ChannelScope',
  'ResponseScope',
] as const;
let resetPrepared: () => Promise<void>;
const prepare = () => resetPrepared();
const capture = () => snapshotCollections(mongoose, mutableCollections);

describe.each(['standalone', 'replica set'] as const)('on a %s', (topology) => {
  let stop: () => Promise<unknown>;
  beforeAll(async () => {
    const server = await topologies[topology]();
    stop = server.stop;
    await mongoose.connect(server.uri, { autoIndex: false });
    createModels(mongoose);
    createChannelScopeModel(mongoose);
    createResponseScopeModel(mongoose);
    createSlackRouteStorage(mongoose);
    runs = createChannelRunStorage(mongoose);
    store = createSlackWorkspaceStorage(mongoose);
    await Promise.all(mutableCollections.map((name) => rows(name).deleteMany({})));
    await rows('User').insertMany(
      [admin, anna, ben].map((id) => ({
        _id: new mongoose.Types.ObjectId(id),
        tenantId: 'org-a',
        email: `${id}@example.test`,
      })),
    );
    resetPrepared = await capture();
  });
  beforeEach(() => scoped(prepare));
  afterAll(async () => {
    await mongoose.disconnect();
    await stop();
  });

  it('really is the topology the suite names', async () => {
    const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
    expect(Boolean(hello.setName)).toBe(topology === 'replica set');
  });

  it('audits the installer grant before persisting a workspace', async () => {
    await scoped(async () => {
      await configure();
      await start('denied');
      const denied = await claim('denied');
      const input = {
        appId,
        teamId: 'T1',
        teamName: 'Team',
        botUserId: 'U1',
        scopes: [],
        encryptedBotToken: 'token',
      };
      await expect(
        store.completeInstall('denied', denied, input, new Date(), async () => {
          throw new Error('Audit unavailable');
        }),
      ).rejects.toThrow('Audit unavailable');
      expect(await rows('SlackWorkspace').countDocuments({})).toBe(0);
      expect(await entries()).toEqual([]);

      await start('allowed');
      const allowed = await claim('allowed');
      const audited: Array<{ resourceId: string; userId: string }> = [];
      const result = await store.completeInstall(
        'allowed',
        allowed,
        input,
        new Date(),
        async (resourceId, userId, save) => {
          audited.push({ resourceId, userId });
          expect(await rows('SlackWorkspace').countDocuments({})).toBe(0);
          return save();
        },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('Installation failed');
      const sharing = await store.botSharing(result.workspace.workspaceId);
      expect(audited).toEqual([{ resourceId: sharing!.resourceId, userId: admin }]);
      expect(await managers()).toEqual([admin]);
    });
  });

  /** Every state from which an installation can be completed. */
  const beginnings = {
    'a new workspace': async () => undefined,
    'a disconnected workspace': async () => {
      await install('earlier');
      await store.disconnect((await workspace()).workspaceId);
    },
    'a connected workspace': async () => {
      await install('earlier');
      await setManagers([anna]);
    },
  };

  describe.each(Object.keys(beginnings) as Array<keyof typeof beginnings>)(
    'when an installation completes for %s',
    (name) => {
      const captureBegin = async (withApp = false) => {
        await prepare();
        const revision = withApp ? await configure() : '';
        await beginnings[name]();
        await start('late');
        const callbackId = await claim('late');
        const current = withApp ? ((await store.app(appId))?.revision ?? revision) : '';
        return { callbackId, revision: current, reset: await capture() };
      };

      it('can be repeated after a stop behind any single write', () =>
        scoped(async () => {
          const { callbackId, reset } = await captureBegin();
          for (let last = 1, stopped = true; stopped; last++) {
            await reset();
            stopped = await stopAfter(mongoose, last, () => complete('late', callbackId));
            await expectNoStrayToken();
            await maintain();
            expect(await complete('late', callbackId)).toEqual({
              ok: false,
              code: 'invalid_install',
            });
            expect((await install('again')).ok).toBe(true);
            await expectNoStrayToken();
            expect(await workspace()).toMatchObject({
              status: 'active',
              encryptedBotToken: 'again',
            });
            /* Whoever sets a workspace up manages it; connecting it again adds nobody. */
            const kept = {
              'a new workspace': [admin],
              'a disconnected workspace': [],
              'a connected workspace': [anna],
            };
            expect(await managers()).toEqual(kept[name]);
            await maintain();
            expect(await entries()).toEqual(await managers());
            expect(await rows('SlackWorkspace').countDocuments({ unchecked: true })).toBe(0);
          }
        }));

      it('brings no credentials back while the workspace is disconnected', () =>
        scoped(async () => {
          const { callbackId, reset } = await captureBegin();
          for (let index = 1, ran = true; ran; index++) {
            await reset();
            const disconnect = async () => {
              for (const { workspaceId } of (await store.list()).workspaces)
                await store.disconnect(workspaceId);
            };
            const result = await interleave(index, disconnect, () => complete('late', callbackId));
            ran = result.ran;
            expect(result.outcome).toEqual({ result: expect.anything() });
            await expectNoStrayToken();
            if (name !== 'a new workspace' && ran) expect(await connected()).toBe(0);
          }
        }));

      it('brings no credentials back while the app is removed', () =>
        scoped(async () => {
          const { callbackId, revision, reset } = await captureBegin(true);
          for (let index = 1, ran = true; ran; index++) {
            await reset();
            let removed: string | undefined;
            const result = await interleave(
              index,
              async () => {
                const { revision: current } = (await store.app(appId)) ?? { revision };
                removed = await store.removeApp(appId, current);
              },
              () => complete('late', callbackId),
            );
            ran = result.ran;
            expect(result.outcome).toEqual({ result: expect.anything() });
            await expectNoStrayToken();
            if (!ran) continue;
            const app = await store.app(appId);
            if (removed === 'removed') {
              expect(app).toBeNull();
              expect(await connected()).toBe(0);
            } else {
              expect(removed).toBe('workspace_in_use');
              expect(app).not.toBeNull();
              expect(await connected()).toBe(1);
            }
          }
        }));

      it('is either too late for the removal of the app or keeps it', () =>
        scoped(async () => {
          const { callbackId, revision: current, reset } = await captureBegin(true);
          for (let first = 1, paused = true; paused; first++) {
            for (let second = 1, ran = true; ran; second++) {
              await reset();
              const late = await pauseAt(mongoose, first, () => complete('late', callbackId));
              paused = late.paused;
              if (!paused) break;
              const result = await interleave(second, late.resume, () =>
                store.removeApp(appId, current),
              );
              ran = result.ran;
              const installed = await late.resume();
              const removed = 'result' in result.outcome && result.outcome.result;
              await expectNoStrayToken();
              if (removed === 'removed') {
                expect(await connected()).toBe(0);
                expect(await store.app(appId)).toBeNull();
              } else {
                expect(removed).toBe('workspace_in_use');
                expect(await connected()).toBe(1);
              }
              if (name !== 'a connected workspace')
                expect(installed.ok).toBe(removed !== 'removed');
            }
          }
        }));

      it('keeps the newer of two installations', () =>
        scoped(async () => {
          const { callbackId } = await captureBegin();
          await start('newer');
          const newer = await claim('newer');
          const resetPair = await capture();
          for (let index = 1, ran = true; ran; index++) {
            await resetPair();
            const results: SlackWorkspaceInstallResult[] = [];
            const result = await interleave(
              index,
              async () => results.push(await complete('newer', newer)),
              () => complete('late', callbackId),
            );
            ran = result.ran;
            expect(result.outcome).toEqual({ result: expect.anything() });
            if (!ran) continue;
            expect(results).toEqual([expect.objectContaining({ ok: true })]);
            expect(await rows('SlackWorkspace').countDocuments({})).toBe(1);
            expect(await workspace()).toMatchObject({
              status: 'active',
              encryptedBotToken: 'newer',
            });
          }
        }));
    },
  );

  it.each(['T1', 'T2'])(
    'leaves the workspace of another organization alone that connects %s meanwhile',
    (teamId) =>
      scoped(async () => {
        await prepare();
        await start('late');
        const callbackId = await claim('late');
        const reset = await capture();
        for (let index = 1, ran = true; ran; index++) {
          await reset();
          const foreign: SlackWorkspaceInstallResult[] = [];
          const result = await interleave(
            index,
            () =>
              scoped(async () => {
                await start('foreign');
                foreign.push(await complete('foreign', await claim('foreign'), teamId));
              }, 'org-b'),
            () => complete('late', callbackId),
          );
          ran = result.ran;
          if (!ran) continue;
          const active = await rows('SlackWorkspace').find({ status: 'active' }).toArray();
          expect(active).toHaveLength(1);
          const first = foreign[0].ok;
          expect(active[0]).toMatchObject(
            first
              ? { tenantId: 'org-b', encryptedBotToken: 'foreign' }
              : { tenantId: 'org-a', encryptedBotToken: 'late' },
          );
          expect(result.outcome).toEqual({
            result: first
              ? { ok: false, code: 'workspace_in_use' }
              : expect.objectContaining({ ok: true }),
          });
          await expectNoStrayToken();
          expect(await rows('SlackWorkspace').countDocuments({ tenantId: 'org-a' })).toBe(
            first ? 0 : 1,
          );
        }
      }),
  );

  it('gives a disconnected workspace back when the app turns out to be taken', () =>
    scoped(async () => {
      await beginnings['a disconnected workspace']();
      const before = await workspace();
      await start('late');
      const callbackId = await claim('late');
      const restore = interceptWrites(mongoose, {
        before: async ({ name, args }) => {
          if (name !== 'findOneAndUpdate' || !JSON.stringify(args).includes('"active"')) return;
          restore();
          await rows('SlackWorkspace').insertOne({
            appId,
            teamId: 'T2',
            tenantId: 'org-b',
            workspaceId: 'foreign',
            revision: 'foreign',
            status: 'active',
          });
        },
      });
      expect(await complete('late', callbackId)).toEqual({ ok: false, code: 'workspace_in_use' });
      expect(await workspace({ teamId: 'T1' })).toEqual(before);
    }));

  it('starts no installation for a deleted account', () =>
    scoped(async () => {
      for (let index = 1, ran = true; ran; index++) {
        await prepare();
        const result = await interleave(
          index,
          () => eraseAccount(admin),
          () => start('late'),
        );
        ran = result.ran;
        if (!ran) continue;
        expect(result.outcome).toEqual({ error: 'Slack installer is no longer active' });
        expect(await rows('SlackInstall').countDocuments({})).toBe(0);
      }
    }));

  it('finishes a disconnect after a stop behind any single write', () =>
    scoped(async () => {
      await prepare();
      await beginnings['a connected workspace']();
      await start('late');
      const { workspaceId } = await workspace();
      const reset = await capture();
      for (let last = 1, stopped = true; stopped; last++) {
        await reset();
        stopped = await stopAfter(mongoose, last, () => store.disconnect(workspaceId));
        await expectNoStrayToken();
        expect(await complete('late', await claim('late'))).toEqual({
          ok: false,
          code: 'stale_install',
        });
        if (await connected()) expect(await store.disconnect(workspaceId)).toBe(true);
        expect(await connected()).toBe(0);
        expect(await managers()).toEqual([]);
        await maintain();
        expect(await entries()).toEqual([]);
        await expectNoStrayToken();
      }
    }));

  it('disconnects although the credentials are renewed meanwhile', () =>
    scoped(async () => {
      await prepare();
      await beginnings['a connected workspace']();
      await start('late');
      const callbackId = await claim('late');
      const { workspaceId } = await workspace();
      const reset = await capture();
      for (let index = 1, ran = true; ran; index++) {
        await reset();
        const result = await interleave(
          index,
          () => complete('late', callbackId),
          () => store.disconnect(workspaceId),
        );
        ran = result.ran;
        expect(result.outcome).toEqual({ result: true });
        expect(await connected()).toBe(0);
        await expectNoStrayToken();
      }
    }));

  it('finishes the removal of an app after a stop behind any single write', () =>
    scoped(async () => {
      await prepare();
      await configure();
      await beginnings['a disconnected workspace']();
      await start('late');
      const callbackId = await claim('late');
      const { revision } = (await store.app(appId))!;
      const reset = await capture();
      for (let last = 1, stopped = true; stopped; last++) {
        await reset();
        stopped = await stopAfter(mongoose, last, () => store.removeApp(appId, revision));
        expect((await complete('late', callbackId)).ok).toBe(false);
        const left = await store.app(appId);
        if (left) expect(await store.removeApp(appId, left.revision)).toBe('removed');
        expect(await store.app(appId)).toBeNull();
        expect(await connected()).toBe(0);
        const [generation] = await rows('SlackInstallGeneration').find({}).toArray();
        expect(generation).not.toHaveProperty('encryptedClientSecret');
        expect(generation).not.toHaveProperty('encryptedSigningSecret');
      }
    }));

  it('removes no app for which an installation starts meanwhile', () =>
    scoped(async () => {
      await prepare();
      const revision = await configure();
      const reset = await capture();
      const results: unknown[] = [];
      for (let index = 1, ran = true; ran; index++) {
        await reset();
        const result = await interleave(
          index,
          async () => {
            if (await store.app(appId)) await install('new');
          },
          () => store.removeApp(appId, revision),
        );
        ran = result.ran;
        const removed = 'result' in result.outcome && result.outcome.result;
        results.push(removed);
        expect(await connected()).toBe(removed === 'removed' ? 0 : 1);
        expect((await store.app(appId)) === null).toBe(removed === 'removed');
      }
      expect(new Set(results)).toEqual(new Set(['workspace_in_use', 'conflict', 'removed']));
    }));

  describe('when the bot managers change', () => {
    let resetSeed: () => Promise<void>;
    beforeAll(() =>
      scoped(async () => {
        await prepare();
        await install('earlier');
        await setManagers([anna]);
        resetSeed = await capture();
      }),
    );
    const seed = () => resetSeed();

    it('ends and grants access with the first write, also when the server stops there', () =>
      scoped(async () => {
        for (let last = 1, stopped = true; stopped; last++) {
          await seed();
          stopped = await stopAfter(mongoose, last, async () => {
            expect(await setManagers([ben])).toMatchObject({ ok: true });
          });
          // The first write only makes sure that the administrator's account is open.
          const [decided] = [(await workspace()).managers?.userIds];
          expect(await managers()).toEqual(decided);
          if (last > 3) expect(decided).toEqual([ben]);
          await maintain();
          expect(await entries()).toEqual(decided);
          expect(await managers()).toEqual(decided);
          expect(await rows('SlackWorkspace').countDocuments({ unchecked: true })).toBe(0);
        }
      }));

    it('changes the workspace before it confirms a new entry', () =>
      scoped(async () => {
        await seed();
        const before = (await workspace()).authorityWrites;
        const order: string[] = [];
        const restore = interceptWrites(mongoose, {
          after: ({ name, collection, args }) => {
            const update = JSON.stringify(args[1]);
            if (collection === rows('SlackWorkspace').collectionName && update.includes('$inc'))
              order.push('workspace');
            else if (collection === rows('AclEntry').collectionName && name === 'updateMany')
              order.push('entries');
          },
        });
        try {
          expect(await setManagers([anna, ben])).toMatchObject({ ok: true });
        } finally {
          restore();
        }
        // An older server's transaction that writes the workspace meanwhile fails on this write.
        expect(order).toEqual(['workspace', 'entries']);
        expect((await workspace()).authorityWrites).toBe((before ?? 0) + 1);
      }));

    it('lets the last of two changes decide, also for the permission entries', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await seed();
          const { revision } = await workspace();
          const result = await interleave(
            index,
            async () => expect(await setManagers([anna, ben])).toMatchObject({ ok: true }),
            () => setManagers([ben], revision),
          );
          ran = result.ran;
          if (!ran) continue;
          const { managers: list } = await workspace();
          expect(await managers()).toEqual([anna, ben]);
          expect(list?.userIds).toEqual([anna, ben]);
          expect(await entries()).toEqual([anna, ben]);
        }
      }));

    it('leaves no trace of an account that is deleted meanwhile', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          for (let last = 1, stopped = true; stopped; last++) {
            await seed();
            const result = await interleave(
              index,
              () => eraseAccount(ben),
              () => setManagers([anna, ben]),
              last,
            );
            ran = result.ran;
            stopped = result.stopped;
            if (!ran) break;
            if (stopped) await maintain();
            expect(await entries()).not.toContain(ben);
            expect((await workspace()).managers?.userIds).not.toContain(ben);
          }
        }
      }));

    it('brings no deleted account back when the credentials are renewed', () =>
      scoped(async () => {
        await seed();
        await setManagers([anna, ben]);
        await start('renewed');
        const callbackId = await claim('renewed');
        const reset = await capture();
        for (let index = 1, ran = true; ran; index++) {
          await reset();
          const result = await interleave(
            index,
            () => eraseAccount(ben),
            () => complete('renewed', callbackId),
          );
          ran = result.ran;
          expect(result.outcome).toMatchObject({ result: { ok: true } });
          if (ran) expect((await workspace()).managers?.userIds).toEqual([anna]);
        }
      }));

    it('does not report a change as done that an older server has dropped', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await seed();
          const { revision } = await workspace();
          const result = await interleave(
            index,
            // An older server renews the credentials and knows neither the list nor the mark.
            () =>
              rows('SlackWorkspace').updateOne(
                {},
                { $set: { revision: 'renewed' }, $unset: { managers: 1, unchecked: 1 } },
              ),
            () => setManagers([ben], revision),
          );
          ran = result.ran;
          expect(result.outcome).toEqual({
            result: ran ? { ok: false, code: 'workspace_changed' } : expect.anything(),
          });
        }
        expect(await managers()).toEqual([ben]);
      }));

    it('leaves the entries alone that an older server has written meanwhile', () =>
      scoped(async () => {
        for (let index = 1, count = index; index <= count; index++) {
          await seed();
          const { revision } = await workspace();
          let older = false;
          const change = async () => {
            older = (await workspace()).revision !== revision;
            if (older) await olderChange(ben);
          };
          count = await behind(new Map([[index, change]]), () => setManagers([admin], revision));
          if (!older) continue;
          expect(await entries()).toEqual([ben]);
          expect(await rows('AclEntry').countDocuments({ expiredAt: { $exists: true } })).toBe(0);
          expect(await managers()).toEqual([ben]);
        }
      }));

    if (topology === 'replica set')
      it.each(['goes on', 'stops'] as const)(
        'leaves no entry beside those of an older server whose transaction was open, and %s',
        (ending) =>
          scoped(async () => {
            let committed = 0;
            let count = 2;
            for (let first = 1; first < count; first++) {
              for (let second = first + 1; second <= count; second++) {
                await seed();
                const { revision } = await workspace();
                const session = await mongoose.startSession();
                session.startTransaction({ readConcern: { level: 'snapshot' } });
                let open = false;
                const begin = async () => {
                  open = (await workspace()).revision !== revision;
                  if (open) await rows('SlackWorkspace').findOne({}, { session });
                };
                const commit = async () => {
                  if (!open) return;
                  try {
                    await olderChange(ben, session);
                    await session.commitTransaction();
                    committed++;
                  } catch (error) {
                    // It would start over, and then finds everything this change has written.
                    if (!(error instanceof mongoose.mongo.MongoServerError)) throw error;
                    await session.abortTransaction();
                    await olderChange(ben);
                  }
                };
                const stop = async () => {
                  if (ending === 'stops') throw new Error('Server stopped');
                };
                const done = await behind(
                  new Map([
                    [first, begin],
                    [second, commit],
                    [second + 1, stop],
                  ]),
                  () => setManagers([admin], revision),
                );
                count = Math.max(count, done);
                await session.endSession();
                // The change may have ended before the older server came to commit.
                if ((await workspace()).revision !== `older-${ben}`) continue;
                await maintain();
                const lasting = await rows('AclEntry')
                  .find({ expiredAt: { $exists: false } })
                  .toArray();
                expect(lasting.map(({ principalId }) => String(principalId))).toEqual([ben]);
                if (ending === 'goes on') expect(await entries()).toEqual([ben]);
              }
            }
            expect(committed).toBeGreaterThan(0);
          }),
      );

    it('leaves no lasting entry of a change that another one overtook', () =>
      scoped(async () => {
        let unconfirmed = 0;
        for (let index = 1, ran = true; ran; index++) {
          for (let last = 1, stopped = true; stopped; last++) {
            await seed();
            const result = await interleave(
              index,
              async () => setManagers([anna], (await workspace()).revision),
              () => setManagers([anna, ben]),
              last,
            );
            ran = result.ran;
            stopped = result.stopped;
            if (!ran) break;
            const { managers: list, unchecked } = await workspace();
            const named = list?.userIds ?? [];
            if (!unchecked) {
              const extra = await rows('AclEntry')
                .find({ principalId: { $nin: named.map((id) => new mongoose.Types.ObjectId(id)) } })
                .toArray();
              for (const { expiredAt } of extra) expect(expiredAt).toBeInstanceOf(Date);
              unconfirmed += extra.length;
            }
            await maintain();
            const lasting = await rows('AclEntry')
              .find({ expiredAt: { $exists: false } })
              .toArray();
            expect(lasting.map(({ principalId }) => String(principalId)).sort()).toEqual(named);
          }
        }
        expect(unconfirmed).toBeGreaterThan(0);
      }));

    it('leaves nobody in charge of a workspace that is disconnected meanwhile', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await seed();
          const { workspaceId } = await workspace();
          const result = await interleave(
            index,
            () => store.disconnect(workspaceId),
            () => setManagers([ben]),
          );
          ran = result.ran;
          if (!ran) continue;
          expect(await managers()).toEqual([]);
          expect(await entries()).toEqual([]);
        }
      }));

    it('keeps a change whose server stopped when the credentials are renewed', () =>
      scoped(async () => {
        for (let last = 1, changed = false; !changed; last++) {
          await seed();
          const { revision } = await workspace();
          await stopAfter(mongoose, last, () => setManagers([ben]));
          changed = (await workspace()).revision !== revision;
        }
        expect(await entries()).toEqual([anna]);
        expect((await install('renewed')).ok).toBe(true);
        expect(await managers()).toEqual([ben]);
        await maintain();
        expect(await managers()).toEqual([ben]);
        expect(await entries()).toEqual([ben]);
      }));

    it('follows the permission entries after a change by an older server', () =>
      scoped(async () => {
        await seed();
        // An older server renews the revision and writes the entries only.
        await rows('SlackWorkspace').updateOne({}, { $set: { revision: 'older' } });
        await rows('AclEntry').deleteMany({});
        await grant(ben);
        expect(await managers()).toEqual([ben]);
        await start('refresh');
        expect((await complete('refresh', await claim('refresh'))).ok).toBe(true);
        expect(await managers()).toEqual([ben]);
        expect(await setManagers([anna])).toMatchObject({ ok: true });
        expect(await managers()).toEqual([anna]);
        expect(await entries()).toEqual([anna]);
      }));
  });
});
