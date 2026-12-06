import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

const CONVO_ID = '00000000-0000-4000-8000-000000000505';
const DAY_MS = 86_400_000;

async function expectNoHorizontalOverflow(page: Page, container?: Locator) {
  const docOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(docOverflow, 'document horizontal overflow').toBeLessThanOrEqual(0);
  if (container != null) {
    const boxOverflow = await container.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(boxOverflow, 'container horizontal overflow').toBeLessThanOrEqual(0);
  }
}

async function expectVisibleButtonsInside(page: Page, container: Locator) {
  const clipped = await container.evaluate((root) => {
    const vw = document.documentElement.clientWidth;
    const bounds = root.getBoundingClientRect();
    const hits: Array<{ label: string; left: number; right: number }> = [];
    for (const btn of root.querySelectorAll('button, a')) {
      const rect = btn.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) {
        continue;
      }
      if (
        rect.right > bounds.right + 1 ||
        rect.left < bounds.left - 1 ||
        rect.right > vw + 1 ||
        rect.left < -1
      ) {
        hits.push({
          label: (btn.textContent || btn.getAttribute('aria-label') || '').trim(),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
        });
      }
    }
    return hits;
  });
  expect(clipped, 'clipped controls').toEqual([]);
}

async function openApiKeysDialog(page: Page): Promise<Locator> {
  await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByTestId('nav-settings').click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  const dataNav = settings
    .getByRole('tab', { name: 'Data & Privacy' })
    .or(settings.getByRole('button', { name: 'Data & Privacy' }))
    .first();
  await dataNav.click();
  await settings.getByRole('button', { name: 'Agent API Keys' }).click();
  const dialog = page.getByRole('dialog', { name: 'Agent API Keys' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  return dialog;
}

test.describe('narrow viewport, zoom, RTL, and date-format controls', () => {
  test.use({ viewport: { width: 320, height: 568 } });

  test('chat error boxes wrap long unbreakable URLs and emails without overflow @scenario:narrow-chat-error-wrap', async ({
    page,
  }) => {
    const now = Date.now();
    const longUrl =
      'https://example.com/workspaces/acme/projects/2026-q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved';
    await page.route(`**/api/convos/${CONVO_ID}**`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          conversationId: CONVO_ID,
          title: 'Synthetic Error Thread',
          endpoint: 'openAI',
          model: 'gpt-4o',
        }),
      });
    });
    await page.route(`**/api/messages/${CONVO_ID}**`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            messageId: 'msg-user-narrow',
            conversationId: CONVO_ID,
            parentMessageId: '00000000-0000-0000-0000-000000000000',
            sender: 'User',
            text: 'Check status',
            isCreatedByUser: true,
            createdAt: new Date(now - 120_000).toISOString(),
          },
          {
            messageId: 'msg-err-narrow',
            conversationId: CONVO_ID,
            parentMessageId: 'msg-user-narrow',
            sender: 'OpenAI',
            endpoint: 'openAI',
            model: 'gpt-4o',
            isCreatedByUser: false,
            error: true,
            text: `Upstream error for bartholomew.fitzgerald@northwind-industries-holdings.example.com at ${longUrl}`,
            createdAt: new Date(now - 60_000).toISOString(),
          },
        ]),
      });
    });

    await page.goto(`/c/${CONVO_ID}`, { timeout: 15_000 });
    const alert = page.locator('[role="alert"]').filter({ hasText: longUrl }).first();
    await expect(alert).toBeVisible({ timeout: 15_000 });

    for (const variant of [
      { rtl: false, zoomPct: 100 },
      { rtl: false, zoomPct: 150 },
      { rtl: true, zoomPct: 100 },
    ]) {
      await page.evaluate(({ rtl, zoomPct }) => {
        document.documentElement.dir = rtl ? 'rtl' : 'ltr';
        document.documentElement.style.fontSize = zoomPct === 100 ? '' : `${zoomPct}%`;
      }, variant);
      await expectNoHorizontalOverflow(page, alert);
      const box = await alert.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(320.5);
    }
  });

  test('Events Connect buttons wrap cleanly at 320px, 150% zoom, RTL, and multi-provider rows @scenario:narrow-events-connect-controls', async ({
    page,
  }) => {
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config = (await response.json()) as Record<string, unknown>;
      await route.fulfill({
        response,
        json: { ...config, agentEventsEnabled: true },
      });
    });
    await page.route('**/api/agents/events/setup/access', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ read: true, manage: true, use: true }),
      });
    });
    let multiProvider = false;
    await page.route('**/api/agents/events/setup/connections', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          multiProvider
            ? {
                configured: true,
                ingress: 'https://chat.example.com/api/agents/events/in/github',
                tokens: true,
                connections: [],
                providers: [
                  {
                    provider: 'github',
                    configured: true,
                    ingress: 'https://chat.example.com/api/agents/events/in/github',
                  },
                  {
                    provider: 'linear',
                    configured: true,
                    ingress: 'https://chat.example.com/api/agents/events/in/linear',
                  },
                ],
              }
            : {
                configured: false,
                ingress: 'https://chat.example.com/api/agents/events/in/github',
                tokens: true,
                connections: [],
                providers: [
                  {
                    provider: 'github',
                    configured: false,
                    ingress: 'https://chat.example.com/api/agents/events/in/github',
                  },
                ],
              },
        ),
      });
    });
    await page.route('**/api/agents/events/setup/sources', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ configured: false, sources: [], limit: 10 }),
      });
    });
    await page.route('**/api/agents/events/setup/dead**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ letters: [], total: 0, offset: 0, limit: 10 }),
      });
    });
    await page.route('**/api/agents/events/subscriptions', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ subscriptions: [] }),
      });
    });

    await page.goto('/events/connect/github', { timeout: 15_000 });
    const card = page.getByTestId('event-provider-github');
    await expect(card).toBeVisible({ timeout: 15_000 });

    for (const variant of [
      { rtl: false, zoomPct: 100 },
      { rtl: false, zoomPct: 150 },
      { rtl: true, zoomPct: 100 },
    ]) {
      await page.evaluate(({ rtl, zoomPct }) => {
        document.documentElement.dir = rtl ? 'rtl' : 'ltr';
        document.documentElement.style.fontSize = zoomPct === 100 ? '' : `${zoomPct}%`;
      }, variant);
      await expectNoHorizontalOverflow(page, card);
      await expectVisibleButtonsInside(page, card);
    }

    multiProvider = true;
    await page.goto('/events/connect', { timeout: 15_000 });
    const githubRow = page.getByTestId('event-provider-row-github');
    await expect(githubRow).toBeVisible({ timeout: 15_000 });
    await expectNoHorizontalOverflow(page);

    const rowBox = await githubRow.boundingBox();
    const ctaBox = await page.getByRole('button', { name: 'Connect GitHub' }).boundingBox();
    expect(rowBox).not.toBeNull();
    expect(ctaBox).not.toBeNull();
    const overlapsVertically =
      ctaBox!.y < rowBox!.y + rowBox!.height - 1 && ctaBox!.y + ctaBox!.height > rowBox!.y + 1;
    const overlapsHorizontally =
      ctaBox!.x < rowBox!.x + rowBox!.width - 1 && ctaBox!.x + ctaBox!.width > rowBox!.x + 1;
    expect(overlapsVertically && overlapsHorizontally, 'CTA must not overlap row trigger').toBe(
      false,
    );
  });

  test('Agent API Keys dialog wraps controls, renders truthful dates, and preserves pending button widths @scenario:narrow-api-keys-dialog-and-dates', async ({
    page,
  }) => {
    const now = Date.now();
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config = (await response.json()) as Record<string, unknown>;
      const iface = (config.interface as Record<string, unknown> | undefined) ?? {};
      await route.fulfill({
        response,
        json: {
          ...config,
          interface: {
            ...iface,
            remoteAgents: { use: true, create: true, share: true, public: false },
          },
        },
      });
    });
    await page.route('**/api/roles/*', async (route) => {
      const response = await route.fetch();
      const role = (await response.json()) as {
        permissions?: Record<string, Record<string, boolean>>;
      };
      await route.fulfill({
        response,
        json: {
          ...role,
          permissions: {
            ...(role.permissions ?? {}),
            REMOTE_AGENTS: { USE: true, CREATE: true, SHARE: true, SHARE_PUBLIC: true },
          },
        },
      });
    });

    const pending = {
      create: null as (() => void) | null,
      del: null as (() => void) | null,
    };
    let keysMode: 'populated' | 'error' = 'populated';

    await page.route('**/api/api-keys**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/api-keys' && req.method() === 'GET') {
        if (keysMode === 'error') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Failed' }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            grants: true,
            keys: [
              {
                id: 'key-expired',
                name: 'Benachrichtigungseinstellungen — bartholomew.fitzgerald@northwind.example.com',
                keyPrefix: 'lc_9f8e7d6c5b4a3c2d',
                createdAt: '2023-01-01T00:00:00.000Z',
                lastUsedAt: new Date(now - 12 * DAY_MS).toISOString(),
                expiresAt: '2023-12-05T12:00:00.000Z',
              },
              {
                id: 'key-future',
                name: 'Production EU-West Key',
                keyPrefix: 'lc_abcd1234',
                createdAt: '2026-01-01T00:00:00.000Z',
                lastUsedAt: new Date(now + 3 * DAY_MS).toISOString(),
                expiresAt: new Date(now + 3 * DAY_MS).toISOString(),
              },
              {
                id: 'key-invalid',
                name: 'Invalid Timestamp Key',
                keyPrefix: 'lc_inval999',
                createdAt: '2026-01-01T00:00:00.000Z',
                lastUsedAt: 'not-a-date',
                expiresAt: 'garbage-date',
              },
              {
                id: 'key-fresh',
                name: 'Fresh CI Runner Key',
                keyPrefix: 'lc_fresh001',
                createdAt: '2026-06-01T00:00:00.000Z',
              },
            ],
          }),
        });
        return;
      }
      if (url.pathname === '/api/api-keys' && req.method() === 'POST') {
        await new Promise<void>((resolve) => {
          pending.create = resolve;
        });
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'key-created',
            name: 'Synthetic Key',
            key: 'lc_synthetic_secret_1234',
            keyPrefix: 'lc_synth',
            createdAt: new Date(now).toISOString(),
          }),
        });
        return;
      }
      if (url.pathname.startsWith('/api/api-keys/') && req.method() === 'DELETE') {
        await new Promise<void>((resolve) => {
          pending.del = resolve;
        });
        await route.fulfill({ status: 204, body: '' });
        return;
      }
      await route.continue();
    });

    const dialog = await openApiKeysDialog(page);
    await expect(dialog.getByText('Expired on Dec 5, 2023')).toBeVisible();
    await expect(dialog.getByText(/Expires on Dec 5, 2023/)).toHaveCount(0);
    await expect(dialog.getByText(/Last used in \d+/)).toHaveCount(0);

    const dialogText = await dialog.innerText();
    expect(dialogText).not.toMatch(/Expires on\s*$|Last used\s*$/m);

    for (const variant of [
      { rtl: false, zoomPct: 100 },
      { rtl: false, zoomPct: 150 },
      { rtl: true, zoomPct: 100 },
    ]) {
      await page.evaluate(({ rtl, zoomPct }) => {
        document.documentElement.dir = rtl ? 'rtl' : 'ltr';
        document.documentElement.style.fontSize = zoomPct === 100 ? '' : `${zoomPct}%`;
      }, variant);
      await expectNoHorizontalOverflow(page, dialog);
      await expectVisibleButtonsInside(page, dialog);
    }

    await page.evaluate(() => {
      document.documentElement.dir = 'ltr';
      document.documentElement.style.fontSize = '';
    });

    // Pending Create button keeps exact width and stays busy until resolved
    await dialog.getByRole('button', { name: 'Create API Key' }).click();
    const createDialog = page.getByRole('dialog', { name: 'Create API Key' });
    await expect(createDialog).toBeVisible();
    await page.waitForTimeout(350);
    await createDialog.getByLabel('Key Name').fill('Synthetic Key');
    const createButton = createDialog.getByRole('button', { name: 'Create' });
    const createBefore = (await createButton.boundingBox())!.width;
    await createButton.click();
    await expect(createButton).toHaveAttribute('aria-busy', 'true');
    const createDuring = (await createButton.boundingBox())!.width;
    expect(Math.abs(createDuring - createBefore)).toBeLessThanOrEqual(1);
    await expect(createDialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    pending.create?.();
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).click();

    // Pending Delete confirmation stays open and preserves Delete button width
    await dialog.getByRole('button', { name: 'Delete API key Fresh CI Runner Key' }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete API Key' });
    await expect(deleteDialog).toBeVisible();
    await page.waitForTimeout(350);
    const deleteButton = deleteDialog.getByRole('button', { name: 'Delete' });
    const deleteBefore = (await deleteButton.boundingBox())!.width;
    await deleteButton.click();
    await expect(deleteDialog).toBeVisible();
    await expect(deleteButton).toHaveAttribute('aria-busy', 'true');
    const deleteDuring = (await deleteButton.boundingBox())!.width;
    expect(Math.abs(deleteDuring - deleteBefore)).toBeLessThanOrEqual(1);
    await expect(deleteDialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    pending.del?.();
    await expect(deleteDialog).toBeHidden();

    // Error state renders an alert inside the constrained dialog
    keysMode = 'error';
    const errorDialog = await openApiKeysDialog(page);
    await expect(errorDialog.getByRole('alert')).toContainText('Failed to load API keys');
    await expectNoHorizontalOverflow(page, errorDialog);
  });
});
