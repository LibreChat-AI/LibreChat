import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { workspaceIdentityChannelId } from 'librechat-data-provider';
import type { ChannelIdentityRecord } from './channelIdentity';
import { closeChannelScope, retireAgentChannel } from './channelScope';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { createChannelIdentityStorage } from './channelIdentity';
import { createChannelRunStorage } from './channelRun';
import { createAgentChannelMethods } from './channel';
import { waitForPause } from './test-helpers';
import { createUserMethods } from './user';
import { createModels } from '~/models';

let mongo: MongoMemoryReplSet;
let storage: ReturnType<typeof createChannelIdentityStorage>;
const tenantId = 'channel-identity-test';
const scope = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId }, fn);
const identity = (): ChannelIdentityRecord => ({
  tenantId,
  linkId: 'link',
  revision: 'one',
  state: 'pending',
  ticketHash: 'private-hash',
  ticketExpiresAtMs: 1000,
  expiresAtMs: 2000,
  identity: {
    tenantId,
    channelId: 'channel',
    channelRevision: 'channel-one',
    teamId: 'team',
    externalUserId: 'external-user',
    agentId: 'agent',
  },
});

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  storage = createChannelIdentityStorage(mongoose);
});
beforeEach(async () =>
  runAsSystem(async () => {
    await mongoose.models.AgentChannel.deleteMany({});
    await mongoose.models.ChannelScope.deleteMany({});
    for (const [partition, channelId] of [
      [tenantId, 'channel'],
      [tenantId, 'other-channel'],
      ['another-tenant', 'tenant-channel'],
    ]) {
      await tenantStorage.run({ tenantId: partition }, async () =>
        createAgentChannelMethods(mongoose).createAgentChannel({
          tenantId: partition,
          channelId,
          agentId: 'agent',
          createdBy: 'connection-owner',
          type: 'slack',
          status: 'active',
          credentialMode: 'per_user',
          revision: 'channel-one',
          slack: { teamId: 'team', appId: 'app', botUserId: 'bot' },
        }),
      );
    }
    await mongoose.models.ChannelIdentity.deleteMany({});
  }),
);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('builds unique identity and ticket indexes before concurrent creation', () =>
  scope(async () => {
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () => storage.saveChannelIdentity(identity(), null)),
    );
    expect(attempts.filter(Boolean)).toHaveLength(1);
    expect(await mongoose.models.ChannelIdentity.countDocuments({})).toBe(1);
    expect(await storage.readChannelTicket(tenantId, 'private-hash')).toMatchObject({
      linkId: 'link',
    });
  }));

it('lets only one concurrent revision transition win and preserves the selected account', () =>
  scope(async () => {
    await storage.saveChannelIdentity(identity(), null);
    const candidates = ['owner-a', 'owner-b'].map((userId) => ({
      ...identity(),
      userId,
      accountLabel: userId,
      state: 'accepted' as const,
      revision: `accepted-${userId}`,
    }));
    const attempts = await Promise.all(
      candidates.map((record) => storage.saveChannelIdentity(record, 'one')),
    );
    expect(attempts.filter(Boolean)).toHaveLength(1);
    const winner = candidates[attempts.findIndex(Boolean)];
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({
      userId: winner.userId,
      revision: winner.revision,
      state: 'accepted',
    });
    expect(await storage.saveChannelIdentity({ ...identity(), revision: 'stale' }, 'one')).toBe(
      false,
    );
  }));

it('records when a link step was written, which a handle refresh leaves as it was', () =>
  scope(async () => {
    const revisedAt = async () => (await storage.readChannelLink(tenantId, 'link'))?.revisedAt;
    await storage.saveChannelIdentity(identity(), null);
    const issued = await revisedAt();
    expect(issued).toBeInstanceOf(Date);
    await storage.updateChannelIdentityHandle({
      tenantId,
      linkId: 'link',
      revision: 'one',
      actorHandle: 'ada',
    });
    expect(await revisedAt()).toEqual(issued);
  }));

