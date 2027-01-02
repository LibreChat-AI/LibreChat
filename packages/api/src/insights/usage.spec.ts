import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { fork } from 'node:child_process';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import {
  SystemRoles,
  OTHER_TOOLS,
  Constants,
  agentsEndpointSchema,
  PrincipalType,
  PrincipalModel,
  ResourceType,
  PermissionBits,
} from 'librechat-data-provider';
import type { AppConfig, UsageMethods } from '@librechat/data-schemas';
import { recordTurnFallbackUsage, turnUsage } from '../agents/chat/usage';
import { usageServer, record } from './server.helper';
import { createUsageHandler } from './usage';

function fixture() {
  const app = express();
  const settings: { usageStats: boolean; insights: boolean | { fixes: { minCalls: number } } } = {
    usageStats: true,
    insights: true,
  };
  const toolRating = { enabled: false };
  const viewer = { id: 'owner', role: SystemRoles.USER };
  const item = { kind: 'skill' as const, itemId: 'copy', name: 'Copy' };
  const totals = {
    users: 4,
    uses: 9,
    failed: 0,
    lastUsed: '2026-01-01T10:00:00Z',
    daily: [{ date: '2026-01-01', uses: 9, failed: 0 }],
  };
  const getToolResults = jest.fn(async ({ page }: { page: number }) => ({
    items: [],
    page,
    hasMore: false,
  }));
  const at = [new Date('2026-01-01'), new Date('2026-01-02')];
  const getUsageCalls = jest.fn<
    ReturnType<UsageMethods['getUsageCalls']>,
    Parameters<UsageMethods['getUsageCalls']>
  >(async () => ({
    calls: [
      {
        agentId: 'agent_a',
        tool: 'web_search',
        uses: 20,
        rated: 0,
        first: at[0],
        misses: [{ field: 'rate', count: 6, days: at }],
      },
    ],
    agents: new Map([['agent_a', 'Support helper']]),
    servers: [],
  }));
  const handler = createUsageHandler({
    isInsightsEnabled: () => false,
    resolveAccess: async () => ({ enabled: false, scopes: [], agents: [] }),
    resolveUsageItem: async ({ ownerId }) => (!ownerId || ownerId === 'owner' ? item : null),
    getItemUsage: async () => totals,
    getUsageSince: async (_tenantId, now = new Date(), kind) => (kind ? now : new Date(0)),
    getToolResults,
    getUsageCalls,
    getUsageAgentTools: async () => ({ tools: [], skills: false, authoring: false }),
    getUsageSections: async () => [],
    getUsageComparison: async () => ({ page: 1, items: [], hasMore: false }),
  });
  app.get('/:view', (req, res) => {
    const config: Partial<AppConfig> = {
      interfaceConfig: settings,
      mcpConfig: { Tracker: { url: 'https://tracker.example.com/mcp' } },
      endpoints: { agents: agentsEndpointSchema.parse({ toolRating }) },
    };
    return handler(
      Object.assign(req, { user: viewer, config }) as Parameters<typeof handler>[0],
      res,
    );
  });
  const client = request(app);
  return { client, viewer, totals, settings, toolRating, getToolResults, getUsageCalls };
}

it('limits small audiences for owners only and rechecks access every time', async () => {
  const { client, viewer, totals } = fixture();
  const url = '/item?kind=skill&itemId=copy&days=30';
  const small = await client.get(url).expect(200);
  expect(small.body).toEqual({
    kind: 'skill',
    itemId: 'copy',
    name: 'Copy',
    uses: 9,
    users: 4,
    limited: true,
  });
  totals.users = 5;
  expect((await client.get(url)).body).toMatchObject({ ...totals, limited: false, partial: false });
  viewer.id = 'reader';
  await client.get(url).expect(404);
  totals.users = 1;
  viewer.role = SystemRoles.ADMIN;
  expect((await client.get(url)).body).toMatchObject({ ...totals, limited: false, partial: false });
});

