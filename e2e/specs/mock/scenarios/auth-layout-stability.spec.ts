import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';

test.use({ storageState: { cookies: [], origins: [] } });

const LONG_EMAIL =
  'bartholomew.fitzgerald.engineering.operations@northwindindustriesholdings.example.com';

async function serveDelayedConfig(
  page: Page,
  delayMs: number,
  overrides: Record<string, unknown> = {},
) {
  let requests = 0;
  await page.route(
    (url) => url.pathname === '/api/config',
    async (route) => {
      requests += 1;
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      await route.fulfill({
        response,
        json: {
          ...body,
          emailEnabled: true,
          emailLoginEnabled: true,
          registrationEnabled: true,
          ...overrides,
        },
      });
    },
  );
  return () => requests;
}

test.describe('auth layout, validation, and floating-label stability', () => {
  test('auth routes hold logo, heading, 2FA setup action, and registration inputs steady across cold config and background refetch @scenario:auth-cold-load-and-refetch-stability', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    let holdConfig = true;
    let waiters: Array<() => void> = [];
    let resolveIntercepted: (() => void) | null = null;
    let configIntercepted = new Promise<void>((resolve) => {
      resolveIntercepted = resolve;
    });
    const releaseConfig = () => {
      holdConfig = false;
      const pending = waiters;
      waiters = [];
      for (const resolve of pending) {
        resolve();
      }
    };
    const armConfigBarrier = () => {
      holdConfig = true;
      configIntercepted = new Promise<void>((resolve) => {
        resolveIntercepted = resolve;
      });
    };
    await page.route(
      (url) => url.pathname === '/api/banner',
      (route) => route.fulfill({ status: 200, json: null }),
    );
    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as Record<string, unknown>;
        if (holdConfig) {
          resolveIntercepted?.();
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
        }
        await route.fulfill({
          response,
          json: {
            ...body,
            emailEnabled: true,
            emailLoginEnabled: true,
            registrationEnabled: true,
          },
        });
      },
    );

    // 1. /login/2fa/setup: heading renders immediately so Generate QR Code does not jump when /api/config resolves
    await page.addInitScript(() => {
      sessionStorage.setItem('two_factor_setup_token', 'synthetic-setup-token');
    });
    const setupConfigResponse = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/config',
    );
    await page.goto('/login/2fa/setup', { waitUntil: 'domcontentloaded' });
    const generateBtn = page.getByRole('button', { name: /generate qr code/i });
    const logoImg = page.locator('img[src="assets/logo.svg"]');
    const setupHeading = page.getByRole('heading', { level: 1 });
    const setupPhase = page.getByTestId('two-factor-setup-phase');
    await expect(generateBtn).toBeVisible({ timeout: 15000 });
    await expect(setupHeading).toBeVisible();
    await configIntercepted;
    await expect(page.locator('.animate-logo-blink')).toHaveCount(1);

    // Let SetupPhase's own 200ms entrance transform settle while /api/config is still held in flight
    await page.waitForTimeout(300);
    const logoBefore = await logoImg.boundingBox();
    const headingBefore = await setupHeading.boundingBox();
    const phaseBefore = await setupPhase.boundingBox();
    const btnBefore = await generateBtn.boundingBox();
    expect(logoBefore).not.toBeNull();
    expect(headingBefore).not.toBeNull();
    expect(phaseBefore).not.toBeNull();
    expect(btnBefore).not.toBeNull();

    // Release delayed /api/config and verify zero displacement once loading settles
    releaseConfig();
    await setupConfigResponse;
    await expect(page.locator('.animate-logo-blink')).toHaveCount(0);
    const logoAfter = await logoImg.boundingBox();
    const headingAfter = await setupHeading.boundingBox();
    const phaseAfter = await setupPhase.boundingBox();
    const btnAfter = await generateBtn.boundingBox();
    expect(Math.abs((logoAfter?.y ?? 0) - (logoBefore?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((headingAfter?.y ?? 0) - (headingBefore?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((phaseAfter?.y ?? 0) - (phaseBefore?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((btnAfter?.y ?? 0) - (btnBefore?.y ?? 0))).toBeLessThanOrEqual(1);

    // 2. /register: cold load keeps logo and h1 anchored, and form + typed values stay mounted
    armConfigBarrier();
    const regConfigResponse = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/config',
    );
    await page.goto('/register', { waitUntil: 'domcontentloaded' });
    const regHeading = page.getByRole('heading', { level: 1 });
    await expect(regHeading).toBeVisible({ timeout: 15000 });
    await configIntercepted;
    const regHeadingBefore = await regHeading.boundingBox();
    const regLogoBefore = await logoImg.boundingBox();

    releaseConfig();
    await regConfigResponse;
    const nameInput = page.getByRole('textbox', { name: /full name/i });
    await expect(nameInput).toBeVisible({ timeout: 15000 });
    const regHeadingAfter = await regHeading.boundingBox();
    const regLogoAfter = await logoImg.boundingBox();
    expect(Math.abs((regHeadingAfter?.y ?? 0) - (regHeadingBefore?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((regLogoAfter?.y ?? 0) - (regLogoBefore?.y ?? 0))).toBeLessThanOrEqual(1);

    await nameInput.fill('Synthetic Tester');
    await expect(nameInput).toHaveValue('Synthetic Tester');
    await expect(regHeading).toBeVisible();
  });

  test('login and registration inline validation and async server errors do not displace inputs or submit buttons @scenario:auth-validation-and-401-stability', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await serveDelayedConfig(page, 0);
    await page.route(
      (url) => url.pathname === '/api/auth/login',
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await route.fulfill({
          status: 401,
          json: { message: 'Invalid credentials' },
        });
      },
    );
    await page.route(
      (url) => url.pathname === '/api/auth/register',
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await route.fulfill({
          status: 409,
          json: { message: 'An account with that email already exists.' },
        });
      },
    );

    // Login: empty validation + async 401
    await page.goto('/login');
    const emailInput = page.getByLabel('Email');
    const passwordInput = page.getByLabel('Password');
    const loginButton = page.getByTestId('login-button');
    await expect(loginButton).toBeVisible({ timeout: 15000 });

    const emailBox0 = await emailInput.boundingBox();
    const passwordBox0 = await passwordInput.boundingBox();
    const loginBtnBox0 = await loginButton.boundingBox();

    await loginButton.click();
    await expect(page.locator('#email-error')).toHaveAttribute('role', 'alert');
    await expect(page.locator('#password-error')).toHaveAttribute('role', 'alert');
    await expect(emailInput).toHaveAttribute('aria-describedby', 'email-error');
    await expect(passwordInput).toHaveAttribute('aria-describedby', 'password-error');

    const loginBtnAfterValidation = await loginButton.boundingBox();
    expect(
      Math.abs((loginBtnAfterValidation?.y ?? 0) - (loginBtnBox0?.y ?? 0)),
    ).toBeLessThanOrEqual(1);

    await emailInput.fill('synthetic-user@example.com');
    await passwordInput.fill('SyntheticPass123!');
    const h1Box0 = await page.getByRole('heading', { level: 1 }).boundingBox();
    const logoBox0 = await page.locator('img[src="assets/logo.svg"]').boundingBox();
    await loginButton.click();

    await expect(page.getByRole('alert').filter({ hasText: /unable to login/i })).toBeVisible({
      timeout: 15000,
    });
    await expect(page.locator('.animate-logo-blink')).toHaveCount(0);
    const h1After401 = await page.getByRole('heading', { level: 1 }).boundingBox();
    const logoAfter401 = await page.locator('img[src="assets/logo.svg"]').boundingBox();
    const emailBoxAfter401 = await emailInput.boundingBox();
    const passwordBoxAfter401 = await passwordInput.boundingBox();
    const loginBtnAfter401 = await loginButton.boundingBox();
    expect(Math.abs((h1After401?.y ?? 0) - (h1Box0?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((logoAfter401?.y ?? 0) - (logoBox0?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((emailBoxAfter401?.y ?? 0) - (emailBox0?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((passwordBoxAfter401?.y ?? 0) - (passwordBox0?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((loginBtnAfter401?.y ?? 0) - (loginBtnBox0?.y ?? 0))).toBeLessThanOrEqual(1);

    // Registration: 5-field validation + async server error
    await page.goto('/register');
    const regSubmit = page.getByRole('button', { name: /submit registration/i });
    await expect(regSubmit).toBeVisible({ timeout: 15000 });
    const regSubmitBox0 = await regSubmit.boundingBox();

    await page.getByRole('textbox', { name: /full name/i }).fill('J');
    await page.getByRole('textbox', { name: /username/i }).fill('j');
    await page.getByRole('textbox', { name: /email/i }).fill('bad');
    await page.getByTestId('password').fill('short');
    await page.getByTestId('confirm_password').fill('mismatch');

    await expect(page.locator('#name-error')).toHaveAttribute('role', 'alert');
    await expect(page.locator('#confirm_password-error')).toHaveAttribute('role', 'alert');
    const regSubmitAfterInvalid = await regSubmit.boundingBox();
    expect(Math.abs((regSubmitAfterInvalid?.y ?? 0) - (regSubmitBox0?.y ?? 0))).toBeLessThanOrEqual(
      1,
    );

    await page.getByRole('textbox', { name: /full name/i }).fill('Synthetic Tester');
    await page.getByRole('textbox', { name: /username/i }).fill('synthetictester');
    await page.getByRole('textbox', { name: /email/i }).fill('synthetic-user@example.com');
    await page.getByTestId('password').fill('SyntheticPass123!');
    await page.getByTestId('confirm_password').fill('SyntheticPass123!');
    await regSubmit.click();

    await expect(page.getByTestId('registration-error')).toBeVisible({ timeout: 15000 });
    const regSubmitAfterServerErr = await regSubmit.boundingBox();
    expect(
      Math.abs((regSubmitAfterServerErr?.y ?? 0) - (regSubmitBox0?.y ?? 0)),
    ).toBeLessThanOrEqual(1);
  });

  test('verify email and login fit 320px viewports without horizontal overflow even with a long unhyphenated email @scenario:verify-email-and-narrow-viewport-wrap', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await serveDelayedConfig(page, 0);

    await page.goto(`/verify?email=${encodeURIComponent(LONG_EMAIL)}&token=synthetic-token`);
    const confirmButton = page.getByRole('button', { name: /verify email/i });
    await expect(confirmButton).toBeVisible({ timeout: 15000 });

    const verifyOverflow = await page.evaluate(() => {
      const p = document.querySelector('p');
      return {
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        pOverflow: p ? p.scrollWidth - p.clientWidth : 0,
      };
    });
    expect(verifyOverflow.docOverflow).toBeLessThanOrEqual(0);
    expect(verifyOverflow.pOverflow).toBeLessThanOrEqual(0);

    await page.goto('/login');
    await expect(page.getByTestId('login-button')).toBeVisible({ timeout: 15000 });
    const loginOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(loginOverflow).toBeLessThanOrEqual(0);
  });

  test('auth floating labels transition only composited/color properties and honor reduced motion @scenario:auth-floating-label-composited-motion', async ({
    page,
  }) => {
    await serveDelayedConfig(page, 0);

    for (const route of ['/login', '/forgot-password']) {
      await page.goto(route);
      const emailInput = page.locator('#email');
      const emailLabel = page.locator('label[for="email"]');
      await expect(emailInput).toBeVisible({ timeout: 15000 });

      const styles = await page.evaluate(() => {
        const input = document.getElementById('email')!;
        const label = document.querySelector('label[for="email"]')!;
        return {
          inputTransition: getComputedStyle(input).transitionProperty,
          labelTransition: getComputedStyle(label).transitionProperty,
          labelTopBefore: getComputedStyle(label).top,
        };
      });
      expect(styles.inputTransition).not.toContain('all');
      expect(styles.labelTransition).not.toContain('all');
      expect(styles.labelTransition).not.toContain('top');
      expect(styles.labelTransition).not.toContain('font-size');

      await emailInput.focus();
      const labelTopAfterFocus = await emailLabel.evaluate((el) => getComputedStyle(el).top);
      expect(labelTopAfterFocus).toBe(styles.labelTopBefore);
    }

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/login');
    await expect(page.locator('#email')).toBeVisible({ timeout: 15000 });
    const reducedTransition = await page
      .locator('label[for="email"]')
      .evaluate((el) => getComputedStyle(el).transitionProperty);
    expect(reducedTransition).toBe('none');
  });
});