it('removes prior account metadata when a replacement ticket is issued', () =>
  scope(async () => {
    await storage.saveChannelIdentity(
      { ...identity(), state: 'active', userId: 'owner', accountLabel: 'Private account' },
      null,
    );
    expect(
      await storage.saveChannelIdentity(
        { ...identity(), revision: 'two', ticketHash: 'new-hash' },
        'one',
      ),
    ).toBe(true);
    const next = await storage.readChannelLink(tenantId, 'link');
    expect(next).not.toHaveProperty('userId');
    expect(next).not.toHaveProperty('accountLabel');
    expect(await storage.readChannelTicket(tenantId, 'private-hash')).toBeNull();
    expect(await storage.readChannelTicket(tenantId, 'new-hash')).toMatchObject({
      state: 'pending',
    });
  }));

it('revokes only the selected channel and leaves other owners and tenants intact', () =>
  scope(async () => {
    await storage.saveChannelIdentity({ ...identity(), state: 'active', userId: 'owner' }, null);
    await storage.saveChannelIdentity(
      {
        ...identity(),
        linkId: 'other-link',
        ticketHash: 'other-hash',
        userId: 'other-owner',
        identity: { ...identity().identity, channelId: 'other-channel' },
      },
      null,
    );
    await storage.revokeChannelIdentities(tenantId, 'channel', 'revoked-revision');
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({
      state: 'revoked',
      revision: 'revoked-revision',
    });
    expect(await storage.readChannelLink(tenantId, 'other-link')).toMatchObject({
      state: 'pending',
    });
    expect(await storage.listChannelLinks(tenantId, 'owner')).toHaveLength(1);
    expect((await storage.listChannelLinks(tenantId, 'owner'))[0]).not.toHaveProperty('ticketHash');
  }));

it('rejects a mismatched request tenant rather than letting middleware replace the explicit partition', async () => {
  await runAsSystem(async () => {
    await storage.saveChannelIdentity(identity(), null);
    await storage.saveChannelIdentity(
      {
        ...identity(),
        tenantId: 'another-tenant',
        identity: {
          ...identity().identity,
          tenantId: 'another-tenant',
          channelId: 'tenant-channel',
        },
      },
      null,
    );
  });
  await scope(async () => {
    await expect(storage.readChannelTicket('another-tenant', 'private-hash')).rejects.toThrow(
      'tenant',
    );
    await expect(storage.readChannelLink('another-tenant', 'link')).rejects.toThrow('tenant');
    await expect(
      storage.revokeChannelIdentities('another-tenant', 'channel', 'wrong'),
    ).rejects.toThrow('tenant');
    await expect(
      storage.saveChannelIdentity(
        { ...identity(), identity: { ...identity().identity, tenantId: 'another-tenant' } },
        'one',
      ),
    ).rejects.toThrow('tenant');
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({ revision: 'one' });
  });
});

it('propagates database failures separately from absent records', () =>
  scope(async () => {
    expect(await storage.readChannelLink(tenantId, 'missing')).toBeNull();
    jest
      .spyOn(mongoose.models.ChannelIdentity.collection, 'findOne')
      .mockRejectedValueOnce(new Error('database unavailable'));
    await expect(storage.readChannelLink(tenantId, 'missing')).rejects.toThrow(
      'database unavailable',
    );
  }));

it('fences an in-flight personal-link acceptance before erasing its account', () =>
  scope(async () => {
    const user = await mongoose.models.User.create({
      email: 'personal-link-owner@example.com',
      provider: 'local',
      tenantId,
    });
    const userId = String(user._id);
    await storage.saveChannelIdentity(identity(), null);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const collection = mongoose.models.ChannelIdentity.collection;
    const update = collection.updateOne.bind(collection);
    const paused = jest.spyOn(collection, 'updateOne').mockImplementation(async (...args) => {
      entered();
      await gate;
      return update(...args);
    });
    const accepted = {
      ...identity(),
      state: 'accepted' as const,
      revision: 'accepted',
      userId,
      accountLabel: 'Private account',
    };
    const acceptance = storage.saveChannelIdentity(accepted, 'one');
    await waitForPause(started, acceptance);
    try {
      await createUserMethods(mongoose).deleteUserById(userId);
    } finally {
      release();
      paused.mockRestore();
    }
    expect(await acceptance).toBe(false);
    expect(await storage.readChannelLink(tenantId, 'link')).toBeNull();
    expect(await storage.saveChannelIdentity(accepted, null)).toBe(false);
  }));

