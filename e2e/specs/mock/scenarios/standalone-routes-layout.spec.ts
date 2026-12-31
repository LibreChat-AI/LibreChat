import type { Page } from '@playwright/test';
import { closeContext, expect, test } from '../fixtures';
import { appURL } from '../../../setup/authenticate';

type LayoutShiftRecord = {
  value: number;
  sources: Array<{ tag: string | null }>;
};

type Rect = { x: number; y: number; width: number; height: number };

const TICKET = 'Ab_-09'.repeat(8).slice(0, 43);
const SHARE_ID = 'standalone-layout-share';
const RESPONSE_ID = 'resp_standalone_layout';

const EMPTY_STORAGE_STATE = { cookies: [], origins: [] };

const LONG_TITLE =
  'Aleksandra Wiśniewska-Kowalczyk: Quarterly Platform Architecture & Reliability Review';

function overlapArea(a: Rect, b: Rect): number {
  const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return x * y;
}

async function installLayoutShiftObserver(page: Page) {
  await page.addInitScript(() => {
    const win = window as Window & {
      __standaloneCls?: number;
      __standaloneShifts?: LayoutShiftRecord[];
    };
    win.__standaloneCls = 0;
    win.__standaloneShifts = [];
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & {
          value?: number;
          hadRecentInput?: boolean;
          sources?: Array<{ node?: Element | null }>;
        };
        if (shift.hadRecentInput) {
          continue;
        }
        const value = shift.value ?? 0;
        win.__standaloneCls = (win.__standaloneCls ?? 0) + value;
        win.__standaloneShifts?.push({
          value,
          sources: (shift.sources ?? []).map((source) => ({
            tag: source.node?.tagName?.toLowerCase() ?? null,
          })),
        });
      }
    });
    observer.observe({ type: 'layout-shift', buffered: true });
  });
}

async function readLayoutShifts(page: Page) {
  return page.evaluate(() => {
    const win = window as Window & {
      __standaloneCls?: number;
      __standaloneShifts?: LayoutShiftRecord[];
    };
    return {
      total: win.__standaloneCls ?? 0,
      entries: win.__standaloneShifts ?? [],
    };
  });
}

