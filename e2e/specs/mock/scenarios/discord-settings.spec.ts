import { expect, test } from '../fixtures';

test.use({ serviceWorkers: 'block' });

test('configures the first Discord app, registers commands, rotates credentials and disconnects a server @scenario:discord-admin-settings-dialog', async ({
  page,
}) => {
  const id = '123456789012345678';
  const revision = '12578f36-c33e-47dd-a63c-d4d10f155c94';
  const installationId = '842da913-f922-481c-b836-05d602562ccd';
  let name = '';
  let connected = true;
  let conflict = true;
  let registered = false;
  await page.route('**/api/endpoints', async (route) => {
    await route.fulfill({
      json: {
        agents: {
          capabilities: [],
          channels: { enabled: true, discord: { enabled: true } },
        },
      },
    });
  });
  await page.route('**/api/channels/discord/**', async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path.endsWith('/commands')) {
      if (req.method() === 'POST') {
        expect(req.postDataJSON()).toEqual({ revision });
        registered = true;
      }
      if (conflict) {
        return route.fulfill({
          json: {
            state: 'conflict',
            command: 'ask',
            action: 'remove_or_rename_or_use_dedicated_application',
          },
        });
      }
      return route.fulfill({ json: { state: registered ? 'registered' : 'pending' } });
    }
    const app = () => ({
      applicationId: id,
      revision,
      name,
      botUserId: '55',
      publicKey: 'ab'.repeat(32),
    });
    if (path.endsWith('/apps')) {
      if (req.method() === 'PUT') {
        const data = req.postDataJSON();
        if (name) expect(data.expectedRevision).toBe(revision);
        name = data.name;
        return route.fulfill({ json: app() });
      }
      return route.fulfill({
        json: {
          applications: name ? [app()] : [],
          setup: { oauthCallbackUrl: 'https://chat.test/api/channels/discord/oauth/callback' },
        },
      });
    }
    const guild = {
      name: 'Engineering',
      guildId: '456',
      applicationId: id,
      installationId,
      revision,
      state: connected ? 'active' : 'disconnected',
    };
    if (req.method() === 'DELETE') {
      expect(req.postDataJSON()).toEqual({ revision });
      connected = false;
      return route.fulfill({ json: { ...guild, state: 'disconnected' } });
    }
    return route.fulfill({ json: { guilds: name ? [guild] : [] } });
  });
  await page.setViewportSize({ width: 1100, height: 640 });
  await page.goto('/settings/connections');
  const settings = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('tab', { name: 'Account', exact: true }) });
  await expect(page).toHaveURL(/\/c\/new$/);
  await expect(settings.getByRole('tab', { name: 'Account', selected: true })).toBeVisible();
  await expect(settings.getByRole('heading', { name: 'Connected accounts' })).toBeInViewport();
  await settings.getByRole('button', { name: 'Manage Discord applications' }).click();
  const directory = page.getByRole('dialog', { name: 'Discord', exact: true });
  // Until setup is done the dialog is a checklist whose next step is the only primary action.
  await expect(directory.getByText('Finish setup')).toBeVisible();
  await directory.getByRole('button', { name: 'Add Discord application' }).click();
  const editor = page.getByRole('dialog', { name: 'Add Discord application', exact: true });
  await expect(editor.getByLabel('OAuth redirect URL', { exact: true })).toHaveValue(
    'https://chat.test/api/channels/discord/oauth/callback',
  );
  await editor.getByLabel('Application ID', { exact: true }).fill(id);
  await editor.getByLabel('Name (optional)', { exact: true }).fill('Support');
  await editor.getByLabel('Bot token').fill('fixture-token');
  await editor.getByLabel('Client secret', { exact: true }).fill('fixture-secret');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(directory.getByRole('heading', { name: 'Support' })).toBeVisible();
  // Engineering is already connected, so setup is complete and the app row carries the warning.
  await expect(directory.getByText('Finish setup')).toHaveCount(0);
  await expect(directory.getByText('Command /ask needs attention')).toBeVisible();
  await directory.getByRole('button', { name: 'Manage Support' }).click();
  const app = page.getByRole('dialog', { name: 'Support', exact: true });
  await expect(app.getByRole('status').filter({ hasText: 'Developer Portal' })).toContainText(
    '/ask',
  );
  await expect(app.getByRole('button', { name: 'Register commands' })).toHaveCount(0);
  conflict = false;
  await app.getByRole('button', { name: 'Check again' }).click();
  await app.getByRole('button', { name: 'Register commands' }).click();
  await expect(app.getByText('Commands are registered.')).toBeVisible();
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-settings.png' });
  await app.getByRole('button', { name: 'Update credentials' }).click();
  const credentials = page.getByRole('dialog', { name: 'Update credentials for Support' });
  await expect(credentials.getByLabel('Bot token')).toBeEmpty();
  await credentials.getByLabel('Bot token').fill('rotated-fixture');
  await credentials.getByRole('button', { name: 'Save', exact: true }).click();
  await app.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(directory.getByText('Ready · Slash commands active')).toBeVisible();
  // On a phone the confirmation keeps its desktop footer: one row, spaced, never stacked bars.
  await page.setViewportSize({ width: 390, height: 844 });
  await directory.getByRole('button', { name: 'Manage Engineering' }).click();
  const confirm = page.getByRole('dialog', { name: 'Engineering', exact: true });
  const action = confirm.getByRole('button', { name: 'Disconnect server' });
  // Both rects come from one frame: the centered dialog moves while its height eases.
  const row = await confirm.evaluate((dialog) => {
    const [cancel, destructive] = ['Cancel', 'Disconnect server'].map((name) =>
      [...dialog.querySelectorAll('button')]
        .find((button) => button.textContent?.trim() === name)
        ?.getBoundingClientRect(),
    );
    return cancel && destructive
      ? { dy: Math.abs(cancel.top - destructive.top), gap: destructive.left - cancel.right }
      : null;
  });
  expect(row?.dy).toBe(0);
  expect(row?.gap).toBeGreaterThanOrEqual(8);
  await action.click();
  await expect(directory.getByRole('link', { name: 'Reconnect Engineering' })).toHaveAttribute(
    'href',
    '/channels/discord/install?applicationId=' + id + '&installationId=' + installationId,
  );
});
