import { expect, test } from '../fixtures';

const viewports = [
  { name: 'desktop', size: { width: 1280, height: 800 } },
  { name: 'phone', size: { width: 390, height: 844 } },
];

for (const { name, size } of viewports) {
  test.describe(`old memories links on ${name}`, () => {
    test.use({ viewport: size });

    for (const path of ['/workspace/memories', '/d/memories']) {
      test(`${path} opens the Memories tab of Settings over a new chat @scenario:memories-link-opens-settings-tab`, async ({
        page,
      }) => {
        await page.goto(path, { timeout: 20_000 });
        await expect(page).toHaveURL(/\/c\/new/);
        await expect(page.getByLabel('Search memories').first()).toBeVisible({ timeout: 15_000 });
        if (size.width > 767) {
          await expect(page.getByRole('tab', { name: 'Memories', exact: true })).toHaveAttribute(
            'aria-selected',
            'true',
          );
        }
      });
    }
  });
}