test('channel link mounts a single full-height view across startup, terms modal, and signed-out redirect @scenario:channel-link-startup-no-duplicate-shift', async ({
  page,
  browser,
  baseURL,
}) => {
  if (!baseURL) {
    throw new Error('Standalone route scenario requires a configured baseURL');
  }
  await installLayoutShiftObserver(page);

  const configGate = Promise.withResolvers<void>();
  const termsGate = Promise.withResolvers<void>();
  const previewGate = Promise.withResolvers<void>();
  let termsAccepted = false;

  await page.route(
    (url) => url.pathname === '/api/config',
    async (route) => {
      await configGate.promise;
      const response = await route.fetch();
      const json = (await response.json()) as { interface?: Record<string, unknown> };
      await route.fulfill({
        response,
        json: {
          ...json,
          interface: {
            ...json.interface,
            termsOfService: {
              modalAcceptance: true,
              modalTitle: 'Standalone Terms',
              modalContent: 'Accept terms to proceed.',
            },
          },
        },
      });
    },
  );
  await page.route(
    (url) => url.pathname === '/api/user/terms',
    async (route) => {
      await termsGate.promise;
      await route.fulfill({
        json: {
          termsAccepted,
          termsAcceptedAt: termsAccepted ? '2026-12-04T00:00:00.000Z' : null,
        },
      });
    },
  );
  await page.route(
    (url) => url.pathname === '/api/user/terms/accept',
    async (route) => {
      termsAccepted = true;
      await route.fulfill({
        json: { message: 'Accepted', termsAcceptedAt: '2026-12-04T00:00:00.000Z' },
      });
    },
  );
  await page.route('**/api/channels/links/preview', async (route) => {
    await previewGate.promise;
    await route.fulfill({
      json: {
        ok: true,
        value: {
          identity: {
            tenantId: '_',
            channelId: 'channel-standalone',
            channelRevision: 'rev-1',
            teamId: 'T-STANDALONE',
            externalUserId: 'U-STANDALONE',
            agentId: 'agent-standalone',
          },
          linkId: 'link-standalone',
          revision: 'rev-1',
          state: 'pending',
          expiresAtMs: Date.now() + 300_000,
        },
      },
    });
  });

  try {
    await page.goto(`${appURL(baseURL, 'channels/link')}#${TICKET}`);
    await expect(page.getByRole('status')).toContainText('Checking this connection');
    expect(page.url()).not.toContain(TICKET);

    // Hold config so OwnedLink is mounted and waiting on startup policy: Link must not mount offscreen.
    await expect(page.locator('main')).toHaveCount(1);
    await expect(page.getByRole('heading')).toHaveCount(0);
    const loadingMetrics = await page.evaluate(() => ({
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
    }));
    expect(loadingMetrics.scrollHeight).toBeLessThanOrEqual(loadingMetrics.innerHeight + 1);

    configGate.resolve();
    await expect(page.getByRole('heading')).toHaveCount(0);
    termsGate.resolve();

    const acceptButton = page.getByRole('button', { name: 'I accept', exact: true });
    await expect(acceptButton).toBeVisible();
    await expect(page.getByText('Checking this connection')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Connect your account to Slack' })).toHaveCount(
      0,
    );

    await acceptButton.click();
    await expect(page.getByRole('status')).toContainText('Checking this connection');
    await expect(page.locator('main')).toHaveCount(1);
    await expect(page.getByRole('heading')).toHaveCount(0);

    previewGate.resolve();
    await expect(page.getByRole('button', { name: 'Link account', exact: true })).toBeVisible();
    await expect(page.locator('main')).toHaveCount(1);

    const shifts = await readLayoutShifts(page);
    const mainShifts = shifts.entries.filter((entry) =>
      entry.sources.some((source) => source.tag === 'main'),
    );
    expect(mainShifts).toEqual([]);
    expect(shifts.total).toBeLessThan(0.005);
  } finally {
    configGate.resolve();
    termsGate.resolve();
    previewGate.resolve();
  }

  // Verify signed-out navigation redirects cleanly without exposing the fragment ticket in URL.
  const signedOut = await browser.newContext({ storageState: EMPTY_STORAGE_STATE });
  try {
    const loggedOutPage = await signedOut.newPage();
    await loggedOutPage.goto(`${appURL(baseURL, 'channels/link')}#${TICKET}`);
    await expect(loggedOutPage).toHaveURL(/\/login(?:$|\?)/);
    await expect
      .poll(async () => {
        const queryTarget = new URL(loggedOutPage.url()).searchParams.get('redirect_to');
        const storedTarget = await loggedOutPage.evaluate(() =>
          window.sessionStorage.getItem('post_login_redirect_to'),
        );
        return queryTarget ?? storedTarget;
      })
      .toBe('/channels/link');
    expect(loggedOutPage.url()).not.toContain(TICKET);
  } finally {
    await closeContext(signedOut);
  }
});

