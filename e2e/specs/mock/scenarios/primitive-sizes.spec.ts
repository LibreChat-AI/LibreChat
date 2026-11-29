import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { clickHouseTheme } from '../../../../packages/client/src/theme/themes/clickhouse';
import { NEW_CHAT_PATH } from '../helpers';
import { probeStyle } from './style.helpers';

/**
 * The size roles the shared primitives draw with. The default theme keeps every size the
 * primitives drew as fixed utilities, in both modes; the ClickHouse theme takes Click UI's single
 * button size, its small icon button and its icon, checkbox and dialog close sizes.
 */

type Mode = 'light' | 'dark';

async function openChat(page: Page, mode: Mode, definition?: { name: string }) {
  await page.addInitScript(
    ([colorTheme, stored]) => {
      localStorage.setItem('color-theme', colorTheme as string);
      localStorage.removeItem('theme-colors');
      localStorage.removeItem('theme-name');
      if (stored) {
        localStorage.setItem('theme-definition', JSON.stringify(stored));
        localStorage.setItem('theme-source', 'definition');
      } else {
        localStorage.removeItem('theme-definition');
        localStorage.removeItem('theme-source');
      }
    },
    [mode, definition ?? null] as [string, unknown],
  );
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
    timeout: 30000,
  });
  await expect(page.locator('html')).toHaveClass(mode === 'dark' ? /\bdark\b/ : /\blight\b/);
  if (definition) {
    await expect(page.locator('html')).toHaveAttribute('data-theme', definition.name);
  }
}

async function sizes(page: Page): Promise<Record<string, string>> {
  const probes: Array<[string, string]> = [
    ['h-theme-button-xs', 'height'],
    ['h-theme-button-lg', 'height'],
    ['h-theme-button-compact', 'height'],
    ['size-theme-button', 'width'],
    ['size-theme-icon-button-sm', 'width'],
    ['size-theme-checkbox', 'width'],
    ['size-theme-icon', 'width'],
    ['size-theme-icon-lg', 'width'],
    ['h-theme-field-lg', 'height'],
    ['h-theme-field', 'height'],
    ['h-theme-target', 'height'],
    ['min-w-theme-target', 'min-width'],
    ['min-w-theme-tab', 'min-width'],
    ['min-w-theme-list', 'min-width'],
    ['max-h-theme-list', 'max-height'],
    ['select-item', 'border-top-left-radius'],
  ];
  const result: Record<string, string> = {};
  for (const [classes, property] of probes) {
    result[classes] = await probeStyle(page, classes, property);
  }
  return result;
}

/** Names an icon size apart from the default, so a size still drawn by a fixed utility shows, and
 *  the retired `minTargetSize` role, which must not lower the fixed 24px target floor. */
const REFERENCE_SIZE_THEME = {
  version: 1,
  name: 'e2e-size-reference',
  modes: {
    light: { appearance: { iconSize: '1.25rem', minTargetSize: '1rem', tabMinWidth: '0' } },
    dark: { appearance: { iconSize: '1.25rem', minTargetSize: '1rem', tabMinWidth: '0' } },
  },
} as const;

const DEFAULT_SIZES = {
  'h-theme-button-xs': '28px',
  'h-theme-button-lg': '44px',
  'h-theme-button-compact': '32px',
  'size-theme-button': '40px',
  'size-theme-icon-button-sm': '32px',
  'size-theme-checkbox': '16px',
  'size-theme-icon': '16px',
  'size-theme-icon-lg': '24px',
  'h-theme-field-lg': '48px',
  'h-theme-field': '40px',
  'h-theme-target': '24px',
  'min-w-theme-target': '24px',
  'min-w-theme-tab': '100px',
  'min-w-theme-list': '128px',
  'max-h-theme-list': '384px',
  'select-item': '8px',
};

