import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

/**
 * The labeled rail opens with the brand and its toggle on one row, lists Agent Marketplace with
 * the other destinations, and shows account usage as a card above the user row. The icon rail
 * keeps the logo, a reachable toggle and the compact usage row.
 */
test.use({ serviceWorkers: 'block' });

type Balance = { display: 'percent' | 'credits'; startBalance: number; refill: boolean };
const PERCENT: Balance = { display: 'percent', startBalance: 100000, refill: true };

async function open(
  page: Page,
  labels: boolean,
  tokenCredits = 80000,
  drawer = false,
  { display, startBalance, refill }: Balance = PERCENT,
) {
  await page.addInitScript((value) => {
    localStorage.setItem('sidebarLabels', JSON.stringify(value ? 'labels' : 'icons'));
  }, labels);
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: { ...config, balance: { enabled: true, startBalance, display } },
    });
  });
  await page.route('**/api/roles/*', async (route) => {
    const response = await route.fetch();
    const role = await response.json();
    role.permissions = {
      ...role.permissions,
      MARKETPLACE: { ...role.permissions?.MARKETPLACE, USE: true },
    };
    await route.fulfill({ response, json: role });
  });
  await page.route('**/api/balance', (route) =>
    route.fulfill({
      json: {
        tokenCredits,
        autoRefillEnabled: refill,
        refillMode: 'reset',
        refillAmount: 100000,
        refillIntervalValue: 7,
        refillIntervalUnit: 'days',
        lastRefill: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      },
    }),
  );
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  if (drawer) {
    await openSidebar(page);
  }
  await expect(page.getByTestId('account-usage-button')).toBeVisible({ timeout: 30000 });
}

type Frame = {
  card: number[];
  title: number[];
  name: number[];
  avatar: number[];
  width: number;
  /** Labeled-rail text that is painting: it would show clipped inside a narrowing rail. */
  shown: number;
};

/** Every painted frame of the rail while its labels switch, so mid-animation wrapping shows. */
async function sample(page: Page, labels: boolean): Promise<Frame[]> {
  await page.evaluate(() => {
    const rect = (el: Element | null) => {
      const box = el?.getBoundingClientRect();
      return box ? [box.left, box.top, box.width, box.height].map(Math.round) : [];
    };
    const frames: Frame[] = [];
    const w = window as unknown as { __frames: Frame[]; __sampling: boolean };
    w.__frames = frames;
    w.__sampling = true;
    const tick = () => {
      const card = document.querySelector('[data-usage-card]');
      const user = document.querySelector('[data-testid="nav-user"]');
      frames.push({
        card: rect(card),
        title: rect(card?.querySelector('span span') ?? null),
        name: rect(user?.querySelector('[data-sidebar-navigation-label] span') ?? null),
        avatar: rect(user?.firstElementChild ?? null),
        width: Math.round(
          document.querySelector('[data-sidebar-labels]')?.getBoundingClientRect().width ?? 0,
        ),
        shown: [
          ...document.querySelectorAll(
            '[data-sidebar-navigation-label], [data-sidebar-brand], [data-sidebar-usage-card]',
          ),
        ].filter((el) => {
          const style = getComputedStyle(el);
          return style.visibility === 'visible' && Number(style.opacity) > 0;
        }).length,
      });
      if (w.__sampling) {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
  });
  await page.getByTestId('sidebar-labels-switch').click();
  await expect
    .poll(async () =>
      page.locator('[data-sidebar-labels]').evaluate((el) => el.getBoundingClientRect().width),
    )
    .toBe(labels ? 224 : 52);
  return page.evaluate(() => {
    const w = window as unknown as { __frames: Frame[]; __sampling: boolean };
    w.__sampling = false;
    return w.__frames;
  });
}

async function openLabelsSwitch(page: Page) {
  await page.getByTestId('nav-user').click();
  await page.getByRole('menuitem', { name: /^settings$/i }).click();
  await expect(page.getByTestId('sidebar-labels-switch')).toBeVisible();
}

{
  test.describe('rail motion', () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

    for (const labels of [true, false]) {
      test(`usage card and account name never reflow while labels turn ${labels ? 'on' : 'off'} @scenario:sidebar-usage-no-reflow`, async ({
        page,
      }) => {
        await open(page, !labels, 6000);
        await openLabelsSwitch(page);
        const frames = (await sample(page, labels)).filter((f) => f.width > 0);
        expect(frames.length).toBeGreaterThan(4);
        const settled = labels ? frames.at(-1)! : frames[0];
        const shown = frames.filter((f) => f.card.length === 4 && f.card[2] > 0);
        expect(shown.length).toBeGreaterThan(0);
        for (const frame of shown) {
          /** The title stays one line and the card keeps its labeled width. */
          expect(frame.title[3]).toBe(settled.title[3]);
          expect(frame.title[2]).toBe(settled.title[2]);
          expect(frame.card[2]).toBe(settled.card[2]);
          /** The avatar stays put and the name never changes line count. */
          expect(frame.avatar[0]).toBe(settled.avatar[0]);
          expect(frame.name[3]).toBe(settled.name[3]);
        }
      });
    }

    test('labels are gone as soon as the rail starts to collapse @scenario:sidebar-collapse-labels', async ({
      page,
    }) => {
      await open(page, true, 6000);
      await openLabelsSwitch(page);
      const frames = (await sample(page, false)).filter((f) => f.width > 0);
      const narrowing = frames.filter((f) => f.width < 224);
      expect(narrowing.length).toBeGreaterThan(4);
      /** A label painting in the narrowing rail shows clipped: "Open sidel", "Agent Mar". */
      for (const frame of narrowing) {
        expect(frame.shown).toBe(0);
      }
    });
  });
}

test.describe('huge balance', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

  test('stays inside the usage card and the details card @scenario:sidebar-usage-huge-balance', async ({
    page,
  }) => {
    /** 98.1B credits of a 100B allowance leaves 1,862,566,708.58 credits used. */
    await open(page, true, 98_137_433_291.42, false, {
      display: 'credits',
      startBalance: 100_000_000_000,
      refill: false,
    });
    const card = page.getByTestId('account-usage-button');
    await expect(card).toContainText('1.9B credits used');
    await expect(card).toHaveAccessibleName(/1,862,566,708\.58 credits used/);
    /** One line of text is under 24px tall; a word wrapped into a narrow column is not. */
    const oneLine = async (locator: Locator) =>
      expect((await locator.boundingBox())?.height).toBeLessThan(24);
    const within = async (outer: Locator, inner: Locator) => {
      const [box, text] = [await outer.boundingBox(), await inner.boundingBox()];
      expect(text!.x).toBeGreaterThanOrEqual(box!.x - 1);
      expect(text!.x + text!.width).toBeLessThanOrEqual(box!.x + box!.width + 1);
    };
    await oneLine(card.getByText('Current usage'));
    await oneLine(card.getByText('1.9B credits used'));
    await within(card, card.getByText('1.9B credits used'));

    await openLabelsSwitch(page);
    await page.getByTestId('sidebar-labels-switch').click();
    await page.keyboard.press('Escape');
    await page.getByTestId('account-usage-button').hover();
    const value = page.getByTestId('balance-value');
    await expect(value).toContainText('1,862,566,708.58');
    await oneLine(value.getByText('credits used'));
    await within(page.getByTestId('balance-summary'), value.getByText('1,862,566,708.58'));
  });
});