test('response review keeps rendered content stationary while slow startup policy finishes @scenario:response-review-slow-policy-no-shift', async ({
  page,
  browser,
  baseURL,
}) => {
  if (!baseURL) {
    throw new Error('Standalone route scenario requires a configured baseURL');
  }
  await installLayoutShiftObserver(page);

  const configGate = Promise.withResolvers<void>();
  const termsGate = Promise.withResolvers<void>();

  await page.route(
    (url) => url.pathname === '/api/config',
    async (route) => {
      await configGate.promise;
      const response = await route.fetch();
      const json = (await response.json()) as { interface?: Record<string, unknown> };
      await route.fulfill({
        response,
        json: {
          ...json,
          interface: {
            ...json.interface,
            termsOfService: {
              modalAcceptance: true,
              modalTitle: 'Review Terms',
              modalContent: 'Review terms content.',
            },
          },
        },
      });
    },
  );
  await page.route(
    (url) => url.pathname === '/api/user/terms',
    async (route) => {
      await termsGate.promise;
      await route.fulfill({
        json: { termsAccepted: true, termsAcceptedAt: '2026-12-04T00:00:00.000Z' },
      });
    },
  );
  await page.route(`**/api/agents/responses/${RESPONSE_ID}/review`, async (route) => {
    await route.fulfill({
      json: {
        responseId: RESPONSE_ID,
        status: 'in_progress',
        oauth: [],
        canSubmitDecision: true,
        pendingAction: {
          actionId: 'action-standalone-1',
          expiresAt: Date.now() + 300_000,
          payload: {
            type: 'ask_user_question',
            question: {
              question: 'Confirm rollout window?',
              options: [
                { label: 'Proceed now', value: 'now' },
                { label: 'Defer', value: 'defer' },
              ],
            },
          },
        },
      },
    });
  });

  try {
    await page.goto(appURL(baseURL, `responses/${RESPONSE_ID}/review`));
    const main = page.getByRole('main');
    const status = main.getByRole('status');
    const stopButton = main.getByRole('button', { name: 'Stop', exact: true });
    const decisionFieldset = main.locator('section fieldset');
    const returnNote = main.getByText('When you are done, you can return to the app');

    await expect(status).toContainText('The Agent is waiting for you');
    await expect(main).toHaveAttribute('aria-busy', 'true');
    await expect(stopButton).toBeDisabled();
    await expect(decisionFieldset).toBeDisabled();
    await expect(main.getByText('Decisions are currently unavailable')).toHaveCount(0);
    await expect(main.locator('svg.spinner')).toHaveCount(1);

    const beforeStatus = await status.boundingBox();
    const beforeStop = await stopButton.boundingBox();
    const beforeFieldset = await decisionFieldset.boundingBox();
    const beforeReturn = await returnNote.boundingBox();
    expect(beforeStatus).not.toBeNull();
    expect(beforeStop).not.toBeNull();
    expect(beforeFieldset).not.toBeNull();
    expect(beforeReturn).not.toBeNull();

    configGate.resolve();
    termsGate.resolve();

    await expect(stopButton).toBeEnabled();
    await expect(decisionFieldset).toBeEnabled();
    await expect(main).not.toHaveAttribute('aria-busy', 'true');
    await expect(main.locator('svg.spinner')).toHaveCount(0);

    const afterStatus = await status.boundingBox();
    const afterStop = await stopButton.boundingBox();
    const afterFieldset = await decisionFieldset.boundingBox();
    const afterReturn = await returnNote.boundingBox();
    expect(afterStatus).not.toBeNull();
    expect(afterStop).not.toBeNull();
    expect(afterFieldset).not.toBeNull();
    expect(afterReturn).not.toBeNull();
    expect(Math.abs((afterStatus?.y ?? 0) - (beforeStatus?.y ?? 0))).toBeLessThan(0.5);
    expect(Math.abs((afterStop?.y ?? 0) - (beforeStop?.y ?? 0))).toBeLessThan(0.5);
    expect(Math.abs((afterFieldset?.y ?? 0) - (beforeFieldset?.y ?? 0))).toBeLessThan(0.5);
    expect(Math.abs((afterReturn?.y ?? 0) - (beforeReturn?.y ?? 0))).toBeLessThan(0.5);

    const shifts = await readLayoutShifts(page);
    expect(shifts.total).toBeLessThan(0.001);
  } finally {
    configGate.resolve();
    termsGate.resolve();
  }

  // Verify logged-out access redirects back to the response review path.
  const signedOut = await browser.newContext({ storageState: EMPTY_STORAGE_STATE });
  try {
    const loggedOutPage = await signedOut.newPage();
    await loggedOutPage.goto(appURL(baseURL, `responses/${RESPONSE_ID}/review`));
    await expect(loggedOutPage).toHaveURL(/\/login(?:$|\?)/);
    await expect
      .poll(async () => {
        const queryTarget = new URL(loggedOutPage.url()).searchParams.get('redirect_to');
        const storedTarget = await loggedOutPage.evaluate(() =>
          window.sessionStorage.getItem('post_login_redirect_to'),
        );
        return queryTarget ?? storedTarget;
      })
      .toBe(`/responses/${RESPONSE_ID}/review`);
  } finally {
    await closeContext(signedOut);
  }
});

