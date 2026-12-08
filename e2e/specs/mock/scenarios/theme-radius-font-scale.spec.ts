import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';

/**
 * The plain `rounded-*`, `font-sans` and `font-mono` utilities read `--theme-radius-*` and the
 * theme font families, so a theme's appearance reshapes existing call sites. The mention menu
 * carries `rounded-2xl` and opens from the composer, which makes it the shortest path to a real
 * element on the radius scale. Every theme here pins light mode so the desktop-dark project
 * cannot pick a mode the definition does not carry.
 */
test.describe.configure({ timeout: 120_000 });

async function storeTheme(page: Page, definition: Record<string, unknown>) {
  await page.addInitScript((theme) => {
    localStorage.setItem('color-theme', 'light');
    localStorage.setItem('theme-definition', JSON.stringify(theme));
    localStorage.setItem('theme-source', 'definition');
    localStorage.removeItem('theme-colors');
    localStorage.removeItem('theme-name');
  }, definition);
}

async function openComposer(page: Page): Promise<Locator> {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const composer = page.getByRole('textbox', { name: 'Message input' });
  await expect(composer).toBeVisible({ timeout: 30000 });
  return composer;
}

async function openMentionMenu(page: Page): Promise<Locator> {
  const composer = await openComposer(page);
  await composer.click();
  await composer.pressSequentially('@');
  const search = page.getByPlaceholder('Mention an endpoint');
  await expect(search).toBeVisible({ timeout: 15000 });
  const menu = page.locator('div.popover').filter({ has: search });
  await expect(menu).toBeVisible();
  return menu;
}

const radius = (element: Locator) =>
  element.evaluate((node) => getComputedStyle(node).borderTopLeftRadius);

test.describe('theme radius and font scales', () => {
  test('a theme with a malformed radius is rejected and the default radius stays @scenario:malformed-radius-theme-keeps-default', async ({
    page,
  }) => {
    const theme = {
      version: 1,
      name: 'e2e-malformed-radius',
      modes: { light: { appearance: { radius2xl: 'calc(1rem - var(--x))' } } },
    };
    await storeTheme(page, theme);

    const menu = await openMentionMenu(page);

    await expect(page.locator('html')).not.toHaveAttribute('data-theme', theme.name);
    expect(await radius(menu)).toBe('16px');
  });
});
