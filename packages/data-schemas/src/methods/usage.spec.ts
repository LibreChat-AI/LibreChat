import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType, PermissionBits } from 'librechat-data-provider';
import { createMCPServerModel } from '~/models/mcpServer';
import { createAclEntryModel } from '~/models/aclEntry';
import { OWNER_ACL_PERMISSION_BITS } from './aclEntry';
import { tenantStorage } from '~/config/tenantContext';
import { createAgentModel } from '~/models/agent';
import { createSkillModel } from '~/models/skill';
import { createUsageModel } from '~/models/usage';
import { createUsageMethods } from './usage';

let server: MongoMemoryServer;
const model = createUsageModel(mongoose);
const { recordItemUsage, getItemUsage, purgeItemUsage } = createUsageMethods(mongoose);
const item = { tenantId: 'one', kind: 'mcp', itemId: 'server' } as const;
const use = { ...item, secret: 'test-key', userId: 'account-a' };
const now = new Date('2100-01-01T00:00:00Z');
const query = { ...item, days: 7, now } as const;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  await model.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await model.deleteMany({});
});

it('counts concurrent calls in one row and keeps the latest timestamp on late delivery', async () => {
  const at = new Date(now.getTime() + 1000);
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => recordItemUsage({ ...use, at, failed: i % 2 === 0 })),
  );
  await recordItemUsage({ ...use, at: now });
  expect(await model.countDocuments()).toBe(1);
  expect(await getItemUsage({ ...query, now: at })).toEqual({
    users: 1,
    uses: 21,
    failed: 10,
    lastUsed: at.toISOString(),
    daily: [{ date: '2100-01-01', uses: 21, failed: 10 }],
  });
});

it('counts accounts once across UTC days and excludes expired buckets before TTL cleanup', async () => {
  const previous = new Date(now.getTime() - 1);
  await recordItemUsage({ ...use, at: previous });
  await recordItemUsage({ ...use, at: now });
  await recordItemUsage({ ...use, at: now, userId: 'account-b' });
  expect(await getItemUsage(query)).toMatchObject({
    users: 2,
    uses: 3,
    daily: [
      { date: '2099-12-31', uses: 1 },
      { date: '2100-01-01', uses: 2 },
    ],
  });
  const yesterday = { ...item, start: new Date('2099-12-31'), end: now, now };
  expect(await getItemUsage(yesterday)).toMatchObject({ users: 1, uses: 1 });
  const expiry = new Date('2100-03-31T00:00:00Z');
  expect(await model.findOne({ lastUsed: previous }).lean()).toMatchObject({ expiresAt: expiry });
  expect(await getItemUsage({ ...query, days: 90, now: expiry })).toMatchObject({ uses: 2 });
  expect(await getItemUsage({ ...query, days: 90, now: new Date('2100-04-01') })).toEqual({
    uses: 0,
    users: 0,
    failed: 0,
    lastUsed: null,
    daily: [],
  });
});

it('separates digests, reads and purges across tenants including the tenantless partition', async () => {
  for (const tenantId of ['one', 'two', undefined]) {
    await recordItemUsage({ ...use, tenantId, at: now });
  }
  const rows = await model.find().lean();
  expect(new Set(rows.map((row) => row.actor)).size).toBe(3);
  expect(JSON.stringify(rows)).not.toContain(use.userId);
  await tenantStorage.run({ tenantId: 'two' }, async () => {
    await expect(purgeItemUsage(item)).rejects.toThrow('Invalid item usage scope');
  });
  await purgeItemUsage({ ...item, tenantId: undefined });
  expect((await getItemUsage({ ...query, tenantId: undefined })).uses).toBe(0);
  expect((await getItemUsage(query)).uses).toBe(1);
  expect((await getItemUsage({ ...query, tenantId: 'two' })).uses).toBe(1);
});

