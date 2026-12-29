import { test, expect } from '@playwright/test';

for (const mode of [
  'silent',
  'interactive',
  'different user',
  'different tenant',
  'tampered destination',
  'expired',
]) {
  test(`OpenID Discord install recovery: ${mode}`, async ({ page, baseURL }) => {
    test.setTimeout(180000);
    const operator = {
      id: '000000000000000000000001',
      name: 'Owner',
      email: 'owner@example.test',
      role: 'ADMIN',
      tenantId: 'tenant',
    };
    const query =
      'applicationId=123456789012345678&installationId=550e8400-e29b-41d4-a716-446655440000';
    const attempts: unknown[] = [];
    const logouts: string[] = [];
    let user = operator;
    let active = false;
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/channels/discord/connect') {
        attempts.push(route.request().postDataJSON());
        await route.fulfill(
          active
            ? {
                json: {
                  url: 'https://discord.com/oauth2/authorize?state=fresh',
                  flowId: 'fresh',
                  expiresInSeconds: 60,
                },
              }
            : {
                status: 409,
                json: {
                  ok: false,
                  error: {
                    code: 'reauthenticate',
                    lifetimeMs: mode === 'expired' ? 60000 : 600000,
                  },
                },
              },
        );
      } else if (path === '/api/auth/logout') {
        logouts.push(path);
        await route.fulfill({ status: 400, json: {} });
      } else if (path === '/api/auth/refresh')
        await route.fulfill({ json: { token: 'fixture', user } });
      else if (path === '/api/user') await route.fulfill({ json: user });
      else if (path === '/api/projects')
        await route.fulfill({ json: { projects: [], hasMore: false } });
      else if (path === '/api/convos')
        await route.fulfill({ json: { conversations: [], pageInfo: { hasMore: false } } });
      else if (
        [
          '/api/files',
          '/api/presets',
          '/api/tags',
          '/api/user/settings/favorites',
          '/api/user/settings/pinned-order',
          '/api/agents/chat/active',
        ].includes(path)
      )
        await route.fulfill({ json: [] });
      else if (path === '/api/config')
        await route.fulfill({
          json: { serverDomain: baseURL, appTitle: 'LibreChat', openidLoginEnabled: true },
        });
      else await route.fulfill({ json: {} });
    });
    await page.route('**/oauth/openid', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<script>location.replace("https://id.example.test/authorize")</script>',
      }),
    );
    const callback = new URL('/oauth/openid/callback', baseURL).href;
    await page.route('https://id.example.test/authorize', (route) =>
      route.fulfill(
        mode === 'interactive' || mode === 'expired'
          ? {
              contentType: 'text/html',
              body: '<form action="' + callback + '"><button>Sign in</button></form>',
            }
          : {
              contentType: 'text/html',
              body: '<script>location.replace(' + JSON.stringify(callback) + ')</script>',
            },
      ),
    );
    await page.route('**/oauth/openid/callback*', async (route) => {
      active = true;
      if (mode === 'different user') user = { ...operator, id: '000000000000000000000002' };
      if (mode === 'different tenant') user = { ...operator, tenantId: 'other' };
      const html =
        mode === 'tampered destination'
          ? '<script>sessionStorage.setItem("post_login_redirect_to","/channels/discord/install/resume?applicationId=999");location.replace("/c/new")</script>'
          : '<script>location.replace("/c/new")</script>';
      await route.fulfill({ contentType: 'text/html', body: html });
    });
    await page.route('https://discord.com/**', (route) =>
      route.fulfill({ contentType: 'text/plain', body: 'Mock authorization' }),
    );
    // The dialog's Reconnect sends the same request and, on reauthentication, stores this record.
    await page.goto('/c/new');
    const path = '/channels/discord/install/resume?' + query;
    await page.evaluate(
      ([target, id, tenantId, lifetime]) =>
        sessionStorage.setItem(
          'discord-install-return',
          JSON.stringify([target, id, tenantId, Date.now() + lifetime]),
        ),
      [path, operator.id, operator.tenantId, mode === 'expired' ? 60000 : 600000],
    );
    await page.goto(path);
    await expect(page.getByRole('alert')).toHaveText(
      'Sign in again to continue this Discord installation.',
    );
    await page.getByRole('button', { name: 'Sign in again', exact: true }).click();
    if (mode === 'interactive' || mode === 'expired') {
      const signIn = page.getByRole('button', { name: 'Sign in' });
      await expect(signIn).toBeVisible();
      if (mode === 'expired') {
        // Expire the pending installation while the user is at the identity provider.
        const now = await page.evaluate(() => Date.now());
        await page.clock.setSystemTime(now + 60_000);
      }
      await signIn.click();
    }
    if (mode === 'silent' || mode === 'interactive') {
      await expect(page).toHaveURL('https://discord.com/oauth2/authorize?state=fresh', {
        timeout: 90000,
      });
      const input = {
        applicationId: '123456789012345678',
        installationId: '550e8400-e29b-41d4-a716-446655440000',
      };
      const returning = { id: operator.id, tenantId: operator.tenantId };
      expect(attempts).toEqual([
        { ...input, returning },
        { ...input, returning },
      ]);
    } else {
      await expect
        .poll(
          async () =>
            page
              .evaluate(() => ({
                path: location.pathname,
                pending: sessionStorage.getItem('discord-install-return') !== null,
                redirect: sessionStorage.getItem('post_login_redirect_to') !== null,
              }))
              .catch(() => null),
          { timeout: 90000 },
        )
        .toEqual({ path: '/c/new', pending: false, redirect: false });
      await expect(page).toHaveURL((url) => url.pathname === '/c/new');
      await expect(page.getByRole('heading', { name: 'New chat', exact: true })).toBeVisible();
      expect(attempts).toHaveLength(1);
    }
    expect(logouts).toEqual([]);
  });
}
