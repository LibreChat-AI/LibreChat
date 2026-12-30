import { expect, test } from '@playwright/test';

test('a direct link and history keep an attachment draft in its own tab', async ({ page }) => {
  await page.goto('/c/new');
  const input = page.getByTestId('text-input');
  const tray = page.getByTestId('composer-tray');
  await input.fill('Start this chat');
  await page.getByTestId('send-button').click();
  await expect(page).toHaveURL(/\/c\/[\da-f-]{36}/);
  await expect(page.getByTestId('stop-generation-button')).toBeHidden();
  const url = page.url();
  const uploaded = page.waitForResponse(
    (r) => r.url().endsWith('/api/files') && r.request().method() === 'POST' && r.ok(),
  );
  await page
    .locator('input[type=file]')
    .first()
    .setInputFiles({
      name: 'apricot.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('A note'),
    });
  await uploaded;
  await expect(tray).toContainText('apricot');
  await input.fill('Keep this note');

  await page.goto('/c/new');
  await expect(input).toHaveValue('');
  await page.goto(url);
  await expect(input).toHaveValue('Keep this note');
  await expect(tray).toContainText('apricot');

  // Like Duplicate tab, opening with an opener copies the original session storage.
  const opened = page.waitForEvent('popup');
  await page.evaluate(() => window.open(window.location.href, '_blank') != null);
  const copy = await opened;
  await expect(copy.getByTestId('text-input')).toHaveValue('');
  await expect(copy.getByTestId('composer-tray')).toBeHidden();
  await copy.getByTestId('text-input').fill('A different question');

  await page.goBack();
  await expect(input).toHaveValue('');
  await page.goForward();
  await expect(input).toHaveValue('Keep this note');
  await expect(tray).toContainText('apricot');
  await expect(copy.getByTestId('text-input')).toHaveValue('A different question');
  await copy.close();
});