it('honors shorter retention before TTL cleanup without extending an existing deadline', async () => {
  await recordItemUsage({ ...use, at: now, retentionDays: 1 });
  await recordItemUsage({ ...use, at: now });
  expect((await getItemUsage(query)).uses).toBe(2);
  const tomorrow = new Date('2100-01-02T00:00:00Z');
  expect((await getItemUsage({ ...query, now: tomorrow })).uses).toBe(0);
  expect(await model.countDocuments({ expiresAt: tomorrow })).toBe(1);
});

it('requires a current direct owner grant, even for the displayed author of a copy', async () => {
  const owner = new mongoose.Types.ObjectId();
  const copy = new mongoose.Types.ObjectId();
  const publisher = new mongoose.Types.ObjectId();
  const skills = createSkillModel(mongoose);
  const grants = createAclEntryModel(mongoose);
  const { resolveUsageItem } = createUsageMethods(mongoose);
  const request = {
    tenantId: 'one',
    configured: [],
    kind: 'skill' as const,
    itemId: String(copy),
    ownerId: String(owner),
  };
  await skills.collection.insertOne({
    _id: copy,
    tenantId: 'one',
    name: 'copy',
    author: publisher,
    marketplace: { listingId: new mongoose.Types.ObjectId() },
  });
  const grant = {
    principalType: PrincipalType.USER,
    resourceType: ResourceType.SKILL,
    resourceId: copy,
    tenantId: 'one',
  };
  await grants.collection.insertMany([
    { ...grant, principalId: publisher, permBits: PermissionBits.VIEW },
    { ...grant, principalId: owner, permBits: OWNER_ACL_PERMISSION_BITS },
  ]);
  expect(await resolveUsageItem(request)).toMatchObject({ name: 'copy' });
  expect(await resolveUsageItem({ ...request, ownerId: String(publisher) })).toBeNull();
  await grants.updateOne({ principalId: owner }, { $set: { expiredAt: new Date(0) } });
  expect(await resolveUsageItem(request)).toBeNull();
  await skills.updateOne({ _id: copy }, { $set: { deletingAt: new Date() } });
  expect(await resolveUsageItem({ ...request, ownerId: undefined })).toBeNull();
});

it('paginates live items, drops removed servers and counts accounts once across each section', async () => {
  const { getUsageComparison, getUsageSections } = createUsageMethods(mongoose);
  const scope = {
    tenantId: 'one',
    configured: ['a', 'b'],
    now,
    start: new Date('2099-12-26'),
    end: new Date('2100-01-02'),
    limit: 1,
  };
  const servers = ['a', 'b', 'b', 'gone', 'gone', 'gone'];
  for (const name of servers) {
    await recordItemUsage({ ...use, itemId: 'config:' + name, at: now });
  }
  await recordItemUsage({
    ...use,
    itemId: 'config:b',
    userId: 'second',
    at: new Date(now.getTime() - 1),
  });
  await recordItemUsage({ ...use, itemId: 'config:a', tenantId: 'two', at: now });
  const agents = createAgentModel(mongoose);
  await agents.collection.insertOne({ tenantId: 'one', id: 'agent_a', name: 'Analyst' });
  await recordItemUsage({ ...use, kind: 'agent', itemId: 'agent_a', at: now, failed: true });
  expect(await getUsageComparison({ ...scope, kind: 'mcp', page: 1 })).toMatchObject({
    items: [{ name: 'b', uses: 3, users: 2 }],
    hasMore: true,
  });
  expect(await getUsageComparison({ ...scope, kind: 'mcp', page: 2 })).toMatchObject({
    items: [{ name: 'a', uses: 1, users: 1 }],
    hasMore: false,
  });
  const result = await getUsageSections(scope);
  expect(result.find((row) => row.kind === 'mcp')).toMatchObject({
    uses: 4,
    users: 2,
    items: [{ name: 'b' }],
    daily: [{ uses: 1 }, { uses: 3 }],
  });
  expect(result.find((row) => row.kind === 'agent')).toMatchObject({
    uses: 1,
    failed: 1,
    items: [{ name: 'Analyst' }],
  });
});