test.describe('mobile drawer', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('keeps the icon usage control and the avatar-only account button @scenario:sidebar-usage-mobile', async ({
    page,
  }) => {
    await open(page, true, 6000, true);
    const gauge = page.getByTestId('account-usage-button');
    await expect(gauge).toHaveCount(1);
    await expect(gauge).not.toContainText('Current usage');
    const user = page.getByTestId('nav-user');
    const box = await user.boundingBox();
    expect(Math.round(box?.width ?? 0)).toBe(36);
    await expect(user.getByText('Dev User')).toBeHidden();
  });
});

test.describe('desktop rail', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

  test('labeled rail pairs the brand with the toggle, lists the marketplace and shows the usage card @scenario:sidebar-header-usage-labels', async ({
    page,
  }) => {
    await open(page, true, 6000);
    const rail = page.locator('aside [data-sidebar-labels]');
    const header = rail.locator('[data-sidebar-brand]').locator('..');
    await expect(header.getByText('LibreChat')).toBeVisible();
    const close = header.getByTestId('close-sidebar-button');
    await expect(close).toBeVisible();
    const market = page.getByTestId('nav-agents-marketplace-button');
    await expect(market).toBeVisible();
    const list = page.locator('[data-testid^="nav-panel-"]').first().locator('..');
    await expect(list.getByTestId('nav-agents-marketplace-button')).toBeVisible();

    const card = page.getByTestId('account-usage-button');
    await expect(card).toContainText('Current usage');
    await expect(card).toContainText('94% used');
    await expect(card).toContainText(/resets in \d+ days?/i);
    await card.hover();
    await expect(page.getByRole('dialog', { name: 'Account usage' })).toHaveCount(0);
    await card.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[id^="headlessui-dialog-panel-"]')).toBeVisible();
    await page.keyboard.press('Escape');

    const axe = await new AxeBuilder({ page }).include('aside').analyze();
    expect(axe.violations).toEqual([]);
  });

  test('icon rail leads with the expand toggle in place of the logo, keyboard reachable, and the compact usage row @scenario:sidebar-header-usage-icons', async ({
    page,
  }) => {
    await open(page, false);
    const rail = page.locator('aside [data-sidebar-labels]');
    await expect(rail.locator('[data-sidebar-brand]')).toBeHidden();
    const toggle = rail.getByRole('button', { name: /sidebar$/i }).first();
    await toggle.focus();
    await expect(toggle).toBeFocused();
    const gauge = page.getByTestId('account-usage-button');
    await expect(gauge).not.toContainText('Current usage');
    await gauge.hover();
    await expect(page.getByTestId('balance-value')).toHaveText(/^\d+% used$/);
    const axe = await new AxeBuilder({ page }).include('aside').analyze();
    expect(axe.violations).toEqual([]);
  });
});
