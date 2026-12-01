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
    const now = new Date();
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
                  error: { code: 'reauthenticate', lifetimeMs: 60000 },
                },
              },
        );
      } else if (path === '/api/auth/logout') {
        logouts.push(path);
        await route.fulfill({ status: 400, json: {} });
      } else if (path === '/api/auth/refresh')
        await route.fulfill({ json: { token: 'fixture', user } });
      else if (path === '/api/user') await route.fulfill({ json: user });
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
    await page.goto('/channels/discord/install?' + query);
    await page.getByRole('button', { name: 'Continue', exact: true }).press('Enter');
    await expect(page.getByRole('alert')).toHaveText(
      'Sign in again to continue this Discord installation.',
    );
    await page.getByRole('button', { name: 'Login', exact: true }).click();
    if (mode === 'interactive' || mode === 'expired') {
      const signIn = page.getByRole('button', { name: 'Sign in' });
      await expect(signIn).toBeVisible();
      if (mode === 'expired') await page.clock.setFixedTime(new Date(now.getTime() + 120000));
      await signIn.click();
    }
    if (mode === 'silent' || mode === 'interactive') {
      await expect(page).toHaveURL('https://discord.com/oauth2/authorize?state=fresh');
      const input = {
        applicationId: '123456789012345678',
        installationId: '550e8400-e29b-41d4-a716-446655440000',
      };
      expect(attempts).toEqual([
        input,
        { ...input, returning: { id: operator.id, tenantId: operator.tenantId } },
      ]);
    } else {
      await page.waitForFunction(
        () =>
          location.pathname === '/c/new' &&
          sessionStorage.getItem('discord-install-return') === null,
      );
      await expect(page).toHaveURL((url) => url.pathname === '/c/new');
      expect(attempts).toHaveLength(1);
    }
    expect(logouts).toEqual([]);
  });
}
