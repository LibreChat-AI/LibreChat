import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { resetPinnedState } from './pinned.helpers';
const modelTrigger = (page: Page) => page.getByRole('button', { name: 'Select a model' }).first();

/**
 * The query reaches the list after a debounce, and until then the unfiltered menu is still
 * rendered, so its options would pass for results. Only the search results render the
 * results announcement, so waiting on it waits for the list the query produced.
 */
async function openModelSearch(page: Page, query: string) {
  await modelTrigger(page).click();
  const search = page.locator('#model-search');
  await expect(search).toBeVisible();
  await search.fill(query);
  await expect(page.getByRole('listbox').getByRole('alert')).toHaveText(/results? found/i);
  await expect(page.getByRole('option').first()).toBeVisible();
  return search;
}

test.describe('model selector search', () => {
  test.afterEach(async ({ page }) => {
    await resetPinnedState(page);
  });
  test('a short agent submenu scrolls only its entries and reaches the last agent @scenario:model-selector-agent-scroll', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1100, height: 500 });
    const data = Array.from({ length: 150 }, (_, index) => ({
      id: `agent_invoice_${index}`,
      name: `Invoice Guide ${index + 1}`,
      isPublic: true,
      provider: 'Mock Provider A',
      model: 'mock-model-a',
    }));
    await page.route(/\/api\/agents\/?(\?.*)?$/, (route) =>
      route.fulfill({ json: { object: 'list', data, has_more: false } }),
    );
    await page.goto(NEW_CHAT_PATH);
    await modelTrigger(page).click();
    await page.locator('#endpoint-agents-menu').click();
    const list = page.getByRole('listbox').filter({ hasText: 'Invoice Guide' });
    await expect(list).toBeVisible();
    const menu = page.getByRole('dialog').filter({ has: list });
    await expect
      .poll(() =>
        menu.evaluate(
          (panel) =>
            [panel, ...panel.querySelectorAll('*')].filter(
              (node) =>
                node.scrollHeight > node.clientHeight &&
                /auto|scroll/.test(getComputedStyle(node).overflowY),
            ).length,
        ),
      )
      .toBe(1);

    const search = menu.getByRole('combobox');
    await search.press('End');
    const last = list.getByRole('option', { name: /Invoice Guide 150/ });
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(search).toHaveAttribute(
      'aria-activedescendant',
      await last.evaluate((row) => row.id),
    );
    await expect(search).toBeInViewport({ ratio: 1 });

    // Single-sided latched gutter keeps the start edge compact and prevents sideways jump on filter
    const measureLayout = () =>
      list.evaluate((node) => {
        const panel = node.closest('[role="dialog"]')?.getBoundingClientRect();
        const option = Array.from(node.querySelectorAll('[role="option"]')).find((el) =>
          el.textContent?.includes('Invoice Guide 150'),
        );
        const row = option?.getBoundingClientRect();
        if (!panel || !row) {
          return null;
        }
        return {
          gutter: getComputedStyle(node).scrollbarGutter,
          overflows: node.scrollHeight > node.clientHeight + 1,
          panelWidth: Math.round(panel.width),
          rowLeft: Math.round(row.left),
          rowRight: Math.round(row.right),
          startInset: Math.round(row.left - panel.left),
        };
      });

    const beforeFilter = await measureLayout();
    expect(beforeFilter).toMatchObject({
      gutter: 'stable',
      overflows: true,
      startInset: 5,
    });
    await search.fill('Invoice Guide 150');
    await expect.poll(measureLayout).toEqual({
      gutter: 'stable',
      overflows: false,
      panelWidth: beforeFilter!.panelWidth,
      rowLeft: beforeFilter!.rowLeft,
      rowRight: beforeFilter!.rowRight,
      startInset: 5,
    });
  });

  test('keyboard navigation reaches every rendered search result @scenario:model-selector-search-keyboard-navigation-reaches-every-rendered-result', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    const search = await openModelSearch(page, 'mock');
    const options = page.locator('[role="option"]');
    const optionCount = await options.count();
    expect(optionCount).toBeGreaterThan(1);

    for (let index = 0; index < Math.min(optionCount, 3); index++) {
      await search.press('ArrowDown');
      await expect(search).toBeFocused();
    }
    const announcement = page.locator('[role="alert"]').first();
    const initialAnnouncement = await announcement.textContent();
    await search.fill('zzzz-no-results');
    await expect(announcement).toHaveText(/no results/i);
    expect(await announcement.textContent()).not.toBe(initialAnnouncement);
  });

  /** Needs a real browser: the search was only kept when the list's closing transition ran. */
  test('Escape leaves no search behind for the next opening @scenario:model-selector-search-escape-clears-the-query', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    const search = await openModelSearch(page, 'mock');
    await search.press('Escape');
    await expect(search).toBeHidden();
    await modelTrigger(page).click();
    await expect(page.locator('#model-search')).toHaveValue('');
  });

  test('pinning a search result is keyboard reachable @scenario:model-selector-search-result-pin-is-keyboard-reachable', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await resetPinnedState(page);
    const search = await openModelSearch(page, 'mock');
    const modelRows = page.getByRole('option').filter({ hasText: /mock-model-[a-z]/i });
    const tabbablePin = modelRows.locator('button[aria-label="Pin"][tabindex="0"]');

    for (
      let index = 0, optionCount = await page.getByRole('option').count();
      index <= optionCount && (await tabbablePin.count()) === 0;
      index++
    ) {
      await search.press('ArrowDown');
    }
    await expect(tabbablePin).toHaveCount(1);
    const activeRow = tabbablePin.locator('xpath=ancestor::*[@role="option"][1]');
    const modelName = (await activeRow.innerText()).match(/mock-model-[a-z]/i)?.[0];
    expect(modelName).toBeTruthy();
    const row = page.getByRole('option').filter({ hasText: modelName! }).first();
    await page.keyboard.press('Tab');
    await expect(tabbablePin).toBeFocused();
    await tabbablePin.press('Enter');
    await expect(row.locator('button[aria-label="Unpin"]')).toHaveCount(1);
  });

  test('search options expose one global position sequence @scenario:model-selector-search-options-report-global-positions', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await openModelSearch(page, 'mock');

    const options = page.locator('[role="option"][aria-posinset]');
    await expect(options.first()).toBeVisible();
    const metadata = await options.evaluateAll((nodes) =>
      nodes.map((node) => ({
        position: Number(node.getAttribute('aria-posinset')),
        setSize: Number(node.getAttribute('aria-setsize')),
      })),
    );
    expect(metadata.length).toBeGreaterThan(0);
    expect(new Set(metadata.map((entry) => entry.setSize)).size).toBe(1);
    expect(metadata.map((entry) => entry.position)).toEqual(
      Array.from({ length: metadata.length }, (_, index) => index + 1),
    );
  });

  test('mobile search rows keep their controls inside the popover @scenario:model-selector-search-row-fits-mobile-popover', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await openModelSearch(page, 'mock');

    const row = page
      .locator('[role="option"]')
      .filter({
        has: page.locator('button[aria-label="Pin"]'),
      })
      .first();
    const pin = row.locator('button[aria-label="Pin"]');
    const menu = page.locator('[role="listbox"]').first();
    const rowBox = await row.boundingBox();
    const pinBox = await pin.boundingBox();
    const menuBox = await menu.boundingBox();
    expect(rowBox).not.toBeNull();
    expect(pinBox).not.toBeNull();
    expect(menuBox).not.toBeNull();
    expect(rowBox!.x).toBeGreaterThanOrEqual(menuBox!.x);
    expect(pinBox!.x + pinBox!.width).toBeLessThanOrEqual(menuBox!.x + menuBox!.width + 1);
    expect(pinBox!.x + pinBox!.width).toBeLessThanOrEqual(390);
  });

  test('provider submenu keeps its gap to the main menu in LTR, RTL, and when flipped @scenario:model-selector-submenu-gap', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem('navVisible', 'true');
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });

    const openSubmenu = async () => {
      await modelTrigger(page).click();
      const search = page.locator('#model-search');
      await expect(search).toBeVisible();
      const mainMenu = page.getByRole('dialog').filter({ has: search });
      const row = page.locator('#endpoint-Mock\\ Provider\\ C-menu');
      await row.scrollIntoViewIfNeeded();
      await expect(row).toBeVisible();
      await row.hover();
      const subList = page.getByRole('listbox').filter({ hasText: 'mock-model-c' });
      await expect(subList).toBeVisible();
      const subMenu = page.getByRole('dialog').filter({ has: subList });
      return { mainMenu, row, subList, subMenu };
    };

    const expectGap = async (
      mainMenu: ReturnType<Page['locator']>,
      subMenu: ReturnType<Page['locator']>,
      expectedSide: 'left' | 'right',
    ) => {
      await expect
        .poll(async () => {
          const [main, sub] = await Promise.all([mainMenu.boundingBox(), subMenu.boundingBox()]);
          if (!main || !sub) {
            return null;
          }
          const side = sub.x + sub.width / 2 >= main.x + main.width / 2 ? 'right' : 'left';
          const gap =
            side === 'right' ? sub.x - (main.x + main.width) : main.x - (sub.x + sub.width);
          return { side, gap: Math.round(gap) };
        })
        .toEqual({ side: expectedSide, gap: 5 });
    };

    try {
      // Desktop LTR: submenu sits to the right of the main menu and stays open across pointer transit
      const ltr = await openSubmenu();
      await expectGap(ltr.mainMenu, ltr.subMenu, 'right');
      await expect
        .poll(() =>
          ltr.subList.evaluate((list) => {
            const panel = list.closest('[role="dialog"]')?.getBoundingClientRect();
            const firstRow = list.querySelector('[role="option"]')?.getBoundingClientRect();
            if (!panel || !firstRow) {
              return null;
            }
            return {
              gutter: getComputedStyle(list).scrollbarGutter,
              reserved: list.offsetWidth - list.clientWidth,
              relLeft: Math.round(firstRow.left - panel.left),
              relRight: Math.round(panel.right - firstRow.right),
            };
          }),
        )
        .toEqual({ gutter: 'auto', reserved: 0, relLeft: 5, relRight: 5 });
      const [rowBox, subBox] = await Promise.all([
        ltr.row.boundingBox(),
        ltr.subMenu.boundingBox(),
      ]);
      expect(rowBox).not.toBeNull();
      expect(subBox).not.toBeNull();
      const transitY = rowBox!.y + rowBox!.height / 2;
      await page.mouse.move(rowBox!.x + rowBox!.width * 0.7, transitY);
      await page.mouse.move(subBox!.x + 30, transitY, { steps: 12 });
      await expect(ltr.subMenu).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(ltr.mainMenu).toBeHidden();

      // Desktop RTL: submenu sits to the left of the main menu with the same gap
      await page.evaluate(() => {
        document.documentElement.dir = 'rtl';
      });
      const rtl = await openSubmenu();
      await expectGap(rtl.mainMenu, rtl.subMenu, 'left');
      await page.keyboard.press('Escape');
      await expect(rtl.mainMenu).toBeHidden();

      // Flipped side (LTR, narrow viewport with sidebar open): submenu flips left with the same gap
      await page.evaluate(() => {
        document.documentElement.dir = 'ltr';
      });
      await page.setViewportSize({ width: 860, height: 900 });
      const flipped = await openSubmenu();
      await expectGap(flipped.mainMenu, flipped.subMenu, 'left');
      await page.keyboard.press('Escape');
      await expect(flipped.mainMenu).toBeHidden();
    } finally {
      await page.evaluate(() => {
        document.documentElement.dir = '';
      });
    }
  });
});
