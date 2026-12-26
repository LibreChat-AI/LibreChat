import type { APIRequestContext, BrowserContext, Browser, Page, Route } from '@playwright/test';
import type { User } from '../../types';
import { getSecondaryE2EUser } from '../../setup/users.mock';
import { closeContext, expect, test } from './fixtures';
import cleanupUser from '../../setup/cleanupUser';
import { NEW_CHAT_PATH } from './helpers';

type AuthRecoveryTestEvent = {
  type: string;
  detail: unknown;
};

type AuthRecoveryTestWindow = Window & {
  __authRecoveryTestEvents: AuthRecoveryTestEvent[];
};

type RefreshTokenBody = {
  token?: string;
};

function createJwt(expiresAtMs: number) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAtMs / 1000) })).toString(
    'base64url',
  );
  return `header.${payload}.signature`;
}

async function getIsolatedStorageState(request: APIRequestContext, user: User) {
  await cleanupUser(user);

  const registerResponse = await request.post('/api/auth/register', {
    data: {
      email: user.email,
      name: user.name,
      password: user.password,
      confirm_password: user.password,
    },
  });
  expect(registerResponse.ok()).toBeTruthy();

  const loginResponse = await request.post('/api/auth/login', {
    data: {
      email: user.email,
      password: user.password,
    },
  });
  expect(loginResponse.ok()).toBeTruthy();

  return request.storageState();
}

test.describe('auth session', () => {
  test('session persists across a full page reload', async ({ page }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.getByTestId('nav-user')).toBeVisible();

    await page.reload({ timeout: 10000 });

    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.getByTestId('nav-user')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
  });

  test('logout ends the session and protects authenticated routes', async ({
    request,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for mock auth tests');
    }

    const user = getSecondaryE2EUser();
    const context = await browser.newContext({
      storageState: await getIsolatedStorageState(request, user),
      baseURL,
    });
    await context.addInitScript(() => {
      localStorage.setItem('navVisible', 'true');
    });
    const page = await context.newPage();

    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await expect(page).not.toHaveURL(/\/login/);

      await page.getByTestId('nav-user').click();
      await page.getByRole('menuitem', { name: 'Log out' }).click();

      await page.waitForURL(/\/login/, { timeout: 10000 });
      await expect(page.getByLabel('Email')).toBeVisible();

      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await expect(page).toHaveURL(/\/login/);
    } finally {
      await closeContext(context).catch(() => undefined);
      await cleanupUser(user);
    }
  });

  test('recovers from an expired bearer during app bootstrap without redirect looping', async ({
    page,
  }) => {
    test.setTimeout(30000);

    const expiredToken = createJwt(Date.now() - 60_000);
    const expiredBearerPaths: string[] = [];
    let refreshCalls = 0;

    await page.addInitScript(() => {
      const testWindow = window as AuthRecoveryTestWindow;
      testWindow.__authRecoveryTestEvents = [];
      window.addEventListener('authRecovery', (event) => {
        testWindow.__authRecoveryTestEvents.push({
          type: 'authRecovery',
          detail: (event as CustomEvent).detail,
        });
      });
      window.addEventListener('authRedirectStarted', (event) => {
        testWindow.__authRecoveryTestEvents.push({
          type: 'authRedirectStarted',
          detail: (event as CustomEvent).detail,
        });
      });
    });

    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;

      if (pathname === '/api/auth/refresh') {
        refreshCalls += 1;
        const response = await route.fetch();
        if (refreshCalls === 1) {
          const body = (await response.json()) as RefreshTokenBody;
          await route.fulfill({
            response,
            json: {
              ...body,
              token: expiredToken,
            },
          });
          return;
        }

        await route.fulfill({ response });
        return;
      }

      if (request.headers().authorization === `Bearer ${expiredToken}`) {
        expiredBearerPaths.push(pathname);
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          json: { message: 'jwt expired' },
        });
        return;
      }

      await route.continue();
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });

    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    await expect.poll(() => refreshCalls).toBe(2);
    expect(expiredBearerPaths.length).toBeGreaterThan(0);

    const events = await page.evaluate(
      () => (window as AuthRecoveryTestWindow).__authRecoveryTestEvents,
    );

    expect(events.filter((event) => event.type === 'authRedirectStarted')).toHaveLength(0);
    expect(
      events.filter((event) => event.type === 'authRecovery').map((event) => event.detail),
    ).toEqual([{ state: 'started' }, { state: 'finished' }]);
  });
});

/** The cookies that would sign the browser back in on reload. */
const SESSION_COOKIE_NAMES = ['refreshToken', 'session_hint'];

type FailedLogout = {
  context: BrowserContext;
  page: Page;
  /** Paths of the auth requests the page sent after the failed logout. */
  authPaths: string[];
  /** Sends the held logout retry to the server and waits for its response. */
  releaseRetry: () => Promise<void>;
};

/**
 * Signs `user` in, makes the first logout fail as a lost connection does, and holds every later
 * logout until `releaseRetry` is called.
 */