it('keeps the earliest observed enablement across restarts without relying on item activity', async () => {
  const { updateUsageCoverage, getUsageSince } = createUsageMethods(mongoose);
  await updateUsageCoverage('one', now, 7);
  await updateUsageCoverage('one', new Date(now.getTime() + 1000), 7);
  expect(await getUsageSince('one')).toEqual(now);
  expect(await getUsageSince('one', new Date('2100-01-30T12:00:00Z'))).toEqual(
    new Date('2100-01-24T00:00:00Z'),
  );
  expect(await getUsageSince('two')).toBeNull();
  const expanded = new Date('2100-02-01T00:00:00Z');
  await updateUsageCoverage('one', expanded, 90);
  expect(await getUsageSince('one')).toEqual(expanded);
  await updateUsageCoverage('one', expanded, null);
  expect(await getUsageSince('one')).toBeNull();
  const resumed = new Date('2100-03-01T00:00:00Z');
  await updateUsageCoverage('one', resumed, 90);
  expect(await getUsageSince('one')).toEqual(resumed);
});

it('counts one user across batches of active skills without including pending deletions', async () => {
  const { getUsageSections } = createUsageMethods(mongoose);
  const skills = createSkillModel(mongoose);
  const docs = Array.from({ length: 102 }, (_, index) => ({
    _id: new mongoose.Types.ObjectId(),
    tenantId: 'one',
    name: 'skill-' + index,
    ...(index === 0 && { deletingAt: now }),
  }));
  await skills.collection.insertMany(docs);
  await model.collection.insertMany(
    docs.map(({ _id }) => ({
      tenantId: 'one',
      kind: 'skill',
      itemId: String(_id),
      actor: 'digest',
      uses: 1,
      failed: 0,
      lastUsed: now,
      day: now,
      expiresAt: new Date('2100-01-03'),
    })),
  );
  const sections = await getUsageSections({
    tenantId: 'one',
    configured: [],
    now,
    start: now,
    end: new Date('2100-01-02'),
    limit: 1,
  });
  const result = sections.find(({ kind }) => kind === 'skill');
  expect(result).toMatchObject({ users: 1, uses: 101, daily: [{ uses: 101 }] });
  expect(result?.items).toHaveLength(1);
});

it('stops promising coverage when shorter actor retention expires', async () => {
  const { updateUsageCoverage, getUsageSince, recordItemUsage } = createUsageMethods(mongoose);
  const tenantId = 'mixed';
  await updateUsageCoverage(tenantId, now, 90);
  const at = new Date('2100-01-02');
  await recordItemUsage({ ...use, tenantId, at, retentionDays: 7 });
  await updateUsageCoverage(tenantId, at, null);
  await updateUsageCoverage(tenantId, at, 90);
  await recordItemUsage({ ...use, tenantId, at, retentionDays: 7 });
  await updateUsageCoverage(tenantId, new Date('2100-01-05'), 90);
  expect(await getUsageSince(tenantId, new Date('2100-01-08'))).toEqual(at);
  expect(await getUsageSince(tenantId, new Date('2100-01-30'))).toEqual(new Date('2100-01-03'));
});

