import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { clickHouseTheme } from '../../../../packages/client/src/theme/themes/clickhouse';
import { NEW_CHAT_PATH } from '../helpers';

/** A single focus ring surrounds the playback rate and both step buttons. */
test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1280, height: 800 } });

type Mode = 'light' | 'dark';
type ThemeChoice = 'clickhouse' | 'default';

/**
 * One init script per page: Playwright does not order several, so the theme and mode a
 * navigation wants ride in its URL and the script stores or clears the definition.
 */
async function installThemeBridge(page: Page) {
  await page.route('**/api/files/speech/config/get', (route) =>
    route.fulfill({
      json: { textToSpeech: true, engineTTS: 'external', ttsExternal: true },
    }),
  );
  await page.route('**/api/files/speech/tts/voices', (route) => route.fulfill({ json: ['alloy'] }));
  await page.addInitScript((definition) => {
    const params = new URL(location.href).searchParams;
    const theme = params.get('e2eTheme');
    const mode = params.get('e2eThemeMode');
    if (theme === null || mode === null) {
      return;
    }
    localStorage.setItem('color-theme', mode);
    localStorage.setItem('textToSpeech', 'true');
    localStorage.setItem('engineTTS', JSON.stringify('external'));
    localStorage.removeItem('theme-colors');
    localStorage.removeItem('theme-name');
    if (theme === 'clickhouse') {
      localStorage.setItem('theme-definition', JSON.stringify(definition));
      localStorage.setItem('theme-source', 'definition');
    } else {
      localStorage.removeItem('theme-definition');
      localStorage.removeItem('theme-source');
    }
  }, clickHouseTheme);
}

async function playbackRate(page: Page, theme: ThemeChoice, mode: Mode): Promise<Locator> {
  await page.goto(`${NEW_CHAT_PATH}?e2eTheme=${theme}&e2eThemeMode=${mode}`, { timeout: 15000 });
  await page.getByTestId('nav-user').click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible({
    timeout: 15000,
  });
  await dialog.getByRole('tab', { name: 'Speech' }).click();
  const input = dialog.getByRole('spinbutton', { name: 'Audio playback rate' });
  await expect(input).toBeVisible();
  await expect(input).toBeEnabled();
  return input;
}

const ring = (input: Locator) =>
  input.evaluate((node) => {
    const field = node.closest('[data-number-field]')?.parentElement;
    if (!field) throw new Error('Missing number control');
    return getComputedStyle(field).boxShadow;
  });

/** Each tag is written out whole: the runner finds a scenario by its literal tag. */
const CASES: Array<{ name: string; tag: string; theme: ThemeChoice; mode: Mode }> = [
  {
    name: 'light mode',
    tag: '@scenario:input-number-option-focus-light',
    theme: 'default',
    mode: 'light',
  },
  {
    name: 'dark mode',
    tag: '@scenario:input-number-option-focus-dark',
    theme: 'default',
    mode: 'dark',
  },
  {
    name: 'the ClickHouse theme in light mode',
    tag: '@scenario:input-number-option-focus-clickhouse-light',
    theme: 'clickhouse',
    mode: 'light',
  },
  {
    name: 'the ClickHouse theme in dark mode',
    tag: '@scenario:input-number-option-focus-clickhouse-dark',
    theme: 'clickhouse',
    mode: 'dark',
  },
];

test.describe('InputNumber option variant focus', () => {
  for (const { name, tag, theme, mode } of CASES) {
    test(`the entire number control shows keyboard focus in ${name} ${tag}`, async ({ page }) => {
      await installThemeBridge(page);
      const input = await playbackRate(page, theme, mode);
      await page.mouse.move(0, 0);
      const resting = await ring(input);
      await page.getByRole('slider', { name: 'Audio playback rate' }).focus();
      await page.keyboard.press('Tab');
      await expect(input).toBeFocused();
      await expect.poll(() => ring(input)).not.toBe(resting);

      await page.keyboard.press('Shift+Tab');
      await expect(input).not.toBeFocused();
      await expect.poll(() => ring(input)).toBe(resting);

      await input.click();
      await expect(input).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(input).toHaveValue('0.9');
    });
  }
});
