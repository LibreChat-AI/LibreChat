import sharp from 'sharp';
import { expect, test } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint } from '../helpers';

/** What a person sees when a picture is refused, because the service is away or cannot open it. */
const refusals = [
  {
    status: 503,
    message: 'com_error_files_pictures_unavailable',
    text: "Pictures can't be processed right now. Try again in a few minutes.",
  },
  {
    status: 422,
    message: 'com_error_files_invalid_image',
    text: "This image can't be read. It may be damaged, too large or not a supported image format.",
  },
];

for (const { status, message, text } of refusals) {
  test(`${message} is shown as text @scenario:refused-picture-says-why-${message}`, async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.route('**/api/files/images', (route) =>
      route.fulfill({ status, json: { message } }),
    );
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await page.getByRole('button', { name: 'Attach and tools', exact: true }).click();
    const source = page
      .getByRole('dialog', { name: 'Attach and tools', exact: true })
      .getByRole('button', { name: /^(From local computer|Upload to provider)$/ });
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), source.click()]);
    await chooser.setFiles({
      name: 'photo.png',
      mimeType: 'image/png',
      buffer: await sharp({ create: { width: 40, height: 30, channels: 3, background: '#2563eb' } })
        .png()
        .toBuffer(),
    });

    const toast = page.locator('.toast-root[data-state="open"]');
    await expect(toast).toContainText(text);
    await expect(toast).not.toContainText('com_error');
    await expect(page.getByRole('button', { name: 'Remove file' })).toBeHidden();
  });
}