it('rejects new tickets and delayed acceptance after irreversible channel closure', () =>
  scope(async () => {
    await storage.saveChannelIdentity(identity(), null);
    await closeChannelScope(mongoose, tenantId, 'channel');
    expect(
      await storage.saveChannelIdentity(
        { ...identity(), state: 'accepted', userId: 'owner', revision: 'two' },
        'one',
      ),
    ).toBe(false);
    expect(
      await storage.saveChannelIdentity({ ...identity(), linkId: 'new', ticketHash: 'new' }, null),
    ).toBe(false);
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({
      state: 'pending',
      revision: 'one',
    });
    await storage.revokeChannelIdentities(tenantId, 'channel', 'revoked');
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({ state: 'revoked' });
  }));

it('refuses an in-flight identity insertion when the channel closes before it is stored', () =>
  scope(async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const collection = mongoose.models.ChannelIdentity.collection;
    const insert = collection.insertOne.bind(collection);
    const paused = jest.spyOn(collection, 'insertOne').mockImplementation(async (...args) => {
      entered();
      await gate;
      return insert(...args);
    });
    const pending = storage.saveChannelIdentity(identity(), null);
    await waitForPause(started, pending);
    try {
      await closeChannelScope(mongoose, tenantId, 'channel');
    } finally {
      release();
      paused.mockRestore();
    }
    expect(await pending).toBe(false);
    expect(await mongoose.models.ChannelIdentity.countDocuments({ tenantId })).toBe(0);
    expect(await storage.saveChannelIdentity({ ...identity(), revision: 'late' }, 'one')).toBe(
      false,
    );
  }));

const identityStates = ['pending', 'accepted', 'active', 'revoked'] as const;
function inState(state: ChannelIdentityRecord['state'], suffix: string): ChannelIdentityRecord {
  const base = identity();
  return {
    ...base,
    state,
    linkId: `link-${suffix}`,
    ticketHash: `hash-${suffix}`,
    revision: `revision-${suffix}`,
    ...(['accepted', 'active'].includes(state) ? { userId: 'owner' } : {}),
    identity: { ...base.identity, externalUserId: `external-${suffix}` },
  };
}

it.each(identityStates)('fences new %s records after complete channel retirement', (state) =>
  scope(async () => {
    await storage.saveChannelIdentity(identity(), null);
    await retireAgentChannel(mongoose, {
      tenantId,
      channelId: 'channel',
      createdBy: 'connection-owner',
    });
    expect(await storage.saveChannelIdentity(inState(state, state), null)).toBe(false);
    expect(
      await mongoose.models.ChannelIdentity.countDocuments({
        tenantId,
        'identity.channelId': 'channel',
      }),
    ).toBe(0);
  }),
);

it.each(identityStates)('fences full %s replacements after admission closes', (state) =>
  scope(async () => {
    await storage.saveChannelIdentity(identity(), null);
    await closeChannelScope(mongoose, tenantId, 'channel');
    expect(
      await storage.saveChannelIdentity(
        {
          ...identity(),
          state,
          revision: `closed-${state}`,
          ticketHash: `replacement-${state}`,
          ...(['accepted', 'active'].includes(state) ? { userId: 'owner' } : {}),
        },
        'one',
      ),
    ).toBe(false);
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({
      state: 'pending',
      revision: 'one',
      ticketHash: 'private-hash',
    });
  }),
);

it.each(['owner-a', 'owner-b'])(
  'clears an omitted label when replacing account metadata for %s',
  (userId) =>
    scope(async () => {
      await storage.saveChannelIdentity(
        { ...identity(), state: 'active', userId: 'owner-a', accountLabel: 'Private Alice' },
        null,
      );
      expect(
        await storage.saveChannelIdentity(
          { ...identity(), state: 'active', userId, revision: 'next' },
          'one',
        ),
      ).toBe(true);
      const stored = await storage.readChannelLink(tenantId, 'link');
      expect(stored).toMatchObject({ userId, revision: 'next' });
      expect(stored).not.toHaveProperty('accountLabel');
    }),
);

