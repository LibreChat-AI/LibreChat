import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { closeSettingsButton, reachableInSidebar, visible } from './ui-scale.helpers';

test.use({ serviceWorkers: 'block' });

const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

const settingsPanel = (page: Page) => page.locator('[id^="headlessui-dialog-panel-"]');

async function findInViewport(page: Page, locator: Locator): Promise<Locator | null> {
  const viewport = page.viewportSize();
  if (!viewport) {
    return null;
  }
  const count = await locator.count();
  for (let i = 0; i < count; i++) {
    const candidate = locator.nth(i);
    const box = await candidate.boundingBox();
    if (
      box &&
      box.width > 0 &&
      box.height > 0 &&
      box.x + box.width > 0 &&
      box.y + box.height > 0 &&
      box.x < viewport.width &&
      box.y < viewport.height
    ) {
      return candidate;
    }
  }
  return null;
}

/** Reach the account menu button without double-clicking the mobile drawer opener mid-slide. */
async function reachAccountButton(page: Page): Promise<Locator> {
  const navUsers = page.locator('[data-testid="nav-user"]');
  const openers = page.getByRole('button', { name: 'Open sidebar', exact: true });
  let found: Locator | null = null;
  let openedDrawer = false;
  await expect
    .poll(
      async () => {
        found = await findInViewport(page, navUsers);
        if (found) {
          return true;
        }
        if (!openedDrawer) {
          const opener = await findInViewport(page, openers);
          if (opener) {
            openedDrawer = true;
            await opener.click().catch(() => {
              openedDrawer = false;
            });
          }
        }
        return false;
      },
      { message: 'account menu button should enter the viewport', timeout: 30000 },
    )
    .toBe(true);
  if (!found) {
    throw new Error('account menu button never became reachable');
  }
  return found;
}

async function openSettings(page: Page) {
  const account = await reachAccountButton(page);
  await account.click();
  await visible(page, 'nav-settings').click();
  await expect(closeSettingsButton(page)).toBeVisible();
}

async function openAccountTab(page: Page, panel: Locator) {
  const accountTab = panel.getByRole('tab', { name: 'Account', exact: true });
  await expect(accountTab).toBeVisible();
  await accountTab.click();
}

