import { test, expect } from '@playwright/test';

test('reauthentication returns the operator to the same Discord installation', async ({ page }) => {
  const account = {
    id: '000000000000000000000001',
    name: 'Owner',
    email: 'owner@example.test',
    role: 'ADMIN',
  };
  const path =
    '/channels/discord/install?applicationId=123456789012345678&installationId=install_1';
  let signedIn = true;
  let hasLiveSession = false;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/channels/discord/connect') {
      expect(route.request().postDataJSON()).toEqual({
        applicationId: '123456789012345678',
        installationId: 'install_1',
      });
      await route.fulfill(
        hasLiveSession
          ? {
              json: {
                url: 'https://discord.com/oauth2/authorize?state=fixture',
                flowId: 'fixture',
                expiresInSeconds: 60,
              },
            }
          : { status: 409, json: { ok: false, error: { code: 'reauthenticate' } } },
      );
    } else if (url.pathname === '/api/auth/logout') {
      signedIn = false;
      await route.fulfill({ json: { message: 'ok' } });
    } else if (url.pathname === '/api/auth/login') {
      signedIn = true;
      hasLiveSession = true;
      await route.fulfill({ json: { token: 'fixture-token', user: account } });
    } else if (url.pathname === '/api/auth/refresh') {
      await route.fulfill({ json: signedIn ? { token: 'fixture-token', user: account } : {} });
    } else if (url.pathname === '/api/user') {
      await route.fulfill({ json: account });
    } else if (url.pathname === '/api/config') {
      await route.fulfill({
        json: { emailLoginEnabled: true, registrationEnabled: false, appTitle: 'LibreChat' },
      });
    } else {
      await route.fulfill({ json: {} });
    }
  });
  await page.route('https://discord.com/**', (route) =>
    route.fulfill({ contentType: 'text/plain', body: 'Mock Discord authorization' }),
  );
  await page.goto(path);
  const proceed = page.getByRole('button', { name: 'Continue', exact: true });
  await proceed.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toHaveText(
    'Sign in again to continue this Discord installation.',
  );
  if (process.env.DISCORD_INSTALL_SCREENSHOT)
    await page.screenshot({ path: process.env.DISCORD_INSTALL_SCREENSHOT });
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await expect(page).toHaveURL(/[?]redirect_to=/);
  expect(new URL(page.url()).searchParams.get('redirect_to')).toBe(path);
  await page.getByLabel(/email/i).fill(account.email);
  await page
    .getByLabel(/password/i)
    .first()
    .fill('fixture-password');
  await page
    .getByRole('button', { name: /continue|login|log in/i })
    .first()
    .click();
  await expect(page).toHaveURL((url) => url.pathname + url.search === path);
  await proceed.click();
  await expect(page).toHaveURL('https://discord.com/oauth2/authorize?state=fixture');
});
