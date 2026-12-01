import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Browser, Page } from '@playwright/test';
import {
  review,
  deliver,
  subscribe,
  latestRuns,
  SUBSCRIPTIONS,
  undoAfterEach,
  bindConnection,
  setRuntimeEvents,
  pendingDeliveries,
  restoreRuntimeEvents,
} from '../events.helpers';
import { getAccessToken } from '../helpers';

type Json = Record<string, unknown>;
const SETUP = '/api/agents/events/setup/connections';
const CHOICES = '/api/agents/events/connections';

async function call<T = Json>(
  request: APIRequestContext,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  data?: Json,
): Promise<{ status: number; body: T }> {
  const response = await request.fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    failOnStatusCode: false,
    ...(data && { data }),
  });
  const status = response.status();
  const text = await response.text();
  await response.dispose();
  return { status, body: (text ? JSON.parse(text) : {}) as T };
}

/** An ordinary member, registered and signed in through the login form in their own context. */
async function signInMember(browser: Browser, baseURL: string): Promise<{ page: Page }> {
  const password = `Pw-${randomUUID()}`;
  const email = `events-share-${randomUUID().slice(0, 8)}@example.com`;
  const context = await browser.newContext({ storageState: undefined, baseURL });
  const registered = await context.request.post('/api/auth/register', {
    data: { email, name: 'Events Member', password, confirm_password: password },
  });
  expect(registered.ok()).toBeTruthy();
  const page = await context.newPage();
  await page.goto('/login', { timeout: 10_000 });
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByTestId('login-button').click();
  await page.waitForURL(/\/c\/new/, { timeout: 10_000 });
  return { page };
}

/**
 * A connection is a shared credential: it reaches a subscription only while it is shared with
 * the subscription's owner. Everyone in the tenant may use one until its owner narrows that.
 */
test.describe('agent event connections shared like credentials', () => {
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('a member loses a connection once it is no longer shared with them @scenario:event-connection-share-narrowed', async ({
    page,
    request,
    browser,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    await page.goto('/c/new');
    const admin = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, admin));
    // Whether a connection is shared is asked afresh every time, so narrowing it is seen at once.
    await setRuntimeEvents(request, admin, { connections: { accessTtlSeconds: 0 } });
    const connection = await bindConnection(request, admin);
    const listed = await call<{
      connections: Array<{ id: string; access?: { resourceId: string } }>;
    }>(request, admin, 'GET', SETUP);
    const resource = listed.body.connections.find((c) => c.id === connection)?.access?.resourceId;
    expect(resource, 'the setup list names the connection’s ACL id').toBeTruthy();
    const share = (data: Json) =>
      call(request, admin, 'PUT', `/api/permissions/eventConnection/${resource}`, data);
    undo.push(async () => {
      await share({
        updated: [],
        removed: [],
        public: true,
        publicAccessRoleId: 'eventConnection_viewer',
      });
    });

    const member = await signInMember(browser, baseURL ?? '');
    const token = await getAccessToken(member.page);
    const agent = await call<{ id: string }>(request, token, 'POST', '/api/agents', {
      name: `Shared connection ${randomUUID().slice(0, 6)}`,
      provider: 'Mock Provider A',
      model: 'mock-model-a',
      tools: [],
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    undo.push(async (api) => {
      await call(api, token, 'DELETE', `/api/agents/${encodeURIComponent(agent.body.id)}`);
    });

    /** Shared with everyone: the member sees it and subscribes through it. */
    const before = await call<{ connections: Array<{ id: string }> }>(
      request,
      token,
      'GET',
      CHOICES,
    );
    expect(before.body.connections.map((c) => c.id)).toContain(connection);
    const subscription = await subscribe(request, token, { connection, agentId: agent.body.id });
    undo.push(async (api) => {
      await call(api, token, 'DELETE', `${SUBSCRIPTIONS}/${encodeURIComponent(subscription.id)}`);
    });

    /** Its owner narrows it to themselves. */
    const narrowed = await share({ updated: [], removed: [], public: false });
    expect(narrowed.status, JSON.stringify(narrowed.body)).toBe(200);

    /** The member can no longer see it or subscribe through it, and is not told it exists. */
    const after = await call<{ connections: Array<{ id: string }> }>(
      request,
      token,
      'GET',
      CHOICES,
    );
    expect(after.body.connections.map((c) => c.id)).not.toContain(connection);
    const refused = await call(request, token, 'POST', SUBSCRIPTIONS, {
      connection,
      agentId: agent.body.id,
      events: ['github.pull_request_review.submitted'],
      prompt: 'Say what changed.',
    });
    expect(refused).toEqual({ status: 404, body: { code: 'connection_not_found' } });

    /** And an event through it starts nothing for the member: the run is refused, on record. */
    const routed = await deliver(request, 'pull_request_review', review(77, 7701));
    expect(routed.status).toBe(202);
    await expect.poll(() => pendingDeliveries(subscription.id), { timeout: 60_000 }).toBe(0);
    await expect
      .poll(async () => (await latestRuns(request, token, subscription.id))[0], {
        timeout: 30_000,
      })
      .toMatchObject({ status: 'refused', reason: 'resource_permission_denied' });
  });
});
