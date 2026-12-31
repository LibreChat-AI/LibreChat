import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import {
  SystemRoles,
  agentsEndpointSchema,
  PrincipalType,
  PermissionBits,
} from 'librechat-data-provider';
import type { AppConfig, UsageMethods } from '@librechat/data-schemas';
import { createInsightsAccessResolver } from './access';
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
  const editor = { use: true, edit: false, manage: false };
  const handler = createUsageHandler({
    isInsightsEnabled: () => false,
    resolveAccess: createInsightsAccessResolver({
      isInsightsEnabled: () => true,
      getAgents: async (filter) =>
        filter.tenantId === 'other'
          ? []
          : [{ _id: new Types.ObjectId(), id: 'agent_a', name: 'Support helper' }],
      getUserPrincipals: async ({ userId }) => [
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.PUBLIC },
        ...(userId === 'group'
          ? [{ principalType: PrincipalType.GROUP, principalId: 'team' }]
          : []),
        ...(userId === 'role'
          ? [{ principalType: PrincipalType.ROLE, principalId: 'analyst' }]
          : []),
      ],
      getRoleByName: async () => ({ permissions: { AGENTS: { USE: editor.use } } }),
      getEffectivePermissions: async () =>
        PermissionBits.VIEW | (editor.edit ? PermissionBits.EDIT : 0),
      hasCapabilityForPrincipals: async ({ capability }) =>
        capability === 'manage:agents' && editor.manage,
      findAccessibleResources: async (principals, _type, required, ids) => {
        const granted = principals.some(
          ({ principalType, principalId }) =>
            principalType === PrincipalType.PUBLIC ||
            ['team', 'analyst', 'viewer'].includes(String(principalId)),
        );
        const bits = PermissionBits.VIEW | (granted ? PermissionBits.VIEW_INSIGHTS : 0);
        return (bits & required) === required ? ids : [];
      },
    }),
    resolveUsageItem: async ({ ownerId }) => (!ownerId || ownerId === 'owner' ? item : null),
    getItemUsage: async () => totals,
    getUsageSince: async (_tenantId, now = new Date(), kind) => (kind ? now : new Date(0)),
    getToolResults,
    getUsageCalls,
    getUsageSections: async ({ agentId }) =>
      agentId === 'agent_a' ? [{ ...totals, kind: 'agent', items: [] }] : [],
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
  return { client, viewer, totals, settings, toolRating, getToolResults, getUsageCalls, editor };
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

it.each(['sections', 'tools', 'fixes'])(
  'checks live agent access on /%s before reporting',
  async (view) => {
    const { client, viewer, settings } = fixture();
    const url = '/' + view + '?days=7&scope=agents&agentIds=';
    for (const id of [
      'owner',
      'viewer',
      'use-only',
      'stranger',
      'admin',
      'group',
      'role',
      'revoked',
    ]) {
      viewer.id = id;
      viewer.role = id === 'admin' ? SystemRoles.ADMIN : SystemRoles.USER;
      const allowed = ['admin', 'viewer', 'group', 'role'].includes(id);
      const result = await client.get(url + 'agent_a').expect(allowed ? 200 : 403);
      const missing = await client.get(url + 'agent_missing').expect(403);
      if (!allowed) expect(result.text).toBe(missing.text);
      if (allowed && view === 'sections') {
        expect(result.body).toMatchObject([{ kind: 'agent', uses: 9 }]);
      }
      if (allowed && view === 'fixes') {
        expect(result.body.items).toMatchObject([{ tool: 'web_search', reason: 'rate' }]);
      }
    }
    viewer.id = 'viewer';
    await client.get(url + 'agent_a&agentIds=agent_b').expect(400);
    Object.assign(viewer, { tenantId: 'other' });
    await client.get(url + 'agent_a').expect(403);
    settings.usageStats = false;
    await client.get(url + 'agent_a').expect(404);
  },
);

it('offers the selected agent editor only while the viewer can open it', async () => {
  const { client, viewer, editor } = fixture();
  const report = async () =>
    (await client.get('/fixes?days=7&scope=agents&agentIds=agent_a').expect(200)).body;
  viewer.id = 'viewer';
  expect(await report()).toMatchObject({ canOpenAgent: false, items: [{ tool: 'web_search' }] });
  editor.edit = true;
  expect(await report()).toMatchObject({ canOpenAgent: true });
  editor.use = false;
  expect(await report()).toMatchObject({ canOpenAgent: false });
  editor.use = true;
  editor.edit = false;
  viewer.role = SystemRoles.ADMIN;
  expect(await report()).toMatchObject({ canOpenAgent: false });
  editor.manage = true;
  expect(await report()).toMatchObject({ canOpenAgent: true });
});
