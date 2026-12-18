import { ObjectId } from 'mongodb';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { getPrimaryE2EUser } from '../../../setup/users.mock';
import { uniqueAgentName } from '../agents.helpers';
import cleanupUser from '../../../setup/cleanupUser';
import { withMongo } from '../db';
import { getAccessToken, NEW_CHAT_PATH, requestJson } from '../helpers';

type AgentResponse = {
  id: string;
  _id?: string;
  name?: string;
};

const AGENT_BODY = {
  description: 'Agent used by model selector pinned-agent scenarios.',
  instructions: 'Respond deterministically for model selector pinned-agent scenarios.',
  provider: 'Mock Provider A',
  model: 'mock-model-a',
  model_parameters: {},
};

const modelTrigger = (page: Page) => page.getByRole('button', { name: 'Select a model' }).first();

async function loginAdmin(request: APIRequestContext): Promise<Record<string, string>> {
  const admin = getPrimaryE2EUser();
  const res = await request.post('/api/auth/login', {
    data: { email: admin.email, password: admin.password },
  });
  expect(res.ok()).toBeTruthy();
  const { token } = (await res.json()) as { token: string };
  expect(token).toBeTruthy();
  return { Authorization: `Bearer ${token}` };
}

async function createAgent(
  request: APIRequestContext,
  headers: Record<string, string>,
  name: string,
): Promise<AgentResponse> {
  const res = await request.post('/api/agents', {
    headers,
    data: { name, ...AGENT_BODY },
  });
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as AgentResponse;
}

async function grantViewAccess(agentIds: string[], viewerEmail: string): Promise<void> {
  await withMongo(async (db) => {
    const users = db.collection('users');
    const agents = db.collection('agents');
    const aclEntries = db.collection('aclentries');
    const viewer = await users.findOne({ email: viewerEmail });
    if (!viewer) {
      throw new Error(`Viewer user ${viewerEmail} not found`);
    }

    const viewerRole = await db.collection('accessroles').findOne({
      accessRoleId: 'agent_viewer',
    });
    const now = new Date();

    for (const agentId of agentIds) {
      const agent = await agents.findOne({ id: agentId });
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }
      const ownerAcl = await aclEntries.findOne({
        resourceType: 'agent',
        resourceId: agent._id,
        permBits: 15,
      });
      await aclEntries.insertOne({
        resourceType: 'agent',
        resourceId: agent._id,
        principalType: 'user',
        principalId: viewer._id,
        principalModel: 'User',
        permBits: viewerRole?.permBits ?? 1,
        ...(viewerRole?._id ? { roleId: viewerRole._id } : {}),
        ...(ownerAcl?.tenantId !== undefined ? { tenantId: ownerAcl.tenantId } : {}),
        grantedBy: ownerAcl?.principalId ?? viewer._id,
        createdAt: now,
        updatedAt: now,
      });
    }
  });
}

async function revokeViewAccess(agentId: string, viewerEmail: string): Promise<void> {
  await withMongo(async (db) => {
    const viewer = await db.collection('users').findOne({ email: viewerEmail });
    const agent = await db
      .collection('agents')
      .findOne({ id: agentId }, { projection: { _id: 1 } });
    if (viewer && agent) {
      await db.collection('aclentries').deleteMany({
        resourceType: 'agent',
        resourceId: agent._id,
        principalId: viewer._id,
      });
    }
  });
}

async function cleanupAgents(agentIds: string[]): Promise<void> {
  const ids = agentIds.filter(Boolean);
  if (ids.length === 0) {
    return;
  }
  await withMongo(async (db) => {
    const docs = await db
      .collection('agents')
      .find({ id: { $in: ids } }, { projection: { _id: 1 } })
      .toArray();
    const resourceIds = docs.map((doc) => doc._id as ObjectId);
    if (resourceIds.length > 0) {
      await db.collection('aclentries').deleteMany({ resourceId: { $in: resourceIds } });
    }
    await db.collection('agents').deleteMany({ id: { $in: ids } });
  });
}

