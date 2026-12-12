import { accountButton } from './ui-scale.helpers';
import { expect, test } from '../fixtures';

test.use({ serviceWorkers: 'block' });

test('configures an empty registry, retries a cancelled install and verifies the server after reload @scenario:discord-install-and-result-pages', async ({
  page,
  baseURL,
}) => {
  const applicationId = '123456789012345678';
  const installationId = '842da913-f922-481c-b836-05d602562ccd';
  const revision = '12578f36-c33e-47dd-a63c-d4d10f155c94';
  let configured = false;
  let connected = false;
  let starts = 0;
  await page.route('**/api/endpoints', (route) =>
    route.fulfill({
      json: {
        agents: { capabilities: [], channels: { enabled: true, discord: { enabled: true } } },
      },
    }),
  );
  await page.route('**/api/channels/discord/apps', async (route) => {
    if (route.request().method() === 'PUT') configured = true;
    const app = {
      applicationId,
      revision,
      name: 'Support',
      botUserId: '55',
      publicKey: 'ab'.repeat(32),
    };
    await route.fulfill({
      json:
        route.request().method() === 'PUT'
          ? app
          : {
              applications: configured ? [app] : [],
              setup: { oauthCallbackUrl: 'https://chat.test/api/channels/discord/oauth/callback' },
            },
    });
  });
  await page.route('**/api/channels/discord/apps/*/commands?*', (route) =>
    route.fulfill({ json: { state: 'registered' } }),
  );
  await page.route('**/api/channels/discord/guilds', (route) =>
    route.fulfill({
      json: {
        guilds: connected
          ? [
              {
                applicationId,
                installationId,
                revision,
                name: 'Engineering',
                guildId: '456',
                state: 'active',
              },
            ]
          : [],
      },
    }),
  );
  await page.route('**/api/channels/discord/connect', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ applicationId });
    starts++;
    await route.fulfill({
      json: {
        url: 'https://discord.com/oauth2/authorize?state=fixture-' + starts,
        flowId: 'fixture-' + starts,
        expiresInSeconds: 600,
      },
    });
  });
  await page.route('https://discord.com/oauth2/authorize**', async (route) => {
    connected = starts === 2;
    const result = new URL('/channels/discord/result', baseURL);
    result.searchParams.set('applicationId', applicationId);
    if (connected) {
      result.searchParams.set('installationId', installationId);
      result.searchParams.set('result', 'connected');
    } else result.searchParams.set('error', 'discord_authorization_failed');
    await route.fulfill({ status: 302, headers: { location: result.href }, body: '' });
  });
  await page.goto('/c/new');
  await (await accountButton(page)).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: /Settings/ });
  await settings.getByRole('tab', { name: 'Account' }).click();
  await settings.getByRole('button', { name: 'Manage Discord applications' }).click();
  const directory = page.getByRole('dialog', { name: 'Discord', exact: true });
  await directory.getByRole('button', { name: 'Add Discord app' }).click();
  const editor = page.getByRole('dialog', { name: 'Add Discord app', exact: true });
  await editor.getByLabel('Application ID', { exact: true }).fill(applicationId);
  await editor.getByLabel('Name (optional)', { exact: true }).fill('Support');
  await editor.getByLabel('Bot token').fill('fixture-token');
  await editor.getByLabel('Client secret', { exact: true }).fill('fixture-secret');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  // A first server is connected from the bot's own view.
  await directory.getByRole('button', { name: 'Manage Support' }).click();
  await page
    .getByRole('dialog', { name: 'Support', exact: true })
    .getByRole('link', { name: 'Connect a server' })
    .click();
  await page.getByRole('button', { name: 'Continue to Discord' }).click();
  await expect(page.getByRole('alert')).toContainText('did not finish');
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-cancel.png' });
  await page.getByRole('link', { name: 'Retry' }).click();
  await page.getByRole('button', { name: 'Continue to Discord' }).click();
  await expect(page.getByRole('status')).toContainText('Engineering');
  await page.reload();
  await expect(page.getByRole('status')).toContainText('Engineering');
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-complete.png' });
  expect(starts).toBe(2);
  connected = false;
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('This server is unavailable');
});
