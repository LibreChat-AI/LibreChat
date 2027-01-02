import { expect, test } from '../fixtures';
import { withMongo } from '../db';

test.use({ storageState: { cookies: [], origins: [] } });

test('automatic OpenID asks after sign-in until the account accepts @scenario:openid-consent-first-sign-in', async ({
  page,
}) => {
  const email = `consent-${crypto.randomUUID()}@example.com`;
  const password = 'TestPassword321!';
  const account = () => withMongo((db) => db.collection('users').findOne({ email }));
  await page.addInitScript(() => localStorage.setItem('navVisible', 'true'));
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        serverDomain: new URL(route.request().url()).origin,
        openidLoginEnabled: true,
        openidAutoRedirect: true,
        interface: {
          ...config.interface,
          termsOfService: { modalAcceptance: true, modalContent: 'Read these terms.' },
        },
      },
    });
  });

  // The harness has no OpenID provider. Its handoff provisions a real local account and cookie.
  await page.route('**/oauth/openid', async (route) => {
    if (!(await account())) {
      const registered = await page.request.post('/api/auth/register', {
        data: { email, password, confirm_password: password, name: 'Consent Tester' },
      });
      expect(registered.ok()).toBeTruthy();
    }
    const login = await page.request.post('/api/auth/login', { data: { email, password } });
    expect(login.ok()).toBeTruthy();
    await route.fulfill({ status: 302, headers: { location: '/c/new' } });
  });

  try {
    const modal = page.getByRole('dialog', { name: 'Terms and conditions' });
    const signIn = async (mode: 'automatic' | 'manual') => {
      const terms = page.waitForResponse('**/api/user/terms');
      await page.goto('/login');
      if (mode === 'manual') {
        // The redirect screen also has an OpenID button. Only the manual page has the form.
        await expect(page.getByLabel('Email')).toBeVisible();
        await expect(page).toHaveURL('/login');
        await page.getByTestId('openid').click();
      }
      await expect(page).toHaveURL(/\/c\/new/);
      return (await terms).json();
    };
    const waitForLogout = async () => {
      await expect(page.getByLabel('Email')).toBeVisible();
      // The form can appear before the logout request finishes.
      await page.waitForFunction(() => localStorage.getItem('logoutPending') === null);
    };

    expect(await signIn('automatic')).toMatchObject({ termsAccepted: false });
    await expect(modal.getByText('Read these terms.')).toBeVisible();
    await modal.getByRole('button', { name: 'I do not accept' }).click();
    await waitForLogout();
    expect(await account()).toMatchObject({ termsAccepted: false });

    expect(await signIn('manual')).toMatchObject({ termsAccepted: false });
    await modal.getByRole('button', { name: 'I accept' }).click();
    await expect(modal).toBeHidden();
    expect(await account()).toMatchObject({ termsAccepted: true });

    await page.getByTestId('nav-user').click();
    await page.getByRole('menuitem', { name: 'Log out' }).click();
    await waitForLogout();

    expect(await signIn('manual')).toMatchObject({ termsAccepted: true });
    await expect(page.getByTestId('nav-user')).toBeVisible();
    await expect(modal).toBeHidden();
  } finally {
    await withMongo((db) => db.collection('users').deleteOne({ email }));
  }
});

test('returning to sign in from auth links and after a concurrent sign-out stays on the manual login page @scenario:openid-manual-return-stays-on-login', async ({
  context,
  page,
}) => {
  const email = `return-${crypto.randomUUID()}@example.com`;
  const password = 'TestPassword321!';
  let openidHits = 0;
  let releaseConfig: () => void = () => undefined;

  await context.addInitScript(() => localStorage.setItem('navVisible', 'true'));
  await context.route('**/api/config*', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        serverDomain: new URL(route.request().url()).origin,
        openidLoginEnabled: true,
        openidAutoRedirect: true,
        emailLoginEnabled: true,
        passwordResetEnabled: true,
        registrationEnabled: true,
        emailEnabled: true,
      },
    });
  });

  await context.route('**/oauth/openid', async (route) => {
    openidHits += 1;
    const registered = await page.request.post('/api/auth/register', {
      data: { email, password, confirm_password: password, name: 'Return Tester' },
    });
    expect(registered.ok()).toBeTruthy();
    const login = await page.request.post('/api/auth/login', { data: { email, password } });
    expect(login.ok()).toBeTruthy();
    await route.fulfill({ status: 302, headers: { location: '/c/new' } });
  });

  try {
    // 1. From /login?redirect=false with a return address, Forgot password -> Back to sign in waits
    await page.goto('/login?redirect=false&redirect_to=%2Fc%2Fnew');
    await expect(page.getByLabel('Email')).toBeVisible();
    await page.getByRole('link', { name: 'Forgot password?' }).click();
    await expect(page).toHaveURL(/\/forgot-password/);
    await page.getByRole('link', { name: 'Back to sign in' }).click();
    await expect(page.getByLabel('Email')).toBeVisible();
    await expect(page).toHaveURL(/\/login\?redirect_to=%2Fc%2Fnew$/);
    expect(openidHits).toBe(0);

    // 2. Sign up -> Sign in waits, and Back after Forgot password waits
    await page.getByRole('link', { name: 'Sign up' }).click();
    await expect(page).toHaveURL(/\/register/);
    await page.getByRole('link', { name: 'Sign in' }).click();
    await expect(page.getByLabel('Email')).toBeVisible();
    expect(openidHits).toBe(0);

    await page.getByRole('link', { name: 'Forgot password?' }).click();
    await expect(page).toHaveURL(/\/forgot-password/);
    await page.goBack();
    await expect(page.getByLabel('Email')).toBeVisible();
    expect(openidHits).toBe(0);

    // 3. Slow /api/config on a waiting tab while another tab signs in and out waits on manual login
    const slow = await context.newPage();
    let markHeld: () => void = () => undefined;
    const configHeld = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const configReleased = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    await slow.route('**/api/config*', async (route) => {
      markHeld();
      await configReleased;
      await route.fallback();
    });
    await slow.goto('/login');
    await configHeld;

    const other = await context.newPage();
    await other.goto('/login');
    await expect(other).toHaveURL(/\/c\/new/);
    expect(openidHits).toBe(1);
    await other.getByTestId('nav-user').click();
    await other.getByRole('menuitem', { name: 'Log out' }).click();
    await expect(other.getByLabel('Email')).toBeVisible();
    await other.waitForFunction(() => localStorage.getItem('logoutPending') === null);

    releaseConfig();
    await expect(slow.getByLabel('Email')).toBeVisible();
    expect(openidHits).toBe(1);
  } finally {
    releaseConfig();
    await withMongo((db) => db.collection('users').deleteOne({ email }));
  }
});