test('share header keeps Settings inline beside Continue without overlap across 320px, RTL, zoom, and breakpoints @scenario:share-view-mobile-header-no-overlap', async ({
  page,
  browser,
  baseURL,
}) => {
  if (!baseURL) {
    throw new Error('Standalone route scenario requires a configured baseURL');
  }

  async function mockShareRoutes(
    targetPage: Page,
    options: { withLangfuse?: boolean; missing?: boolean } = {},
  ) {
    await targetPage.route(`**/api/share/${SHARE_ID}/config`, async (route) => {
      await route.fulfill({
        json: {
          appTitle: 'LibreChat',
          interface: { analyticsConsent: false },
        },
      });
    });
    await targetPage.route(`**/api/share/${SHARE_ID}`, async (route) => {
      if (options.missing) {
        await route.fulfill({ status: 404, json: { message: 'Not found' } });
        return;
      }
      await route.fulfill({
        json: {
          shareId: SHARE_ID,
          conversationId: 'conv-standalone-share',
          title: LONG_TITLE,
          createdAt: '2026-11-22T12:00:00.000Z',
          updatedAt: '2026-11-22T12:05:00.000Z',
          ...(options.withLangfuse
            ? { langfuseSessionUrl: 'https://cloud.langfuse.com/project/p1/sessions/s1' }
            : {}),
          messages: [
            {
              messageId: 'm1',
              parentMessageId: '00000000-0000-0000-0000-000000000000',
              sender: 'User',
              text: 'Check header controls across narrow and wide viewports.',
              isCreatedByUser: true,
            },
            {
              messageId: 'm2',
              parentMessageId: 'm1',
              sender: 'Assistant',
              text: 'Settings and Continue stay separated and keyboard accessible.',
              isCreatedByUser: false,
            },
          ],
        },
      });
    });
  }

  async function assertHeaderGeometry(
    targetPage: Page,
    {
      expectLabelVisible,
      withLangfuse = false,
    }: { expectLabelVisible: boolean; withLangfuse?: boolean },
  ) {
    const title = targetPage.getByTestId('share-title');
    await expect(title).toBeVisible();
    const continueButton = targetPage.getByRole('button', { name: 'Continue this chat' });
    const settingsButton = targetPage.getByRole('button', { name: 'Settings' });
    await expect(continueButton).toBeVisible();
    await expect(settingsButton).toBeVisible();

    const cardRect = await targetPage.locator('section > div').first().boundingBox();
    const continueRect = await continueButton.boundingBox();
    const settingsRect = await settingsButton.boundingBox();
    expect(cardRect).not.toBeNull();
    expect(continueRect).not.toBeNull();
    expect(settingsRect).not.toBeNull();

    if (!cardRect || !continueRect || !settingsRect) {
      return;
    }
    expect(overlapArea(continueRect, settingsRect)).toBe(0);
    expect(continueRect.x).toBeGreaterThanOrEqual(cardRect.x - 1);
    expect(continueRect.x + continueRect.width).toBeLessThanOrEqual(
      cardRect.x + cardRect.width + 1,
    );
    expect(settingsRect.x).toBeGreaterThanOrEqual(cardRect.x - 1);
    expect(settingsRect.x + settingsRect.width).toBeLessThanOrEqual(
      cardRect.x + cardRect.width + 1,
    );

    const styleState = await targetPage.evaluate(() => {
      const settings = document.querySelector('button[aria-label="Settings"]');
      const label = settings?.querySelector('span');
      return {
        position: settings ? getComputedStyle(settings).position : null,
        labelVisible: label ? getComputedStyle(label).display !== 'none' : false,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(styleState.position).not.toBe('absolute');
    expect(styleState.labelVisible).toBe(expectLabelVisible);
    expect(styleState.overflowX).toBeLessThanOrEqual(0);

    if (withLangfuse) {
      const langfuseLink = targetPage.getByRole('link', { name: 'View session in Langfuse' });
      await expect(langfuseLink).toBeVisible();
      const langfuseRect = await langfuseLink.boundingBox();
      expect(langfuseRect).not.toBeNull();
      if (langfuseRect) {
        expect(overlapArea(langfuseRect, continueRect)).toBe(0);
        expect(overlapArea(langfuseRect, settingsRect)).toBe(0);
        expect(langfuseRect.x).toBeGreaterThanOrEqual(cardRect.x - 1);
        expect(langfuseRect.x + langfuseRect.width).toBeLessThanOrEqual(
          cardRect.x + cardRect.width + 1,
        );
      }
    }
  }

  // 1. Authenticated project viewport check (covers desktop light, desktop dark, mobile emulation).
  await mockShareRoutes(page, { withLangfuse: true });
  await page.goto(appURL(baseURL, `share/${SHARE_ID}`));
  const currentWidth = page.viewportSize()?.width ?? 1280;
  await assertHeaderGeometry(page, {
    expectLabelVisible: currentWidth >= 768,
    withLangfuse: true,
  });

  // 2. Signed-out 320px case (LTR, RTL, 200% zoom, Settings dialog, keyboard focus order, 767 vs 768, 404).
  const signedOut = await browser.newContext({
    storageState: EMPTY_STORAGE_STATE,
    viewport: { width: 320, height: 568 },
  });
  try {
    const mobilePage = await signedOut.newPage();
    await mockShareRoutes(mobilePage, { withLangfuse: true });
    await mobilePage.goto(appURL(baseURL, `share/${SHARE_ID}`));
    await assertHeaderGeometry(mobilePage, { expectLabelVisible: false, withLangfuse: true });

    // Keyboard focus order follows visual order: Title -> Langfuse -> Continue -> Settings.
    await mobilePage.getByTestId('share-title').focus();
    await mobilePage.keyboard.press('Tab');
    await expect(mobilePage.getByRole('link', { name: 'View session in Langfuse' })).toBeFocused();
    await mobilePage.keyboard.press('Tab');
    await expect(mobilePage.getByRole('button', { name: 'Continue this chat' })).toBeFocused();
    await mobilePage.keyboard.press('Tab');
    await expect(mobilePage.getByRole('button', { name: 'Settings' })).toBeFocused();

    // Open and close Settings dialog from the inline mobile button.
    await mobilePage.getByRole('button', { name: 'Settings' }).click();
    const dialog = mobilePage.getByRole('dialog', { name: 'Settings' });
    await expect(dialog).toBeVisible();
    await mobilePage.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // RTL at 320px.
    await mobilePage.evaluate(() => {
      document.documentElement.setAttribute('dir', 'rtl');
    });
    await assertHeaderGeometry(mobilePage, { expectLabelVisible: false, withLangfuse: true });

    // 200% text zoom at 320px (root font-size 32px): buttons wrap cleanly inside card.
    await mobilePage.evaluate(() => {
      document.documentElement.setAttribute('dir', 'ltr');
      document.documentElement.style.fontSize = '32px';
    });
    await assertHeaderGeometry(mobilePage, { expectLabelVisible: false, withLangfuse: true });

    // Breakpoint boundary: 767px (icon-only inline) vs 768px (labeled pill inline).
    await mobilePage.evaluate(() => {
      document.documentElement.style.fontSize = '16px';
    });
    await mobilePage.setViewportSize({ width: 767, height: 800 });
    await assertHeaderGeometry(mobilePage, { expectLabelVisible: false, withLangfuse: true });

    await mobilePage.setViewportSize({ width: 768, height: 800 });
    await assertHeaderGeometry(mobilePage, { expectLabelVisible: true, withLangfuse: true });

    // Signed-out 320px without Langfuse link (Continue + Settings only).
    const mobileNoLangfuse = await signedOut.newPage();
    await mockShareRoutes(mobileNoLangfuse, { withLangfuse: false });
    await mobileNoLangfuse.goto(appURL(baseURL, `share/${SHARE_ID}`));
    await assertHeaderGeometry(mobileNoLangfuse, {
      expectLabelVisible: false,
      withLangfuse: false,
    });
    await expect(
      mobileNoLangfuse.getByRole('link', { name: 'View session in Langfuse' }),
    ).toHaveCount(0);
    await mobileNoLangfuse.close();

    // Unavailable 404 shared link omits header Settings and Continue controls cleanly.
    const unavailablePage = await signedOut.newPage();
    await mockShareRoutes(unavailablePage, { missing: true });
    await unavailablePage.goto(appURL(baseURL, `share/${SHARE_ID}`));
    await expect(unavailablePage.getByText('Shared link not found')).toBeVisible();
    await expect(unavailablePage.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(
      0,
    );
    await expect(unavailablePage.getByRole('button', { name: 'Settings' })).toHaveCount(0);
    await expect(unavailablePage.getByRole('button', { name: 'Continue this chat' })).toHaveCount(
      0,
    );
  } finally {
    await closeContext(signedOut);
  }
});
