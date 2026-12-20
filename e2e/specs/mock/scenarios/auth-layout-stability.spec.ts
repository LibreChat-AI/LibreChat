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
  test('the logo exposes the app theme to embedded SVGs when the browser prefers the opposite @scenario:auth-logo-color-scheme', async ({
    page,
  }) => {
    const mode = test.info().project.use.colorScheme === 'dark' ? 'light' : 'dark';
    await page.addInitScript((theme) => localStorage.setItem('color-theme', theme), mode);
    await page.goto('/login');
    await expect(page.locator('img[src="assets/logo.svg"]')).toHaveCSS('color-scheme', mode);
  });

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
    /** Setup opens with its step marker in place of the logo. */
    const stepsMark = page.getByRole('img', { name: /step 1 of 3/i });
    const setupHeading = page.getByRole('heading', { level: 1 });
    const setupPhase = page.getByTestId('two-factor-setup-phase');
    await expect(generateBtn).toBeVisible({ timeout: 15000 });
    await expect(setupHeading).toBeVisible();
    await configIntercepted;

    // Let SetupPhase's own 200ms entrance transform settle while /api/config is still held in flight
    await page.waitForTimeout(300);
    const logoBefore = await stepsMark.boundingBox();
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
    const logoAfter = await stepsMark.boundingBox();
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
    const regLogoBefore = await page.locator('img[src="assets/logo.svg"]').boundingBox();

    releaseConfig();
    await regConfigResponse;
    const nameInput = page.getByRole('textbox', { name: /full name/i });
    await expect(nameInput).toBeVisible({ timeout: 15000 });
    const regHeadingAfter = await regHeading.boundingBox();
    const regLogoAfter = await page.locator('img[src="assets/logo.svg"]').boundingBox();
    expect(Math.abs((regHeadingAfter?.y ?? 0) - (regHeadingBefore?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((regLogoAfter?.y ?? 0) - (regLogoBefore?.y ?? 0))).toBeLessThanOrEqual(1);

    await nameInput.fill('Synthetic Tester');
    await expect(nameInput).toHaveValue('Synthetic Tester');
    await expect(regHeading).toBeVisible();
  });

  test('inline validation does not displace inputs or submit buttons, and a login server error keeps the heading still @scenario:auth-validation-and-401-stability', async ({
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

    const credentials = page.getByRole('alert').filter({ hasText: /wrong email or password/i });
    await expect(credentials).toBeVisible({ timeout: 15000 });
    await expect(passwordInput).toHaveAttribute('aria-invalid', 'true');
    const h1After401 = await page.getByRole('heading', { level: 1 }).boundingBox();
    const logoAfter401 = await page.locator('img[src="assets/logo.svg"]').boundingBox();
    const emailBoxAfter401 = await emailInput.boundingBox();
    const passwordBoxAfter401 = await passwordInput.boundingBox();
    const loginBtnAfter401 = await loginButton.boundingBox();
    expect(Math.abs((h1After401?.y ?? 0) - (h1Box0?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((logoAfter401?.y ?? 0) - (logoBox0?.y ?? 0))).toBeLessThanOrEqual(1);
    /** The alert opens above the sign-in options, so the form moves down as one block. */
    const shift = (emailBoxAfter401?.y ?? 0) - (emailBox0?.y ?? 0);
    expect(shift).toBeGreaterThan(0);
    expect(
      Math.abs((passwordBoxAfter401?.y ?? 0) - (passwordBox0?.y ?? 0) - shift),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs((loginBtnAfter401?.y ?? 0) - (loginBtnBox0?.y ?? 0) - shift),
    ).toBeLessThanOrEqual(1);

    // Registration: 5-field validation + async server error
    await page.goto('/register');
    const regSubmit = page.getByRole('button', { name: /submit registration/i });
    await expect(regSubmit).toBeVisible({ timeout: 15000 });
    const regSubmitBox0 = await regSubmit.boundingBox();
    const regHeading = page.getByRole('heading', { level: 1 });
    const regName = page.getByRole('textbox', { name: /full name/i });
    const regHeadingBox0 = await regHeading.boundingBox();
    const regNameBox0 = await regName.boundingBox();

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
    const regHeadingAfterServerErr = await regHeading.boundingBox();
    const regNameAfterServerErr = await regName.boundingBox();
    const regSubmitAfterServerErr = await regSubmit.boundingBox();
    expect(
      Math.abs((regHeadingAfterServerErr?.y ?? 0) - (regHeadingBox0?.y ?? 0)),
    ).toBeLessThanOrEqual(1);
    /** The error opens above the sign-up options, so the form moves down as one block. */
    const regShift = (regNameAfterServerErr?.y ?? 0) - (regNameBox0?.y ?? 0);
    expect(regShift).toBeGreaterThan(0);
    expect(
      Math.abs((regSubmitAfterServerErr?.y ?? 0) - (regSubmitBox0?.y ?? 0) - regShift),
    ).toBeLessThanOrEqual(1);
  });

  test('verify email and login fit 320px viewports without horizontal overflow even with a long unhyphenated email @scenario:verify-email-and-narrow-viewport-wrap', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await serveDelayedConfig(page, 0);

    await page.goto(`/verify?email=${encodeURIComponent(LONG_EMAIL)}&token=synthetic-token`);
    const confirmButton = page.getByRole('button', { name: /confirm email/i });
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

  test('auth logo and auto-redirect OpenID icon fall back cleanly on broken images while preserving geometry and aspect ratio @scenario:auth-image-fallback-stability', async ({
    page,
  }) => {
    const WIDE_SVG =
      '<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="200" viewBox="0 0 4000 200"><rect width="4000" height="200" fill="#2563eb"/></svg>';

    let failStaticLogo = false;
    let openidOverrides: Record<string, unknown> = {
      appTitle: 'Northwind Auth',
    };

    await page.route(
      (url) => url.pathname === '/api/banner',
      (route) => route.fulfill({ status: 200, json: null }),
    );
    await page.route(
      (url) => url.pathname === '/assets/logo.svg',
      async (route) => {
        if (failStaticLogo) {
          await route.fulfill({
            status: 404,
            headers: { 'cache-control': 'no-store' },
            body: 'Not found',
          });
          return;
        }
        const response = await route.fetch();
        await route.fulfill({
          response,
          headers: { ...response.headers(), 'cache-control': 'no-store' },
        });
      },
    );
    await page.route(
      (url) => url.pathname === '/__synthetic/oidc-broken.png',
      (route) => route.fulfill({ status: 404, body: 'Not found' }),
    );
    await page.route(
      (url) => url.pathname === '/__synthetic/oidc-wide.svg',
      (route) =>
        route.fulfill({
          status: 200,
          contentType: 'image/svg+xml',
          body: WIDE_SVG,
        }),
    );
    await page.route(
      (url) => url.pathname === '/oauth/openid',
      (route) => route.fulfill({ status: 204, body: '' }),
    );
    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as Record<string, unknown>;
        await route.fulfill({
          response,
          json: {
            ...body,
            serverDomain: new URL(route.request().url()).origin,
            emailEnabled: true,
            emailLoginEnabled: true,
            registrationEnabled: true,
            interface: {
              ...(body.interface as Record<string, unknown> | undefined),
              privacyPolicy: undefined,
              termsOfService: undefined,
            },
            ...openidOverrides,
          },
        });
      },
    );

    // 1. Healthy static logo baseline geometry
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/login');
    const heading = page.getByRole('heading', { level: 1 });
    await expect(heading).toBeVisible({ timeout: 15000 });
    /* The card moves once when the config loads, and the fallback below already shows it loaded. */
    await expect(page.getByTestId('login-button')).toBeVisible({ timeout: 15000 });
    const healthyH1Box = await heading.boundingBox();
    const healthyLogoSlotHeight = await page
      .locator('img[src="assets/logo.svg"]')
      .evaluate((el) => el.parentElement?.getBoundingClientRect().height ?? 0);

    // 2. Broken static logo (404): falls back to branded accessible wordmark with identical geometry and 0px overflow
    failStaticLogo = true;
    await page.goto('/login');
    const brandFallback = page.getByRole('img', { name: /Northwind Auth Logo/i });
    await expect(brandFallback).toBeVisible({ timeout: 15000 });
    await expect(page.locator('img[src="assets/logo.svg"]')).toHaveCount(0);
    await expect(brandFallback).toHaveText('Northwind Auth');

    const fallbackMetrics = await page.evaluate(() => {
      const brokenImgs = Array.from(document.querySelectorAll('img')).filter(
        (img) => img.complete && img.naturalWidth === 0,
      );
      const slot = document.querySelector('[role="img"]')?.parentElement;
      return {
        brokenImgCount: brokenImgs.length,
        slotHeight: slot?.getBoundingClientRect().height ?? 0,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    const fallbackH1Box = await heading.boundingBox();
    expect(fallbackMetrics.brokenImgCount).toBe(0);
    expect(Math.abs(fallbackMetrics.slotHeight - healthyLogoSlotHeight)).toBeLessThanOrEqual(1);
    expect(Math.abs((fallbackH1Box?.y ?? 0) - (healthyH1Box?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(fallbackMetrics.docOverflow).toBeLessThanOrEqual(0);

    // 3. Auto-redirect OpenID with broken 404 image -> falls back cleanly to OpenIDIcon SVG
    failStaticLogo = false;
    openidOverrides = {
      appTitle: 'Northwind Auth',
      socialLoginEnabled: false,
      openidLoginEnabled: true,
      openidAutoRedirect: true,
      openidLabel: 'Northwind OIDC',
      openidImageUrl: '/__synthetic/oidc-broken.png',
    };
    await page.goto('/login');
    const openidLink = page.getByTestId('openid');
    await expect(openidLink).toBeVisible({ timeout: 15000 });
    await expect(openidLink.locator('svg#openid')).toBeVisible();
    await expect(openidLink.locator('img')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Northwind OIDC' })).toHaveAttribute(
      'href',
      /\/oauth\/openid$/,
    );

    // 4. Auto-redirect OpenID with wide 4000x200 image -> renders 20x20 with object-fit: contain and decorative alt
    openidOverrides = {
      ...openidOverrides,
      openidImageUrl: '/__synthetic/oidc-wide.svg',
    };
    await page.goto('/login');
    const wideImg = page.getByTestId('openid').locator('img');
    await expect(wideImg).toBeVisible({ timeout: 15000 });
    const wideMetrics = await wideImg.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        objectFit: style.objectFit,
        alt: el.getAttribute('alt'),
        ariaHidden: el.getAttribute('aria-hidden'),
        naturalWidth: (el as HTMLImageElement).naturalWidth,
      };
    });
    expect(wideMetrics.width).toBe(20);
    expect(wideMetrics.height).toBe(20);
    expect(wideMetrics.objectFit).toBe('contain');
    expect(wideMetrics.alt).toBe('');
    expect(wideMetrics.ariaHidden).toBe('true');
    expect(wideMetrics.naturalWidth).toBeGreaterThan(0);
  });

  test('login, registration, and password reset accept 120-254 character emails and reject >254 or invalid addresses @scenario:auth-email-length-boundary', async ({
    page,
  }) => {
    const buildRfcEmail = (totalLength: number) => {
      const local = 'a'.repeat(Math.min(60, totalLength - 12));
      let remaining = totalLength - local.length - 1 - 4;
      const labels: string[] = [];
      while (remaining > 60) {
        labels.push('b'.repeat(59));
        remaining -= 60;
      }
      labels.push('c'.repeat(remaining));
      return `${local}@${labels.join('.')}.com`;
    };

    const loginPayloads: string[] = [];
    const registerPayloads: string[] = [];
    const resetPayloads: string[] = [];

    await page.route(
      (url) => url.pathname === '/api/banner',
      (route) => route.fulfill({ status: 200, json: null }),
    );
    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as Record<string, unknown>;
        await route.fulfill({
          response,
          json: {
            ...body,
            emailEnabled: true,
            emailLoginEnabled: true,
            registrationEnabled: true,
            passwordResetEnabled: true,
            interface: {
              ...(body.interface as Record<string, unknown> | undefined),
              privacyPolicy: undefined,
              termsOfService: undefined,
            },
          },
        });
      },
    );
    await page.route(
      (url) => url.pathname === '/api/auth/login',
      async (route) => {
        const payload = route.request().postDataJSON() as { email?: string };
        loginPayloads.push(payload.email ?? '');
        await route.fulfill({ status: 401, json: { message: 'Synthetic auth check' } });
      },
    );
    await page.route(
      (url) => url.pathname === '/api/auth/register',
      async (route) => {
        const payload = route.request().postDataJSON() as { email?: string };
        registerPayloads.push(payload.email ?? '');
        await route.fulfill({ status: 409, json: { message: 'Synthetic registration check' } });
      },
    );
    await page.route(
      (url) => url.pathname === '/api/auth/requestPasswordReset',
      async (route) => {
        const payload = route.request().postDataJSON() as { email?: string };
        resetPayloads.push(payload.email ?? '');
        await route.fulfill({ status: 200, json: { message: 'Synthetic reset check' } });
      },
    );

    const validLengths = [120, 121, 254];
    const overLimitEmail = buildRfcEmail(255);

    // 1. Login form
    await page.goto('/login');
    await expect(page.locator('#email')).toBeVisible({ timeout: 15000 });
    await page.locator('#password').fill('Password123!');
    for (const length of validLengths) {
      const email = buildRfcEmail(length);
      await page.locator('#email').fill(email);
      await page.getByTestId('login-button').click();
      await expect.poll(() => loginPayloads.at(-1)).toBe(email);
    }
    const loginCountBeforeReject = loginPayloads.length;
    await page.locator('#email').fill(overLimitEmail);
    await page.getByTestId('login-button').click();
    await expect(page.locator('#email-error')).toHaveText(
      'Email should not be longer than 254 characters',
    );
    await page.locator('#email').fill('not-an-email');
    await page.getByTestId('login-button').click();
    await expect(page.locator('#email-error')).toHaveText('You must enter a valid email address');
    expect(loginPayloads).toHaveLength(loginCountBeforeReject);

    // 2. Registration form
    await page.goto('/register');
    await expect(page.getByTestId('email')).toBeVisible({ timeout: 15000 });
    await page.getByTestId('name').fill('Northwind User');
    await page.getByTestId('username').fill('northwind');
    await page.getByTestId('password').fill('Password123!');
    await page.getByTestId('confirm_password').fill('Password123!');
    for (const length of validLengths) {
      const email = buildRfcEmail(length);
      await page.getByTestId('email').fill(email);
      await page.getByRole('button', { name: 'Submit registration' }).click();
      await expect.poll(() => registerPayloads.at(-1)).toBe(email);
    }
    const registerCountBeforeReject = registerPayloads.length;
    await page.getByTestId('email').fill(overLimitEmail);
    await expect(page.locator('#email-error')).toHaveText(
      'Email should not be longer than 254 characters',
    );
    await expect(page.getByRole('button', { name: 'Submit registration' })).toBeDisabled();
    await page.getByTestId('email').fill('invalid@domain');
    await expect(page.locator('#email-error')).toHaveText('You must enter a valid email address');
    await expect(page.getByRole('button', { name: 'Submit registration' })).toBeDisabled();
    expect(registerPayloads).toHaveLength(registerCountBeforeReject);

    // 3. Password reset request form
    for (const length of validLengths) {
      await page.goto('/forgot-password');
      await expect(page.locator('#email')).toBeVisible({ timeout: 15000 });
      const email = buildRfcEmail(length);
      await page.locator('#email').fill(email);
      await page.getByRole('button', { name: 'Continue with password reset' }).click();
      await expect.poll(() => resetPayloads.at(-1)).toBe(email);
    }
    const resetCountBeforeReject = resetPayloads.length;
    await page.goto('/forgot-password');
    await expect(page.locator('#email')).toBeVisible({ timeout: 15000 });
    await page.locator('#email').fill(overLimitEmail);
    await page.getByRole('button', { name: 'Continue with password reset' }).click();
    await expect(page.locator('#email-error')).toHaveText(
      'Email should not be longer than 254 characters',
    );
    await expect(page.getByRole('button', { name: 'Continue with password reset' })).toBeDisabled();
    await page.locator('#email').fill('invalid@domain');
    await expect(page.locator('#email-error')).toHaveText('You must enter a valid email address');
    await expect(page.getByRole('button', { name: 'Continue with password reset' })).toBeDisabled();
    expect(resetPayloads).toHaveLength(resetCountBeforeReject);
  });
});