describe('tool results', () => {
  const tool = { ...use, kind: 'tool', itemId: 'lookup', at: now } as const;
  const report = {
    tenantId: 'one',
    start: now,
    end: new Date('2100-01-02'),
    now,
    limit: 10,
    page: 1,
    order: 'count',
  } as const;
  const names = ({ items }: { items: { name: string }[] }) => items.map(({ name }) => name);

  it('adds up the causes and leaves the other usage reports unchanged', async () => {
    const { getToolResults, getUsageComparison, getUsageSections } = createUsageMethods(mongoose);
    await recordItemUsage({ ...use, at: now });
    const scope = { ...report, order: 'desc', configured: ['server'] } as const;
    const before = [await getUsageComparison(scope), await getUsageSections(scope)];
    // Sent together, as for an MCP call and its tool, and one row for a person, tool and day.
    await recordItemUsage(
      tool,
      { ...tool, cause: 'failed' },
      { ...tool, cause: 'timeout' },
      { ...tool, cause: 'empty', uses: 0 },
    );
    await recordItemUsage({ ...tool, userId: 'account-b', cause: 'exit' });
    await recordItemUsage({ ...tool, userId: 'account-b', cause: 'unstarted' });
    await recordItemUsage({ ...tool, tenantId: 'two', cause: 'failed' });

    expect(await model.countDocuments({ kind: 'tool', tenantId: 'one' })).toBe(2);
    expect(await getToolResults(report)).toEqual({
      page: 1,
      hasMore: false,
      items: [
        {
          name: 'lookup',
          uses: 5,
          users: 2,
          failed: 1,
          timeout: 1,
          empty: 1,
          unstarted: 1,
          exit: 1,
        },
      ],
    });
    expect([await getUsageComparison(scope), await getUsageSections(scope)]).toEqual(before);
  });

  it('keeps the calls of an agent in one row for everyone, beside the reports', async () => {
    const { getToolResults, getUsageSections } = createUsageMethods(mongoose);
    const call = { ...tool, kind: 'call', agentId: 'agent_a' } as const;
    const scope = { ...report, order: 'desc', configured: ['server'] } as const;
    await recordItemUsage(tool);
    const before = [await getToolResults(report), await getUsageSections(scope)];
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        recordItemUsage(
          { ...call, userId: 'account-' + i, cause: 'failed', fault: 'auth' },
          { ...call, userId: 'account-' + i, agentId: undefined, cause: 'exit', fault: 'busy' },
        ),
      ),
    );
    await recordItemUsage({ ...call, uses: 0, ratings: { rated: 3, cut_off: 1 } });
    await recordItemUsage({ ...call, tenantId: 'two' });

    const rows = await model.find({ kind: 'call', tenantId: 'one' }).sort({ itemId: 1 }).lean();
    const shared = { tenantId: 'one', kind: 'call', actor: '', day: now, lastUsed: now };
    const kept = { _id: expect.anything(), __v: 0, expiresAt: new Date('2100-04-01') };
    expect(rows).toEqual([
      { ...shared, ...kept, itemId: '/lookup', uses: 20, failed: 0, exit: 20, busy: 20 },
      {
        ...shared,
        ...kept,
        itemId: 'agent_a/lookup',
        uses: 20,
        failed: 20,
        auth: 20,
        rated: 3,
        cut_off: 1,
      },
    ]);
    expect([await getToolResults(report), await getUsageSections(scope)]).toEqual(before);
  });

  it('adds up the calls by agent and tool, with the days of each kind of miss', async () => {
    const { getUsageCalls } = createUsageMethods(mongoose);
    const agents = createAgentModel(mongoose);
    const servers = createMCPServerModel(mongoose);
    const author = new mongoose.Types.ObjectId();
    const model = { provider: 'openai', model: 'any', author };
    await agents.create(
      { ...model, id: 'agent_caller', name: 'Support helper', tenantId: 'one' },
      { ...model, id: 'agent_other_tenant', name: 'Not yours', tenantId: 'two' },
    );
    await servers.create(
      ['one', 'two'].map((tenantId) => ({
        tenantId,
        author,
        config: {},
        serverName: tenantId === 'one' ? 'Data_mcp_Warehouse' : 'Warehouse',
      })),
    );
    const yesterday = new Date(now.getTime() - 86_400_000);
    const itemId = 'export_mcp_Data_mcp_Warehouse';
    const call = { ...tool, kind: 'call', itemId, agentId: 'agent_caller' } as const;
    await recordItemUsage({ ...call, at: yesterday });
    await recordItemUsage(
      { ...call, cause: 'failed', fault: 'auth' },
      { ...call, cause: 'timeout' },
      { ...call, at: yesterday, cause: 'timeout' },
      { ...call, uses: 0, ratings: { rated: 1, cut_off: 1 } },
      { ...call, agentId: 'agent_other_tenant', uses: 0, cause: 'timeout' },
      { ...call, tenantId: 'two', cause: 'timeout' },
      { ...call, at: new Date(now.getTime() - 10 * 86_400_000), cause: 'timeout' },
    );

    const { calls, ...rest } = await getUsageCalls({
      ...report,
      start: new Date(now.getTime() - 6 * 86_400_000),
      configured: ['Tracker'],
    });
    calls.sort((a, b) => a.agentId.localeCompare(b.agentId));
    calls[0].misses[0].days.sort((a, b) => a.getTime() - b.getTime());
    expect(calls).toEqual([
      {
        agentId: 'agent_caller',
        tool: itemId,
        uses: 4,
        rated: 1,
        first: yesterday,
        misses: [
          { field: 'timeout', count: 2, days: [yesterday, now] },
          { field: 'auth', count: 1, days: [now] },
          { field: 'cut_off', count: 1, days: [now] },
        ],
      },
      {
        agentId: 'agent_other_tenant',
        tool: itemId,
        uses: 0,
        rated: 0,
        first: null,
        misses: [{ field: 'timeout', count: 1, days: [now] }],
      },
    ]);
    const selected = await getUsageCalls({
      ...report,
      agentId: 'agent_caller',
      configured: ['Unrelated'],
    });
    expect(selected.servers).toEqual(['Data_mcp_Warehouse']);
    // Neither an agent nor a server of another tenant is named.
    expect(rest).toEqual({
      agents: new Map([['agent_caller', 'Support helper']]),
      servers: ['Tracker', 'Data_mcp_Warehouse'],
    });
  });

  it('sorts by count or by share, and puts tools with few calls last by share', async () => {
    const { getToolResults } = createUsageMethods(mongoose);
    const add = (itemId: string, uses: number, failed: number, exit = 0) =>
      model.collection.insertOne({
        tenantId: 'one',
        kind: 'tool',
        itemId,
        actor: 'digest',
        day: now,
        uses,
        failed,
        exit,
        lastUsed: now,
        expiresAt: new Date('2100-01-03'),
      });
    await add('busy', 1000, 30);
    await add('broken', 40, 20);
    await add('rare', 2, 2);
    await add('commands', 100, 0, 90);

    expect(names(await getToolResults(report))).toEqual(['busy', 'broken', 'rare', 'commands']);
    const share = { ...report, order: 'share' } as const;
    expect(names(await getToolResults(share))).toEqual(['broken', 'busy', 'commands', 'rare']);
    const second = await getToolResults({ ...share, limit: 3, page: 2 });
    expect(second).toMatchObject({ page: 2, hasMore: false, items: [{ name: 'rare' }] });
    expect(await getToolResults({ ...share, limit: 3 })).toMatchObject({ hasMore: true });
  });

  it('knows that tools, and the calls of agents, were counted later than the rest', async () => {
    const { updateUsageCoverage, getUsageSince } = createUsageMethods(mongoose);
    const tenantId = 'upgraded';
    await mongoose.models.UsageCoverage.collection.insertOne({
      tenantId,
      since: new Date('2099-12-20'),
      retentionDays: 90,
    });
    expect(await getUsageSince(tenantId, now, 'tool')).toBeNull();
    await updateUsageCoverage(tenantId, now, 90);
    await updateUsageCoverage(tenantId, new Date('2100-01-05'), 90);
    const today = new Date('2100-01-06');
    expect(await getUsageSince(tenantId, today, 'tool')).toEqual(now);
    expect(await getUsageSince(tenantId, today, 'call')).toEqual(now);
    await mongoose.models.UsageCoverage.collection.updateOne(
      { tenantId },
      { $unset: { calls: 1 } },
    );
    expect(await getUsageSince(tenantId, today, 'call')).toBeNull();
    expect(await getUsageSince(tenantId, today)).toEqual(new Date('2099-12-20'));
  });
});

