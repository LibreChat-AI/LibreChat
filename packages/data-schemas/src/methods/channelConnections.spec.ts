import mongoose from 'mongoose';
import { ResourceType, PermissionBits, PrincipalType } from 'librechat-data-provider';
import type { ChannelIdentityRecord } from './channelIdentity';
import type { AgentChannelRecord } from './channel';
import {
  interceptWrites,
  overtaken,
  snapshotCollections,
  stopAfter,
  topologies,
} from './test-helpers';
import { closeChannelScope, hasChannelAuthority } from './channelScope';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { eraseChannelPersistenceForUser } from './channelErasure';
import { createResponseScopeModel } from '~/models/responseScope';
import { createChannelIdentityStorage } from './channelIdentity';
import { createChannelScopeModel } from '~/models/channelScope';
import { createAgentApiKeyMethods } from './agentApiKey';
import { createSlackRouteStorage } from './slackRoute';
import { createChannelRunStorage } from './channelRun';
import { createAgentChannelMethods } from './channel';
import { closeResponseScopes } from './responseScope';
import { settleRoute } from './channelLate';
import { createModels } from '~/models';

jest.setTimeout(120_000);

const tenantId = 'connection-tenant';
const workspaceId = 'workspace';
const users = { creator: 'c'.repeat(24), member: 'a'.repeat(24), manager: 'b'.repeat(24) };
const bot = { teamId: 'T1', appId: 'A1', botUserId: 'U1' };
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
const rows = (name: string) => mongoose.models[name].collection;
let channels: ReturnType<typeof createAgentChannelMethods>;
let identities: ReturnType<typeof createChannelIdentityStorage>;
let keys: ReturnType<typeof createAgentApiKeyMethods>;
let routes: ReturnType<typeof createSlackRouteStorage>;
let runs: ReturnType<typeof createChannelRunStorage>;

const own = (): AgentChannelRecord => ({
  channelId: 'own',
  tenantId,
  agentId: 'agent',
  createdBy: users.creator,
  type: 'slack',
  status: 'active',
  credentialMode: 'per_user',
  revision: 'v1',
  slack: bot,
  encryptedBotToken: 'ciphertext',
  encryptedSigningSecret: 'ciphertext',
});
const hosted = (channelId: string, status: AgentChannelRecord['status'] = 'active') => ({
  channelId,
  tenantId,
  workspaceId,
  agentId: 'agent',
  createdBy: users.creator,
  type: 'slack' as const,
  status,
  credentialMode: 'per_user' as const,
  revision: 'v1',
});
const link = (overrides: Partial<ChannelIdentityRecord> = {}): ChannelIdentityRecord => ({
  tenantId,
  linkId: 'link',
  revision: 'pending',
  state: 'pending',
  ticketHash: 'ticket',
  ticketExpiresAtMs: Date.now() + 60_000,
  expiresAtMs: Date.now() + 60_000,
  identity: {
    tenantId,
    channelId: 'own',
    channelRevision: 'v1',
    teamId: 'T1',
    externalUserId: 'actor',
    agentId: 'agent',
  },
  ...overrides,
});
const accepted = () =>
  link({ state: 'accepted', revision: 'accepted', userId: users.member, accountLabel: 'Member' });

const seedWorkspace = () =>
  rows('SlackWorkspace').insertOne({
    workspaceId,
    tenantId,
    ...bot,
    teamName: 'Team',
    status: 'active',
    revision: 'v1',
    scopes: [],
    encryptedBotToken: 'ciphertext',
  });
const allowManager = async () => {
  const workspace = await rows('SlackWorkspace').findOne({ workspaceId });
  const manager = new mongoose.Types.ObjectId(users.manager);
  await rows('User').updateOne(
    { _id: manager },
    { $set: { tenantId, email: 'manager@example.test' } },
    { upsert: true },
  );
  await rows('AclEntry').insertOne({
    tenantId,
    resourceType: ResourceType.SLACK_BOT,
    resourceId: workspace?._id,
    principalType: PrincipalType.USER,
    principalId: new mongoose.Types.ObjectId(users.manager),
    permBits: PermissionBits.EDIT,
  });
};

