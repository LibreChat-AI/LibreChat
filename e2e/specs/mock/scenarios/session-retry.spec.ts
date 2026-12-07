import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { expect, test } from '../fixtures';

/** How the mocked refresh endpoint answers: as the session check being down, as a denial, or by
 * passing the request to the server. */
type RefreshMode = 'unavailable' | 'denied' | 'server';

/** Routes `/api/auth/refresh` through `getMode`, so a test can change the answer mid-test. */
async function routeRefresh(page: Page, getMode: () => RefreshMode) {
  await page.route(
    (url) => url.pathname === '/api/auth/refresh',
    async (route) => {
      const mode = getMode();
      if (mode === 'unavailable') {
        await route.fulfill({ status: 503, json: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } });
        return;
      }
      if (mode === 'denied') {
        await route.fulfill({
          status: 401,
          json: { message: 'Refresh token expired or not found for this user' },
        });
        return;
      }
      await route.continue();
    },
  );
}

const retryHeading = (page: Page) =>
  page.getByRole('heading', { level: 1, name: "We couldn't verify your session" });

test.describe('session-check Retry screen @scenario:session-retry', () => {
  test('Retry restores the session once the session check recovers', async ({ page }) => {
    let mode: RefreshMode = 'unavailable';
    await routeRefresh(page, () => mode);

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await expect(retryHeading(page)).toBeVisible({ timeout: 15000 });
    await expect(page).toHaveURL(new RegExp(`${NEW_CHAT_PATH}$`));

    mode = 'server';
    await page.getByRole('button', { name: 'Retry' }).click();

    await expect(retryHeading(page)).toBeHidden({ timeout: 15000 });
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    await expect(page).not.toHaveURL(/\/login/);
  });

  test('a denied refresh opens the login page instead of Retry', async ({ page }) => {
    await routeRefresh(page, () => 'denied');

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });

    await expect(page).toHaveURL(/\/login/, { timeout: 15000 });
    await expect(page.getByTestId('login-button')).toBeVisible();
    await expect(retryHeading(page)).toBeHidden();
  });

  test('Sign in again keeps the previous account signed out after the session check recovers', async ({
    page,
    context,
  }) => {
    let mode: RefreshMode = 'unavailable';
    await routeRefresh(page, () => mode);
    /** The logout never reaches the server, so the refresh cookie stays valid in the browser. */
    await page.route(
      (url) => url.pathname === '/api/auth/logout',
      (route) => route.abort('connectionreset'),
    );

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await expect(retryHeading(page)).toBeVisible({ timeout: 15000 });

    await page.getByRole('button', { name: 'Sign in again' }).click();
    await expect(page).toHaveURL(/\/login/, { timeout: 15000 });

    mode = 'server';
    const authPaths: string[] = [];
    page.on('request', (sent) => {
      const { pathname } = new URL(sent.url());
      if (pathname.startsWith('/api/auth/')) {
        authPaths.push(pathname);
      }
    });

    await page.reload({ timeout: 15000 });

    await expect(page.getByTestId('login-button')).toBeVisible({ timeout: 15000 });
    await expect.poll(() => authPaths).toContain('/api/auth/logout');
    await expect(page).toHaveURL(/\/login/);
    expect(authPaths).not.toContain('/api/auth/refresh');
    const cookieNames = (await context.cookies()).map((cookie) => cookie.name);
    expect(cookieNames).toContain('refreshToken');
  });
});
