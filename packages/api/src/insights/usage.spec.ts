import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { fork } from 'node:child_process';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import {
  SystemRoles,
  agentsEndpointSchema,
  PrincipalType,
  PrincipalModel,
  ResourceType,
  PermissionBits,
} from 'librechat-data-provider';
import type { AppConfig, UsageMethods } from '@librechat/data-schemas';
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

  it('keeps failures on different servers separate even with a common suffix', async () => {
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
});
