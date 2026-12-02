import { expect, test } from '@playwright/test';
import { withMongo } from '../db';

test.use({ storageState: { cookies: [], origins: [] } });

test('declining stops provisioning and continuing still requires authenticated acceptance @scenario:openid-consent-first-sign-in', async ({
  page,
}) => {
  const email = `consent-${crypto.randomUUID()}@example.com`;
  const password = 'TestPassword321!';
  let handoffs = 0;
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
    handoffs++;
    const registered = await page.request.post('/api/auth/register', {
      data: { email, password, confirm_password: password, name: 'Consent Tester' },
    });
    expect(registered.ok()).toBeTruthy();
    const login = await page.request.post('/api/auth/login', { data: { email, password } });
    expect(login.ok()).toBeTruthy();
    await route.fulfill({ status: 302, headers: { location: '/c/new' } });
  });

  try {
    await page.goto('/login');
    const prompt = page.getByRole('dialog', { name: 'Sign in' });
    await expect(prompt.getByText('Read these terms.')).toBeVisible();
    await prompt.getByRole('button', { name: 'I do not accept' }).click();
    await expect(prompt).toBeHidden();
    expect(handoffs).toBe(0);
    expect(await withMongo((db) => db.collection('users').countDocuments({ email }))).toBe(0);

    await page.reload();
    await prompt.getByRole('button', { name: 'Continue' }).click();
    const modal = page.getByRole('dialog', { name: 'Terms and Conditions' });
    await expect(modal.getByText('Read these terms.')).toBeVisible();
    expect(handoffs).toBe(1);
    const account = await withMongo((db) => db.collection('users').findOne({ email }));
    expect(account).toBeTruthy();
    expect(account?.termsAccepted).not.toBe(true);
  } finally {
    await withMongo((db) => db.collection('users').deleteOne({ email }));
  }
});