async function signOutWithFailedLogout(
  request: APIRequestContext,
  browser: Browser,
  baseURL: string,
  user: User,
): Promise<FailedLogout> {
  const context = await browser.newContext({
    storageState: await getIsolatedStorageState(request, user),
    baseURL,
  });
  await context.addInitScript(() => {
    localStorage.setItem('navVisible', 'true');
  });
  const page = await context.newPage();
  const authPaths: string[] = [];
  let logoutCalls = 0;
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let retried: () => void = () => undefined;
  const retryDone = new Promise<void>((resolve) => {
    retried = resolve;
  });

  await page.route('**/api/auth/logout', async (route: Route) => {
    logoutCalls += 1;
    if (logoutCalls === 1) {
      await route.abort('connectionreset');
      return;
    }
    await released;
    await route.continue().catch(() => undefined);
  });

  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await expect(page).not.toHaveURL(/\/login/);
  await page.getByTestId('nav-user').click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await page.waitForURL(/\/login/, { timeout: 10000 });

  page.on('request', (sent) => {
    const { pathname } = new URL(sent.url());
    if (pathname.startsWith('/api/auth/')) {
      authPaths.push(pathname);
    }
  });
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/api/auth/logout') {
      retried();
    }
  });

  return {
    context,
    page,
    authPaths,
    releaseRetry: async () => {
      release();
      await retryDone;
    },
  };
}

test.describe('auth session after a failed logout', () => {
  test('stays signed out on reload and the retry clears the session cookies', async ({
    request,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for mock auth tests');
    }
    const user = getSecondaryE2EUser();
    const failed = await signOutWithFailedLogout(request, browser, baseURL, user);
    try {
      await failed.page.reload({ timeout: 10000 });
      await expect(failed.page).toHaveURL(/\/login/);
      await expect(failed.page.getByLabel('Email')).toBeVisible();
      await expect.poll(() => failed.authPaths).toContain('/api/auth/logout');
      expect(failed.authPaths).not.toContain('/api/auth/refresh');

      await failed.releaseRetry();

      const names = (await failed.context.cookies()).map((cookie) => cookie.name);
      expect(names.filter((name) => SESSION_COOKIE_NAMES.includes(name))).toEqual([]);
      expect(failed.authPaths).not.toContain('/api/auth/refresh');
    } finally {
      await closeContext(failed.context).catch(() => undefined);
      await cleanupUser(user);
    }
  });

  test('a sign-in in another tab outlives the logout retry of the first', async ({
    request,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for mock auth tests');
    }
    const user = getSecondaryE2EUser();
    const failed = await signOutWithFailedLogout(request, browser, baseURL, user);
    try {
      await failed.page.reload({ timeout: 10000 });
      await expect.poll(() => failed.authPaths).toContain('/api/auth/logout');

      /* The second tab's own retry is answered, so only the first tab still has one in flight. */
      const other = await failed.context.newPage();
      const loginPaths: string[] = [];
      other.on('request', (sent) => {
        const { pathname } = new URL(sent.url());
        if (pathname === '/api/auth/login') {
          loginPaths.push(pathname);
        }
      });
      const answered = other.waitForResponse('**/api/auth/logout');
      await other.goto('/login', { timeout: 10000 });
      await answered;
      await other.locator('#email').fill(user.email);
      await other.locator('#password').fill(user.password);
      await other.getByTestId('login-button').click();
      await expect(other.getByTestId('login-button')).toBeDisabled();
      expect(loginPaths).toEqual([]);

      await failed.releaseRetry();

      await other.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 10000 });
      const names = (await failed.context.cookies()).map((cookie) => cookie.name);
      expect(names).toContain('refreshToken');
      await other.reload({ timeout: 10000 });
      await expect(other.getByTestId('nav-user')).toBeVisible();
    } finally {
      await closeContext(failed.context).catch(() => undefined);
      await cleanupUser(user);
    }
  });

  test('a sign-in waits for the logout retry and then succeeds', async ({
    request,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90000);
    if (typeof baseURL !== 'string') {
      throw new Error('baseURL must be configured for mock auth tests');
    }
    const user = getSecondaryE2EUser();
    const failed = await signOutWithFailedLogout(request, browser, baseURL, user);
    try {
      await failed.page.reload({ timeout: 10000 });
      await expect.poll(() => failed.authPaths).toContain('/api/auth/logout');

      await failed.page.locator('#email').fill(user.email);
      await failed.page.locator('#password').fill(user.password);
      const submit = failed.page.getByTestId('login-button');
      await submit.click();
      await expect(submit).toBeDisabled();
      expect(failed.authPaths).not.toContain('/api/auth/login');

      await failed.releaseRetry();

      await failed.page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 10000 });
      expect(failed.authPaths.filter((path) => path === '/api/auth/login')).toHaveLength(1);
      const names = (await failed.context.cookies()).map((cookie) => cookie.name);
      expect(names).toContain('refreshToken');
      await expect(failed.page.getByTestId('nav-user')).toBeVisible();
    } finally {
      await closeContext(failed.context).catch(() => undefined);
      await cleanupUser(user);
    }
  });
});
