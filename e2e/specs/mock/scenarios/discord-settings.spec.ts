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
  const cancelled: string[] = [];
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
    if (req.method() === 'DELETE' && path.includes('/attempts/')) {
      cancelled.push(decodeURIComponent(path.split('/').pop() ?? ''));
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith('/connect')) {
      expect(req.postDataJSON()).toEqual({ applicationId: id, installationId });
      return route.fulfill({
        json: {
          url: 'https://discord.com/oauth2/authorize?client_id=' + id,
          flowId: 'flow',
          expiresInSeconds: 600,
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
    .filter({ has: page.getByRole('tab', { name: 'Integrations', exact: true }) });
  await expect(page).toHaveURL(/\/c\/new$/);
  await expect(settings.getByRole('tab', { name: 'Integrations', selected: true })).toBeVisible();
  await settings.getByRole('button', { name: 'Manage Discord applications' }).click();
  const directory = page.getByRole('dialog', { name: 'Discord', exact: true });
  await expect(directory.getByText('No Discord apps yet')).toBeVisible();
  await directory.getByRole('button', { name: 'Add Discord app' }).click();
  const editor = page.getByRole('dialog', { name: 'Add Discord app', exact: true });
  await expect(editor.getByLabel('OAuth redirect URL', { exact: true })).toHaveValue(
    'https://chat.test/api/channels/discord/oauth/callback',
  );
  await editor.getByLabel('Application ID', { exact: true }).fill(id);
  await editor.getByLabel('Name (optional)', { exact: true }).fill('Support');
  await editor.getByLabel('Bot token').fill('fixture-token');
  await editor.getByLabel('Client secret', { exact: true }).fill('fixture-secret');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  // The bot row's dot names what needs attention and its fix, in its tooltip on focus as on hover.
  const bot = directory.getByRole('listitem', { name: 'Support' });
  const conflicted = /^Remove or rename \/ask in the Discord/;
  const dot = bot.getByRole('img', { name: conflicted });
  // Keyboard focus, not a programmatic one: the tooltip answers focus-visible.
  await dot.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(dot).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveText(conflicted);
  await directory.getByRole('button', { name: 'Manage Support' }).click();
  const app = page.getByRole('dialog', { name: 'Support', exact: true });
  // The bot dialog carries no commands dot: the state lives on the bot row only.
  await expect(app.getByRole('img', { name: conflicted })).toHaveCount(0);
  await expect(app.getByRole('button', { name: 'Register commands' })).toHaveCount(0);
  conflict = false;
  await app.getByRole('button', { name: 'Refresh', exact: true }).click();
  await app.getByRole('button', { name: 'Register commands' }).click();
  await expect(
    app.getByRole('status').filter({ hasText: 'Commands are registered.' }),
  ).toBeAttached();
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-settings.png' });
  await app.getByRole('button', { name: 'Manage credentials' }).click();
  const credentials = page.getByRole('dialog', { name: 'Update credentials for Support' });
  await expect(credentials.getByLabel('Bot token')).toBeEmpty();
  await credentials.getByLabel('Bot token').fill('rotated-fixture');
  await credentials.getByRole('button', { name: 'Save', exact: true }).click();
  // The bot dialog's X closes it back to the list under it.
  await app.getByRole('button', { name: 'Close' }).click();
  await expect(bot.getByRole('img', { name: 'Ready · Slash commands active' })).toBeVisible();
  // On a phone the confirmation keeps its desktop footer: one row, spaced, never stacked bars.
  await page.setViewportSize({ width: 390, height: 844 });
  await directory.getByRole('button', { name: 'Manage Support' }).click();
  await app.getByRole('button', { name: 'Disconnect Engineering' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Disconnect server?', exact: true });
  await expect(confirm).toContainText('Engineering');
  const action = confirm.getByRole('button', { name: 'Disconnect server', exact: true });
  // Both rects come from one settled frame: the dialog zooms in, which shrinks the gap.
  const row = await confirm.evaluate(async (dialog) => {
    await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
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
  await app.getByRole('button', { name: 'Reconnect Engineering' }).click();
  const invite = page.getByRole('dialog', { name: 'Reconnect', exact: true });
  const open = invite.getByRole('link', { name: 'Open in Discord' });
  await expect(open).toHaveAttribute(
    'href',
    'https://discord.com/oauth2/authorize?client_id=' + id,
  );
  await expect(open).toHaveAttribute('target', '_blank');
  await page.keyboard.press('Escape');
  await expect(invite).toBeHidden();
  // The link was never opened, so closing the dialog ends its attempt.
  await expect.poll(() => cancelled).toEqual(['flow']);
  await expect(app).toBeVisible();
});
