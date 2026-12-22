import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { workspaceIdentityChannelId } from 'librechat-data-provider';
import type { ChannelIdentityRecord } from '~/models/channelIdentity';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { createChannelIdentityStorage } from './channelIdentity';
import { createChannelRunStorage } from './channelRun';
import { closeResponseScopes } from './responseScope';
import { createAgentChannelMethods } from './channel';
import { waitForPause } from './test-helpers';
import { createUserMethods } from './user';
import { createModels } from '~/models';

let mongo: MongoMemoryReplSet;
let creatorId: string;
const tenantId = 'channel-authority-test';
const scope = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
const channels = () => createAgentChannelMethods(mongoose);
const identities = () => createChannelIdentityStorage(mongoose);
const runs = () => createChannelRunStorage(mongoose);
const event = () => ({
  tenantId,
  channelId: 'channel',
  agentId: 'agent',
  principal: { userId: 'actor', channelRevision: 'one' },
  admission: {
    eventId: 'event',
    externalChannelId: 'C1',
    externalThreadKey: 'C1:1',
    externalMessageKey: 'C1:2',
    actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
    input: 'hello',
  },
});
const link = (): ChannelIdentityRecord => ({
  tenantId,
  linkId: 'link',
  revision: 'link-one',
  state: 'active',
  userId: 'actor',
  ticketHash: 'ticket',
  ticketExpiresAtMs: Date.now() + 60_000,
  expiresAtMs: Date.now() + 120_000,
  identity: {
    tenantId,
    channelId: 'channel',
    channelRevision: 'one',
    teamId: 'T1',
    externalUserId: 'U1',
    agentId: 'agent',
  },
});
const linkedEvent = () => ({
  ...event(),
  principal: { ...event().principal, linkId: 'link', linkRevision: 'link-one' },
});
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
});
beforeEach(async () => {
  await runAsSystem(async () => {
    for (const name of [
      'AgentChannel',
      'ChannelScope',
      'ChannelIdentity',
      'ChannelRun',
      'ChannelLane',
      'ResponseScope',
      'User',
    ])
      await mongoose.models[name].deleteMany({});
  });
  await scope(async () => {
    const creator = await mongoose.models.User.create({
      email: 'creator@example.com',
      provider: 'local',
      tenantId,
    });
    creatorId = String(creator._id);
    await channels().createAgentChannel({
      tenantId,
      channelId: 'channel',
      agentId: 'agent',
      createdBy: creatorId,
      type: 'slack',
      status: 'active',
      credentialMode: 'shared',
      revision: 'one',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
      encryptedBotToken: 'private-token',
    });
  });
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('rejects delayed events, duplicate events and full identity writes at an obsolete channel revision', () =>
  scope(async () => {
    await runs().admit(event(), Date.now());
    expect(await identities().saveChannelIdentity(link(), null)).toBe(true);
    await channels().updateAgentChannel('channel', creatorId, { revision: 'two' });
    for (const eventId of ['event', 'delayed'])
      await expect(
        runs().admit({ ...event(), admission: { ...event().admission, eventId } }, Date.now()),
      ).rejects.toMatchObject({ code: 'invalid_transition' });
    expect(
      await identities().saveChannelIdentity({ ...link(), revision: 'stale' }, 'link-one'),
    ).toBe(false);
    const fresh = event();
    fresh.principal.channelRevision = 'two';
    fresh.admission.eventId = 'fresh';
    await expect(runs().admit(fresh, Date.now())).resolves.toMatchObject({ duplicate: false });
    expect(
      await identities().saveChannelIdentity(
        { ...link(), revision: 'fresh', identity: { ...link().identity, channelRevision: 'two' } },
        'link-one',
      ),
    ).toBe(true);
  }));

it.each(['disabled', 'missing', 'team', 'app', 'agent', 'provider'] as const)(
  'rejects %s canonical channel authority',
  (kind) =>
    scope(async () => {
      const input = event();
      if (kind === 'disabled')
        await channels().updateAgentChannel('channel', creatorId, { status: 'disabled' });
      else if (kind === 'missing')
        await mongoose.models.AgentChannel.deleteOne({ channelId: 'channel' });
      else if (kind === 'provider')
        await mongoose.models.AgentChannel.collection.updateOne(
          { channelId: 'channel' },
          { $set: { type: 'discord' } },
        );
      else if (kind === 'team') input.admission.actor.teamId = 'wrong';
      else if (kind === 'app') input.admission.actor.appId = 'wrong';
      else input.agentId = 'wrong';
      await expect(runs().admit(input, Date.now())).rejects.toMatchObject({
        code: 'invalid_transition',
      });
      expect(await mongoose.models.ChannelRun.countDocuments({})).toBe(0);
    }),
);

it('rejects identity writes and linked runs when the canonical provider changes', () =>
  scope(async () => {
    expect(await identities().saveChannelIdentity(link(), null)).toBe(true);
    await mongoose.models.AgentChannel.collection.updateOne(
      { channelId: 'channel' },
      { $set: { type: 'discord' } },
    );
    expect(await identities().saveChannelIdentity({ ...link(), revision: 'two' }, 'link-one')).toBe(
      false,
    );
    await expect(runs().admit(linkedEvent(), Date.now())).rejects.toMatchObject({
      code: 'invalid_transition',
    });
  }));

it('blocks other principals as soon as channel-owner account admission closes', () =>
  scope(async () => {
    await closeResponseScopes(mongoose, { userId: creatorId, tenantId });
    expect((await channels().getAgentChannel('channel'))?.status).toBe('active');
    await expect(runs().admit(event(), Date.now())).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    expect(await identities().saveChannelIdentity(link(), null)).toBe(false);
  }));

it.each(['direct', 'account'] as const)(
  'ends authority at once and can be repeated when the closure of a %s deletion fails',
  (mode) =>
    scope(async () => {
      const collection = mongoose.models.ChannelScope.collection;
      const original = collection.updateOne.bind(collection);
      const failure = jest
        .spyOn(collection, 'updateOne')
        .mockImplementation(async (filter, update, options) => {
          if (!Array.isArray(update) && update.$set?.closed === true)
            throw new Error('closure unavailable');
          return original(filter, update, options);
        });
      try {
        await expect(
          mode === 'direct'
            ? channels().beginAgentChannelDeletion('channel', creatorId)
            : createUserMethods(mongoose).deleteUserById(creatorId),
        ).rejects.toThrow('closure unavailable');
      } finally {
        failure.mockRestore();
      }
      expect(await channels().getAgentChannel('channel')).toMatchObject({
        status: 'deleting',
      });
      expect(await mongoose.models.ChannelScope.findOne({ closed: true }).lean()).toBeNull();
      await expect(runs().admit(event(), Date.now())).rejects.toMatchObject({
        code: 'invalid_transition',
      });
      await expect(
        channels().beginAgentChannelDeletion('channel', creatorId),
      ).resolves.toMatchObject({ status: 'deleting' });
      expect(await mongoose.models.ChannelScope.findOne({ closed: true }).lean()).not.toBeNull();
    }),
);

it('commits closure and credential redaction before retryable account identity erasure', () =>
  scope(async () => {
    await identities().saveChannelIdentity(link(), null);
    const collection = mongoose.models.ChannelIdentity.collection;
    const erase = collection.deleteMany.bind(collection);
    const failure = jest.spyOn(collection, 'deleteMany').mockImplementation(async (...args) => {
      if (args[0]?.['identity.channelId'] === 'channel')
        throw new Error('identity erasure unavailable');
      return erase(...args);
    });
    await expect(createUserMethods(mongoose).deleteUserById(creatorId)).rejects.toThrow(
      'identity erasure unavailable',
    );
    failure.mockRestore();
    expect(await channels().getAgentChannel('channel')).toMatchObject({ status: 'deleting' });
    expect(await channels().getAgentChannel('channel')).not.toHaveProperty('encryptedBotToken');
    await expect(runs().admit(event(), Date.now())).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    expect(
      await identities().saveChannelIdentity({ ...link(), revision: 'late' }, 'link-one'),
    ).toBe(false);
    await expect(createUserMethods(mongoose).deleteUserById(creatorId)).resolves.toMatchObject({
      deletedCount: 1,
    });
  }));

it('accepts an event until an update of the revision takes effect, and not afterwards', () =>
  scope(async () => {
    const entered = gate();
    const release = gate();
    const parents = mongoose.models.AgentChannel.collection;
    const update = parents.findOneAndUpdate.bind(parents);
    const pause = jest.spyOn(parents, 'findOneAndUpdate').mockImplementation(async (...args) => {
      if (!Array.isArray(args[1]) && args[1].$set?.revision === 'two') {
        entered.release();
        await release.wait;
      }
      return update(...args);
    });
    const updating = channels().updateAgentChannel('channel', creatorId, { revision: 'two' });
    await waitForPause(entered.wait, updating);
    try {
      await expect(runs().admit(event(), Date.now())).resolves.toMatchObject({ duplicate: false });
      release.release();
      await expect(updating).resolves.toMatchObject({ revision: 'two' });
    } finally {
      release.release();
      pause.mockRestore();
      await Promise.allSettled([updating]);
    }
    await expect(runs().admit(event(), Date.now())).rejects.toMatchObject({
      code: 'invalid_transition',
    });
  }));

it.each(['revoked', 'expired', 'revision', 'user', 'external-user'] as const)(
  'rejects a %s linked principal, including event replay',
  (kind) =>
    scope(async () => {
      const record = link();
      expect(await identities().saveChannelIdentity(record, null)).toBe(true);
      await runs().admit(linkedEvent(), Date.now());
      if (kind === 'revoked')
        await identities().revokeChannelIdentities(tenantId, 'channel', 'revoked');
      else if (kind === 'expired')
        await identities().saveChannelIdentity({ ...record, expiresAtMs: 1 }, record.revision);
      else if (kind === 'revision')
        await identities().saveChannelIdentity(
          { ...record, revision: 'new-link' },
          record.revision,
        );
      const input = linkedEvent();
      if (kind === 'user') input.principal.userId = 'different';
      if (kind === 'external-user') input.admission.actor.externalUserId = 'different';
      await expect(runs().admit(input, Date.now())).rejects.toMatchObject({
        code: 'invalid_transition',
      });
      expect(await mongoose.models.ChannelRun.countDocuments({})).toBe(1);
    }),
);

it('requires persisted link authority for a per-user channel', () =>
  scope(async () => {
    await channels().updateAgentChannel('channel', creatorId, { credentialMode: 'per_user' });
    await expect(runs().admit(event(), Date.now())).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    await identities().saveChannelIdentity(link(), null);
    await expect(runs().admit(linkedEvent(), Date.now())).resolves.toMatchObject({
      duplicate: false,
    });
  }));

it('uses the indexed tenant/account path for owner deletion', () =>
  scope(async () => {
    await mongoose.models.AgentChannel.insertMany(
      Array.from({ length: 200 }, (_, index) => ({
        channelId: `other-${index}`,
        tenantId,
        agentId: 'agent',
        createdBy: `other-${index}`,
        type: 'slack',
        status: 'disabled',
        credentialMode: 'shared',
        revision: 'one',
      })),
    );
    const plan = await mongoose.models.AgentChannel.collection
      .find({
        tenantId,
        createdBy: creatorId,
      })
      .explain('executionStats');
    expect(plan.executionStats.nReturned).toBe(1);
    expect(plan.executionStats.totalDocsExamined).toBe(1);
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('tenantId_1_createdBy_1');
    await createUserMethods(mongoose).deleteUserById(creatorId);
    expect(await mongoose.models.AgentChannel.countDocuments({})).toBe(200);
  }));

it('inherits the authenticated tenant before creating its owner and channel fences', () =>
  scope(async () => {
    const created = await channels().createAgentChannel({
      channelId: 'context-channel',
      agentId: 'agent',
      createdBy: creatorId,
      type: 'slack',
      status: 'active',
      credentialMode: 'shared',
      revision: 'one',
    });
    expect(created.tenantId).toBe(tenantId);
    expect(
      await channels().updateAgentChannel('context-channel', creatorId, { revision: 'two' }),
    ).toMatchObject({ tenantId, revision: 'two' });
  }));

it('refuses an event whose channel revision changes while it is stored', () =>
  scope(async () => {
    const entered = gate();
    const release = gate();
    const collection = mongoose.models.ChannelRun.collection;
    const insert = collection.insertOne.bind(collection);
    const pause = jest.spyOn(collection, 'insertOne').mockImplementation(async (...args) => {
      entered.release();
      await release.wait;
      return insert(...args);
    });
    const admission = runs().admit(event(), Date.now());
    await waitForPause(entered.wait, admission);
    try {
      await expect(
        channels().updateAgentChannel('channel', creatorId, { revision: 'two' }),
      ).resolves.toMatchObject({ revision: 'two' });
    } finally {
      release.release();
      pause.mockRestore();
    }
    await expect(admission).rejects.toMatchObject({ code: 'invalid_transition' });
    expect(await mongoose.models.ChannelRun.countDocuments({})).toBe(0);
  }));

it('accepts a linked event until a bulk revocation takes effect, and not afterwards', () =>
  scope(async () => {
    await identities().saveChannelIdentity(link(), null);
    const entered = gate();
    const release = gate();
    const collection = mongoose.models.ChannelIdentity.collection;
    const update = collection.updateMany.bind(collection);
    const pause = jest.spyOn(collection, 'updateMany').mockImplementation(async (...args) => {
      entered.release();
      await release.wait;
      return update(...args);
    });
    const revoking = identities().revokeChannelIdentities(tenantId, 'channel', 'revoked');
    await waitForPause(entered.wait, revoking);
    const input = linkedEvent();
    try {
      await expect(runs().admit(input, Date.now())).resolves.toMatchObject({ duplicate: false });
    } finally {
      release.release();
      await revoking.finally(() => pause.mockRestore());
    }
    await expect(runs().admit(input, Date.now())).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    expect(await mongoose.models.ChannelRun.countDocuments({})).toBe(1);
  }));

it.each(['opaque-revision'] as const)('preserves an explicit opaque revision %s', (revision) =>
  scope(async () => {
    await channels().createAgentChannel({
      tenantId,
      channelId: 'legacy',
      agentId: 'agent',
      createdBy: creatorId,
      type: 'slack',
      status: 'active',
      credentialMode: 'shared',
      revision,
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
    });
    const input = {
      ...event(),
      channelId: 'legacy',
      principal: { ...event().principal, channelRevision: revision },
    };
    await expect(runs().admit(input, Date.now())).resolves.toMatchObject({ duplicate: false });
    await channels().updateAgentChannel('legacy', creatorId, { revision: 'rotated' });
    await expect(runs().admit(input, Date.now())).rejects.toMatchObject({
      code: 'invalid_transition',
    });
  }),
);

it('authorizes runs across channels with a workspace-scoped link or unambiguous legacy link and fails closed on conflict', () =>
  scope(async () => {
    await channels().updateAgentChannel('channel', creatorId, { credentialMode: 'per_user' });
    await channels().createAgentChannel({
      tenantId,
      channelId: 'channel-2',
      agentId: 'agent-2',
      createdBy: creatorId,
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'rev-2',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
      encryptedBotToken: 'private-token',
    });

    // Unmigrated legacy link on channel authorizes channel-2 in the same workspace.
    await identities().saveChannelIdentity(link(), null);
    const secondChannelEvent = {
      ...linkedEvent(),
      channelId: 'channel-2',
      agentId: 'agent-2',
      principal: {
        userId: 'actor',
        channelRevision: 'rev-2',
        linkId: 'link',
        linkRevision: 'link-one',
      },
      admission: { ...event().admission, eventId: 'legacy-cross-channel' },
    };
    await expect(runs().admit(secondChannelEvent, Date.now())).resolves.toMatchObject({
      duplicate: false,
    });

    // Conflicting active legacy userId in the same workspace fails closed immediately.
    await identities().saveChannelIdentity(
      {
        ...link(),
        linkId: 'conflict-link',
        ticketHash: 'conflict-ticket',
        userId: 'other-user',
        identity: {
          ...link().identity,
          channelId: 'channel-2',
          channelRevision: 'rev-2',
          agentId: 'agent-2',
        },
      },
      null,
    );
    await expect(
      runs().admit(
        {
          ...secondChannelEvent,
          admission: { ...event().admission, eventId: 'blocked-by-conflict' },
        },
        Date.now(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_transition' });

    // Workspace-scoped link authorizes channel-2 once legacy conflicts are retired.
    await identities().retireLegacyChannelIdentitiesForWorkspaceActor(
      tenantId,
      'T1',
      'A1',
      'U1',
      'ws-link',
    );
    await identities().saveChannelIdentity(
      {
        ...link(),
        linkId: 'ws-link',
        revision: 'ws-rev',
        ticketHash: 'ws-ticket',
        scope: 'workspace',
        originChannelId: 'channel',
        identity: {
          ...link().identity,
          appId: 'A1',
          channelId: workspaceIdentityChannelId('T1', 'A1'),
        },
      },
      null,
    );
    await expect(
      runs().admit(
        {
          ...secondChannelEvent,
          principal: {
            userId: 'actor',
            channelRevision: 'rev-2',
            linkId: 'ws-link',
            linkRevision: 'ws-rev',
          },
          admission: { ...event().admission, eventId: 'workspace-cross-channel' },
        },
        Date.now(),
      ),
    ).resolves.toMatchObject({ duplicate: false });

    // A separate Slack app on the same teamId cannot reuse the A1 workspace link.
    await channels().createAgentChannel({
      tenantId,
      channelId: 'attacker-channel',
      agentId: 'attacker-agent',
      createdBy: creatorId,
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'rev-evil',
      slack: { teamId: 'T1', appId: 'A_EVIL', botUserId: 'B_EVIL' },
      encryptedBotToken: 'evil-token',
    });
    await expect(
      runs().admit(
        {
          ...secondChannelEvent,
          channelId: 'attacker-channel',
          agentId: 'attacker-agent',
          principal: {
            userId: 'actor',
            channelRevision: 'rev-evil',
            linkId: 'ws-link',
            linkRevision: 'ws-rev',
          },
          admission: {
            ...event().admission,
            eventId: 'cross-app-hijack',
            actor: { teamId: 'T1', appId: 'A_EVIL', externalUserId: 'U1' },
          },
        },
        Date.now(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
  }));