it('ranks only calls belonging to the selected agent without inventing a user count', async () => {
  const { getToolResults, getUsageCalls } = createUsageMethods(mongoose);
  const call = {
    ...use,
    at: now,
    kind: 'call',
    agentId: 'agent_a',
    itemId: 'search',
    cause: 'failed',
    fault: 'auth',
  } as const;
  await recordItemUsage(
    call,
    { ...call, agentId: 'agent_ab', itemId: 'private' },
    { ...call, agentId: undefined, itemId: 'anonymous' },
    { ...call, tenantId: 'two', itemId: 'foreign' },
    { ...call, itemId: 'subagent' },
    { ...use, at: now, kind: 'tool', itemId: 'global' },
  );
  const window = {
    tenantId: 'one',
    agentId: 'agent_a',
    start: now,
    end: new Date('2100-01-02'),
    now,
  };
  const page = await getToolResults({ ...window, limit: 1, order: 'count', page: 1 });
  expect(page).toMatchObject({
    items: [{ name: 'search', failed: 1, users: null }],
    hasMore: false,
  });
  const { calls } = await getUsageCalls({ ...window, configured: [] });
  expect(calls).toMatchObject([
    { agentId: 'agent_a', tool: 'search', misses: [{ field: 'auth', count: 1 }] },
  ]);
});

