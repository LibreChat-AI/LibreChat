import { accountButton } from './ui-scale.helpers';
import { expect, test } from '../fixtures';

test.use({ serviceWorkers: 'block' });

test('accepts a Discord ticket and revokes its channel connection from Account settings', async ({
  page,
}) => {
  const id = 'discord.46d5ca6d-e52c-462f-8daf-8285180c3ce1';
  const revision = '84bd02d1-1b28-41a3-8ef8-a714e33caba1';
  let state: 'pending' | 'accepted' | 'active' | 'revoked' = 'pending';
  await page.route('**/api/channels/links**', async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path.endsWith('/preview') || path.endsWith('/accept')) {
      if (path.endsWith('/accept')) {
        expect(req.postDataJSON().revision).toBe(revision);
        state = 'accepted';
      }
      return route.fulfill({
        json: {
          ok: true,
          value: {
            provider: 'discord',
            state,
            revision,
            accountLabel: 'Account',
            expiresAtMs: Date.now() + 60000,
          },
        },
      });
    }
    if (req.method() === 'DELETE') {
      expect(path).toBe('/api/channels/links/' + id);
      expect(req.postDataJSON()).toEqual({ revision });
      state = 'revoked';
      return route.fulfill({
        json: { ok: true, value: { provider: 'discord', linkId: id, state } },
      });
    }
    return route.fulfill({
      json: [
        {
          provider: 'discord',
          linkId: id,
          revision,
          state,
          ...(state === 'active'
            ? { destination: { guild: 'Example Guild', channel: 'support' } }
            : {}),
        },
      ],
    });
  });
  await page.goto('/channels/link#discord.' + 'k'.repeat(43));
  await page.getByRole('button', { name: 'Link account', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('select Confirm account');
  // The signed actor confirms in Discord. The command service is exercised against both database topologies.
  state = 'active';
  await page.goto('/c/new');
  await (await accountButton(page)).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: /Settings/ });
  await settings.getByRole('tab', { name: 'Account' }).click();
  const row = settings.getByRole('listitem').filter({ hasText: 'Example Guild / #support' });
  await expect(row.getByText('Discord', { exact: true })).toBeVisible();
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-personal.png' });
  await row.getByRole('button', { name: 'Disconnect support' }).click();
  const dialog = page.getByRole('dialog', { name: 'Disconnect this account?' });
  await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(
    settings.getByRole('listitem').filter({ hasText: 'Discord' }).getByRole('status'),
  ).toHaveText('Revoked');
});