interface Writer {
  before: () => Promise<unknown>;
  write: () => Promise<unknown>;
  refused: object;
  stored: () => Promise<number>;
}
type Assignment = Parameters<ReturnType<typeof createSlackRouteStorage>['assign']>[0];
const assign = (channelId: string, overrides: Partial<Assignment> = {}) =>
  routes.assign({
    userId: users.manager,
    workspaceId,
    channelId,
    channelRevision: 'v1',
    ...overrides,
  });

/** The account deletion as it runs in production: closed first, then swept. */
const eraseAccount = async (userId: string) => {
  const owner = { userId, tenantId };
  await closeResponseScopes(mongoose, owner);
  await eraseChannelPersistenceForUser(mongoose, owner);
};
const eraseChannel = (channelId: string) => channels.deleteAgentChannel(channelId, users.creator);

/** What the maintenance job does about connections. */
async function maintain(): Promise<void> {
  await runAsSystem(async () => {
    while (await runs.eraseLateRows(1));
    await runs.eraseLateRows(1);
  });
  const { channels: deleting } = await runAsSystem(() =>
    channels.listDeletingAgentChannels(undefined, 100),
  );
  for (const { channelId } of deleting) await eraseChannel(channelId);
}

const mutableCollections = [
  'AgentChannel',
  'ChannelIdentity',
  'AgentApiKey',
  'SlackRoute',
  'SlackWorkspace',
  'AclEntry',
  'ChannelScope',
  'ResponseScope',
  'ChannelRun',
  'User',
] as const;
const capture = () => snapshotCollections(mongoose, mutableCollections);
const reset = async () => {
  await Promise.all(mutableCollections.map((name) => rows(name).deleteMany({})));
};