it('requires usage and all-activity administrator access and bounds the comparison period', async () => {
  const { client, viewer, settings } = fixture();
  await client.get('/sections?days=30').expect(403);
  viewer.role = SystemRoles.ADMIN;
  settings.insights = false;
  await client.get('/comparison?days=30').expect(403);
  settings.insights = true;
  await client.get('/sections?days=7&scope=agents').expect(400);
  await client.get('/comparison?days=91').expect(400);
  expect((await client.get('/comparison?days=30').expect(200)).body).toEqual({
    items: [],
    page: 1,
    hasMore: false,
  });
  settings.usageStats = false;
  await client.get('/comparison?days=30').expect(404);
  await client.get('/item?kind=skill&itemId=copy&days=7').expect(404);
});

it('allows bounded dashboard dates on item reports only for all-activity admins', async () => {
  const { client, viewer } = fixture();
  const to = new Date().toISOString();
  const query = { kind: 'skill', itemId: 'copy', fromTimestamp: to, toTimestamp: to };
  await client.get('/item').query(query).expect(403);
  viewer.role = SystemRoles.ADMIN;
  const report = await client.get('/item').query(query).expect(200);
  expect(report.body).toMatchObject({ limited: false, uses: 9, users: 4 });
  await client
    .get('/item')
    .query({ ...query, days: 7 })
    .expect(400);
  await client
    .get('/item')
    .query({ ...query, fromTimestamp: new Date(0).toISOString() })
    .expect(400);
});

it('shows tool results to all-activity admins of the tenant, and says since when they are counted', async () => {
  const { client, viewer, settings, getToolResults } = fixture();
  await client.get('/tools?days=30').expect(403);
  Object.assign(viewer, { role: SystemRoles.ADMIN, tenantId: 'tenant-1' });
  await client.get('/tools?days=30&order=desc').expect(400);
  await client.get('/tools?days=30&kind=mcp').expect(400);
  const report = await client.get('/tools?days=30&page=2&order=share').expect(200);
  expect(report.body).toEqual({ items: [], page: 2, hasMore: false, partial: true });
  expect(getToolResults).toHaveBeenCalledTimes(1);
  expect(getToolResults).toHaveBeenCalledWith(
    expect.objectContaining({ tenantId: 'tenant-1', page: 2, order: 'share' }),
  );
  settings.usageStats = false;
  await client.get('/tools?days=30').expect(404);
});

it('shows what to fix to all-activity admins of the tenant, by the rules that are set', async () => {
  const { client, viewer, settings, toolRating, getUsageCalls } = fixture();
  await client.get('/fixes?days=30').expect(403);
  Object.assign(viewer, { role: SystemRoles.ADMIN, tenantId: 'tenant-1' });
  await client.get('/fixes?days=30&page=2').expect(400);
  await client.get('/fixes').expect(400);
  expect(getUsageCalls).not.toHaveBeenCalled();
  const fix = {
    reason: 'rate',
    tool: 'web_search',
    count: 6,
    calls: 20,
    tools: 1,
    agents: 1,
    every: false,
  };
  const report = await client.get('/fixes?days=30').expect(200);
  expect(report.body).toEqual({ items: [fix], checked: false, partial: true });
  expect(getUsageCalls).toHaveBeenCalledWith(
    expect.objectContaining({ tenantId: 'tenant-1', configured: ['Tracker'] }),
  );
  const today = { fromTimestamp: new Date().toISOString(), toTimestamp: new Date().toISOString() };
  const short = await client.get('/fixes').query(today).expect(200);
  expect(short.body).toMatchObject({ minDays: 2 });
  settings.insights = { fixes: { minCalls: 7 } };
  toolRating.enabled = true;
  const strict = await client.get('/fixes?days=30').expect(200);
  expect(strict.body).toEqual({ items: [], checked: true, partial: true });
  settings.usageStats = false;
  await client.get('/fixes?days=30').expect(404);
});

