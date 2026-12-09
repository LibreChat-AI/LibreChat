import { appURL } from '../../../setup/authenticate';
import { expect, test } from '../fixtures';

test('consent discloses only the private account label and requires a separate Discord confirmation', async ({
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error('Public app URL required');
  const ticket = 'discord.' + 'x'.repeat(43);
  const revision = '4c5f9871-563f-465a-9630-e9c9b5b4b1f1';
  const label = 'Verification code ABCD0123';
  let state = 'pending';
  await page.route('**/api/channels/links/**', async (route) => {
    const request = route.request();
    expect(request.postDataJSON().ticket).toBe(ticket);
    if (new URL(request.url()).pathname.endsWith('/accept')) {
      expect(request.postDataJSON().revision).toBe(revision);
      state = 'accepted';
    }
    await route.fulfill({
      json: {
        ok: true,
        value: {
          provider: 'discord',
          accountLabel: label,
          state,
          revision,
          expiresAtMs: Date.now() + 60000,
        },
      },
    });
  });
  await page.goto(appURL(baseURL, 'channels/link') + '#' + ticket);
  await expect(page.getByText(label)).toBeVisible();
  expect(page.url()).not.toContain(ticket);
  await expect(
    page.getByText('Discord will show the account label below privately so you can confirm it.'),
  ).toBeVisible();
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-preview.png' });
  await page.getByRole('button', { name: 'Link account', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('select Confirm account');
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-accepted.png' });
});