describe.each(['standalone', 'replica set'] as const)('on a %s', (topology) => {
  let stop: () => Promise<unknown>;
  beforeAll(async () => {
    const server = await topologies[topology]();
    stop = server.stop;
    await mongoose.connect(server.uri, { autoIndex: false });
    createModels(mongoose);
    createChannelScopeModel(mongoose);
    createResponseScopeModel(mongoose);
    runs = createChannelRunStorage(mongoose);
    channels = createAgentChannelMethods(mongoose);
    identities = createChannelIdentityStorage(mongoose);
    keys = createAgentApiKeyMethods(mongoose);
    routes = createSlackRouteStorage(mongoose);
  });
  beforeEach(() => scoped(reset));
  afterAll(async () => {
    await mongoose.disconnect();
    await stop();
  });

  it('builds the indexes of the marked rows before the cleanup looks for them', async () => {
    const names = [
      'AgentChannel',
      'ChannelIdentity',
      'SlackRoute',
      'AgentApiKey',
      'SlackWorkspace',
      'ChannelReply',
      'ChannelFeedbackEvent',
      'ChannelFeedback',
    ];
    for (const name of names)
      await rows(name)
        .dropIndex('unchecked_1')
        .catch(() => undefined);
    await runAsSystem(() => createChannelRunStorage(mongoose).eraseLateRows(1));
    for (const name of names) expect(await rows(name).indexExists('unchecked_1')).toBe(true);
  });

  it('really is the topology the suite names', async () => {
    const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
    expect(Boolean(hello.setName)).toBe(topology === 'replica set');
  });

  const writers = {
    'a channel is created': {
      before: async () => undefined,
      write: () => channels.createAgentChannel(own()),
      refused: { error: expect.stringMatching(/Channel (owner unavailable|admission closed)/) },
      stored: () => rows('AgentChannel').countDocuments({}),
    },
    'an account is linked': {
      before: async () => {
        await channels.createAgentChannel(own());
        await identities.saveChannelIdentity(link(), null);
      },
      write: () => identities.saveChannelIdentity(accepted(), 'pending'),
      refused: { result: false },
      stored: () => rows('ChannelIdentity').countDocuments({ userId: users.member }),
    },
    'a link is created': {
      before: () => channels.createAgentChannel(own()),
      write: () => identities.saveChannelIdentity(accepted(), null),
      refused: { result: false },
      stored: () => rows('ChannelIdentity').countDocuments({}),
    },
    'a bound key is issued': {
      before: async () => undefined,
      write: () =>
        keys.createAgentApiKey({
          userId: new mongoose.Types.ObjectId(users.member),
          name: 'Bound key',
          binding: { kind: 'channel', id: 'own' },
        }),
      refused: { error: 'Bound-key owner unavailable' },
      stored: () => rows('AgentApiKey').countDocuments({}),
    },
    'a route is assigned': {
      before: async () => {
        await seedWorkspace();
        await allowManager();
        await channels.createAgentChannel(hosted('first'));
      },
      write: () => assign('first'),
      refused: { result: { ok: false, code: 'channel_unavailable' } },
      stored: () => rows('SlackRoute').countDocuments({}),
    },
  };
  const deletions = {
    'the channel': () => Promise.all([eraseChannel('own'), eraseChannel('first')]),
    'its creator': () => eraseAccount(users.creator),
    'the linked account': () => eraseAccount(users.member),
  };

  it.each([
    ['a channel is created', 'its creator'],
    ['an account is linked', 'the channel'],
    ['an account is linked', 'its creator'],
    ['an account is linked', 'the linked account'],
    ['a link is created', 'the channel'],
    ['a link is created', 'its creator'],
    ['a link is created', 'the linked account'],
    ['a bound key is issued', 'the linked account'],
    ['a route is assigned', 'the channel'],
    ['a route is assigned', 'its creator'],
  ] as const)('keeps nothing when %s while %s is deleted', (name, deleted) =>
    scoped(async () => {
      const { before, write, refused, stored }: Writer = writers[name];
      await before();
      const restore = await capture();
      for (let index = 1, ran = true; ran; index++) {
        for (let last = 1, stopped = true; stopped; last++) {
          await restore();
          const result = await overtaken(mongoose, index, last, deletions[deleted], write);
          ran = result.ran;
          stopped = result.stopped;
          if (ran && !stopped && (await stored())) throw new Error(`Row left at write ${index}`);
          if (!ran) break;
          await maintain();
          expect(await stored()).toBe(0);
          expect(await rows('AgentChannel').countDocuments({ status: { $ne: 'deleting' } })).toBe(
            name === 'a bound key is issued' || deleted !== 'the linked account' ? 0 : 1,
          );
        }
      }
      await restore();
      await deletions[deleted]();
      expect(
        await write().then(
          (result) => ({ result }),
          (error: Error) => ({ error: error.message }),
        ),
      ).toEqual(refused);
      expect(await stored()).toBe(0);
    }),
  );

  it.each(Object.keys(writers) as Array<keyof typeof writers>)(
    'finishes what a stopped server left when %s',
    (name) =>
      scoped(async () => {
        const { before, write, stored }: Writer = writers[name];
        await before();
        const restore = await capture();
        for (let last = 1, stopped = true; stopped; last++) {
          await restore();
          stopped = await stopAfter(mongoose, last, write);
          const left = await stored();
          // Nothing else knows whether the manager and the workspace were checked for a route.
          const abandoned = await rows('SlackRoute').countDocuments({ unchecked: true });
          await maintain();
          expect(await stored()).toBe(left - abandoned);
          for (const row of ['AgentChannel', 'ChannelIdentity', 'SlackRoute', 'AgentApiKey'])
            expect(await rows(row).countDocuments({ unchecked: { $exists: true } })).toBe(0);
          if (!stopped) expect(left).toBe(1);
        }
      }),
  );

  describe('when a channel is deleted', () => {
    const authority = { tenantId, channelId: 'own', agentId: 'agent', channelRevision: 'v1' };

    it('has no authority after the first write and is gone after the cleanup', () =>
      scoped(async () => {
        await channels.createAgentChannel(own());
        await identities.saveChannelIdentity(accepted(), null);
        const restore = await capture();
        for (let last = 1, stopped = true; stopped; last++) {
          if (last > 1) await restore();
          expect(await hasChannelAuthority(mongoose, authority)).toBe(true);
          stopped = await stopAfter(mongoose, last, () => eraseChannel('own'));
          expect(await hasChannelAuthority(mongoose, authority)).toBe(false);
          expect(
            await channels.updateAgentChannel('own', users.creator, { status: 'active' }),
          ).toBeNull();
          await maintain();
          expect(await rows('AgentChannel').countDocuments({})).toBe(0);
          expect(await rows('ChannelIdentity').countDocuments({})).toBe(0);
        }
      }));

    it('never gets credentials back from an activation', () =>
      scoped(async () => {
        const activate = () =>
          channels.updateAgentChannel('own', users.creator, {
            status: 'active',
            revision: 'v2',
            encryptedBotToken: 'late ciphertext',
            encryptedSigningSecret: 'late ciphertext',
          });
        const { encryptedBotToken: _token, encryptedSigningSecret: _secret, ...bare } = own();
        const inactive = [
          { ...own(), status: 'disabled' as const },
          { ...bare, status: 'pending_install' as const },
        ];
        const snapshots = [];
        for (const channel of inactive) {
          await reset();
          await channels.createAgentChannel(channel);
          // Runs of other people keep the deleted channel until they are over.
          await rows('ChannelRun').insertOne({ tenantId, channelId: 'own', state: 'executing' });
          snapshots.push(await capture());
        }
        for (let index = 1, ran = true; ran; index++)
          for (const restore of snapshots) {
            await restore();
            const result = await overtaken(
              mongoose,
              index,
              Infinity,
              () => eraseAccount(users.creator),
              activate,
            );
            ran = result.ran;
            if (!ran) await eraseAccount(users.creator);
            const deleted = await rows('AgentChannel').findOne({});
            expect(deleted).toMatchObject({ status: 'deleting' });
            expect(deleted).not.toHaveProperty('encryptedBotToken');
            expect(deleted).not.toHaveProperty('encryptedSigningSecret');
          }
      }));
  });

  it('lets one of several parallel changes of a channel win', () =>
    scoped(async () => {
      await channels.createAgentChannel(own());
      const changes = await Promise.all(
        ['a', 'b', 'c', 'd'].map((revision) =>
          channels.updateAgentChannel('own', users.creator, { revision }, 'active', 'v1'),
        ),
      );
      const winners = changes.filter((change) => change != null);
      expect(winners).toHaveLength(1);
      expect((await channels.getAgentChannel('own'))?.revision).toBe(winners[0].revision);
      const unconditional = await Promise.all(
        ['e', 'f', 'g'].map((revision) =>
          channels.updateAgentChannel('own', users.creator, { revision }),
        ),
      );
      expect(unconditional.every(Boolean)).toBe(true);
    }));

  it('checks a change against the channel it is applied to', () =>
    scoped(async () => {
      await seedWorkspace();
      await channels.createAgentChannel({ ...own(), status: 'disabled' });
      const { encryptedBotToken: _token, encryptedSigningSecret: _secret, ...bare } = own();
      await rows('AgentChannel').replaceOne({ channelId: 'own' }, { ...bare, status: 'disabled' });
      const { outcome } = await overtaken(
        mongoose,
        1,
        Infinity,
        () => rows('AgentChannel').updateOne({}, { $set: { encryptedBotToken: 'ciphertext' } }),
        () => channels.updateAgentChannel('own', users.creator, { workspaceId }),
      );
      expect(outcome).toEqual({ error: expect.stringContaining('installation-owned credentials') });
      expect(await rows('AgentChannel').findOne({})).not.toHaveProperty('workspaceId');
    }));

  describe('when a route is assigned', () => {
    const snapshot = async () => ({
      routes: await rows('SlackRoute')
        .find({}, { projection: { _id: 0, channelId: 1, revision: 1, externalChannelId: 1 } })
        .toArray(),
      channels: await rows('AgentChannel')
        .find({}, { projection: { _id: 0, channelId: 1, status: 1, revision: 1, slack: 1 } })
        .sort({ channelId: 1 })
        .toArray(),
    });
    let resetPrepared: () => Promise<void>;
    let resetOccupied: () => Promise<void>;
    let occupiedRevision: string | undefined;
    beforeAll(() =>
      scoped(async () => {
        await reset();
        await seedWorkspace();
        await allowManager();
        await channels.createAgentChannel(hosted('first'));
        await channels.createAgentChannel({
          ...hosted('second', 'pending_install'),
          createdBy: users.manager,
        });
        resetPrepared = await capture();
        const result = await assign('first');
        if (!result.ok) throw new Error(result.code);
        occupiedRevision = result.route?.revision;
        resetOccupied = await capture();
      }),
    );
    const prepare = () => resetPrepared();
    const prepareOccupied = async () => {
      await resetOccupied();
      return occupiedRevision;
    };
    const endings = {
      bot_access_required: () => rows('AclEntry').deleteMany({}),
      workspace_unavailable: () =>
        rows('SlackWorkspace').updateOne({}, { $set: { status: 'disconnected' } }),
      principal_unavailable: () =>
        closeResponseScopes(mongoose, { userId: users.manager, tenantId }),
    };

    it.each(['free', 'occupied'] as const)(
      'lets one of several parallel assignments of a %s target win',
      (target) =>
        scoped(async () => {
          const expectedRevision =
            target === 'occupied' ? await prepareOccupied() : (await prepare(), undefined);
          await channels.createAgentChannel(hosted('third'));
          const results = await Promise.all([
            assign('second', { expectedRevision, activate: true }),
            assign('third', { expectedRevision }),
            assign('third', { expectedRevision }),
          ]);
          const winners = results.filter((result) => result.ok);
          expect(winners).toHaveLength(1);
          const { routes: stored, channels: savedChannels } = await snapshot();
          expect(stored).toHaveLength(1);
          expect(stored[0]).toMatchObject(
            winners[0].ok && winners[0].route
              ? { channelId: winners[0].route.channelId, revision: winners[0].route.revision }
              : {},
          );
          expect(savedChannels.find(({ channelId }) => channelId === 'second')).toMatchObject(
            results[0].ok ? { status: 'active' } : { status: 'pending_install', revision: 'v1' },
          );
        }),
    );

    it.each(Object.keys(endings) as Array<keyof typeof endings>)(
      'takes the assignment back with %s, whichever write that comes before',
      (code) =>
        scoped(async () => {
          for (const target of ['free', 'occupied']) {
            const assigned: boolean[] = [];
            for (let index = 1, ran = true; ran; index++) {
              const expectedRevision =
                target === 'occupied' ? await prepareOccupied() : (await prepare(), undefined);
              const earlier = await snapshot();
              const result = await overtaken(mongoose, index, Infinity, endings[code], () =>
                assign('second', { expectedRevision, activate: true }),
              );
              ran = result.ran;
              const settled = await snapshot();
              const { outcome } = result;
              const ok = 'result' in outcome && outcome.result.ok;
              assigned.push(ok);
              if (ok) {
                expect(settled.routes).toMatchObject([{ channelId: 'second' }]);
                continue;
              }
              expect(outcome).toEqual({ result: { ok: false, code } });
              expect(settled).toEqual(earlier);
            }
            // Activation and route. Everything is checked before the marks of both are removed.
            expect(assigned).toEqual([false, false, true, true, true]);
          }
        }),
    );

    it('does not bring back the route of a channel that was deleted meanwhile', () =>
      scoped(async () => {
        for (let last = 0, stopped = true; stopped; last++) {
          const expectedRevision = await prepareOccupied();
          let writes = -1;
          const halt = () => {
            if (writes >= last) throw new Error('Server stopped');
          };
          const restore = interceptWrites(mongoose, {
            before: halt,
            after: async ({ name, collection }) => {
              if (writes >= 0) writes++;
              else if (name === 'replaceOne' && collection === 'slackroutes') {
                // Right behind the new route, and before it is checked.
                await endings.bot_access_required();
                await eraseChannel('first');
                writes = 0;
              }
              halt();
            },
          });
          const result = await assign('second', { expectedRevision, activate: true }).catch(
            () => undefined,
          );
          restore();
          stopped = writes >= last;
          const returned = () => rows('SlackRoute').countDocuments({ channelId: 'first' });
          if (!stopped) {
            expect(result).toEqual({ ok: false, code: 'bot_access_required' });
            expect(await returned()).toBe(0);
          }
          await maintain();
          expect(await returned()).toBe(0);
        }
      }));

    const followed = async () => (await routes.resolve(workspaceId, 'C1'))?.channelId;

    it.each(['free', 'occupied'] as const)(
      'never sends messages to a refused assignment of a %s target',
      (target) =>
        scoped(async () => {
          const expectedRevision =
            target === 'occupied' ? await prepareOccupied() : (await prepare(), undefined);
          const before = target === 'occupied' ? 'first' : undefined;
          const seen: Array<string | undefined> = [];
          let ended = false;
          const restore = interceptWrites(mongoose, {
            after: async ({ collection }) => {
              if (collection !== 'slackroutes') return;
              if (!ended) await endings.bot_access_required();
              ended = true;
              seen.push(await followed());
            },
          });
          const result = await assign('second', { expectedRevision, activate: true });
          restore();
          expect(result).toEqual({ ok: false, code: 'bot_access_required' });
          expect(seen.length).toBeGreaterThan(1);
          expect(new Set([...seen, await followed()])).toEqual(new Set([before]));
        }),
    );

    it('gives the target back when the new channel is deleted before the route is checked', () =>
      scoped(async () => {
        for (let last = 1, stopped = true; stopped; last++) {
          const expectedRevision = await prepareOccupied();
          let writes = -1;
          const restore = interceptWrites(mongoose, {
            before: () => {
              if (writes >= last) throw new Error('Server stopped');
            },
            after: async ({ name, collection }) => {
              if (writes >= 0) writes++;
              else if (name === 'replaceOne' && collection === 'slackroutes') {
                await channels.deleteAgentChannel('second', users.manager);
                writes = 0;
              }
            },
          });
          const result = await assign('second', { expectedRevision, activate: true }).catch(
            () => undefined,
          );
          restore();
          stopped = writes >= last;
          if (!stopped) expect(result).toEqual({ ok: false, code: 'channel_unavailable' });
          expect(await followed()).toBe('first');
          await maintain();
          expect(await followed()).toBe('first');
        }
      }));

    it('gives the target back when the new channel is deleted before the route is stored', () =>
      scoped(async () => {
        for (let last = 1, stopped = true; stopped; last++) {
          const expectedRevision = await prepareOccupied();
          const erase = () => channels.deleteAgentChannel('second', users.manager);
          const work = () => assign('second', { expectedRevision, activate: true });
          const result = await overtaken(mongoose, 2, last, erase, work);
          stopped = result.stopped;
          await maintain();
          expect(await followed()).toBe('first');
          expect(await rows('SlackRoute').countDocuments({})).toBe(1);
        }
      }));

    it.each([
      ['another channel', 'second', 'first'],
      ['the deleted channel itself', 'first', undefined],
    ] as const)(
      'takes a route back that is stored in the middle of a deletion and replaces one of %s',
      (_name, deleted, left) =>
        scoped(async () => {
          for (let last = 0, stopped = true; stopped; last++) {
            const expectedRevision = await prepareOccupied();
            const owner = deleted === 'second' ? users.manager : users.creator;
            let erased: Promise<unknown> | undefined;
            let release = () => {};
            let store = () => {};
            const swept = new Promise<void>((resolve) => (release = resolve));
            const stored = new Promise<void>((resolve) => (store = resolve));
            let writes = -1;
            const halt = () => {
              if (writes >= last) throw new Error('Server stopped');
            };
            const restore = interceptWrites(mongoose, {
              before: async ({ name, collection }) => {
                halt();
                if (collection !== 'slackroutes' || writes >= 0) return;
                if (name === 'replaceOne') {
                  erased = channels.deleteAgentChannel(deleted, owner);
                  await swept;
                } else if (name === 'deleteMany') {
                  // The deletion has read the unchecked routes. The new one is stored only now.
                  release();
                  await stored;
                }
              },
              after: async ({ name, collection }) => {
                if (writes >= 0) writes++;
                else if (name === 'replaceOne' && collection === 'slackroutes') {
                  store();
                  await erased;
                  writes = 0;
                }
                halt();
              },
            });
            const activate = deleted === 'second';
            const result = await assign(deleted, { expectedRevision, activate }).catch(
              () => undefined,
            );
            restore();
            expect(writes).toBeGreaterThanOrEqual(0);
            stopped = writes >= last;
            if (!stopped) expect(result).toEqual({ ok: false, code: 'channel_unavailable' });
            expect(await followed()).toBe(left);
            await maintain();
            expect(await followed()).toBe(left);
            expect(await rows('SlackRoute').countDocuments({})).toBe(left ? 1 : 0);
          }
        }),
    );

    it('gives the target back when the server stops and the new channel is then deleted', () =>
      scoped(async () => {
        const expectedRevision = await prepareOccupied();
        await stopAfter(mongoose, 2, () => assign('second', { expectedRevision, activate: true }));
        expect(await followed()).toBe('first');
        await closeChannelScope(mongoose, tenantId, 'second');
        await maintain();
        expect(await followed()).toBe('first');
      }));

    it.each(['free', 'occupied'] as const)(
      'takes an assignment of a %s target back when its server stops before the checks',
      (target) =>
        scoped(async () => {
          for (let last = 1, stopped = true; stopped; last++) {
            const expectedRevision =
              target === 'occupied' ? await prepareOccupied() : (await prepare(), undefined);
            stopped = await stopAfter(mongoose, last, () =>
              assign('second', { expectedRevision, activate: true }),
            );
            const reached = await followed();
            await endings.bot_access_required();
            await maintain();
            expect(await followed()).toBe(reached);
            // Activation, route, and the mark of the route, which is removed after the checks.
            expect(reached === 'second').toBe(last > 2);
          }
        }),
    );

    it('refuses an assignment that the cleanup took for an unfinished one', () =>
      scoped(async () => {
        const expectedRevision = await prepareOccupied();
        const restore = interceptWrites(mongoose, {
          after: async ({ name, collection }) => {
            if (name !== 'replaceOne' || collection !== 'slackroutes') return;
            restore();
            await maintain();
          },
        });
        const result = await assign('second', { expectedRevision, activate: true });
        expect(result).toEqual({ ok: false, code: 'route_changed' });
        expect(await followed()).toBe('first');
        expect((await routes.read(workspaceId))?.revision).toBe(expectedRevision);
      }));

    it.each(['free', 'occupied'] as const)(
      'keeps an assignment of a %s target that finished after the cleanup had read it',
      (target) =>
        scoped(async () => {
          const expectedRevision =
            target === 'occupied' ? await prepareOccupied() : (await prepare(), undefined);
          const read = async () =>
            mongoose.models.SlackRoute.findOne({ channelId: 'second', unchecked: true }).lean();
          let stale: Awaited<ReturnType<typeof read>> = null;
          const restore = interceptWrites(mongoose, {
            after: async () => {
              stale ??= await read();
            },
          });
          const result = await assign('second', { expectedRevision, activate: true });
          restore();
          expect(result).toMatchObject({ ok: true });
          if (!stale) throw new Error('The route was never unchecked');
          await settleRoute(mongoose, stale);
          expect(await followed()).toBe('second');
        }),
    );

    it('leaves a channel active that another assignment came to rely on', () =>
      scoped(async () => {
        // The other assignment starts behind each write of the one that activates the channel.
        for (let index = 1, ran = true; ran; index++) {
          await prepare();
          let count = 0;
          let other: Awaited<ReturnType<typeof assign>> | undefined;
          const restore = interceptWrites(mongoose, {
            after: async () => {
              if (++count !== index) return;
              const channel = await channels.getAgentChannel('second');
              if (channel?.status === 'active')
                other = await assign('second', { channelRevision: channel.revision });
            },
          });
          const first = await assign('second', { activate: true });
          restore();
          ran = count >= index;
          expect([first.ok, other?.ok].filter(Boolean)).toHaveLength(1);
          expect(await followed()).toBe('second');
          expect((await channels.getAgentChannel('second'))?.status).toBe('active');
        }
      }));

    it('refuses to rely on an activation that is undone first', () =>
      scoped(async () => {
        await prepare();
        const { matchedCount } = await rows('AgentChannel').updateOne(
          { channelId: 'second' },
          { $set: { status: 'active', revision: 'tentative', unchecked: true } },
        );
        expect(matchedCount).toBe(1);
        const { outcome } = await overtaken(
          mongoose,
          2,
          Infinity,
          () =>
            rows('AgentChannel').updateOne(
              { channelId: 'second', unchecked: true },
              { $set: { status: 'pending_install', revision: 'v1' }, $unset: { unchecked: 1 } },
            ),
          () => assign('second', { channelRevision: 'tentative' }),
        );
        expect(outcome).toEqual({ result: { ok: false, code: 'channel_unavailable' } });
        expect(await followed()).toBeUndefined();
      }));

    it('can be repeated after a stop behind any single write', () =>
      scoped(async () => {
        for (let last = 1, stopped = true; stopped; last++) {
          const expectedRevision = await prepareOccupied();
          stopped = await stopAfter(mongoose, last, () =>
            assign('second', { expectedRevision, activate: true }),
          );
          const [current] = (await snapshot()).routes;
          const channel = await channels.getAgentChannel('second');
          // Nobody loses messages meanwhile: the target always has an active channel.
          expect((await channels.getAgentChannel(current.channelId))?.status).toBe('active');
          expect(
            await assign('second', {
              expectedRevision: current.revision,
              channelRevision: channel?.revision,
              activate: channel?.status !== 'active',
            }),
          ).toMatchObject({ ok: true, route: { channelId: 'second' } });
        }
      }));

    it('removes a route for one of several parallel requests', () =>
      scoped(async () => {
        const expectedRevision = (await prepareOccupied()) ?? '';
        const input = { userId: users.manager, workspaceId, expectedRevision };
        const results = await Promise.all([routes.remove(input), routes.remove(input)]);
        expect(results.filter((result) => result.ok)).toHaveLength(1);
        expect(await rows('SlackRoute').countDocuments({})).toBe(0);
      }));
  });

  it('revokes a link once, and a late acceptance cannot undo it', () =>
    scoped(async () => {
      await channels.createAgentChannel(own());
      await identities.saveChannelIdentity(accepted(), null);
      const restore = await capture();
      const owner = { tenantId, userId: users.member, linkId: 'link' };
      for (let index = 1, ran = true; ran; index++) {
        if (index > 1) await restore();
        const confirmation = link({ ...accepted(), state: 'active', revision: 'active' });
        const revoke = async () => {
          const stored = await identities.readChannelLink(tenantId, 'link');
          return identities.revokeChannelIdentity(
            { ...owner, revision: stored?.revision ?? '' },
            'revoked',
          );
        };
        const result = await overtaken(mongoose, index, Infinity, revoke, () =>
          identities.saveChannelIdentity(confirmation, 'accepted'),
        );
        ran = result.ran;
        if (!ran) expect(await revoke()).toBe(true);
        expect(await identities.readChannelLink(tenantId, 'link')).toMatchObject({
          state: 'revoked',
          revision: 'revoked',
        });
      }
    }));

  it('revokes exactly the listed links across channels', () =>
    scoped(async () => {
      await channels.createAgentChannel(own());
      await channels.createAgentChannel({ ...own(), channelId: 'other' });
      const at = (channelId: string, linkId: string) =>
        link({
          ...accepted(),
          linkId,
          ticketHash: linkId,
          identity: { ...link().identity, channelId, externalUserId: linkId },
        });
      for (const [channelId, linkId] of [
        ['own', 'one'],
        ['own', 'two'],
        ['other', 'three'],
      ])
        expect(await identities.saveChannelIdentity(at(channelId, linkId), null)).toBe(true);
      const listed = [
        { channelId: 'own', linkId: 'one', revision: 'accepted' },
        { channelId: 'own', linkId: 'two', revision: 'renewed meanwhile' },
        { channelId: 'other', linkId: 'three', revision: 'accepted' },
      ];
      const owner = { tenantId, userId: users.member };
      expect(await identities.revokeChannelLinks(owner, listed, 'revoked')).toBe(2);
      expect(await identities.revokeChannelLinks(owner, [], 'revoked')).toBe(0);
      expect((await identities.readChannelLink(tenantId, 'two'))?.state).toBe('accepted');
    }));
});
