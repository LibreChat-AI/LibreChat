import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

for (const reload of [false, true]) {
  test(`a late refusal returns to its chat after ${reload ? 'reload' : 'sidebar navigation'}`, async ({
    page,
  }) => {
    await page.goto('/c/new');
    const input = page.getByTestId('text-input');
    await input.fill('First turn');
    await page.getByTestId('send-button').click();
    await expect(page).toHaveURL(/\/c\/[\da-f-]{36}/);
    await expect(page.getByTestId('stop-generation-button')).toBeHidden();
    const url = page.url();
    const id = new URL(url).pathname.split('/').pop();
    const start = /\/api\/agents\/chat\/[^/]+$/;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(start, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await gate;
      await route.fulfill({ status: 429, json: { type: 'message_limit', limit: 5, minutes: 1 } });
    });
    const pending = page.waitForRequest((r) => r.method() === 'POST' && start.test(r.url()));
    await input.fill('Keep this turn');
    await page.getByTestId('send-button').click();
    await pending;
    await page
      .getByRole('link', { name: 'New chat', exact: true })
      .or(page.getByRole('button', { name: 'New chat', exact: true }))
      .filter({ visible: true })
      .first()
      .click();
    await expect(page).toHaveURL(/\/c\/new/);
    const refused = page.waitForResponse((r) => r.status() === 429 && start.test(r.url()));
    release();
    await refused;
    await expect(input).toHaveValue('');
    if (reload) {
      await page.reload();
      await expect(input).toBeVisible();
      await page.goto(url);
    } else {
      await page.locator(`[data-conversation-id="${id}"]`).first().click();
    }
    await expect(input).toHaveValue('Keep this turn');
  });
}

test('reloading before an offline retry restores the unsent text and file', async ({
  page,
  context,
}) => {
  await page.goto('/c/new');
  const input = page.getByTestId('text-input');
  await expect(input).toBeVisible();
  const upload = page.waitForResponse(
    (r) => r.url().endsWith('/api/files') && r.request().method() === 'POST' && r.ok(),
  );
  await page
    .locator('input[type=file]')
    .first()
    .setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('apricot') });
  await upload;
  await expect(page.getByTestId('composer-tray')).toContainText('note');
  await input.fill('Read the note');
  await expect(page.getByTestId('send-button')).toBeEnabled();
  await page.waitForLoadState('networkidle');
  await context.setOffline(true);
  await page.getByTestId('send-button').click();
  await expect(input).toHaveValue('');
  await context.setOffline(false);
  await page.reload();
  await expect(input).toHaveValue('Read the note');
  await expect(page.getByTestId('composer-tray')).toContainText('note');
});
