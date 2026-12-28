import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { getPrimaryE2EUser } from '../../../setup/users.mock';
import { modelSelectorTrigger } from '../helpers';
import { withMongo } from '../db';

/**
 * An endpoint address saved through the admin API must be public unless librechat.yaml exempts
 * it: a private one is refused on its field, and one saved by an earlier release is shown as
 * unavailable to the people it was meant for, without the address.
 */

const ENDPOINT = 'Local Ollama';
const ADDRESS = '10.0.0.5:11434';
const UNAVAILABLE = 'This endpoint is not available. Contact your administrator.';

const user = {
  email: `stored-address-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
  name: 'Stored Address',
  password: 'securepassword789',
};
/** The server stores a failed turn only under a UUID, and the page shows what is stored. */
const conversationId = randomUUID();

const custom = (baseURL: string) => [
  { name: ENDPOINT, apiKey: 'local-key', baseURL, models: { default: ['llama3'] } },
];

async function saveEndpoint(request: APIRequestContext, userId: string, baseURL: string) {
  const { email, password } = getPrimaryE2EUser();
  const login = await request.post('/api/auth/login', { data: { email, password } });
  const { token } = (await login.json()) as { token: string };
  return request.put(`/api/admin/config/user/${userId}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      overrides: {
        endpoints: { custom: custom(baseURL) },
        /** The harness limits the picker to the endpoints its specs use. */
        modelSpecs: { addedEndpoints: [ENDPOINT] },
      },
    },
  });
}

test.describe('Private endpoint address saved in the admin panel', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.afterAll(async () => {
    await withMongo(async (db) => {
      const target = await db.collection('users').findOne({ email: user.email });
      if (!target) {
        return;
      }
      const id = target._id.toString();
      await Promise.all([
        db.collection('configs').deleteMany({ principalId: id }),
        db.collection('conversations').deleteMany({ user: id }),
        db.collection('messages').deleteMany({ user: id }),
      ]);
      await db.collection('users').deleteOne({ _id: target._id });
    });
  });

  test('is refused on save, and explained where it was saved before', async ({ page, request }) => {
    const registered = await request.post('/api/auth/register', {
      data: { ...user, confirm_password: user.password },
    });
    expect(registered.ok()).toBeTruthy();
    const userId = await withMongo(async (db) => {
      const target = await db.collection('users').findOne({ email: user.email });
      return target!._id.toString();
    });

    const refused = await saveEndpoint(request, userId, `http://${ADDRESS}/v1`);
    expect(refused.status()).toBe(400);
    expect(await refused.json()).toMatchObject({
      code: 'CONFIG_OVERRIDE_INVALID',
      issues: [
        {
          path: 'endpoints.custom.0.baseURL',
          code: 'custom',
          params: { reason: 'private_address', address: ADDRESS },
        },
      ],
    });

    const saved = await saveEndpoint(request, userId, 'https://models.example.com/v1');
    expect(saved.ok()).toBeTruthy();
    const now = new Date();
    await withMongo(async (db) => {
      const earlier = { 'overrides.endpoints.custom': custom(`http://${ADDRESS}/v1`) };
      await db.collection('configs').updateOne({ principalId: userId }, { $set: earlier });
      await db.collection('conversations').insertOne({
        conversationId,
        title: 'Earlier chat',
        user: userId,
        endpoint: ENDPOINT,
        endpointType: 'custom',
        model: 'llama3',
        isArchived: false,
        createdAt: now,
        updatedAt: now,
        __v: 0,
      });
    });

    await page.goto('/login');
    await page.getByLabel('Email').fill(user.email);
    await page.getByLabel('Password', { exact: true }).fill(user.password);
    await page.getByTestId('login-button').click();
    await page.waitForURL('**/c/new');

    await modelSelectorTrigger(page).click();
    const row = page.getByRole('treeitem', { name: ENDPOINT });
    await expect(row).toContainText(UNAVAILABLE);
    await expect(row).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByText(ADDRESS)).toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.goto(`/c/${conversationId}`);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('Hello');
    await expect(page.getByTestId('send-button')).toBeEnabled({ timeout: 30000 });
    await input.press('Enter');
    await expect(page.getByTestId('messages-view')).toContainText(UNAVAILABLE);
    await expect(page.getByText(ADDRESS)).toHaveCount(0);
  });
});
