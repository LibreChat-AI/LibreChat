import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';

test.use({ storageState: { cookies: [], origins: [] } });

/** Half-height slack: a screen's card is placed from its nominal height, so it may differ a little. */
const CARD_TOLERANCE = 24;
/** The standalone verification page centers itself exactly. */
const VERIFY_TOLERANCE = 8;

type Screen = {
  name: string;
  path: string;
  ready: (page: Page) => ReturnType<Page['locator']>;
  setupToken?: boolean;
  standalone?: boolean;
  /** Reaches a screen the app only opens from another one. */
  advance?: (page: Page) => Promise<void>;
  /** Startup config the screen needs on top of the bare deployment. */
  config?: Record<string, unknown>;
  /** Routes registered before the page loads. */
  stub?: (page: Page) => Promise<void>;
};

/** What a deployment with several sign-in providers adds to the startup config. */
const PROVIDERS = {
  socialLoginEnabled: true,
  socialLogins: ['apple', 'discord', 'github', 'google', 'openid'],
  appleLoginEnabled: true,
  discordLoginEnabled: true,
  githubLoginEnabled: true,
  googleLoginEnabled: true,
  openidLoginEnabled: true,
  openidLabel: 'Continue with Hugging Face',
};

const SCREENS: Screen[] = [
  { name: 'sign in', path: '/login', ready: (page) => page.getByTestId('login-button') },
  {
    name: 'sign in with providers',
    path: '/login',
    config: PROVIDERS,
    ready: (page) => page.getByTestId('login-button'),
  },
  {
    name: 'openid redirect',
    path: '/login',
    config: { openidLoginEnabled: true, openidAutoRedirect: true, openidLabel: 'Northwind OIDC' },
    stub: async (page) => {
      await page.route(
        (url) => url.pathname === '/oauth/openid',
        (route) => route.fulfill({ status: 204, body: '' }),
      );
    },
    ready: (page) => page.getByTestId('openid'),
  },
  {
    name: 'create account',
    path: '/register',
    ready: (page) => page.getByRole('button', { name: /submit registration/i }),
  },
  {
    name: 'forgot password',
    path: '/forgot-password',
    ready: (page) => page.getByRole('button', { name: /continue with password reset/i }),
  },
  {
    name: 'reset password',
    path: '/reset-password?token=synthetic-token&userId=synthetic-user',
    ready: (page) => page.locator('#password'),
  },
  {
    name: 'two-factor code',
    path: '/login',
    advance: async (page) => {
      await page.route(
        (url) => url.pathname === '/api/auth/login',
        (route) =>
          route.fulfill({ status: 200, json: { twoFAPending: true, tempToken: 'temp-token' } }),
      );
      await page.locator('#email').fill('synthetic-user@example.com');
      await page.locator('#password').fill('SyntheticPass123!');
      await page.getByTestId('login-button').click();
    },
    ready: (page) => page.getByText(/from your authenticator app/i),
  },
  {
    name: 'two-factor setup',
    path: '/login/2fa/setup',
    ready: (page) => page.getByRole('button', { name: /generate qr code/i }),
    setupToken: true,
  },
  {
    name: 'email verification',
    path: '/verify?email=synthetic-user%40example.com&token=synthetic-token',
    ready: (page) => page.getByRole('button', { name: /confirm email/i }),
    standalone: true,
  },
];

/**
 * A deployment with no providers, passkeys or policy links, which is the card height the table in
 * `AuthLayout` holds; a screen's `config` adds back what a richer deployment has. The response waits
 * for `gate`, so a test can look at the card while the config is still in flight.
 */
async function serveConfig(
  page: Page,
  gate: Promise<void> = Promise.resolve(),
  overrides: Record<string, unknown> = {},
) {
  await page.route(
    (url) => url.pathname === '/api/banner',
    (route) => route.fulfill({ status: 200, json: null }),
  );
  await page.route(
    (url) => url.pathname === '/api/config',
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await gate;
      await route.fulfill({
        response,
        json: {
          ...body,
          emailEnabled: true,
          emailLoginEnabled: true,
          registrationEnabled: true,
          passwordResetEnabled: false,
          socialLoginEnabled: false,
          passkeyLoginEnabled: false,
          serverDomain: new URL(route.request().url()).origin,
          interface: {
            ...(body.interface as Record<string, unknown> | undefined),
            privacyPolicy: undefined,
            termsOfService: undefined,
          },
          ...overrides,
        },
      });
    },
  );
}

/** Waits for fonts and for the card to hold the same box over several frames. */
async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const target = () => {
      const main = document.querySelector('main');
      return main ? main.firstElementChild : document.querySelector('h1')?.parentElement;
    };
    let last = '';
    let steady = 0;
    for (let frame = 0; frame < 300 && steady < 8; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const rect = target()?.getBoundingClientRect();
      const now = rect ? `${rect.top}|${rect.height}` : '';
      steady = now === last ? steady + 1 : 0;
      last = now;
    }
  });
}