it('preserves an explicitly supplied empty label and clears account metadata on full revocation', () =>
  scope(async () => {
    await storage.saveChannelIdentity(
      { ...identity(), state: 'active', userId: 'owner', accountLabel: 'Private Alice' },
      null,
    );
    expect(
      await storage.saveChannelIdentity(
        {
          ...identity(),
          state: 'active',
          userId: 'owner',
          accountLabel: '',
          revision: 'empty-label',
        },
        'one',
      ),
    ).toBe(true);
    expect((await storage.readChannelLink(tenantId, 'link'))?.accountLabel).toBe('');
    expect(
      await storage.saveChannelIdentity(
        { ...identity(), state: 'revoked', revision: 'revoked' },
        'empty-label',
      ),
    ).toBe(true);
    const revoked = await storage.readChannelLink(tenantId, 'link');
    expect(revoked).not.toHaveProperty('userId');
    expect(revoked).not.toHaveProperty('accountLabel');
  }));

it.each(['channelId', 'teamId', 'externalUserId', 'agentId'] as const)(
  'keeps the external identity anchor %s immutable during CAS replacement',
  (field) =>
    scope(async () => {
      await storage.saveChannelIdentity(identity(), null);
      const replacement = identity();
      replacement.identity = { ...replacement.identity, [field]: `different-${field}` };
      replacement.revision = 'moved';
      expect(await storage.saveChannelIdentity(replacement, 'one')).toBe(false);
      expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({
        identity: identity().identity,
        revision: 'one',
      });
    }),
);

it('cannot move a revoked full record out of a closed channel to escape retirement', () =>
  scope(async () => {
    await storage.saveChannelIdentity(identity(), null);
    await closeChannelScope(mongoose, tenantId, 'channel');
    const replacement = {
      ...identity(),
      state: 'revoked' as const,
      revision: 'moved',
      identity: { ...identity().identity, channelId: 'other-channel' },
    };
    expect(await storage.saveChannelIdentity(replacement, 'one')).toBe(false);
    await retireAgentChannel(mongoose, {
      tenantId,
      channelId: 'channel',
      createdBy: 'connection-owner',
    });
    expect(await mongoose.models.ChannelIdentity.countDocuments({ tenantId })).toBe(0);
  }));

it('erases the private payload of an in-flight revoked insertion after retirement', () =>
  scope(async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const collection = mongoose.models.ChannelIdentity.collection;
    const insert = collection.insertOne.bind(collection);
    const paused = jest.spyOn(collection, 'insertOne').mockImplementation(async (...args) => {
      entered();
      await gate;
      return insert(...args);
    });
    const insertion = storage.saveChannelIdentity(inState('revoked', 'revoked-race'), null);
    await waitForPause(started, insertion);
    try {
      await retireAgentChannel(mongoose, {
        tenantId,
        channelId: 'channel',
        createdBy: 'connection-owner',
      });
    } finally {
      release();
      paused.mockRestore();
    }
    expect(await insertion).toBe(false);
    expect(await mongoose.models.ChannelIdentity.countDocuments({ tenantId })).toBe(0);
  }));

