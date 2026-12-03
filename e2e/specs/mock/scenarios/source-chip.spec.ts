import { expect, test } from '@playwright/test';
import { FileSources } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';

test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 3 });

const IMAGE_PATH = '/images/e2e-source-chip.svg';

/** Bright, saturated stripes, so the badge's translucency shows in the screenshot. */
const STRIPES = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
  <rect width="40" height="40" fill="#e4572e"/>
  <path d="M0 40 40 0M-10 30 30-10M10 50 50 10" stroke="#29335c" stroke-width="6"/>
</svg>`;

const file: TFile = {
  file_id: 'e2e-source-chip',
  filename: 'Provider upload.svg',
  filepath: IMAGE_PATH,
  user: 'source-chip-user',
  bytes: STRIPES.length,
  object: 'file',
  source: FileSources.s3,
  type: 'image/svg+xml',
  usage: 0,
  embedded: false,
  createdAt: '2026-10-31T00:00:00.000Z',
  updatedAt: '2026-10-31T00:00:00.000Z',
};

test('file thumbnails omit the provider badge and Details names the provider @scenario:library-provider-in-details', async ({
  page,
}) => {
  await page.route('**/api/files*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/files') return route.fallback();
    if (url.searchParams.get('paged') === 'true') {
      return route.fulfill({ json: { files: [file], nextCursor: null, total: 1 } });
    }
    return route.fulfill({ json: [file] });
  });
  await page.route(`**${IMAGE_PATH}`, (route) =>
    route.fulfill({ contentType: 'image/svg+xml', body: STRIPES }),
  );
  const imageServed = page.waitForResponse((response) => response.url().endsWith(IMAGE_PATH));
  await page.goto('/c/new', { timeout: 15_000 });
  await page.getByTestId('nav-user').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'File library', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File library', exact: true });
  const row = dialog.getByRole('row').filter({ hasText: file.filename });
  await expect(row).toBeVisible({ timeout: 15_000 });

  await imageServed;
  await expect(row.locator('button div.rounded-full')).toHaveCount(0);
  await row.getByRole('button', { name: 'Actions: ' + file.filename }).click();
  await page.getByRole('menuitem', { name: 'Details', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Details' })).toContainText('Amazon S3');
});
