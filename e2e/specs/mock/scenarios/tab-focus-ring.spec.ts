import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';

/** What a tab draws around itself: a page tab's ring is on its overlay, a box shadow, and in
 *  forced colours an outline. */
const paint = (tab: Locator) =>
  tab.evaluate((el) => {
    const { boxShadow, outlineStyle } = getComputedStyle(el, '::after');
    return { boxShadow, outlineStyle };
  });

/** Whether the row has room for the ring at both ends, rather than cutting it off. */
const roomForRing = (tab: Locator) =>
  tab.evaluate((el) => {
    const row = el.parentElement?.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const overhang = -parseFloat(getComputedStyle(el, '::after').left);
    return row != null && box.left - overhang >= row.left && box.right + overhang <= row.right;
  });

/** Whether the whole outline stays inside the row, at the top and the bottom. */
const outlineInRow = (tab: Locator) =>
  tab.evaluate((el) => {
    const row = el.parentElement?.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const overlay = getComputedStyle(el, '::after');
    const reach = Math.max(0, parseFloat(overlay.outlineOffset) + parseFloat(overlay.outlineWidth));
    const top = box.top + parseFloat(overlay.top) - reach;
    const bottom = box.bottom - parseFloat(overlay.bottom) + reach;
    return row != null && top >= row.top && bottom <= row.bottom;
  });

async function openProjects(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
    localStorage.setItem('color-theme', 'light');
  });
  await page.goto('/workspace/projects');
  const tabs = page.getByRole('tablist', { name: 'Projects' }).getByRole('tab');
  await expect(tabs.first()).toBeVisible({ timeout: 15000 });
  return tabs;
}

/** Arrows away and back, so the first tab holds focus that a key moved there. */
async function focusByKeyboard(page: Page, tabs: Locator) {
  await tabs.first().focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await expect(tabs.first()).toBeFocused();
}

test('a page tab shows a ring for the keyboard, inside its scrolling row, and none for the mouse @scenario:tab-focus-ring', async ({
  page,
}) => {
  const tabs = await openProjects(page);
  const rest = await paint(tabs.nth(1));

  await tabs.nth(1).click();
  await expect(tabs.nth(1)).toBeFocused();
  expect((await paint(tabs.nth(1))).boxShadow).toBe(rest.boxShadow);

  await focusByKeyboard(page, tabs);
  const focused = await paint(tabs.first());
  expect(focused.boxShadow).not.toBe(rest.boxShadow);
  /* The row scrolls, so anything drawn outside it is cut off. */
  expect(focused.boxShadow).toContain('inset');
  expect(await roomForRing(tabs.first())).toBe(true);
  expect((await paint(tabs.nth(1))).boxShadow).toBe(rest.boxShadow);
});

test('in forced colours only the focused tab is outlined, inside its row @scenario:tab-focus-forced-colors', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active' });
  const tabs = await openProjects(page);
  await focusByKeyboard(page, tabs);

  const focused = await paint(tabs.first());
  expect(focused.outlineStyle).toBe('solid');
  expect(await outlineInRow(tabs.first())).toBe(true);
  expect((await paint(tabs.nth(1))).outlineStyle).toBe('none');
});