test.describe('Settings, Account security, and ShortcutRecorder motion', () => {
  test('Settings dialog exit, mid-exit reopen, focus restoration, and reduced motion @scenario:settings-dialog-motion', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({
        response,
        json: { ...config, balance: { enabled: true, startBalance: 100000, display: 'credits' } },
      });
    });
    await page.route('**/api/balance', (route) =>
      route.fulfill({ json: { tokenCredits: 72000, autoRefillEnabled: false } }),
    );

    await page.goto('/c/new');
    // Headless UI drops each child's enter classes independently when its animation ends.
    // Sample in the browser before the click so Playwright's visibility checks can't miss them.
    const enter = await page.evaluateHandle(() => {
      const styles = { scrimTP: null as string | null, wrapperTP: null as string | null };
      const observer = new MutationObserver(() => {
        const panel = document.querySelector('[id^="headlessui-dialog-panel-"]');
        const wrapper = panel?.parentElement;
        const scrim = wrapper?.parentElement?.querySelector(':scope > [aria-hidden="true"]');
        if (styles.scrimTP === null && scrim?.hasAttribute('data-enter')) {
          styles.scrimTP = getComputedStyle(scrim).transitionProperty;
        }
        if (styles.wrapperTP === null && wrapper?.hasAttribute('data-enter')) {
          styles.wrapperTP = getComputedStyle(wrapper).transitionProperty;
        }
        if (styles.scrimTP !== null && styles.wrapperTP !== null) {
          observer.disconnect();
        }
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributeFilter: ['data-enter'],
      });
      return styles;
    });
    await openSettings(page);

    const panel = settingsPanel(page);
    await expect(panel).toBeVisible();
    await expect
      .poll(() => enter.evaluate((styles) => styles))
      .toEqual({
        scrimTP: 'opacity',
        wrapperTP: 'opacity, scale',
      });
    await enter.dispose();

    // Close Settings and confirm matched 150ms ease-out scrim/panel leave before unmount.
    // The leave can end before a click and an evaluate round trip return on a loaded runner,
    // so record each child's styles in the browser the moment Headless UI marks it data-leave.
    await page.waitForTimeout(240);
    const exit = await page.evaluateHandle(() => {
      const midExit = {
        mounted: false,
        scrimTP: null as string | null,
        scrimDur: null as string | null,
        scrimEase: null as string | null,
        scrimPE: null as string | null,
        wrapperTP: null as string | null,
        wrapperDur: null as string | null,
        wrapperEase: null as string | null,
        wrapperPE: null as string | null,
      };
      const observer = new MutationObserver(() => {
        const p = document.querySelector('[id^="headlessui-dialog-panel-"]');
        const wrapper = p?.parentElement;
        const dialogRoot = wrapper?.parentElement;
        const scrim = dialogRoot
          ? Array.from(dialogRoot.children).find(
              (child) => child.getAttribute('aria-hidden') === 'true',
            )
          : null;
        if (midExit.scrimTP === null && scrim?.hasAttribute('data-leave')) {
          const style = getComputedStyle(scrim);
          midExit.scrimTP = style.transitionProperty;
          midExit.scrimDur = style.transitionDuration;
          midExit.scrimEase = style.transitionTimingFunction;
          midExit.scrimPE = style.pointerEvents;
        }
        if (midExit.wrapperTP === null && wrapper?.hasAttribute('data-leave')) {
          const style = getComputedStyle(wrapper);
          midExit.wrapperTP = style.transitionProperty;
          midExit.wrapperDur = style.transitionDuration;
          midExit.wrapperEase = style.transitionTimingFunction;
          midExit.wrapperPE = style.pointerEvents;
        }
        if (midExit.scrimTP !== null && midExit.wrapperTP !== null) {
          midExit.mounted = Boolean(p);
          observer.disconnect();
        }
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributeFilter: ['data-leave'],
      });
      return midExit;
    });
    await panel.getByRole('button', { name: 'Close Settings', exact: true }).click();
    await expect
      .poll(() => exit.evaluate((sample) => sample.scrimTP !== null && sample.wrapperTP !== null), {
        message: 'Settings scrim and panel should both start their leave transition',
      })
      .toBe(true);
    const midExit = await exit.evaluate((sample) => sample);
    await exit.dispose();

    expect(midExit.mounted).toBe(true);
    expect(midExit.scrimTP).toBe('opacity');
    expect(midExit.scrimDur).toBe('0.15s');
    expect(midExit.scrimEase).toBe(EASE_OUT);
    expect(midExit.scrimPE).toBe('none');
    expect(midExit.wrapperTP).toBe('opacity, scale');
    expect(midExit.wrapperDur).toBe('0.15s');
    expect(midExit.wrapperEase).toBe(EASE_OUT);
    expect(midExit.wrapperPE).toBe('none');

    await expect(panel).toBeHidden();

    // Credits -> Manage usage lands on Account/Billing and restores focus after exit settles.
    const creditsTrigger = await reachableInSidebar(
      page,
      page.getByTestId('account-usage-button'),
      'the account usage button',
    );
    await creditsTrigger.click();
    const usage = page.getByRole('dialog', { name: 'Account usage' });
    await expect(usage).toBeVisible();
    await usage.getByRole('button', { name: 'Manage usage' }).click();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('heading', { name: 'Billing', exact: true })).toBeInViewport();
    await page.waitForTimeout(240);

    // Close and verify focus returns to the Credits trigger once the exit finishes.
    await panel.getByRole('button', { name: 'Close Settings', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(creditsTrigger).toBeFocused();

    // Open, modify search, close via Escape, and reopen mid-exit: single dialog & reset state.
    await openSettings(page);
    await page.waitForTimeout(240);
    const searchInput = panel.getByRole('textbox');
    await searchInput.fill('font');
    await panel.getByRole('button', { name: 'Close Settings', exact: true }).click();
    await page.waitForTimeout(45);
    await openSettings(page);
    await page.waitForTimeout(240);
    await expect(panel).toHaveCount(1);
    await expect(panel.getByRole('textbox')).toHaveValue('');

    // Escape closes Settings cleanly.
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();

    // Reduced motion disables scrim/panel transitions completely.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openSettings(page);
    const reducedStyles = await panel.evaluate((el) => {
      const wrapper = el.parentElement;
      const dialogRoot = wrapper?.parentElement;
      const scrim = dialogRoot
        ? Array.from(dialogRoot.children).find(
            (child) => child.getAttribute('aria-hidden') === 'true',
          )
        : null;
      return {
        scrimTP: scrim ? getComputedStyle(scrim).transitionProperty : null,
        wrapperTP: wrapper ? getComputedStyle(wrapper).transitionProperty : null,
      };
    });
    expect(reducedStyles.scrimTP).toBe('none');
    expect(reducedStyles.wrapperTP).toBe('none');
    await page.keyboard.press('Escape');
    const reducedExitTransitions = await page.evaluate(() => {
      const p = document.querySelector('[id^="headlessui-dialog-panel-"]');
      const wrapper = p?.parentElement;
      const dialogRoot = wrapper?.parentElement;
      return dialogRoot
        ? dialogRoot
            .getAnimations({ subtree: true })
            .filter((anim) => anim instanceof CSSTransition).length
        : 0;
    });
    expect(reducedExitTransitions).toBe(0);
    await expect(panel).toBeHidden();
  });

  test('Account 2FA, BackupCodes, and Passkeys use compositor transitions without stagger or reduced-motion leaks @scenario:account-security-motion', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    let twoFactorEnabled = false;
    let backupCodes: Array<{ codeHash: string; used: boolean; usedAt: string | null }> = [];
    let passkeys = [
      {
        id: 'pk-synth-1',
        name: 'Work laptop',
        deviceType: 'multiDevice',
        backedUp: true,
        transports: ['internal'],
        createdAt: '2026-10-01T00:00:00.000Z',
        lastUsedAt: null,
      },
      {
        id: 'pk-synth-2',
        name: 'Backup key',
        deviceType: 'singleDevice',
        backedUp: false,
        transports: ['usb'],
        createdAt: '2026-11-01T00:00:00.000Z',
        lastUsedAt: null,
      },
    ];

    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({
        response,
        json: {
          ...config,
          passkeyLoginEnabled: true,
          maxPasskeysPerUser: 20,
          twoFactorAuthenticationRequired: false,
        },
      });
    });

    await page.route('**/api/user', async (route) => {
      const response = await route.fetch();
      const user = await response.json();
      await route.fulfill({
        response,
        json: { ...user, provider: 'local', twoFactorEnabled, backupCodes },
      });
    });

    await page.route('**/api/auth/2fa/enable', (route) =>
      route.fulfill({
        json: {
          otpauthUrl:
            'otpauth://totp/LibreChat:e2e@example.test?secret=JBSWY3DPEHPK3PXP&issuer=LibreChat',
          backupCodes: [
            '1111aaaa2222bbbb',
            '3333cccc4444dddd',
            '5555eeee6666ffff',
            '7777aaaa8888bbbb',
          ],
        },
      }),
    );
    await page.route('**/api/auth/2fa/verify', (route) =>
      route.fulfill({ json: { verified: true } }),
    );
    await page.route('**/api/auth/2fa/confirm', (route) => {
      twoFactorEnabled = true;
      backupCodes = [
        { codeHash: 'h1', used: false, usedAt: null },
        { codeHash: 'h2', used: true, usedAt: '2026-11-10T00:00:00.000Z' },
        { codeHash: 'h3', used: false, usedAt: null },
        { codeHash: 'h4', used: false, usedAt: null },
      ];
      return route.fulfill({ json: { twoFactorEnabled: true } });
    });
    await page.route('**/api/auth/2fa/disable', (route) =>
      route.fulfill({ json: { message: 'disabled' } }),
    );
    await page.route('**/api/auth/2fa/backup/regenerate', (route) => {
      backupCodes = [
        { codeHash: 'r1', used: false, usedAt: null },
        { codeHash: 'r2', used: false, usedAt: null },
        { codeHash: 'r3', used: false, usedAt: null },
        { codeHash: 'r4', used: false, usedAt: null },
      ];
      return route.fulfill({
        json: {
          backupCodes: ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'],
          backupCodesHash: backupCodes,
        },
      });
    });
    await page.route('**/api/auth/passkey', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ json: { passkeys } });
      }
      return route.continue();
    });
    await page.route('**/api/auth/passkey/register/options', (route) =>
      route.fulfill({
        json: {
          challenge: 'c3ludGhldGljLWNoYWxsZW5nZQ',
          rp: { name: 'LibreChat', id: 'localhost' },
          user: { id: 'c3ludGhldGljLXVzZXI', name: 'e2e@example.test', displayName: 'E2E User' },
          pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
          timeout: 60000,
          excludeCredentials: [],
        },
      }),
    );
    await page.route('**/api/auth/passkey/register/verify', (route) => {
      const created = {
        id: 'pk-synth-3',
        name: 'Synthetic Key 3',
        deviceType: 'multiDevice',
        backedUp: true,
        transports: ['internal'],
        createdAt: '2026-12-04T00:00:00.000Z',
        lastUsedAt: null,
      };
      passkeys = [created, ...passkeys];
      return route.fulfill({ json: { passkey: created } });
    });
    await page.route('**/api/auth/passkey/*', (route) => {
      if (route.request().method() === 'DELETE') {
        const id = new URL(route.request().url()).pathname.split('/').pop();
        passkeys = passkeys.filter((p) => p.id !== id);
        return route.fulfill({ json: { deleted: true } });
      }
      return route.continue();
    });

    await page.addInitScript(() => {
      const fakeCred = {
        id: 'AQIDBAUGBwg',
        rawId: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        response: {
          clientDataJSON: new TextEncoder().encode(
            JSON.stringify({
              type: 'webauthn.create',
              challenge: 'c3ludGhldGljLWNoYWxsZW5nZQ',
              origin: window.location.origin,
            }),
          ).buffer,
          attestationObject: new Uint8Array([
            0xa1, 0x63, 0x66, 0x6d, 0x74, 0x64, 0x6e, 0x6f, 0x6e, 0x65,
          ]).buffer,
          getTransports: () => ['internal'],
          getPublicKey: () => null,
          getPublicKeyAlgorithm: () => -7,
          getAuthenticatorData: () => new Uint8Array(37).buffer,
        },
        getClientExtensionResults: () => ({}),
      };
      Object.defineProperty(window, 'PublicKeyCredential', {
        configurable: true,
        value: class PublicKeyCredential {
          static isUserVerifyingPlatformAuthenticatorAvailable() {
            return Promise.resolve(true);
          }
        },
      });
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: { create: async () => fakeCred, get: async () => null },
      });
    });

    await page.goto('/c/new');
    await openSettings(page);
    const panel = settingsPanel(page);
    await openAccountTab(page, panel);

    // 1. 2FA setup wizard: steady header, single phase DOM, no ease-in, no scale(0.8), no stagger.
    await panel.getByRole('button', { name: 'Enable 2FA' }).click();
    const tfaDialog = page.locator('#two-factor-authentication-dialog');
    await expect(tfaDialog).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __tfaTitle?: Element | null }).__tfaTitle = document.querySelector(
        '#two-factor-authentication-dialog h2',
      );
    });

    await page.getByRole('button', { name: 'Generate QR Code' }).click();
    await expect(page.getByTestId('two-factor-phase-qr')).toBeVisible();
    await expect(page.locator('#two-factor-authentication-dialog')).toHaveCount(1);
    await expect(page.getByTestId('two-factor-phase-setup')).toHaveCount(0);

    const qrMetrics = await page.evaluate(() => {
      const titleSame =
        document.querySelector('#two-factor-authentication-dialog h2') ===
        (window as unknown as { __tfaTitle?: Element | null }).__tfaTitle;
      const qrPhase = document.querySelector('[data-testid="two-factor-phase-qr"]');
      const qrBox = document.querySelector(
        '#two-factor-authentication-dialog svg[role="img"]',
      )?.parentElement;
      return {
        titleSame,
        phaseAnim: qrPhase ? getComputedStyle(qrPhase).animationName : null,
        qrInlineStyle: qrBox ? qrBox.getAttribute('style') : null,
      };
    });
    expect(qrMetrics.titleSame).toBe(true);
    expect(qrMetrics.phaseAnim).toBe('settings-security-phase-enter');
    expect(qrMetrics.qrInlineStyle).toBeNull();

    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByTestId('two-factor-phase-verify')).toBeVisible();
    await tfaDialog.locator('input').first().fill('123456');
    await page.getByRole('button', { name: 'Verify', exact: true }).click();
    await expect(page.getByTestId('two-factor-phase-backup')).toBeVisible();

    const backupCardsSettled = await page.evaluate(() => {
      const cards = Array.from(
        document.querySelectorAll('#two-factor-authentication-dialog .font-mono'),
      ).map((el) => el.closest('div.rounded-lg'));
      return {
        count: cards.length,
        anyInlineStyle: cards.some((card) => Boolean(card?.getAttribute('style'))),
      };
    });
    expect(backupCardsSettled.count).toBe(4);
    expect(backupCardsSettled.anyInlineStyle).toBe(false);

    await page.getByRole('button', { name: /Download/i }).click();
    await page.getByRole('button', { name: /Complete/i }).click();
    await expect(tfaDialog).toBeHidden();

    // 2. Disable 2FA button omits transition-all.
    await panel.getByRole('button', { name: 'Disable 2FA' }).click();
    await expect(tfaDialog).toBeVisible();
    const disableBtnTP = await tfaDialog
      .getByRole('button', { name: 'Disable 2FA' })
      .evaluate((el) => getComputedStyle(el).transitionProperty);
    expect(disableBtnTP).not.toBe('all');
    await page.keyboard.press('Escape');
    await expect(tfaDialog).toBeHidden();

    // 3. BackupCodesItem opens without stagger and fades container once on regenerate.
    await panel.getByRole('button', { name: 'Manage' }).first().click();
    const backupDialog = page.getByRole('dialog', { name: 'Backup Codes' });
    await expect(backupDialog).toBeVisible();
    const backupList = backupDialog.getByRole('list');
    await expect(backupList).not.toHaveAttribute('data-settings-security-motion');
    await expect(backupList.getByRole('listitem')).toHaveCount(4);

    await backupDialog.locator('input').first().fill('654321');
    await backupDialog.getByRole('button', { name: /Regenerate/i }).click();
    await expect(backupDialog.getByRole('list')).toHaveAttribute(
      'data-settings-security-motion',
      'fade',
    );
    await expect(backupDialog.getByRole('list')).toHaveCSS(
      'animation-name',
      'settings-security-fade-enter',
    );
    await page.keyboard.press('Escape');
    await expect(backupDialog).toBeHidden();

    // 4. Passkeys: static initial list, compositor enter on newly enrolled row, clean delete.
    await panel.getByRole('button', { name: 'Passkeys', exact: true }).click();
    const pkDialog = page.getByRole('dialog', { name: 'Passkeys', exact: true });
    await expect(pkDialog).toBeVisible();
    await expect(pkDialog.getByTestId('passkey-item')).toHaveCount(2);
    const initialLiAnims = await pkDialog
      .locator('ul > li')
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));
    expect(initialLiAnims).toEqual(['none', 'none']);

    await pkDialog.getByRole('button', { name: 'Add passkey' }).click();
    const addPkDialog = page.getByRole('dialog', { name: 'Add passkey', exact: true });
    await expect(addPkDialog).toBeVisible();
    await addPkDialog.getByLabel('Confirm your password').fill('synthetic-pass');
    await addPkDialog.getByRole('button', { name: 'Confirm' }).click();
    await expect(addPkDialog).toBeHidden();
    await expect(pkDialog.getByTestId('passkey-item')).toHaveCount(3);
    await expect(pkDialog.locator('ul > li').first()).toHaveCSS(
      'animation-name',
      'settings-security-item-enter',
    );

    // 5. Under reduced motion, security CSS animations resolve to none.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(pkDialog.locator('ul > li').first()).toHaveCSS('animation-name', 'none');
    const cancelRename = pkDialog.getByRole('button', { name: 'Cancel', exact: true });
    if (await cancelRename.isVisible().catch(() => false)) {
      await cancelRename.click();
    }
    await page.keyboard.press('Escape');
    await expect(pkDialog).toBeHidden();
  });

  test('ShortcutRecorder suppresses shake under reduced motion while preserving destructive and alert feedback @scenario:shortcut-recorder-reduced-motion', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.goto('/c/new');

    const account = await reachAccountButton(page);
    await account.click();
    await page.getByRole('menuitem', { name: 'Help' }).click();
    await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();

    const kbDialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(kbDialog).toBeVisible();

    const editBtn = kbDialog.locator('[data-testid^="edit-shortcut-"]').first();
    await editBtn.click();
    const recorder = kbDialog.locator('[data-testid^="shortcut-recorder-"]').first();
    await expect(recorder).toBeVisible();
    await recorder.press('a');

    await expect(recorder).toHaveAttribute('aria-invalid', 'true');
    await expect(recorder).toHaveCSS('animation-name', 'shortcut-shake');
    await expect(kbDialog.getByRole('alert')).toBeVisible();

    const a11y = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(a11y.violations).toEqual([]);

    // Cancel recording inside the dialog and repeat under prefers-reduced-motion: reduce.
    await kbDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(editBtn).toBeVisible();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await editBtn.click();
    await expect(recorder).toBeVisible();
    await recorder.press('a');

    await expect(recorder).toHaveAttribute('aria-invalid', 'true');
    await expect(recorder).toHaveCSS('animation-name', 'none');
    await expect(recorder).toHaveClass(/border-border-destructive/);
    await expect(kbDialog.getByRole('alert')).toBeVisible();
    const shakeAnims = await page.evaluate(
      () =>
        document
          .getAnimations()
          .filter((anim) => 'animationName' in anim && anim.animationName === 'shortcut-shake')
          .length,
    );
    expect(shakeAnims).toBe(0);
  });
});
