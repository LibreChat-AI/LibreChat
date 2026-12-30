import { accountButton } from './ui-scale.helpers';
import { expect, test } from '../fixtures';

test.use({ serviceWorkers: 'block' });

test('accepts a Discord ticket and revokes its channel connection from Integrations @scenario:discord-personal-consent', async ({
  page,
}) => {
  const id = 'discord.46d5ca6d-e52c-462f-8daf-8285180c3ce1';
  const revision = '84bd02d1-1b28-41a3-8ef8-a714e33caba1';
  const authorize = 'https://discord.com/oauth2/authorize?client_id=1&state=' + 's'.repeat(43);
  let state: 'pending' | 'accepted' | 'active' | 'revoked' = 'pending';
  await page.route('**/api/channels/links**', async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path.endsWith('/preview') || path.endsWith('/accept')) {
      const accept = path.endsWith('/accept');
      if (accept) {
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
            scopeType: 'channel',
            authMode: 'oauth',
            ...(accept && { nextStep: 'oauth_redirect', redirectUrl: authorize }),
          },
        },
      });
    }
    if (req.method() === 'DELETE') {
      expect(path).toBe('/api/channels/links/discord/' + id);
      expect(req.postDataJSON()).toEqual({ revision });
      state = 'revoked';
      return route.fulfill({ json: { provider: 'discord', linkId: id, state, revision } });
    }
    const active = state === 'active' ? 1 : 0;
    if (path.endsWith('/summary'))
      return route.fulfill({
        json: {
          providers: [
            {
              provider: 'discord',
              activeCount: active,
              attentionCount: 0,
              totalCount: 1,
              status: active ? 'active' : 'inactive',
            },
          ],
        },
      });
    expect(path).toBe('/api/channels/links/discord');
    return route.fulfill({
      json: {
        provider: 'discord',
        nextCursor: null,
        items: [
          {
            linkId: id,
            revision,
            scopeType: 'channel',
            workspaceName: 'Example Guild',
            channelName: 'support',
            state,
            expiresAtMs: Date.now() + 60000,
          },
        ],
      },
    });
  });
  await page.route('https://discord.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Discord</title>' }),
  );
  await page.goto('/channels/link#discord.' + 'k'.repeat(43));
  await page.getByRole('button', { name: 'Verify and link', exact: true }).click();
  await page.waitForURL(authorize);
  // Discord's callback proves the account; the proof runs against both database topologies.
  state = 'active';
  await page.goto('/c/new');
  await (await accountButton(page)).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: /Settings/i });
  await settings.getByRole('tab', { name: 'Integrations', exact: true }).click();
  const discord = settings.getByRole('listitem').filter({ hasText: '1 connection' });
  await discord.getByRole('button', { name: 'Manage Discord connections' }).click();
  const dialog = page.getByRole('dialog', { name: 'Discord', exact: true });
  const row = dialog.getByRole('listitem').filter({ hasText: 'Example Guild' });
  await expect(row.getByText('#support', { exact: true })).toBeVisible();
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-personal.png' });
  await row.getByRole('button', { name: /^Unlink #support, Example Guild/ }).click();
  const confirmation = page.getByRole('alertdialog', { name: /^Unlink #support, Example Guild/ });
  await confirmation.getByRole('button', { name: 'Unlink', exact: true }).click();
  await expect(row.getByText('Revoked', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(discord).toBeHidden();
  await expect(settings.getByText('0 connections')).toBeVisible();
});