it('distinguishes retained activity, calls without runs, pre-collection chats and no history', async () => {
  const { getUsageSections, updateUsageCoverage } = createUsageMethods(mongoose);
  const scope = {
    tenantId: 'history',
    agentId: 'agent_history',
    start: now,
    end: new Date('2100-01-02'),
    now,
    configured: [],
    limit: 5,
  };
  const read = async () => (await getUsageSections(scope))[0];
  await updateUsageCoverage(scope.tenantId, now, 90);
  expect((await read()).empty).toBe('unavailable');
  const run = { ...use, tenantId: scope.tenantId, kind: 'agent', itemId: scope.agentId } as const;
  await recordItemUsage({ ...run, at: new Date('2099-12-01'), retentionDays: 7 });
  // Once the worker's run has expired there may be no written thread left.
  expect((await read()).empty).toBe('unavailable');
  await mongoose.models.Conversation.collection.insertOne({
    user: 'one',
    tenantId: scope.tenantId,
    agent_id: scope.agentId,
    messages: [new mongoose.Types.ObjectId()],
    createdAt: new Date('2099-01-01'),
    updatedAt: now, // A rename today does not date the agent's work.
    conversationId: 'older',
    subagentThread: { parentConversationId: 'private' },
  });
  expect((await read()).empty).toBe('older');
  await recordItemUsage({ ...run, at: new Date('2099-12-31') });
  expect((await read()).empty).toBe('outside');
  await recordItemUsage({
    ...run,
    at: now,
    kind: 'call',
    itemId: 'search',
    agentId: scope.agentId,
  });
  expect((await read()).empty).toBeUndefined();
  await recordItemUsage({ ...run, at: now, failed: true });
  expect(await read()).toMatchObject({ kind: 'agent', uses: 1, failed: 1 });
});

it('recognizes activity outside retention after recording began', async () => {
  const { getUsageSections, updateUsageCoverage } = createUsageMethods(mongoose);
  const tenantId = 'short';
  const agentId = 'agent_expired';
  await updateUsageCoverage(tenantId, new Date('2099-01-01'), 7);
  await mongoose.models.Conversation.collection.insertOne({
    tenantId,
    agent_id: agentId,
    user: 'one',
    messages: [new mongoose.Types.ObjectId()],
    createdAt: new Date('2099-12-22'),
    conversationId: 'expired',
  });
  const [section] = await getUsageSections({
    tenantId,
    agentId,
    start: new Date('2099-12-01'),
    end: new Date('2100-01-02'),
    now,
    configured: [],
    limit: 5,
  });
  expect(section.empty).toBe('expired');
});