/** The card and the box it is centered in: the `main` of the auth layout, or the page itself. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const main = document.querySelector('main');
    const card = main ? main.firstElementChild : document.querySelector('h1')?.parentElement;
    const area = card?.parentElement;
    const rect = (el?: Element | null) => {
      const box = el?.getBoundingClientRect();
      return box ? { top: box.top, height: box.height } : null;
    };
    return {
      card: rect(card),
      area: rect(area),
      scrollHeight: document.documentElement.scrollHeight,
      viewport: window.innerHeight,
    };
  });
}

const offset = (box: {
  card: { top: number; height: number } | null;
  area: { top: number; height: number } | null;
}) => {
  if (!box.card || !box.area) {
    return Number.NaN;
  }
  return box.card.top + box.card.height / 2 - (box.area.top + box.area.height / 2);
};

async function open(page: Page, screen: Screen) {
  if (screen.setupToken) {
    await page.addInitScript(() => {
      sessionStorage.setItem('two_factor_setup_token', 'synthetic-setup-token');
    });
  }
  await screen.stub?.(page);
  await page.goto(screen.path, { waitUntil: 'domcontentloaded' });
  await screen.advance?.(page);
  await expect(screen.ready(page)).toBeVisible({ timeout: 15000 });
  await settle(page);
}

test.describe('auth screens are vertically centered', () => {
  test('every auth screen sits in the middle of the page at desktop and phone sizes @scenario:auth-screens-vertically-centered', async ({
    context,
  }) => {
    for (const size of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      for (const screen of SCREENS) {
        const page = await context.newPage();
        await page.setViewportSize(size);
        await serveConfig(page, undefined, screen.config);
        await open(page, screen);

        const box = await measure(page);
        const tolerance = screen.standalone ? VERIFY_TOLERANCE : CARD_TOLERANCE;
        expect
          .soft(
            Math.abs(offset(box)),
            `${screen.name} at ${size.width}x${size.height} is ${Math.round(offset(box))}px from the middle`,
          )
          .toBeLessThanOrEqual(tolerance);
        await page.close();
      }
    }
  });

  test('a card taller than the viewport scrolls from its top instead of clipping @scenario:auth-tall-card-scrolls-without-clipping', async ({
    context,
  }) => {
    for (const screen of SCREENS.filter((entry) =>
      ['sign in with providers', 'create account', 'two-factor setup'].includes(entry.name),
    )) {
      const page = await context.newPage();
      await page.setViewportSize({ width: 390, height: 480 });
      await serveConfig(page, undefined, screen.config);
      await open(page, screen);

      const box = await measure(page);
      /** Setup opens with its step marker where the other cards draw the logo. */
      const logo = await page
        .locator('img[src="assets/logo.svg"], [role="img"][aria-label^="Step"]')
        .first()
        .boundingBox();
      expect(box.scrollHeight, `${screen.name} should overflow a 480px viewport`).toBeGreaterThan(
        box.viewport,
      );
      /** The logo opens the card, so a card that keeps its top on the page keeps the logo whole. */
      expect(logo?.y ?? -1, `${screen.name} keeps its logo on the page`).toBeGreaterThanOrEqual(0);

      const last = page.locator('main :is(button, a)').last();
      await last.scrollIntoViewIfNeeded();
      const after = await last.boundingBox();
      expect(after?.y ?? Number.POSITIVE_INFINITY).toBeGreaterThanOrEqual(0);
      expect(
        (after?.y ?? 0) + (after?.height ?? 0),
        `${screen.name} can be scrolled to the end`,
      ).toBeLessThanOrEqual(box.viewport);
      await page.close();
    }
  });

  test('a centered card holds its place while the config loads @scenario:auth-centered-card-holds-while-config-loads', async ({
    context,
  }) => {
    const gated = SCREENS.filter((entry) => ['sign in', 'forgot password'].includes(entry.name));
    for (const size of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      for (const screen of gated) {
        const page = await context.newPage();
        await page.setViewportSize(size);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        await serveConfig(page, gate);
        await page.goto(screen.path, { waitUntil: 'domcontentloaded' });
        /** The logo opens the card in every state; the sign-in title waits for the deployment's
         *  name, so the logo is what must hold still. */
        const logo = page.locator('img[src="assets/logo.svg"]');
        await expect(logo).toBeVisible({ timeout: 15000 });
        await settle(page);
        const before = await logo.boundingBox();

        release();
        await expect(screen.ready(page)).toBeVisible({ timeout: 15000 });
        await settle(page);
        const after = await logo.boundingBox();

        expect(
          Math.abs((after?.y ?? 0) - (before?.y ?? 0)),
          `${screen.name} logo at ${size.width}x${size.height}`,
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(offset(await measure(page))),
          `${screen.name} at ${size.width}x${size.height} once loaded`,
        ).toBeLessThanOrEqual(CARD_TOLERANCE);
        await page.close();
      }
    }
  });
});