it('creates and activates a per-user link at the canonical channel revision and fences rotation', () =>
  scope(async () => {
    await createAgentChannelMethods(mongoose).updateAgentChannel('channel', 'connection-owner', {
      revision: 'canonical',
    });
    const pending = {
      ...identity(),
      identity: { ...identity().identity, channelRevision: 'canonical' },
    };
    expect(await storage.saveChannelIdentity(pending, null)).toBe(true);
    const active = {
      ...pending,
      state: 'active' as const,
      userId: 'linked-owner',
      revision: 'active',
    };
    expect(await storage.saveChannelIdentity(active, 'one')).toBe(true);
    expect((await storage.readChannelLink(tenantId, 'link'))?.identity.channelRevision).toBe(
      'canonical',
    );
    const input = {
      tenantId,
      channelId: 'channel',
      agentId: 'agent',
      principal: {
        userId: 'linked-owner',
        channelRevision: 'canonical',
        linkId: 'link',
        linkRevision: 'active',
      },
      admission: {
        eventId: 'canonical-revision',
        externalChannelId: 'C1',
        externalThreadKey: '123.456',
        externalMessageKey: '123.457',
        actor: { teamId: 'team', appId: 'app', externalUserId: 'external-user' },
        input: 'hello',
      },
    };
    const runs = createChannelRunStorage(mongoose);
    await expect(runs.admit(input, 100)).resolves.toMatchObject({
      run: { principal: { channelRevision: 'canonical' } },
    });
    await createAgentChannelMethods(mongoose).updateAgentChannel('channel', 'connection-owner', {
      revision: 'rotated',
    });
    await expect(
      runs.admit({ ...input, admission: { ...input.admission, eventId: 'stale-revision' } }, 101),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
  }));

it.each([undefined, null, ''])(
  'still requires a channel revision when its value is %s',
  (channelRevision) =>
    scope(async () => {
      const model = new mongoose.models.ChannelIdentity({
        ...identity(),
        identity: { ...identity().identity, channelRevision },
      });
      await expect(model.validate()).rejects.toThrow('channelRevision');
    }),
);

it.each(['channelId', 'ticketHash'] as const)(
  'does not relax required nonempty %s validation',
  (field) =>
    scope(async () => {
      const record = identity();
      const model = new mongoose.models.ChannelIdentity(
        field === 'ticketHash'
          ? { ...record, ticketHash: '' }
          : { ...record, identity: { ...record.identity, channelId: '' } },
      );
      await expect(model.validate()).rejects.toThrow(field);
    }),
);

it('uses the same full-record schema validation on insertion and replacement', () =>
  scope(async () => {
    await expect(
      storage.saveChannelIdentity({ ...identity(), ticketHash: '' }, null),
    ).rejects.toThrow('ticketHash');
    expect(await storage.saveChannelIdentity(identity(), null)).toBe(true);
    await expect(
      storage.saveChannelIdentity({ ...identity(), revision: 'bad', ticketHash: '' }, 'one'),
    ).rejects.toThrow('ticketHash');
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({
      revision: 'one',
      ticketHash: 'private-hash',
    });
  }));

it('allows only the current owner revision to withdraw consent after the channel closes', () =>
  scope(async () => {
    const record = {
      ...identity(),
      state: 'active' as const,
      userId: 'owner-a',
      accountLabel: 'Account A',
    };
    expect(await storage.saveChannelIdentity(record, null)).toBe(true);
    await closeChannelScope(mongoose, tenantId, 'channel');
    const owner = { tenantId, userId: 'owner-a', linkId: 'link', revision: 'one' };
    expect(
      await storage.revokeChannelIdentity({ ...owner, userId: 'owner-b' }, 'wrong-owner'),
    ).toBe(false);
    expect(
      await storage.revokeChannelIdentity({ ...owner, revision: 'stale' }, 'wrong-revision'),
    ).toBe(false);
    expect(await storage.revokeChannelIdentity(owner, 'withdrawn')).toBe(true);
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({
      ...record,
      state: 'revoked',
      revision: 'withdrawn',
    });
    expect(
      await storage.saveChannelIdentity({ ...record, revision: 'resurrected' }, 'withdrawn'),
    ).toBe(false);
  }));

it('converges concurrent owner revocations on one immutable revision transition', () =>
  scope(async () => {
    const record = { ...identity(), state: 'active' as const, userId: 'owner-a' };
    await storage.saveChannelIdentity(record, null);
    const owner = { tenantId, userId: 'owner-a', linkId: 'link', revision: 'one' };
    const results = await Promise.all(
      ['withdraw-a', 'withdraw-b'].map((revision) =>
        storage.revokeChannelIdentity(owner, revision),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({ state: 'revoked' });
  }));

it('never recreates consent after erasure wins right before the revocation write', () =>
  scope(async () => {
    await storage.saveChannelIdentity({ ...identity(), state: 'active', userId: 'owner-a' }, null);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const collection = mongoose.models.ChannelIdentity.collection;
    const update = collection.updateOne.bind(collection);
    const paused = jest.spyOn(collection, 'updateOne').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return update(...args);
    });
    const revocation = storage.revokeChannelIdentity(
      { tenantId, userId: 'owner-a', linkId: 'link', revision: 'one' },
      'withdrawn',
    );
    try {
      await waitForPause(started, revocation);
      await retireAgentChannel(mongoose, {
        tenantId,
        channelId: 'channel',
        createdBy: 'connection-owner',
      });
      expect(await mongoose.models.ChannelIdentity.countDocuments({ tenantId })).toBe(0);
      release();
      expect(await revocation).toBe(false);
      expect(await mongoose.models.ChannelIdentity.countDocuments({ tenantId })).toBe(0);
      expect(await mongoose.models.ChannelScope.countDocuments({ closed: true })).toBe(1);
    } finally {
      release();
      paused.mockRestore();
      await revocation;
    }
  }));

describe('workspace-scoped identities, legacy fallback, sliding expiry, and pending prompts', () => {
  const workspaceRecord = (
    overrides: Partial<ChannelIdentityRecord> = {},
  ): ChannelIdentityRecord => ({
    ...identity(),
    scope: 'workspace',
    originChannelId: 'channel',
    originExternalChannelId: 'C01234567',
    actorHandle: 'alice',
    identity: {
      ...identity().identity,
      appId: 'app',
      channelId: workspaceIdentityChannelId('team', 'app'),
    },
    ...overrides,
  });

  it('enforces one workspace link per (tenantId, teamId, externalUserId), survives single-channel retirement, and allows re-linking from another channel', () =>
    scope(async () => {
      const attempts = await Promise.all(
        ['link-a', 'link-b'].map((linkId, index) =>
          storage.saveChannelIdentity(
            workspaceRecord({
              linkId,
              ticketHash: `ws-hash-${index}`,
              state: 'active',
              userId: 'owner-a',
            }),
            null,
          ),
        ),
      );
      expect(attempts.filter(Boolean)).toHaveLength(1);
      const winnerLinkId = attempts[0] ? 'link-a' : 'link-b';

      await retireAgentChannel(mongoose, {
        tenantId,
        channelId: 'channel',
        createdBy: 'connection-owner',
      });
      const lookup = await storage.readWorkspaceIdentity(
        tenantId,
        'team',
        'app',
        'external-user',
        500,
      );
      expect(lookup).toMatchObject({
        kind: 'workspace',
        record: { linkId: winnerLinkId, scope: 'workspace', userId: 'owner-a' },
      });

      // Re-linking from a different active channel in the same workspace updates the existing row.
      expect(
        await storage.saveChannelIdentity(
          workspaceRecord({
            linkId: winnerLinkId,
            revision: 'relinked',
            ticketHash: 'ws-hash-relinked',
            originChannelId: 'other-channel',
            state: 'pending',
            userId: undefined,
            accountLabel: undefined,
          }),
          'one',
        ),
      ).toBe(true);
      expect(await storage.readChannelLink(tenantId, winnerLinkId)).toMatchObject({
        originChannelId: 'other-channel',
        revision: 'relinked',
      });
    }));

  it('filters expired links and other apps before capping live legacy candidates', () =>
    scope(async () => {
      const rows = Array.from({ length: 105 }, (_, i) => ({
        ...identity(),
        linkId: 'old-' + i,
        ticketHash: 'old-hash-' + i,
        userId: 'previous',
        state: 'active',
        expiresAtMs: i % 2 ? 5000 : 999,
        identity: {
          ...identity().identity,
          channelId: 'old-channel-' + i,
          appId: i % 2 ? 'other' : undefined,
        },
      }));
      await mongoose.models.ChannelIdentity.insertMany(rows);
      await storage.saveChannelIdentity(
        { ...identity(), state: 'active', userId: 'owner-a' },
        null,
      );
      const lookup = () =>
        storage.readWorkspaceIdentity(tenantId, 'team', 'app', 'external-user', 1000);
      expect(await lookup()).toMatchObject({ kind: 'legacy', record: { userId: 'owner-a' } });
      await mongoose.models.ChannelIdentity.updateMany(
        { tenantId },
        { $set: { expiresAtMs: 5000 }, $unset: { 'identity.appId': 1 } },
      );
      expect(await lookup()).toEqual({ kind: 'conflict' });
    }));

  it('resolves unambiguous legacy per-channel links (preferring the requested channel), isolates Slack apps, and fails closed on conflicting userIds', () =>
    scope(async () => {
      await createAgentChannelMethods(mongoose).createAgentChannel({
        tenantId,
        channelId: 'other-app-channel',
        agentId: 'agent',
        createdBy: 'connection-owner',
        type: 'slack',
        status: 'active',
        credentialMode: 'per_user',
        revision: 'channel-one',
        slack: { teamId: 'team', appId: 'evil-app', botUserId: 'bot-evil' },
      });

      await storage.saveChannelIdentity(
        { ...identity(), state: 'active', userId: 'owner-a', expiresAtMs: 5000 },
        null,
      );
      await storage.saveChannelIdentity(
        {
          ...identity(),
          linkId: 'other-channel-link',
          ticketHash: 'other-channel-hash',
          state: 'active',
          userId: 'owner-a',
          expiresAtMs: 9000,
          identity: { ...identity().identity, channelId: 'other-channel' },
        },
        null,
      );

      // Prefer requested channel's own valid legacy link so active run bindings remain intact.
      expect(
        await storage.readWorkspaceIdentity(
          tenantId,
          'team',
          'app',
          'external-user',
          1000,
          'channel',
        ),
      ).toEqual({
        kind: 'legacy',
        record: expect.objectContaining({ linkId: 'link', userId: 'owner-a' }),
      });
      // Without a channel match, fall back to the longest-lived valid legacy link in the same app.
      expect(
        await storage.readWorkspaceIdentity(tenantId, 'team', 'app', 'external-user', 1000),
      ).toEqual({
        kind: 'legacy',
        record: expect.objectContaining({ linkId: 'other-channel-link', userId: 'owner-a' }),
      });
      // A different Slack app on the same teamId cannot reuse or read these links.
      expect(
        await storage.readWorkspaceIdentity(
          tenantId,
          'team',
          'evil-app',
          'external-user',
          1000,
          'other-app-channel',
        ),
      ).toEqual({ kind: 'none' });

      // Another app's link for a different LibreChat user does not conflict with `app`.
      await storage.saveChannelIdentity(
        {
          ...identity(),
          linkId: 'evil-app-link',
          ticketHash: 'evil-app-hash',
          state: 'active',
          userId: 'owner-evil',
          expiresAtMs: 8000,
          identity: { ...identity().identity, channelId: 'other-app-channel' },
        },
        null,
      );
      expect(
        await storage.readWorkspaceIdentity(
          tenantId,
          'team',
          'app',
          'external-user',
          1000,
          'channel',
        ),
      ).toEqual({
        kind: 'legacy',
        record: expect.objectContaining({ linkId: 'link', userId: 'owner-a' }),
      });

      // Retiring legacy links for `app` leaves `evil-app`'s legacy row untouched.
      expect(
        await storage.retireLegacyChannelIdentitiesForWorkspaceActor(
          tenantId,
          'team',
          'app',
          'external-user',
          'keep-none',
        ),
      ).toBe(2);
      expect(await storage.readChannelLink(tenantId, 'evil-app-link')).not.toBeNull();

      // Conflicting userIds within the same Slack app fail closed.
      await storage.saveChannelIdentity(
        {
          ...identity(),
          linkId: 'link-a',
          ticketHash: 'hash-a',
          state: 'active',
          userId: 'owner-a',
          expiresAtMs: 5000,
        },
        null,
      );
      await storage.saveChannelIdentity(
        {
          ...identity(),
          linkId: 'conflict-link',
          ticketHash: 'conflict-hash',
          state: 'active',
          userId: 'owner-b',
          expiresAtMs: 6000,
          identity: { ...identity().identity, channelId: 'other-channel' },
        },
        null,
      );
      expect(
        await storage.readWorkspaceIdentity(tenantId, 'team', 'app', 'external-user', 1000),
      ).toEqual({
        kind: 'conflict',
      });
    }));

  it('slides expiration monotonically without changing revision and never resurrects revoked or expired links', () =>
    scope(async () => {
      await storage.saveChannelIdentity(
        workspaceRecord({ state: 'active', userId: 'owner-a', expiresAtMs: 5000 }),
        null,
      );
      expect(
        await storage.touchChannelIdentityExpiry({
          tenantId,
          linkId: 'link',
          revision: 'one',
          userId: 'owner-a',
          now: 2000,
          nextExpiresAtMs: 10_000,
        }),
      ).toBe(true);
      expect(await storage.readChannelLink(tenantId, 'link')).toMatchObject({
        revision: 'one',
        expiresAtMs: 10_000,
        lastUsedAtMs: 2000,
      });
      // Non-monotonic or expired writes are rejected.
      expect(
        await storage.touchChannelIdentityExpiry({
          tenantId,
          linkId: 'link',
          revision: 'one',
          userId: 'owner-a',
          now: 2500,
          nextExpiresAtMs: 9000,
        }),
      ).toBe(false);
      expect(
        await storage.touchChannelIdentityExpiry({
          tenantId,
          linkId: 'link',
          revision: 'one',
          userId: 'owner-a',
          now: 10_001,
          nextExpiresAtMs: 20_000,
        }),
      ).toBe(false);
      await storage.revokeChannelIdentity(
        { tenantId, userId: 'owner-a', linkId: 'link', revision: 'one' },
        'revoked',
      );
      expect(
        await storage.touchChannelIdentityExpiry({
          tenantId,
          linkId: 'link',
          revision: 'revoked',
          userId: 'owner-a',
          now: 3000,
          nextExpiresAtMs: 30_000,
        }),
      ).toBe(false);
    }));

  it('keeps pendingPrompt unselectable by default and claims it atomically at most once', () =>
    scope(async () => {
      const pendingPrompt = {
        attempt: 'private-hash',
        channelId: 'channel',
        channelRevision: 'channel-one',
        agentId: 'agent',
        eventId: 'Ev1',
        externalChannelId: 'C01234567',
        externalThreadKey: 'C01234567:1.0',
        externalMessageKey: 'C01234567:1.0',
        actor: { teamId: 'team', appId: 'app', externalUserId: 'external-user' },
        input: 'secret first prompt',
        expiresAtMs: 1000,
      };
      await storage.saveChannelIdentity(workspaceRecord({ pendingPrompt }), null);

      const ticket = await storage.readChannelTicket(tenantId, 'private-hash');
      expect(ticket).not.toHaveProperty('pendingPrompt');
      expect(ticket?.pendingPromptMeta).toEqual({ attempt: 'private-hash', expiresAtMs: 1000 });

      await storage.saveChannelIdentity(
        workspaceRecord({
          state: 'accepted',
          revision: 'two',
          userId: 'owner-a',
          pendingPromptMeta: ticket?.pendingPromptMeta,
        }),
        'one',
      );
      await storage.saveChannelIdentity(
        workspaceRecord({
          state: 'active',
          revision: 'three',
          userId: 'owner-a',
          expiresAtMs: 5000,
          pendingPromptMeta: ticket?.pendingPromptMeta,
        }),
        'two',
      );

      const claims = await Promise.all([
        storage.claimChannelPendingPrompt({
          tenantId,
          linkId: 'link',
          revision: 'three',
          userId: 'owner-a',
          attempt: 'private-hash',
          now: 500,
        }),
        storage.claimChannelPendingPrompt({
          tenantId,
          linkId: 'link',
          revision: 'three',
          userId: 'owner-a',
          attempt: 'private-hash',
          now: 500,
        }),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(claims.find(Boolean)).toMatchObject({
        eventId: 'Ev1',
        input: 'secret first prompt',
      });

      await storage.clearChannelPendingPrompt(tenantId, 'link', 'private-hash');
      const afterClear = await mongoose.models.ChannelIdentity.findOne({ linkId: 'link' })
        .select('+pendingPrompt')
        .lean();
      expect(afterClear).not.toHaveProperty('pendingPrompt');
      expect(afterClear).not.toHaveProperty('pendingPromptMeta');

      // Saving a revoked record that still carries pendingPrompt clears it cleanly without a Mongo conflict.
      expect(
        await storage.saveChannelIdentity(
          workspaceRecord({
            state: 'revoked',
            revision: 'four',
            userId: 'owner-a',
            pendingPrompt,
          }),
          'three',
        ),
      ).toBe(true);
      const afterRevoke = await mongoose.models.ChannelIdentity.findOne({ linkId: 'link' })
        .select('+pendingPrompt')
        .lean();
      expect(afterRevoke?.state).toBe('revoked');
      expect(afterRevoke).not.toHaveProperty('pendingPrompt');
      expect(afterRevoke).not.toHaveProperty('pendingPromptMeta');
    }));
});
