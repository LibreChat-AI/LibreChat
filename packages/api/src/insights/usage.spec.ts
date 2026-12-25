import express from 'express';
import request from 'supertest';
import { SystemRoles } from 'librechat-data-provider';
import { createUsageHandler } from './usage';

function fixture() {
  const app = express();
  const settings = { usageStats: true, insights: true };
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
  const handler = createUsageHandler({
    isInsightsEnabled: () => false,
    resolveUsageItem: async ({ ownerId }) => (!ownerId || ownerId === 'owner' ? item : null),
    getItemUsage: async () => totals,
    getUsageSince: async (_tenantId, now = new Date(), kind) => (kind ? now : new Date(0)),
    getToolResults,
    getUsageSections: async () => [],
    getUsageComparison: async () => ({ page: 1, items: [], hasMore: false }),
  });
  app.get('/:view', (req, res) =>
    handler(
      Object.assign(req, {
        user: viewer,
        config: { interfaceConfig: settings },
      }) as Parameters<typeof handler>[0],
      res,
    ),
  );
  return { client: request(app), viewer, totals, settings, getToolResults };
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
