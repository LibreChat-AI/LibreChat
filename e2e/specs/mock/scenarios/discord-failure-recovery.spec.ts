import type { Page } from '@playwright/test';
import type { DiscordApplication, DiscordGuild } from 'librechat-data-provider';
import translations from '../../../../client/src/locales/en/translation.json';
import { expect, test } from '../fixtures';
import { openSidebar } from './sidebar';

test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

const themes = ['light', 'dark'] as const;
const token = 'browser-test-placeholder-token';
const app: DiscordApplication = {
  applicationId: '123456789012345678',
  botUserId: '223456789012345678',
  publicKey: 'a'.repeat(64),
  name: 'Browser application',
  revision: 'app-r1',
  createdBy: 'browser-admin',
  authorityWrites: 0,
};
const guild: DiscordGuild = {
  applicationId: app.applicationId,
  installationId: 'browser-installation',
  guildId: '323456789012345678',
  guildName: 'Browser server',
  revision: 'guild-r1',
  createdBy: 'browser-admin',
  authorityWrites: 0,
  status: 'active',
};

/** Every code the callback redirects with that has its own remedy, and the message it must show. */
const landing = [
  ['discord_forbidden', translations.com_ui_discord_admin],
  ['discord_not_configured', translations.com_ui_discord_disabled],
  ['discord_invalid_state', translations.com_ui_discord_oauth_restart],
  ['discord_invalid_input', translations.com_ui_discord_oauth_restart],
  ['discord_invalid_grant', translations.com_ui_discord_oauth_restart],
  ['discord_application_changed', translations.com_ui_discord_oauth_changed],
  ['discord_installation_changed', translations.com_ui_discord_oauth_changed],
  ['discord_guild_changed', translations.com_ui_discord_guild_changed],
  ['discord_missing_permissions', translations.com_ui_discord_permissions],
  ['discord_unsupported_installation', translations.com_ui_discord_code_grant],
  ['discord_provider_refused', translations.com_ui_discord_oauth_refused],
  ['discord_rate_limited', translations.com_ui_discord_rate_limited],
  ['discord_provider_unavailable', translations.com_ui_discord_provider_unavailable],
  ['discord_timeout', translations.com_ui_discord_provider_unavailable],
  ['discord_transactions_unavailable', translations.com_ui_channels_transaction_required],
] as const;

async function openManage(page: Page) {
  await page
    .getByRole('region', { name: translations.com_ui_discord_title, exact: true })
    .getByRole('button', { name: translations.com_ui_manage, exact: true })
    .click();
}

async function openDiscord(page: Page) {
  await page.goto('/c/new');
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Account', exact: true }).click();
  await openManage(page);
  return page.getByRole('dialog', { name: translations.com_ui_discord_manage_title, exact: true });
}

