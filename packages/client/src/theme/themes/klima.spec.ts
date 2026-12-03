import type { IThemeRGB, ThemeMode } from '../types';
import {
  THEME_VERSION,
  defaultAppearance,
  defaultBrands,
  resolveTheme,
  themeColorTokens,
  validateThemeDefinition,
} from '../registry';
import { KLIMA_THEME_NAME, klimaTheme } from './klima';
import { defaultTheme } from './default';
import { darkTheme } from './dark';

const KLIMA_BLUE_600 = '39 100 233';
const KLIMA_BLUE_500 = '65 133 244';
const KLIMA_BLUE_50 = '239 246 255';
const KLIMA_BLUE_100 = '219 234 254';
const KLIMA_BLUE_200 = '192 219 253';
const KLIMA_BLUE_400 = '98 165 248';
const KLIMA_BLUE_700 = '31 79 214';
const KLIMA_BLUE_900 = '31 59 137';
const KLIMA_BLUE_950 = '24 37 83';
const modes: ThemeMode[] = ['light', 'dark'];

const colorsFor = (mode: ThemeMode): IThemeRGB => klimaTheme.modes[mode]?.colors ?? {};

describe('klimaTheme', () => {
  it('is a valid versioned theme definition', () => {
    expect(validateThemeDefinition(klimaTheme)).toEqual([]);
    expect(klimaTheme.name).toBe(KLIMA_THEME_NAME);
    expect(klimaTheme.name).toBe('klima');
    expect(klimaTheme.version).toBe(THEME_VERSION);
    expect(klimaTheme.brands).toBe(defaultBrands);
  });

  it.each(modes)('defines every color token in %s mode as an "R G B" triplet', (mode) => {
    const colors = colorsFor(mode);
    const missing = themeColorTokens.filter((token) => colors[token] === undefined);

    expect(missing).toEqual([]);
    expect(Object.keys(colors).sort()).toEqual([...themeColorTokens].sort());
  });

  it.each(modes)('keeps the Klima brand blue on the primary action in %s mode', (mode) => {
    const colors = colorsFor(mode);

    expect(colors['rgb-accent-primary']).toBe(KLIMA_BLUE_500);
    expect(colors['rgb-surface-submit']).toBe(KLIMA_BLUE_500);
    expect(colors['rgb-accent-primary-hover']).toBe(KLIMA_BLUE_600);
    expect(colors['rgb-surface-submit-hover']).toBe(KLIMA_BLUE_600);
    /** brand.klima.white.100, the brand override for the action foreground. */
    expect(colors['rgb-text-on-status']).toBe('245 245 245');
  });

  it('maps text and surfaces to the Klima tokens, dark page on neutral-900', () => {
    const light = colorsFor('light');
    const dark = colorsFor('dark');

    /** color.text.primary: neutral-900 in light, neutral-50 in dark. */
    expect(light['rgb-text-primary']).toBe('17 24 39');
    expect(dark['rgb-text-primary']).toBe('249 250 251');
    /** color.background.canvas: neutral-0 in light, neutral-925 in dark. */
    expect(light['rgb-surface-primary']).toBe('255 255 255');
    expect(dark['rgb-surface-primary']).toBe('17 24 39');
    /** Readable blue text in dark mode goes through link (klima-blue-400). */
    expect(light['rgb-link']).toBe(KLIMA_BLUE_600);
    expect(dark['rgb-link']).toBe('98 165 248');
    /** text-fixed stays the light text colour in both modes. */
    expect(dark['rgb-text-fixed']).toBe(light['rgb-text-primary']);
  });

  it('keeps the LibreChat values for slots Klima has no equivalent for', () => {
    const kept: Array<keyof IThemeRGB> = [
      'rgb-brand-purple',
      'rgb-syntax-text',
      'rgb-syntax-keyword',
      'rgb-series-1',
      'rgb-series-8',
    ];

    kept.forEach((token) => {
      expect(colorsFor('light')[token]).toBe(defaultTheme[token]);
      expect(colorsFor('dark')[token]).toBe(darkTheme[token]);
    });
  });

  it('keeps borders visible against the surfaces they separate', () => {
    const light = colorsFor('light');
    const dark = colorsFor('dark');

    expect(light['rgb-border-light']).toBe('229 231 235');
    expect(light['rgb-border-medium']).toBe('209 213 219');
    expect(light['rgb-border-heavy']).toBe('156 163 175');
    expect(dark['rgb-border-light']).toBe('75 85 99');
    expect(dark['rgb-border-medium']).toBe('107 114 128');
    expect(dark['rgb-border-heavy']).toBe('156 163 175');

    /** Dark layers must differ from each other and from the border, or the composer vanishes. */
    expect(dark['rgb-presentation']).toBe('17 24 39');
    expect(dark['rgb-surface-chat']).toBe('31 41 55');
    expect(dark['rgb-border-light']).not.toBe(dark['rgb-surface-chat']);
    expect(dark['rgb-border-light']).not.toBe(dark['rgb-presentation']);
    expect(light['rgb-border-light']).not.toBe(light['rgb-presentation']);
  });

  it.each(modes)('paints the interactive accent roles in Klima blue in %s mode', (mode) => {
    const colors = colorsFor(mode);

    /** Primary buttons and checked controls sit on blue-600 so a label clears AA. */
    expect(colors['rgb-surface-accent']).toBe(KLIMA_BLUE_600);
    expect(colors['rgb-surface-accent-hover']).toBe(KLIMA_BLUE_700);
    expect(colors['rgb-text-on-accent']).toBe('245 245 245');
    /** The send button carries only an icon, so it keeps the brand blue-500. */
    expect(colors['rgb-composer-submit']).toBe(KLIMA_BLUE_500);
    /** Checked controls carry only a tick or thumb, so they keep blue-500, which
     *  clears 3:1 on both the light canvas and the dark neutral-800 panels. */
    expect(colors['rgb-surface-control-checked']).toBe(KLIMA_BLUE_500);
  });

  it('tints hover and selected surfaces blue while keeping the dark page on neutral-900', () => {
    const light = colorsFor('light');
    const dark = colorsFor('dark');

    expect(light['rgb-surface-hover']).toBe(KLIMA_BLUE_50);
    expect(light['rgb-surface-active-alt']).toBe(KLIMA_BLUE_50);
    expect(light['rgb-surface-active']).toBe(KLIMA_BLUE_100);
    expect(light['rgb-surface-selected']).toBe(KLIMA_BLUE_100);
    expect(light['rgb-text-accent']).toBe(KLIMA_BLUE_700);
    expect(light['rgb-ring-focus']).toBe(KLIMA_BLUE_600);
    expect(light['rgb-border-focus']).toBe(KLIMA_BLUE_500);
    expect(light['rgb-surface-tab-selected']).toBe(KLIMA_BLUE_100);
    expect(light['rgb-outline-focus']).toBe(KLIMA_BLUE_600);

    expect(dark['rgb-surface-hover']).toBe(KLIMA_BLUE_950);
    expect(dark['rgb-surface-active-alt']).toBe(KLIMA_BLUE_950);
    expect(dark['rgb-surface-active']).toBe(KLIMA_BLUE_900);
    expect(dark['rgb-surface-selected']).toBe(KLIMA_BLUE_900);
    expect(dark['rgb-text-accent']).toBe(KLIMA_BLUE_200);
    expect(dark['rgb-ring-focus']).toBe(KLIMA_BLUE_400);
    expect(dark['rgb-border-focus']).toBe(KLIMA_BLUE_400);
    expect(dark['rgb-surface-tab-selected']).toBe(KLIMA_BLUE_900);
    expect(dark['rgb-outline-focus']).toBe(KLIMA_BLUE_400);
    expect(dark['rgb-presentation']).toBe('17 24 39');
  });

  it.each(modes)(
    'uses Be Vietnam Pro, a hairline elevation and pill buttons in %s mode',
    (mode) => {
      const resolved = resolveTheme(klimaTheme, mode);

      expect(resolved.appearance).toEqual({
        ...defaultAppearance,
        fontFamily: '"Be Vietnam Pro", system-ui, sans-serif',
        elevationSurface: '0 1px 2px rgb(0 0 0 / 0.05)',
        buttonRadius: '9999px',
      });
    },
  );

  it.each(modes)('resolves %s mode without falling back to LibreChat colors', (mode) => {
    const resolved = resolveTheme(klimaTheme, mode);

    expect(resolved.name).toBe('klima');
    expect(resolved.colors).toEqual(colorsFor(mode));
  });
});