async function setupViewerAccount(
  request: APIRequestContext,
  adminHeaders: Record<string, string>,
  suffix: string,
) {
  const roleName = `pinned-viewer-${suffix}`;
  const viewer = {
    email: `pinned-viewer-${suffix}@example.com`,
    name: `Pinned Viewer ${suffix}`,
    password: 'securepassword456',
  };

  const createdRole = await request.post('/api/admin/roles', {
    headers: adminHeaders,
    data: { name: roleName },
  });
  expect(createdRole.status()).toBe(201);

  const [agentsPerm, marketplacePerm] = await Promise.all([
    request.put(`/api/roles/${roleName}/agents`, {
      headers: adminHeaders,
      data: { USE: true, CREATE: false, SHARED_GLOBAL: false },
    }),
    request.put(`/api/roles/${roleName}/marketplace`, {
      headers: adminHeaders,
      data: { USE: true },
    }),
  ]);
  expect(agentsPerm.status()).toBe(200);
  expect(marketplacePerm.status()).toBe(200);

  const registered = await request.post('/api/auth/register', {
    data: {
      email: viewer.email,
      name: viewer.name,
      password: viewer.password,
      confirm_password: viewer.password,
    },
  });
  expect(registered.ok()).toBeTruthy();

  await withMongo(async (db) => {
    await db.collection('users').updateOne({ email: viewer.email }, { $set: { role: roleName } });
  });

  return { roleName, viewer };
}