test.describe('primitive size roles', () => {
  test('the default theme keeps every primitive size in both modes @scenario:primitive-sizes-default-unchanged', async ({
    page,
  }) => {
    for (const mode of ['light', 'dark'] as const) {
      const modePage = mode === 'light' ? page : await page.context().newPage();
      await openChat(modePage, mode);

      const drawn = await sizes(modePage);
      expect(drawn).toEqual(DEFAULT_SIZES);
      /** A field and the icon buttons beside it (the passkey rename row) stay one height. */
      expect(drawn['h-theme-field']).toBe(drawn['size-theme-button']);
    }
  });

  test('the ClickHouse theme sizes buttons, icons and menu rows from Click UI @scenario:primitive-sizes-clickhouse', async ({
    page,
  }) => {
    for (const mode of ['light', 'dark'] as const) {
      const modePage = mode === 'light' ? page : await page.context().newPage();
      await openChat(modePage, mode, clickHouseTheme);

      const drawn = await sizes(modePage);
      expect(drawn['h-theme-field']).toBe(drawn['size-theme-button']);
      expect(drawn).toEqual({
        ...DEFAULT_SIZES,
        'h-theme-button-lg': '32px',
        'size-theme-button': '32px',
        'size-theme-icon-button-sm': '24px',
        'select-item': '4px',
        'min-w-theme-tab': '24px',
        'min-w-theme-list': '0px',
        /** `none`: no cap of its own, so outside a Select's popper only the viewport bounds it. */
        'max-h-theme-list': `${modePage.viewportSize()?.height}px`,
        'h-theme-field': '32px',
        /** 3.6876rem: the 3rem title line, field.space.y twice and a 1px stroke each side (Click UI field metrics). */
        'h-theme-field-lg': '59px',
      });
    }
  });

  test('a theme resizes a menu glyph but cannot lower the 24px target floor @scenario:primitive-sizes-reference-theme', async ({
    page,
  }) => {
    await openChat(page, 'light', REFERENCE_SIZE_THEME);

    /** The menu row's icon slot, holding a glyph a caller sized itself, as the export menu does. */
    const glyph = await page.evaluate(() => {
      /** A menu row is a flex row, so the slot is sized like the one DropdownPopup renders. */
      const row = document.createElement('div');
      row.className = 'flex items-center';
      row.innerHTML = `<span class="size-theme-icon mr-2 [&>svg]:size-full"><svg class="size-4" viewBox="0 0 24 24"></svg></span>`;
      document.body.append(row);
      const width = getComputedStyle(row.querySelector('svg') as SVGElement).width;
      row.remove();
      return width;
    });
    expect(glyph).toBe('20px');

    /** A caller that sizes the slot itself, as the mobile panel switcher does, keeps its glyph. */
    const explicit = await page.evaluate(() => {
      /** A menu row is a flex row, so the slot is sized like the one DropdownPopup renders. */
      const row = document.createElement('div');
      row.className = 'flex items-center';
      row.innerHTML = `<span class="mr-2 size-5 [&>svg]:size-full"><svg class="size-5" viewBox="0 0 24 24"></svg></span>`;
      document.body.append(row);
      const width = getComputedStyle(row.querySelector('svg') as SVGElement).width;
      row.remove();
      return width;
    });
    expect(explicit).toBe('20px');
    /** WCAG 2.5.8's floor is fixed, so a theme naming a smaller target still draws 24px. */
    expect(await probeStyle(page, 'min-h-theme-target', 'min-height')).toBe('24px');
    expect(await probeStyle(page, 'min-w-theme-target', 'min-width')).toBe('24px');
    expect(await probeStyle(page, 'h-theme-target', 'height')).toBe('24px');

    await page.locator('html').evaluate((root) => {
      root.style.fontSize = '10px';
    });
    expect(await probeStyle(page, 'min-w-theme-tab', 'min-width')).toBe('24px');
    expect(await probeStyle(page, 'size-theme-icon-button-xs', 'width')).toBe('24px');
    expect(await probeStyle(page, 'h-theme-button-xs', 'height')).toBe('24px');
    expect(await probeStyle(page, 'size-theme-icon-button-sm', 'width')).toBe('24px');

    await page.locator('html').evaluate((root) => {
      root.style.fontSize = '20px';
    });
    expect(await probeStyle(page, 'size-theme-icon-button-xs', 'width')).toBe('30px');
  });
});
