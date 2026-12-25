import { expect, test } from '@playwright/test';

/** No stored item has this id, so the server answers as for one that cannot be opened. */
const MISSING = '000000000000000000000000';
const GONE = 'It may have been deleted, or it is no longer shared with you.';

const resources = [
  {
    kind: 'prompt',
    page: `/prompts/${MISSING}`,
    api: `/api/prompts/groups/${MISSING}`,
    failed: "Couldn't load this prompt.",
  },
  {
    kind: 'skill',
    page: `/skills/${MISSING}`,
    api: `/api/skills/${MISSING}`,
    failed: "Couldn't load this skill.",
  },
];

for (const { kind, page: path, api, failed } of resources) {
  test(`tells a ${kind} that cannot be opened from one that failed to load`, async ({ page }) => {
    await page.route(
      (url) => url.pathname === api,
      (route) => route.fulfill({ status: 500, json: { error: 'unavailable' } }),
      { times: 1 },
    );
    await page.goto(path, { timeout: 10000 });
    await expect(page.getByText(failed)).toBeVisible();
    await expect(page.getByText(GONE)).toHaveCount(0);

    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText(GONE)).toBeVisible();
    await expect(page.getByText(failed)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  });
}