async function openViewerPage(
  browser: Browser,
  hostPage: Page,
  baseURL: string,
  viewer: { email: string; password: string },
) {
  const prefersDark = await hostPage.evaluate(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
  const context = await browser.newContext({
    baseURL,
    locale: 'en-US',
    storageState: { cookies: [], origins: [] },
    viewport: hostPage.viewportSize() ?? { width: 1280, height: 800 },
    colorScheme: prefersDark ? 'dark' : 'light',
  });
  const viewerPage = await context.newPage();
  await viewerPage.goto('/login', { timeout: 30_000 });
  await viewerPage.getByLabel('Email').fill(viewer.email);
  await viewerPage.getByLabel('Password').fill(viewer.password);
  await viewerPage.getByTestId('login-button').click();
  await viewerPage.waitForURL(/\/c\/new/, { timeout: 30_000 });
  return { context, page: viewerPage };
}

async function setAgentFavorites(page: Page, agentIds: string[]): Promise<void> {
  const token = await getAccessToken(page);
  await requestJson(page, {
    path: '/api/user/settings/favorites',
    token,
    method: 'POST',
    body: { favorites: agentIds.map((agentId) => ({ agentId })) },
  });
}

async function openAgentsSubmenu(page: Page) {
  await modelTrigger(page).click();
  const agentsEntry = page.locator('#endpoint-agents-menu');
  await expect(agentsEntry).toBeVisible({ timeout: 15_000 });
  await agentsEntry.click();
  const submenu = page
    .getByRole('listbox')
    .filter({ has: page.getByRole('option', { name: 'Marketplace', exact: true }) });
  await expect(submenu).toBeVisible({ timeout: 15_000 });
  return submenu;
}

test.describe('model selector pinned agents', () => {
  test('pinned view-only agent lists, searches, selects, and unpins cleanly @scenario:pinned-view-only-agent-lists-searches-selects-and-unpins', async ({
    browser,
    page,
    playwright,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for model selector pinned-agent tests');
    }

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const pinnedName = uniqueAgentName('Study Tutor');
    const unpinnedName = uniqueAgentName('Writing Coach');
    const api = await playwright.request.newContext({ baseURL });
    const createdAgentIds: string[] = [];
    let adminHeaders: Record<string, string> = {};
    let roleName = '';
    let viewerEmail = '';
    let viewerContext: Awaited<ReturnType<Browser['newContext']>> | undefined;

    try {
      adminHeaders = await loginAdmin(api);
      const pinnedAgent = await createAgent(api, adminHeaders, pinnedName);
      const unpinnedAgent = await createAgent(api, adminHeaders, unpinnedName);
      createdAgentIds.push(pinnedAgent.id, unpinnedAgent.id);

      const account = await setupViewerAccount(api, adminHeaders, suffix);
      roleName = account.roleName;
      viewerEmail = account.viewer.email;
      await grantViewAccess([pinnedAgent.id, unpinnedAgent.id], viewerEmail);

      const session = await openViewerPage(browser, page, baseURL, account.viewer);
      viewerContext = session.context;
      const viewerPage = session.page;

      await setAgentFavorites(viewerPage, [pinnedAgent.id]);
      await viewerPage.goto(NEW_CHAT_PATH, { timeout: 30_000 });

      const submenu = await openAgentsSubmenu(viewerPage);
      const pinnedOption = submenu.getByRole('option', { name: pinnedName });
      await expect(pinnedOption).toBeVisible({ timeout: 15_000 });
      await expect(submenu.getByRole('option', { name: unpinnedName })).toHaveCount(0);

      // Select the pinned view-only agent and confirm the trigger resolves its name.
      await pinnedOption.click();
      await expect(modelTrigger(viewerPage)).toContainText(pinnedName, { timeout: 15_000 });

      // Search in the top model selector search bar: pinned matches, unpinned stays out.
      await modelTrigger(viewerPage).click();
      const search = viewerPage.locator('#model-search');
      await expect(search).toBeVisible();
      await search.fill(pinnedName);
      await expect(viewerPage.getByRole('option', { name: pinnedName })).toBeVisible({
        timeout: 15_000,
      });
      await search.fill(unpinnedName);
      await expect(viewerPage.getByRole('listbox').getByRole('alert')).toHaveText(/no results/i, {
        timeout: 15_000,
      });
      await search.fill('');
      await expect(viewerPage.locator('#endpoint-agents-menu')).toBeVisible({ timeout: 15_000 });
      /* Clearing the search makes the pinned row active, and a truncated name opens its tooltip,
       * which the first Escape dismisses before the next closes the menu. */
      await expect(async () => {
        await viewerPage.keyboard.press('Escape');
        await expect(viewerPage.locator('#endpoint-agents-menu')).toBeHidden({ timeout: 1_000 });
      }).toPass({ timeout: 15_000 });

      // Unpin from the Agents submenu and confirm the row disappears without a broken entry.
      const submenuAfter = await openAgentsSubmenu(viewerPage);
      const pinnedRow = submenuAfter.getByRole('option', { name: pinnedName });
      await expect(pinnedRow).toBeVisible({ timeout: 15_000 });
      await pinnedRow.locator('button[aria-label="Unpin"]').click();
      await expect(submenuAfter.getByRole('option', { name: pinnedName })).toHaveCount(0, {
        timeout: 15_000,
      });
      await expect(submenuAfter.getByRole('option')).toHaveCount(1);
      await expect(
        submenuAfter.getByRole('option', { name: 'Marketplace', exact: true }),
      ).toBeVisible();
    } finally {
      await viewerContext?.close().catch(() => undefined);
      await cleanupAgents(createdAgentIds);
      if (viewerEmail) {
        await cleanupUser({ email: viewerEmail, name: '', password: '' }).catch(() => undefined);
      }
      if (roleName) {
        await api
          .delete(`/api/admin/roles/${roleName}`, { headers: adminHeaders })
          .catch(() => undefined);
      }
      await api.dispose();
    }
  });

  test('revoked or deleted pinned agent leaves no broken entry in the model selector @scenario:revoked-or-deleted-pinned-agent-leaves-no-broken-entry', async ({
    browser,
    page,
    playwright,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for model selector pinned-agent tests');
    }

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const revokedName = uniqueAgentName('Revoked Tutor');
    const deletedName = uniqueAgentName('Deleted Tutor');
    const api = await playwright.request.newContext({ baseURL });
    const createdAgentIds: string[] = [];
    let adminHeaders: Record<string, string> = {};
    let roleName = '';
    let viewerEmail = '';
    let viewerContext: Awaited<ReturnType<Browser['newContext']>> | undefined;

    try {
      adminHeaders = await loginAdmin(api);
      const revokedAgent = await createAgent(api, adminHeaders, revokedName);
      const deletedAgent = await createAgent(api, adminHeaders, deletedName);
      createdAgentIds.push(revokedAgent.id, deletedAgent.id);

      const account = await setupViewerAccount(api, adminHeaders, suffix);
      roleName = account.roleName;
      viewerEmail = account.viewer.email;
      await grantViewAccess([revokedAgent.id, deletedAgent.id], viewerEmail);

      const session = await openViewerPage(browser, page, baseURL, account.viewer);
      viewerContext = session.context;
      const viewerPage = session.page;

      await setAgentFavorites(viewerPage, [revokedAgent.id, deletedAgent.id]);
      await revokeViewAccess(revokedAgent.id, viewerEmail);
      await cleanupAgents([deletedAgent.id]);

      await viewerPage.goto(NEW_CHAT_PATH, { timeout: 30_000 });
      const submenu = await openAgentsSubmenu(viewerPage);

      await expect(submenu.getByRole('option', { name: revokedName })).toHaveCount(0);
      await expect(submenu.getByRole('option', { name: deletedName })).toHaveCount(0);
      await expect(submenu.getByRole('option', { name: revokedAgent.id })).toHaveCount(0);
      await expect(submenu.getByRole('option', { name: deletedAgent.id })).toHaveCount(0);
      await expect(submenu.getByRole('option')).toHaveCount(1);
      await expect(submenu.getByRole('option', { name: 'Marketplace', exact: true })).toBeVisible();
    } finally {
      await viewerContext?.close().catch(() => undefined);
      await cleanupAgents(createdAgentIds);
      if (viewerEmail) {
        await cleanupUser({ email: viewerEmail, name: '', password: '' }).catch(() => undefined);
      }
      if (roleName) {
        await api
          .delete(`/api/admin/roles/${roleName}`, { headers: adminHeaders })
          .catch(() => undefined);
      }
      await api.dispose();
    }
  });
});
