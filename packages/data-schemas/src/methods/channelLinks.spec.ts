import mongoose from 'mongoose';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { ChannelIdentityRecord } from './channelIdentity';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { createChannelIdentityStorage } from './channelIdentity';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])('Slack link pages on %s', (topology) => {
  const tenantId = 'links-tenant';
  const scoped = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId }, run);
  const db = new mongoose.Mongoose();
  let server: MongoMemoryServer | MongoMemoryReplSet;
  let storage: ReturnType<typeof createChannelIdentityStorage>;
  const record = (userId: string, n: number, partition = tenantId): ChannelIdentityRecord => ({
    tenantId: partition,
    userId,
    linkId: `link-${userId}-${n}-${partition}`,
    revision: `rev-${n}`,
    state: 'active',
    ticketHash: `hash-${userId}-${n}-${partition}`,
    ticketExpiresAtMs: 1000,
    expiresAtMs: 2000,
    identity: {
      tenantId: partition,
      channelId: 'channel',
      channelRevision: 'one',
      teamId: n % 2 ? 'T1' : 'T2',
      externalUserId: `U${n}`,
      agentId: 'agent',
    },
  });
  beforeAll(async () => {
    server =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(server.getUri(), { autoIndex: false });
    createModels(db);
    storage = createChannelIdentityStorage(db);
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await server?.stop();
  });

  it('pages one owner by id, round-trips the cursor and excludes other owners and tenants', () =>
    scoped(async () => {
      const own = [1, 2, 3, 4, 5].map((n) => record('user-a', n));
      await db.models.ChannelIdentity.collection.insertMany([
        ...own,
        record('user-b', 1),
        { ...record('user-a', 9), identity: { ...record('user-a', 9).identity, provider: 'x' } },
      ]);
      await tenantStorage.run({ tenantId: 'other' }, () =>
        db.models.ChannelIdentity.collection.insertOne(record('user-a', 1, 'other')),
      );
      const seen: string[] = [];
      let after: string | undefined;
      for (let pages = 0; pages < 3; pages++) {
        const page = await storage.pageChannelLinks(tenantId, 'user-a', after, 2);
        expect(page.records[0]).not.toHaveProperty('_id');
        seen.push(...page.records.map((item) => item.linkId));
        if (pages < 2) expect(page.next).toMatch(/^[a-f0-9]{24}$/);
        else expect(page.next).toBeNull();
        after = page.next ?? undefined;
      }
      expect(seen).toEqual(own.map((item) => item.linkId));
      await expect(storage.pageChannelLinks(tenantId, 'user-a', 'nope', 2)).rejects.toThrow(
        TypeError,
      );
      await expect(storage.pageChannelLinks(tenantId, 'user-a', undefined, 0)).rejects.toThrow(
        TypeError,
      );
    }));

  it('reads active Slack team names in the caller tenant', () =>
    scoped(async () => {
      const workspace = (
        teamId: string,
        teamName: string,
        extra: Record<string, unknown> = {},
      ) => ({
        tenantId,
        workspaceId: `${teamId}-${teamName}`,
        appId: `A-${teamName}`,
        teamId,
        teamName,
        botUserId: 'B',
        status: 'active',
        revision: 'r',
        scopes: [],
        installOrder: 1,
        ...extra,
      });
      await createSlackWorkspaceModel(db).collection.insertMany([
        workspace('T1', 'Acme'),
        workspace('T2', 'Gone', { status: 'disconnected' }),
        workspace('T3', 'Other', { tenantId: 'other' }),
      ]);
      const names = await storage.readSlackTeamNames(tenantId, ['T1', 'T2', 'T3', 'T1']);
      expect([...names]).toEqual([['T1', 'Acme']]);
      expect(await storage.readSlackTeamNames(tenantId, [])).toEqual(new Map());
    }));
});