for (const theme of themes) {
  test(`Discord keeps failures in view and keyboard dismissals return focus to the originating control (${theme}) @scenario:discord-failed-save-keyboard-recovery-${theme}`, async ({
    page,
  }) => {
    test.setTimeout(90000);
    let current = app;
    let failing = true;
    let connectFails = false;
    let server: DiscordGuild = guild;
    let disconnectCommits = false;
    let readsDown = false;
    let guildsDown = false;
    let paged = false;
    let pageFails = false;
    const further: Record<string, DiscordApplication> = {
      c2: { ...app, applicationId: '423456789012345678', name: 'Second application' },
      c3: { ...app, applicationId: '523456789012345678', name: 'Third application' },
    };
    const following: Record<string, string> = { '': 'c2', c2: 'c3' };
    const writes: Record<string, unknown>[] = [];
    await page.addInitScript((mode) => localStorage.setItem('color-theme', mode), theme);
    /** The authorization popup navigates to Discord: serve a stub so nothing leaves the machine. */
    await page
      .context()
      .route('https://discord.com/**', (route) =>
        route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Discord stub</p>' }),
      );
    await page.route('**/api/channels/workspaces**', (route) =>
      route.fulfill({ status: 404, json: { message: 'Unavailable' } }),
    );
    await page.route('**/api/channels/discord/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const method = request.method();
      if (method === 'GET' && path.includes('/dm/')) {
        return route.fulfill({ json: { ok: true, value: { enabled: true, selections: [] } } });
      }
      if (method === 'GET' && path.endsWith('/apps')) {
        const cursor = new URL(request.url()).searchParams.get('cursor') ?? '';
        if (readsDown) return route.fulfill({ status: 503, json: { message: 'Unavailable' } });
        if (paged && pageFails && cursor === 'c3') {
          pageFails = false;
          return route.fulfill({ status: 503, json: { message: 'Unavailable' } });
        }
        const next = paged ? following[cursor] : undefined;
        return route.fulfill({
          json: {
            applications: paged && cursor ? [further[cursor]] : [current],
            ...(next ? { next } : {}),
            setup: { oauthCallbackUrl: 'https://chat.example/api/channels/discord/callback' },
          },
        });
      }
      if (method === 'GET' && path.endsWith('/guilds')) {
        if (readsDown || guildsDown) {
          return route.fulfill({ status: 503, json: { message: 'Unavailable' } });
        }
        return route.fulfill({ json: { guilds: [server] } });
      }
      if (method === 'DELETE' && path.endsWith(`/guilds/${guild.installationId}`)) {
        /** The write may have landed before the failure was reported: the reads then show a new revision. */
        if (disconnectCommits) server = { ...guild, status: 'disconnected', revision: 'guild-r2' };
        return route.fulfill({
          status: disconnectCommits ? 504 : 429,
          json: { ok: false, error: { code: disconnectCommits ? 'timeout' : 'rate_limited' } },
        });
      }
      if (method === 'PUT' && path.endsWith('/apps')) {
        writes.push(request.postDataJSON());
        if (failing) {
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: { code: 'unsupported_installation', message: `Bot ${token} refused` },
            },
          });
        }
        current = { ...current, revision: 'app-r3' };
        return route.fulfill({ json: current });
      }
      if (method === 'POST' && path.endsWith('/commands')) {
        return route.fulfill({ status: 429, json: { ok: false, error: { code: 'rate_limited' } } });
      }
      if (method === 'POST' && path.endsWith('/connect')) {
        return connectFails
          ? route.fulfill({
              status: 409,
              json: { ok: false, error: { code: 'application_changed' } },
            })
          : route.fulfill({
              json: {
                url: `https://discord.com/oauth2/authorize?client_id=${app.applicationId}`,
                flowId: 'browser-flow',
                expiresInSeconds: 600,
              },
            });
      }
      if (method === 'DELETE' && path.endsWith('/attempts/browser-flow')) {
        return route.fulfill({ json: true });
      }
      return route.fulfill({ status: 400, json: { message: 'Unexpected request' } });
    });

    const discord = await openDiscord(page);
    const update = discord.getByRole('button', {
      name: 'Update credentials for Browser application',
    });
    const editor = page.getByRole('dialog', {
      name: translations.com_ui_discord_app_rotate,
      exact: true,
    });
    const botToken = editor.getByLabel('Bot token', { exact: true });
    const save = editor.getByRole('button', { name: 'Save', exact: true });
    await update.click();
    await botToken.fill(token);

    await save.focus();
    await page.keyboard.press('Enter');
    const failure = editor
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_code_grant });
    await expect(failure).toBeInViewport({ ratio: 1 });
    await expect(failure).toBeFocused();
    expect(await page.locator('body').innerText()).not.toContain(token);
    await expect(botToken).toHaveValue('');

    /** The write may have landed elsewhere: only a refresh may reveal the current revision. */
    current = { ...app, revision: 'app-r2' };
    failing = false;
    await page.keyboard.press('Tab');
    await expect(failure.getByRole('button', { name: 'Refresh', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(failure).toHaveCount(0);
    await expect(botToken).toHaveCount(0);
    await expect(update).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(botToken).toBeFocused();
    await botToken.fill(token);
    await save.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText(translations.com_ui_discord_saved, { exact: true })).toBeVisible();
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({ expectedRevision: 'app-r1' });
    expect(writes[1]).toMatchObject({ expectedRevision: 'app-r2', botToken: token });
    /** A saved credential still returns focus to its trigger once the reads settle. */
    await expect(update).toBeFocused();

    /** A rejected command registration: its notice takes focus and Refresh hands it back to Update commands. */
    const connection = discord.getByRole('button', {
      name: 'Connection settings for Browser application',
    });
    const connectionDialog = page.getByRole('dialog', {
      name: translations.com_ui_discord_settings,
      exact: true,
    });
    await connection.focus();
    await page.keyboard.press('Enter');
    const register = connectionDialog.getByRole('button', {
      name: 'Update commands for Browser application',
    });
    await register.focus();
    await page.keyboard.press('Enter');
    const limited = connectionDialog
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_rate_limited });
    await expect(limited).toBeInViewport({ ratio: 1 });
    await expect(limited).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(limited.getByRole('button', { name: 'Refresh', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(limited).toHaveCount(0);
    await expect.soft(register, 'Refresh returns focus to Update commands').toBeFocused();
    await page.keyboard.press('Escape');
    await expect(connectionDialog).toHaveCount(0);
    await expect
      .soft(connection, 'Closing the settings returns focus to its trigger')
      .toBeFocused();

    /** A pending authorization: Cancel removes its own dialog and focus goes back to Connect. */
    const connect = discord.getByRole('button', {
      name: 'Connect a server for Browser application',
    });
    const connecting = page.getByRole('dialog', {
      name: translations.com_ui_discord_connecting,
      exact: true,
    });
    const failedConnection = page.getByRole('dialog', {
      name: translations.com_ui_discord_connection_failed,
      exact: true,
    });
    await expect(connect).toBeEnabled();
    await connect.focus();
    await page.keyboard.press('Enter');
    const pending = connecting
      .getByRole('status')
      .filter({ hasText: translations.com_ui_discord_pending });
    await expect(pending).toBeVisible();
    await connecting.getByRole('button', { name: 'Cancel', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(connecting).toHaveCount(0);
    await expect.soft(connect, 'Cancel returns focus to Connect').toBeFocused();

    /** The callback landing page names its failure to the dialog that started the authorization. */
    await connect.focus();
    await page.keyboard.press('Enter');
    await expect(pending).toBeVisible();
    const landing = await page.context().newPage();
    await landing.goto('/oauth/error?error=discord_provider_refused&flow=browser-flow');
    const refusedByDiscord = failedConnection
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_oauth_refused });
    await expect(refusedByDiscord).toBeVisible();
    await expect(refusedByDiscord).toContainText(translations.com_ui_discord_unconfirmed);
    await expect(refusedByDiscord).toBeFocused();
    await landing.close();
    await failedConnection.getByRole('button', { name: 'Cancel', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(failedConnection).toHaveCount(0);
    await expect
      .soft(connect, 'Cancel returns focus to Connect after a callback failure')
      .toBeFocused();

    /** A rejected connection leaves two notices: dismissing the first hands focus to the second. */
    connectFails = true;
    await expect(connect).toBeEnabled();
    await connect.focus();
    await page.keyboard.press('Enter');
    const changed = failedConnection
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_changed });
    const unconfirmed = failedConnection
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_unconfirmed });
    await expect(changed).toBeVisible();
    await expect(unconfirmed).toBeVisible();
    await changed.getByRole('button', { name: 'Refresh', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(changed).toHaveCount(0);
    await expect.soft(unconfirmed, 'the remaining notice takes focus').toBeFocused();
    const dismiss = failedConnection.getByRole('button', { name: 'Cancel', exact: true });
    await page.keyboard.press('Tab');
    await expect.soft(dismiss, 'Tab from the notice reaches Cancel').toBeFocused();
    await dismiss.focus();
    await page.keyboard.press('Enter');
    await expect(failedConnection).toHaveCount(0);
    await expect
      .soft(connect, 'Cancel returns focus to Connect after a failed connection')
      .toBeFocused();

    /** A rejected disconnection: the failure takes focus inside the dialog and Escape hands it back. */
    const disconnect = discord.getByRole('button', { name: 'Disconnect Browser server' });
    const confirmation = page.getByRole('alertdialog', {
      name: translations.com_ui_discord_disconnect,
    });
    const confirmAction = confirmation.getByRole('button', {
      name: translations.com_ui_discord_disconnect,
      exact: true,
    });
    const reopen = async () => {
      await expect(disconnect).toBeEnabled();
      await disconnect.focus();
      await page.keyboard.press('Enter');
      await expect(confirmation).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(confirmAction).toBeFocused();
      await page.keyboard.press('Enter');
    };
    await reopen();
    const refused = confirmation
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_rate_limited });
    await expect(refused).toBeFocused();
    /** The reads behind the failure show the same revision, so a retry is still meaningful. */
    await expect(confirmAction).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(confirmation).toHaveCount(0);
    await expect
      .soft(disconnect, 'Escape returns focus to Disconnect after a failed disconnection')
      .toBeFocused();

    /** A disconnection that committed before its failure was reported cannot be retried from the stale dialog. */
    disconnectCommits = true;
    await reopen();
    const changedServer = confirmation
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_disconnect_stale });
    await expect(changedServer).toBeFocused();
    await expect(confirmAction).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(confirmation).toHaveCount(0);
    await expect(disconnect).toHaveCount(0);
    await expect
      .soft(
        discord.getByRole('heading', { name: translations.com_ui_discord_guilds }),
        'Escape falls back to the Servers heading once the server changed',
      )
      .toBeFocused();

    /** A remount brings the active server back, then a failed reread behind the dialog is explained inside it. */
    const reopenDiscord = async () => {
      await page.keyboard.press('Escape');
      await expect(discord).toHaveCount(0);
      await openManage(page);
      await expect(discord).toBeVisible();
    };
    server = guild;
    disconnectCommits = false;
    await reopenDiscord();
    guildsDown = true;
    await reopen();
    const unread = confirmation
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_disconnect_unread });
    await expect(unread).toBeVisible();
    await expect(confirmAction).toBeDisabled();
    /** The hint is announced, not focused: the failure the user is reading keeps focus. */
    await expect(refused).toBeFocused();
    guildsDown = false;
    await page.keyboard.press('Tab');
    await expect(unread.getByRole('button', { name: 'Retry', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(unread).toHaveCount(0);
    await expect
      .soft(
        confirmation.getByRole('button', { name: 'Cancel', exact: true }),
        'a reread that succeeds returns focus to Cancel',
      )
      .toBeFocused();
    await expect(confirmAction).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(confirmation).toHaveCount(0);
    await expect
      .soft(disconnect, 'Escape returns focus to Disconnect after the reread')
      .toBeFocused();

    /** A first load that fails lands on the Applications heading after Retry, and paged reads keep focus in place. */
    readsDown = true;
    paged = true;
    pageFails = true;
    await reopenDiscord();
    const unreadable = discord
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_unreachable });
    const applicationsHeading = discord.getByRole('heading', {
      name: translations.com_ui_discord_apps,
    });
    await expect(unreadable).toBeVisible();
    readsDown = false;
    await unreadable.getByRole('button', { name: 'Retry', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(discord.getByText('Browser application')).toBeVisible();
    await expect.soft(applicationsHeading, 'Retry lands on the Applications heading').toBeFocused();
    const moreApplications = discord.getByRole('button', {
      name: translations.com_ui_discord_more_apps,
    });
    await moreApplications.focus();
    await page.keyboard.press('Enter');
    await expect(discord.getByText('Second application')).toBeVisible();
    await expect.soft(moreApplications, 'Load more keeps focus while pages remain').toBeFocused();
    await page.keyboard.press('Enter');
    const pageFailed = discord
      .getByRole('alert')
      .filter({ hasText: translations.com_ui_discord_unreachable });
    await expect(pageFailed).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(pageFailed.getByRole('button', { name: 'Retry', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(discord.getByText('Third application')).toBeVisible();
    await expect(moreApplications).toHaveCount(0);
    await expect
      .soft(applicationsHeading, 'the last page hands focus to the Applications heading')
      .toBeFocused();
  });

  test(`Discord callback failures land on a localized, actionable page (${theme}) @scenario:discord-oauth-landing-failures-${theme}`, async ({
    page,
  }) => {
    await page.addInitScript((mode) => localStorage.setItem('color-theme', mode), theme);
    for (const [code, message] of landing) {
      await page.goto(`/oauth/error?error=${code}&flow=flow-a`);
      await expect(page.getByRole('heading', { level: 1 }), code).toBeVisible();
      await expect(page.getByText(message, { exact: true }), code).toBeVisible();
    }
    /** Codes with no distinct remedy, and codes this client does not know, stay generic. */
    for (const code of [
      'discord_unavailable',
      'discord_principal_unavailable',
      'discord_unknown',
    ]) {
      await page.goto(`/oauth/error?error=${code}`);
      await expect(
        page.getByText(translations.com_ui_oauth_error_generic, { exact: true }),
        code,
      ).toBeVisible();
    }
    /** Provider text carried in the redirect is never rendered. */
    await page.goto(
      `/oauth/error?error=discord_provider_refused&error_description=${encodeURIComponent(`Bot ${token} refused`)}`,
    );
    await expect(
      page.getByText(translations.com_ui_discord_oauth_refused, { exact: true }),
    ).toBeVisible();
    expect(await page.locator('body').innerText()).not.toContain(token);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/oauth/error?error=discord_provider_refused');
    await expect(
      page.getByText(translations.com_ui_discord_oauth_refused, { exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
  });
}
