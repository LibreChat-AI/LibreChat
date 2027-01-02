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