describe('selected usage', () => {
  let mongo: MongoMemoryServer;
  const owner = new Types.ObjectId();
  const viewer = new Types.ObjectId();
  const member = new Types.ObjectId();
  const basic = new Types.ObjectId();
  const bits = PermissionBits.VIEW | PermissionBits.VIEW_INSIGHTS;
  const tenantId = 'one';
  const user = { id: String(viewer), tenantId, role: String(SystemRoles.USER) };
  const url = (view: string) => '/' + view + '?days=7&scope=agents&agentIds=';
  const revoke = () => mongoose.models.AclEntry.deleteOne({ principalId: viewer, tenantId });

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    createModels(mongoose);
    await tenantStorage.run({ tenantId }, () =>
      createMethods(mongoose).getRoleByName(SystemRoles.USER),
    );
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
  });
  beforeEach(async () => {
    await mongoose.models.ItemUsage.deleteMany({});
    await mongoose.models.AclEntry.deleteMany({});
    await mongoose.models.Agent.deleteMany({});
    await mongoose.models.Group.deleteMany({});
    const agent = await mongoose.models.Agent.create({
      tenantId,
      author: owner,
      id: 'agent_a',
      name: 'Support helper',
      provider: 'openai',
      model: 'test',
    });
    const group = await mongoose.models.Group.create({
      tenantId,
      name: 'Team',
      memberIds: [String(member)],
    });
    const grant = {
      tenantId,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      grantedBy: owner,
      permBits: bits,
    };
    await mongoose.models.AclEntry.create([
      { ...grant, principalType: PrincipalType.PUBLIC },
      {
        ...grant,
        principalType: PrincipalType.USER,
        principalModel: PrincipalModel.USER,
        principalId: viewer,
      },
      {
        ...grant,
        principalType: PrincipalType.USER,
        principalModel: PrincipalModel.USER,
        principalId: basic,
        permBits: PermissionBits.VIEW,
      },
      {
        ...grant,
        principalType: PrincipalType.GROUP,
        principalModel: PrincipalModel.GROUP,
        principalId: group._id,
      },
      {
        ...grant,
        principalType: PrincipalType.ROLE,
        principalModel: PrincipalModel.ROLE,
        principalId: 'analyst',
      },
    ]);
  });

  it.each(['sections', 'tools', 'fixes'])('checks live grants on /%s', async (view) => {
    const current = { ...user };
    const settings = { usageStats: true };
    const client = request(usageServer(current, settings));
    const read = () => client.get(url(view) + 'agent_a');
    const missing = await client.get(url(view) + 'agent_missing').expect(403);
    for (const id of [owner, basic, new Types.ObjectId()]) {
      current.id = String(id);
      expect((await read().expect(403)).text).toBe(missing.text);
    }
    for (const role of ['analyst', SystemRoles.ADMIN]) {
      current.role = role;
      await read().expect(200);
    }
    current.role = SystemRoles.USER;
    current.id = String(member);
    await read().expect(200);
    current.id = String(viewer);
    current.tenantId = 'other';
    await read().expect(403);
    current.tenantId = tenantId;
    await read().expect(200);
    await client.get(url(view) + 'agent_a&agentIds=agent_b').expect(400);
    await revoke();
    expect((await read().expect(403)).text).toBe(missing.text);
    settings.usageStats = false;
    await read().expect(404);
  });

  it("tool lists name the selected agent's own tools", async () => {
    const db = createMethods(mongoose);
    const agent = { tenantId, id: 'agent_a' };
    const saved = 'lookup_mcp_My_Server';
    const extra = ['read_mcp_Personal_mcp_My_Server', 'other_mcp_Extra'];
    const grant = await mongoose.models.AclEntry.findOne({ principalId: viewer }).lean();
    await mongoose.models.AclEntry.create({
      ...grant,
      _id: new Types.ObjectId(),
      principalId: owner,
      permBits: PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE | bits,
    });
    await mongoose.models.Agent.updateOne(agent, {
      tools: [saved],
      skills_enabled: true,
      skills_scope: 'all',
    });
    for (const [i, itemId] of [saved, ...extra].entries()) {
      for (let n = 0; n < 6; n++) {
        await db.recordItemUsage({
          tenantId,
          userId: user.id,
          kind: 'call',
          agentId: agent.id,
          secret: 'test',
          itemId,
          at: new Date(Date.now() - (1 + (n % 3)) * 86400000),
          cause: 'failed',
          fault: i ? 'network' : 'auth',
        });
      }
    }
    const read = async (person: typeof user, view: string) =>
      (
        await request(usageServer(person))
          .get(url(view) + agent.id)
          .expect(200)
      ).body.items;
    const admin = { ...user, role: SystemRoles.ADMIN };
    expect(await read(admin, 'tools')).toMatchObject(
      [saved, ...extra].sort().map((name) => ({ name, uses: 6, failed: 6 })),
    );
    expect(await read(admin, 'fixes')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool: 'lookup', reason: 'auth', count: 6 }),
        expect.objectContaining({ tool: 'other', reason: 'network', count: 6 }),
      ]),
    );
    for (const person of [user, { ...user, id: String(owner) }]) {
      expect(await read(person, 'tools')).toMatchObject([
        { name: OTHER_TOOLS, uses: 12, failed: 12 },
        { name: saved, uses: 6, failed: 6 },
      ]);
      expect(await read(person, 'fixes')).toEqual([
        { reason: 'other', count: 12, calls: 12 },
        expect.objectContaining({ tool: 'lookup', server: 'My_Server', reason: 'auth', count: 6 }),
      ]);
    }
    await mongoose.models.Agent.updateOne(agent, { tools: [] });
    expect(await read(user, 'tools')).toMatchObject([{ name: OTHER_TOOLS, uses: 18, failed: 18 }]);
    expect(await read(user, 'fixes')).toEqual([{ reason: 'other', count: 18, calls: 18 }]);
  });

  it('uses the saved server, action, skill and built-in selections for earlier calls', async () => {
    const db = createMethods(mongoose);
    const skill = new Types.ObjectId();
    const other = new Types.ObjectId();
    await mongoose.models.Skill.collection.insertMany([
      { _id: skill, tenantId, name: 'lookup', author: owner, allowedTools: ['find_mcp_Index'] },
      {
        _id: other,
        tenantId: 'two',
        name: 'prices',
        author: owner,
        allowedTools: ['read_mcp_Price'],
      },
    ]);
    const agentId = 'agent_a';
    await mongoose.models.Agent.updateOne(
      { tenantId, id: agentId },
      {
        tools: [
          'memory',
          'execute_code',
          Constants.mcp_all + Constants.mcp_delimiter + 'My Server',
          'lookup_action_data---test',
          'get_action_old',
        ],
        actions: ['data---test_action_act-1'],
        skills_enabled: true,
        skills_scope: 'selected',
        skills: [String(skill), String(other)],
      },
    );
    const saved = [
      'bash_tool',
      'set_memory',
      'lookup_action_data_test',
      'find_mcp_Index',
      'read_mcp_My_Server',
    ];
    for (const itemId of [
      ...saved,
      'read_mcp_Price',
      'get_action_old',
      'read_mcp_Extra_mcp_My_Server',
    ]) {
      await db.recordItemUsage({
        tenantId,
        userId: user.id,
        kind: 'call',
        agentId,
        secret: 'test',
        itemId,
      });
    }
    const result = await request(usageServer(user))
      .get(url('tools') + agentId)
      .expect(200);
    expect(result.body.items).toMatchObject([
      { name: OTHER_TOOLS, uses: 3 },
      ...saved.sort().map((name) => ({ name, uses: 1 })),
    ]);
  });

  it('returns the displayed model, people and conversation fields for one agent', async () => {
    const current = new Date(Date.now() - 86400000);
    const earlier = new Date(current.getTime() - 28 * 86400000);
    for (const [conversationId, createdAt, actor] of [
      ['current', current, viewer],
      ['earlier', earlier, member],
    ] as const) {
      const row = { tenantId, conversationId, createdAt, user: String(actor) };
      await mongoose.models.User.collection.insertOne({
        _id: actor,
        tenantId,
        name: conversationId,
        email: conversationId + '@example.com',
      });
      const { insertedId } = await mongoose.models.Message.collection.insertOne({
        ...row,
        messageId: conversationId,
        model: 'agent_a',
        tokenCount: 15,
        isCreatedByUser: actor === member,
      });
      await mongoose.models.Conversation.collection.insertOne({
        ...row,
        agent_id: 'agent_a',
        isTemporary: false,
        messages: [insertedId],
      });
    }
    const read = async (role: string) => {
      const client = request(usageServer({ ...user, role }));
      const query = '?scope=agents&agentIds=agent_a&range=7d';
      const dashboard = await client.get('/dashboard' + query).expect(200);
      const list = await client.get('/conversations' + query).expect(200);
      return { dashboard: dashboard.body, list: list.body };
    };
    const admin = await read(SystemRoles.ADMIN);
    expect(admin.dashboard.models).toMatchObject([{ totalTokens: 15 }]);
    expect(admin.dashboard.churnedUsers).toMatchObject([{ firstSeen: earlier.toISOString() }]);
    expect(admin.dashboard.topAgents).toMatchObject([{ id: 'agent_a' }]);
    expect(admin.list).toMatchObject({ total: 1, conversations: [{ agentId: 'agent_a' }] });

    const { dashboard, list } = await read(SystemRoles.USER);
    expect(dashboard.models).toEqual([{ model: 'Support helper', messages: 1, cost: null }]);
    expect(dashboard.topAgents).toEqual([]);
    expect(dashboard.churnedUsers).toMatchObject([
      { name: 'earlier', lastSeen: earlier.toISOString() },
    ]);
    expect(dashboard.churnedUsers[0]).not.toHaveProperty('firstSeen');
    expect(list).toEqual({
      pages: 1,
      conversations: [expect.objectContaining({ conversationId: 'current', totalTokens: 15 })],
    });
    expect(list.conversations[0]).not.toHaveProperty('agentId');
  });

  it('matches whole servers across delimiters in tool names and groups ambiguous calls', async () => {
    const agentId = 'agent_a';
    const db = createMethods(mongoose);
    const select = (server: string) =>
      mongoose.models.Agent.updateOne(
        { tenantId, id: agentId },
        { tools: [Constants.mcp_all + Constants.mcp_delimiter + server] },
      );
    const name = 'gitlab-get_mcp_server_version_mcp_gitlab';
    const overlap = 'search_mcp_a_mcp_gitlab';
    const seed = async (itemId: string) => {
      for (let n = 0; n < 6; n++) {
        await db.recordItemUsage({
          tenantId,
          agentId,
          userId: user.id,
          kind: 'call',
          secret: 'test',
          itemId,
          at: new Date(Date.now() - (1 + (n % 3)) * 86400000),
          cause: 'failed',
          fault: 'auth',
        });
      }
    };
    await seed(name);
    await seed(overlap);
    const add = (serverName: string, tenant = tenantId) =>
      mongoose.models.MCPServer.create({ tenantId: tenant, author: owner, config: {}, serverName });
    await add('a mcp gitlab');
    await add('server_version_mcp_gitlab', 'two');
    const config = { gitlab: { url: 'https://example.com/mcp' } };
    const read = async (view: string, configured: AppConfig['mcpConfig'] = config) =>
      (
        await request(usageServer(user, undefined, configured))
          .get(url(view) + agentId)
          .expect(200)
      ).body.items;
    await select('gitlab');
    expect(await read('tools')).toMatchObject([
      { name: OTHER_TOOLS, uses: 6 },
      { name, uses: 6 },
    ]);
    expect(await read('fixes')).toEqual(
      expect.arrayContaining([
        { reason: 'other', count: 6, calls: 6 },
        expect.objectContaining({
          tool: 'gitlab-get_mcp_server_version',
          server: 'gitlab',
          count: 6,
        }),
      ]),
    );
    await select('a mcp gitlab');
    expect(await read('tools')).toMatchObject([{ name: OTHER_TOOLS, uses: 12 }]);
    expect(await read('fixes')).toEqual([{ reason: 'other', count: 12, calls: 12 }]);
    expect(await read('tools', {})).toMatchObject([
      { name: OTHER_TOOLS, uses: 6 },
      { name: overlap, uses: 6 },
    ]);
    expect(await read('fixes', {})).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool: 'search', server: 'a_mcp_gitlab', count: 6 }),
      ]),
    );

    const lookup = 'lookup_mcp_mcp_Library';
    await seed(lookup);
    await select('Library');
    await add('Library');
    expect(await read('tools')).toMatchObject([
      { name: OTHER_TOOLS, uses: 12 },
      { name: lookup, uses: 6 },
    ]);
    expect(await read('fixes')).toContainEqual(
      expect.objectContaining({ tool: 'lookup_mcp', server: 'Library', count: 6 }),
    );
    await add('mcp_Library');
    expect(await read('tools')).toMatchObject([{ name: OTHER_TOOLS, uses: 18 }]);
    expect(await read('fixes')).toEqual([{ reason: 'other', count: 18, calls: 18 }]);
  });

  it('shows selected run totals and adds daily detail at five users', async () => {
    const read = async (person = user) =>
      (
        await request(usageServer(person))
          .get(url('sections') + 'agent_a')
          .expect(200)
      ).body[0];
    for (let uses = 1; uses <= 4; uses++) {
      await record(String(new Types.ObjectId()));
      expect(await read()).toEqual({ kind: 'agent', uses, limited: true });
    }
    expect(await read({ ...user, role: SystemRoles.ADMIN })).toMatchObject({
      users: 4,
      uses: 4,
      lastUsed: expect.any(String),
    });
    await record(user.id);
    expect(await read()).toEqual({
      kind: 'agent',
      uses: 5,
      failed: 0,
      daily: [{ date: expect.any(String), uses: 5 }],
    });
  });

  it('keeps failures on different servers separate even with a common suffix', async () => {
    await mongoose.models.Agent.updateOne(
      { tenantId, id: 'agent_a' },
      { tools: ['search_mcp_East_mcp_Library', 'search_mcp_West_mcp_Library'] },
    );
    const db = createMethods(mongoose);
    const client = request(usageServer(user));
    const read = async () => (await client.get(url('fixes') + 'agent_a').expect(200)).body.items;
    const miss = (name: string, days: number) =>
      db.recordItemUsage({
        tenantId,
        userId: user.id,
        kind: 'call',
        agentId: 'agent_a',
        secret: 'test',
        itemId: 'search_mcp_' + name,
        at: new Date(Date.now() - days * 86400000),
        cause: 'failed',
        fault: 'auth',
      });
    for (const name of ['East_mcp_Library', 'West_mcp_Library']) {
      await mongoose.models.MCPServer.create({
        tenantId,
        author: owner,
        config: {},
        serverName: name.replace('_mcp_', ' mcp '),
      });
      for (const day of [1, 2, 3]) await miss(name, day);
    }
    expect(await read()).toEqual([]);
    await miss('East_mcp_Library', 1);
    await miss('East_mcp_Library', 2);
    expect(await read()).toMatchObject([{ server: 'East_mcp_Library', tool: 'search', count: 5 }]);
  });

  it('only links the editor with both edit and use access', async () => {
    const client = request(usageServer(user));
    const read = async () =>
      (await client.get(url('fixes') + 'agent_a').expect(200)).body.canOpenAgent;
    const use = (enabled: boolean) =>
      mongoose.models.Role.updateOne(
        { name: SystemRoles.USER, tenantId },
        { $set: { 'permissions.AGENTS.USE': enabled } },
      );
    await use(true);
    expect(await read()).toBe(false);
    await mongoose.models.AclEntry.updateOne(
      { principalId: viewer },
      { $set: { permBits: bits | PermissionBits.EDIT } },
    );
    expect(await read()).toBe(true);
    await use(false);
    expect(await read()).toBe(false);
  });

  it('shares each write once and sees revocation across two server processes', async () => {
    const local = request(usageServer(user));
    const child = fork(path.join(__dirname, 'server.helper.ts'), [mongo.getUri(), user.id], {
      execArgv: ['-r', 'ts-node/register/transpile-only', '-r', 'tsconfig-paths/register'],
      env: {
        ...process.env,
        TS_NODE_PROJECT: path.join(__dirname, '../../tsconfig.json'),
        TS_NODE_BASEURL: '.',
        TS_NODE_COMPILER_OPTIONS: JSON.stringify({
          module: 'NodeNext',
          allowJs: false,
          moduleResolution: 'NodeNext',
        }),
      },
    });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        child.once('message', resolve);
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error('Server exited with ' + code)));
      });
      const remote = request('http://127.0.0.1:' + port);
      const pathName = url('sections') + 'agent_a';
      expect((await local.get(pathName).expect(200)).body[0].uses).toBe(1);
      await record(user.id);
      expect((await remote.get(pathName).expect(200)).body[0].uses).toBe(2);
      await revoke();
      await remote.get(pathName).expect(403);
    } finally {
      child.kill();
    }
  }, 30000);

  it.each(['agent_root', null])(
    'counts an estimated answer once with initial agent %s',
    async (initial) => {
      await Promise.all([
        mongoose.models.Conversation.deleteMany({}),
        mongoose.models.Message.deleteMany({}),
        mongoose.models.Transaction.deleteMany({}),
      ]);
      const db = createMethods(mongoose);
      const payer = new Types.ObjectId().toString();
      const conversationId = 'estimate-' + payer;
      const messageId = 'response-' + payer;
      const createdAt = new Date();
      const row = { tenantId, user: payer, conversationId, createdAt };
      const { insertedId } = await mongoose.models.Message.collection.insertOne({
        ...row,
        messageId,
        model: 'agent_a',
        tokenCount: 5,
        isCreatedByUser: false,
      });
      await mongoose.models.Conversation.collection.insertOne({
        ...row,
        initial_agent_id: initial,
        agent_id: 'agent_a',
        messages: [insertedId],
      });
      const outsider = new Types.ObjectId();
      for (const [id, principalId] of [
        ['agent_root', basic],
        ['agent_other', outsider],
      ] as const) {
        const agent = await mongoose.models.Agent.create({
          id,
          tenantId,
          author: owner,
          name: id,
          provider: 'openai',
          model: 'test',
        });
        await mongoose.models.AclEntry.create({
          tenantId,
          principalId,
          principalType: PrincipalType.USER,
          principalModel: PrincipalModel.USER,
          resourceType: ResourceType.AGENT,
          resourceId: agent._id,
          grantedBy: owner,
          permBits: bits,
        });
      }
      const turn = turnUsage({
        user: payer,
        conversationId,
        responseMessageId: messageId,
        options: {
          agent: { id: 'agent_a' },
          req: {
            user: {
              ...user,
              _id: user.id,
              provider: 'local',
              email: 'demo@example.com',
              emailVerified: true,
            },
            config: { interfaceConfig: { usageStats: true } },
          },
          endpointTokenConfig: { example: { prompt: 1, completion: 2 } },
        },
      });
      await tenantStorage.run({ tenantId }, () =>
        recordTurnFallbackUsage(db, turn, {
          model: 'example',
          promptTokens: 10,
          completionTokens: 5,
        }),
      );
      const read = async (principal: Types.ObjectId, agent?: string, status = 200) =>
        (
          await request(usageServer({ ...user, id: String(principal) }))
            .get('/dashboard?scope=agents' + (agent ? '&agentIds=' + agent : ''))
            .expect(status)
        ).body;
      const selected = await read(viewer, 'agent_a');
      expect(selected.summary).toMatchObject({
        totalCost: 0.00002,
        totalTokens: 15,
        totalConversations: 0,
      });
      expect(selected.models).toEqual([{ model: 'example', messages: 1, cost: 0.00002 }]);
      const combined = await db.getInsights({
        tenantId,
        scope: 'agents',
        agentIds: ['agent_root', 'agent_a'],
      });
      expect(combined.summary.totalCost).toBe(0.00002);
      const root = await read(basic);
      const other = await read(outsider);
      expect(root.summary.totalCost).toBe(initial ? 0.00002 : null);
      expect(other.summary.totalCost).toBeNull();
      expect(other.models).toEqual([]);
      await read(basic, 'agent_a', 403);
      await read(outsider, 'agent_a', 403);
      // Compare the same bill without executor metadata, as stored before attribution.
      await mongoose.models.Transaction.collection.updateMany(
        { tenantId, messageId },
        { $unset: { agentId: 1 } },
      );
      for (const [principal, tagged] of [
        [basic, root],
        [outsider, other],
      ] as const) {
        const legacy = await read(principal);
        expect(tagged.summary).toEqual(legacy.summary);
        expect(tagged.models).toEqual(legacy.models);
        expect(tagged.topAgents).toEqual(legacy.topAgents);
      }
    },
  );
});
