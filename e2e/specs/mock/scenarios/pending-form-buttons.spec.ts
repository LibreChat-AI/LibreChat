import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

const PROJECT_ID = '65a0000000000000000000bb';
const PROJECT_NAME = 'Synthetic Project Alpha';

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function openSettingsDataTab(page: Page): Promise<Locator> {
  await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByTestId('nav-settings').click();

  const settings = page.locator('[id^="headlessui-dialog-"]').first();
  await expect(settings.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  const dataNav = settings
    .getByRole('tab', { name: 'Data controls' })
    .or(settings.getByRole('button', { name: 'Data controls' }))
    .first();
  await dataNav.click();
  return settings;
}

async function assertStablePendingConfirmation(options: {
  page: Page;
  dialog: Locator;
  confirmName: string;
  triggerResolve: () => void;
  expectClosedAfterResolve: boolean;
}) {
  const { page, dialog, confirmName, triggerResolve, expectClosedAfterResolve } = options;
  await expect(dialog).toBeVisible({ timeout: 10_000 });

  const confirm = dialog.getByRole('button', { name: confirmName });
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  await expect(confirm).toBeVisible();
  await expect(cancel).toBeVisible();

  // Wait for Radix open zoom animation to settle before measuring baseline geometry.
  await expect
    .poll(async () => {
      const a = await confirm.boundingBox();
      await page.waitForTimeout(80);
      const b = await confirm.boundingBox();
      return a && b ? Math.abs(a.width - b.width) + Math.abs(a.x - b.x) : 999;
    })
    .toBeLessThanOrEqual(0.5);

  const confirmBefore = (await confirm.boundingBox())!;
  const cancelBefore = (await cancel.boundingBox())!;

  await confirm.click();

  await expect(dialog).toBeVisible();
  await expect(confirm).toHaveAttribute('aria-busy', 'true');
  await expect(confirm).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await expect(confirm.locator('svg.spinner')).toBeVisible();

  const confirmDuring = (await confirm.boundingBox())!;
  const cancelDuring = (await cancel.boundingBox())!;

  expect(Math.abs(confirmDuring.width - confirmBefore.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(confirmDuring.height - confirmBefore.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(cancelDuring.x - cancelBefore.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(cancelDuring.y - cancelBefore.y)).toBeLessThanOrEqual(1);

  // Escape must not dismiss the confirmation dialog while the request is in flight.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();

  triggerResolve();

  if (expectClosedAfterResolve) {
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  } else {
    await expect(dialog).toBeVisible();
    await expect(confirm).toBeEnabled({ timeout: 10_000 });
    await expect(confirm).not.toHaveAttribute('aria-busy', 'true');
    await expect(cancel).toBeEnabled();
    await expect(confirm).toBeFocused();
  }
}

test.describe('pending form and confirmation button geometry', () => {
  test('ProjectDeleteDialog keeps button geometry, disables cancel/escape while pending, and recovers on failure for retry @scenario:pending-project-delete-button', async ({
    page,
  }) => {
    let deleteAttempt = 0;
    let pendingDelete = createDeferred();

    await page.route('**/api/projects**', async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (url.pathname === '/api/projects' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            projects: [
              {
                _id: PROJECT_ID,
                name: PROJECT_NAME,
                description: 'Synthetic project for pending delete verification',
                conversationCount: 2,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-12-03T10:00:00.000Z',
              },
            ],
            nextCursor: null,
            hasMore: false,
          }),
        });
        return;
      }
      if (url.pathname === `/api/projects/${PROJECT_ID}` && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            _id: PROJECT_ID,
            name: PROJECT_NAME,
            description: 'Synthetic project for pending delete verification',
            conversationCount: 2,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-12-03T10:00:00.000Z',
          }),
        });
        return;
      }
      if (url.pathname === `/api/projects/${PROJECT_ID}` && method === 'DELETE') {
        deleteAttempt += 1;
        const current = pendingDelete;
        await current.promise;
        if (deleteAttempt === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Synthetic delete failure' }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ deleted: true }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`/workspace/projects/${PROJECT_ID}`, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: new RegExp(PROJECT_NAME) })).toBeVisible({
      timeout: 15_000,
    });

    await page.getByRole('button', { name: 'Project settings', exact: true }).click();
    const settingsDialog = page.getByRole('dialog', { name: 'Project settings' });
    await settingsDialog.getByRole('button', { name: 'Delete project', exact: true }).click();

    const dialog = page.getByRole('alertdialog');
    await assertStablePendingConfirmation({
      page,
      dialog,
      confirmName: 'Delete',
      triggerResolve: () => pendingDelete.resolve(),
      expectClosedAfterResolve: false,
    });
    expect(deleteAttempt).toBe(1);

    // Retry under 150% zoom and RTL direction: geometry stays invariant and retry succeeds.
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
      document.documentElement.style.fontSize = '150%';
    });
    pendingDelete = createDeferred();
    await assertStablePendingConfirmation({
      page,
      dialog,
      confirmName: 'Delete',
      triggerResolve: () => pendingDelete.resolve(),
      expectClosedAfterResolve: true,
    });
    expect(deleteAttempt).toBe(2);
  });

  test('CodeEnvironments pair submit and remove confirmation keep geometry and recover cleanly @scenario:pending-code-environment-buttons', async ({
    page,
  }) => {
    let pairAttempt = 0;
    let pendingPair = createDeferred();
    let removeAttempt = 0;
    let pendingRemove = createDeferred();

    await page.route('**/api/endpoints', async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const caps = Array.isArray(data?.agents?.capabilities) ? data.agents.capabilities : [];
      if (!caps.includes('stateful_code_sessions')) {
        data.agents = {
          ...(data.agents ?? { order: 0 }),
          capabilities: [...caps, 'stateful_code_sessions'],
        };
      }
      await route.fulfill({ response, body: JSON.stringify(data) });
    });

    await page.route('**/api/code-environments**', async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (url.pathname === '/api/code-environments' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            controlPlanes: [{ id: 'plane-primary', name: 'Primary Control Plane' }],
            environments: [
              {
                resourceId: 'res-vm-1',
                id: 'vm-synthetic-1',
                name: 'Dev Sandbox VM',
                type: 'attached',
                canDelete: true,
                canEdit: false,
              },
            ],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/status') && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            environmentId: 'vm-synthetic-1',
            status: 'ready',
            sandboxProfile: 'native',
            runtimes: ['bash'],
          }),
        });
        return;
      }
      if (url.pathname === '/api/code-environments/pairings' && method === 'POST') {
        pairAttempt += 1;
        const current = pendingPair;
        await current.promise;
        if (pairAttempt === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Synthetic pair failure' }),
          });
          return;
        }
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            environment: {
              resourceId: 'res-vm-new',
              id: 'vm-new',
              name: 'My Test VM',
              type: 'attached',
              canDelete: true,
              canEdit: false,
            },
            pairing: {
              workerId: 'worker-new',
              code: 'synthetic-code',
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              endpoint: 'https://example.test',
            },
          }),
        });
        return;
      }
      if (url.pathname === '/api/code-environments/vm-synthetic-1' && method === 'DELETE') {
        removeAttempt += 1;
        const current = pendingRemove;
        await current.promise;
        if (removeAttempt === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Synthetic remove failure' }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            environment: { id: 'vm-synthetic-1', name: 'Dev Sandbox VM' },
          }),
        });
        return;
      }
      await route.continue();
    });

    const dataTab = await openSettingsDataTab(page);
    await dataTab.getByRole('button', { name: 'Code environments', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Code environments' });
    const pairForm = settings.locator('form').first();
    await expect(pairForm).toBeVisible({ timeout: 15_000 });
    /** The dialog opens with a scale animation; measure the settled geometry, not a frame of it. */
    await settings.evaluate((node) =>
      Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished)),
    );

    const nameInput = pairForm.getByLabel('Name');
    await nameInput.fill('My Test VM');
    const pairButton = pairForm.getByRole('button', { name: 'Connect VM' });
    await expect(pairButton).toBeEnabled();

    const pairBefore = (await pairButton.boundingBox())!;
    const inputBefore = (await nameInput.boundingBox())!;

    await pairButton.click();

    await expect(pairButton).toHaveAttribute('aria-busy', 'true');
    await expect(pairButton).toBeDisabled();
    await expect(pairButton.locator('svg.spinner')).toBeVisible();

    const pairDuring = (await pairButton.boundingBox())!;
    const inputDuring = (await nameInput.boundingBox())!;
    expect(Math.abs(pairDuring.width - pairBefore.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(pairDuring.height - pairBefore.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(inputDuring.width - inputBefore.width)).toBeLessThanOrEqual(1);

    pendingPair.resolve();
    await expect(pairButton).toBeEnabled({ timeout: 10_000 });
    await expect(pairButton).not.toHaveAttribute('aria-busy', 'true');
    await expect(nameInput).toHaveValue('My Test VM');
    expect(pairAttempt).toBe(1);

    // Retry pair succeeds and clears input.
    pendingPair = createDeferred();
    await pairButton.click();
    await expect(pairButton).toHaveAttribute('aria-busy', 'true');
    pendingPair.resolve();
    await expect(nameInput).toHaveValue('', { timeout: 10_000 });
    expect(pairAttempt).toBe(2);

    // Remove confirmation dialog stays open while pending, recovers on error, and closes on retry.
    await settings.getByRole('button', { name: 'Manage Dev Sandbox VM' }).click();
    const deleteTrigger = page.getByRole('button', { name: 'Delete Dev Sandbox VM' });
    await deleteTrigger.scrollIntoViewIfNeeded();
    await deleteTrigger.click();

    const removeDialog = page.getByRole('dialog', { name: 'Remove code environment?' });
    await assertStablePendingConfirmation({
      page,
      dialog: removeDialog,
      confirmName: 'Delete',
      triggerResolve: () => pendingRemove.resolve(),
      expectClosedAfterResolve: false,
    });
    expect(removeAttempt).toBe(1);

    pendingRemove = createDeferred();
    await assertStablePendingConfirmation({
      page,
      dialog: removeDialog,
      confirmName: 'Delete',
      triggerResolve: () => pendingRemove.resolve(),
      expectClosedAfterResolve: true,
    });
    expect(removeAttempt).toBe(2);
  });

  test('RevokeKeys, ClearChats, and DeleteCache confirmation dialogs keep pending geometry, accessibility, and recovery @scenario:pending-data-confirmation-buttons', async ({
    page,
  }) => {
    let revokeAttempt = 0;
    let pendingRevoke = createDeferred();
    let clearAttempt = 0;
    let pendingClear = createDeferred();

    await page.addInitScript(() => {
      const win = window as Window & {
        __cachePresent?: boolean;
        __holdCacheDelete?: boolean;
        __resolveCacheDelete?: () => void;
      };
      win.__cachePresent = true;
      win.__holdCacheDelete = false;
      const mockCaches = {
        has: async (name: string) => Boolean(win.__cachePresent) && name === 'tts-responses',
        delete: async (name: string) => {
          if (name === 'tts-responses') {
            if (!win.__holdCacheDelete) {
              return false;
            }
            await new Promise<void>((resolve) => {
              win.__resolveCacheDelete = resolve;
            });
            win.__cachePresent = false;
            return true;
          }
          return false;
        },
        keys: async () => (win.__cachePresent ? ['tts-responses'] : []),
        open: async () => ({
          match: async () => undefined,
          put: async () => undefined,
          delete: async () => true,
        }),
      };
      Object.defineProperty(window, 'caches', {
        value: mockCaches,
        configurable: true,
        writable: true,
      });
    });

    await page.route('**/api/keys**', async (route) => {
      if (route.request().method() !== 'DELETE') {
        await route.continue();
        return;
      }
      revokeAttempt += 1;
      const current = pendingRevoke;
      await current.promise;
      if (revokeAttempt === 1) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'Synthetic revoke failure' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.route('**/api/convos/all**', async (route) => {
      if (route.request().method() !== 'DELETE') {
        await route.continue();
        return;
      }
      clearAttempt += 1;
      const current = pendingClear;
      await current.promise;
      if (clearAttempt === 1) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'Synthetic clear failure' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ deletedCount: 0 }),
      });
    });

    const settings = await openSettingsDataTab(page);

    // 1. RevokeKeys: failure recovery + retry success
    const revokeTrigger = settings.locator('button[aria-labelledby="revoke-info-label"]');
    await revokeTrigger.scrollIntoViewIfNeeded();
    await revokeTrigger.click();
    const revokeDialog = page.getByRole('dialog', { name: 'Revoke Keys' });
    await assertStablePendingConfirmation({
      page,
      dialog: revokeDialog,
      confirmName: 'Revoke',
      triggerResolve: () => pendingRevoke.resolve(),
      expectClosedAfterResolve: false,
    });
    expect(revokeAttempt).toBe(1);

    pendingRevoke = createDeferred();
    await assertStablePendingConfirmation({
      page,
      dialog: revokeDialog,
      confirmName: 'Revoke',
      triggerResolve: () => pendingRevoke.resolve(),
      expectClosedAfterResolve: true,
    });
    expect(revokeAttempt).toBe(2);

    // 2. DeleteCache: slow cache clearing keeps dialog open and preserves geometry, then disables trigger
    const cacheTrigger = settings.locator('button[aria-labelledby="delete-cache-label"]');
    await cacheTrigger.scrollIntoViewIfNeeded();
    await expect(cacheTrigger).toBeEnabled({ timeout: 10_000 });
    await page.evaluate(() => {
      (window as Window & { __holdCacheDelete?: boolean }).__holdCacheDelete = true;
    });
    await cacheTrigger.click();
    const cacheDialog = page.locator('[role="dialog"][data-state="open"]').last();
    await assertStablePendingConfirmation({
      page,
      dialog: cacheDialog,
      confirmName: 'Delete',
      triggerResolve: () => {
        void page.evaluate(() => {
          (window as Window & { __resolveCacheDelete?: () => void }).__resolveCacheDelete?.();
        });
      },
      expectClosedAfterResolve: true,
    });
    await expect(cacheTrigger).toBeDisabled({ timeout: 10_000 });

    // 3. ClearChats: failure recovery + retry success
    const clearTrigger = settings.locator('button[aria-labelledby="clear-all-chats-label"]');
    await clearTrigger.scrollIntoViewIfNeeded();
    await clearTrigger.click();
    const clearDialog = page.locator('[role="dialog"][data-state="open"]').last();
    await assertStablePendingConfirmation({
      page,
      dialog: clearDialog,
      confirmName: 'Delete',
      triggerResolve: () => pendingClear.resolve(),
      expectClosedAfterResolve: false,
    });
    expect(clearAttempt).toBe(1);

    pendingClear = createDeferred();
    await assertStablePendingConfirmation({
      page,
      dialog: clearDialog,
      confirmName: 'Delete',
      triggerResolve: () => pendingClear.resolve(),
      expectClosedAfterResolve: true,
    });
    expect(clearAttempt).toBe(2);
  });
});
