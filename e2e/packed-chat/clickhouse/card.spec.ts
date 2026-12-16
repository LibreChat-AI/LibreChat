import { expect, test } from '@playwright/test';

/** A host that has installed the optional peer: the card arrives on demand and keeps to itself. */
test('loads Click UI with the first card and leaves the page as it was', async ({ page }) => {
  const problems: string[] = [];
  const loaded: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('request', (request) => loaded.push(new URL(request.url()).pathname));

  await page.goto('/clickhouse/');
  const opener = page
    .getByTestId('chat')
    .getByRole('button', { name: /run_select_query/ })
    .first();
  await expect(opener).toBeVisible();
  expect(loaded.filter((path) => /Content-.*\.(js|css)$/.test(path))).toEqual([]);

  await opener.click();
  await expect(page.getByTestId('chart')).toHaveText('doughnut region 2 dark');
  expect(loaded.filter((path) => /Content-.*\.js$/.test(path))).toHaveLength(1);
  expect(loaded.filter((path) => /Content-.*\.css$/.test(path))).toHaveLength(1);

  const tab = page.getByRole('tab', { selected: true });
  await expect(tab).toHaveText('Chart');
  await expect(tab).toHaveCSS('border-bottom-width', '2px');
  await page.getByRole('tab').nth(1).click();
  await expect(page.locator('.ch-code .hljs-keyword').first()).toHaveText('SELECT');
  await expect(page.getByRole('button', { name: /^Open SELECT/ })).toBeVisible();
  await page.getByRole('tab').nth(2).click();
  await expect(page.getByText('North')).toBeVisible();

  await expect(page.getByRole('region', { name: /^Notifications/ })).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveAttribute('data-cui-theme');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(250, 240, 230)');
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(12, 34, 56)');
  expect(problems.filter((text) => !text.includes('favicon'))).toEqual([]);
});
