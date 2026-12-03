import { values } from '@klima-ds/tokens';
import type { Mode, TokenPath } from '@klima-ds/tokens';
import type { IThemeRGB, ThemeDefinition } from '../types';
import { THEME_VERSION, defaultAppearance, defaultBrands } from '../registry';
import { defaultTheme } from './default';
import { darkTheme } from './dark';

export const KLIMA_THEME_NAME = 'klima' as const;

const hexPattern = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

/** Converts a resolved `#rrggbb` token into the `"R G B"` triplet `IThemeRGB` stores. */
function hexToChannels(hex: string): string {
  const match = hex.match(hexPattern);
  if (!match) {
    throw new TypeError(`Expected a #rrggbb color, received: ${hex}`);
  }
  return match
    .slice(1)
    .map((channel) => parseInt(channel, 16))
    .join(' ');
}

/** Slots Klima 0.1.0 defines nothing for; they keep LibreChat's own values. */
const keptTokens: ReadonlyArray<keyof IThemeRGB> = [
  'rgb-brand-purple',
  'rgb-syntax-text',
  'rgb-syntax-comment',
  'rgb-syntax-meta',
  'rgb-syntax-builtin',
  'rgb-syntax-keyword',
  'rgb-syntax-string',
  'rgb-syntax-attr',
  'rgb-syntax-title',
  'rgb-series-1',
  'rgb-series-2',
  'rgb-series-3',
  'rgb-series-4',
  'rgb-series-5',
  'rgb-series-6',
  'rgb-series-7',
  'rgb-series-8',
];

/**
 * The `klima` brand overrides `color.action.primary.*` and the base font family
 * in both modes. Those overrides live in `@klima-ds/themes` CSS that targets
 * `--klima-*` variables LibreChat never reads, so they are applied here from the
 * brand primitives instead. The package sets every state to blue-600; this follows
 * the Figma "Brilliant Azure" scale instead: normal 500, hover 600 (active 700 has
 * no LibreChat slot). See klima/docs/theme-mapping.md.
 */
const brandAction = {
  default: 'brand.klima.blue.500',
  hover: 'brand.klima.blue.600',
  foreground: 'brand.klima.white.100',
} as const satisfies Record<string, TokenPath>;

const KLIMA_FONT_FAMILY = values.light['brand.klima.font.family.base'];

/** Klima blue tints for interactive surfaces, per mode. */
const blueTint = {
  hover: { light: 'brand.klima.blue.50', dark: 'brand.klima.blue.950' },
  selected: { light: 'brand.klima.blue.100', dark: 'brand.klima.blue.900' },
} as const satisfies Record<string, Record<Mode, TokenPath>>;

/** Per-mode token paths for each slot; a single path applies to both modes. */
type SlotSource = TokenPath | Readonly<Record<Mode, TokenPath>>;

const perMode = (light: TokenPath, dark: TokenPath): Readonly<Record<Mode, TokenPath>> => ({
  light,
  dark,
});

const slotSources: Readonly<Partial<Record<keyof IThemeRGB, SlotSource>>> = {
  'rgb-text-primary': 'color.text.primary',
  'rgb-text-secondary': 'color.text.body',
  'rgb-text-secondary-alt': 'color.text.secondary',
  'rgb-text-tertiary': 'color.text.secondary',
  'rgb-text-muted': 'color.text.secondary',
  'rgb-text-warning': 'color.feedback.warning.text',
  'rgb-text-destructive': 'color.feedback.critical.text',
  'rgb-text-inverted': 'color.text.inverse',
  'rgb-text-on-status': brandAction.foreground,
  'rgb-shimmer-base': 'color.text.primary',
  'rgb-shimmer-dip': perMode('color.neutral.400', 'color.neutral.500'),

  'rgb-accent-primary': brandAction.default,
  'rgb-accent-primary-hover': brandAction.hover,
  'rgb-link': perMode('brand.klima.blue.600', 'brand.klima.blue.400'),
  'rgb-link-hover': perMode('brand.klima.blue.700', 'brand.klima.blue.300'),
  'rgb-link-visited': perMode('color.lavender.600', 'color.lavender.300'),
  'rgb-ring-primary': 'color.border.focus',
  'rgb-status-verified': perMode('brand.klima.blue.600', 'brand.klima.blue.500'),

  /**
   * Dark layering: the page is `#111827` (neutral-900, the DS dark `background.subtle`),
   * the sidebar sits one step darker on the DS canvas, and panels (composer, dialogs)
   * one step lighter.
   */
  'rgb-surface-primary': perMode('color.background.canvas', 'color.neutral.900'),
  'rgb-surface-chat': perMode('color.surface.default', 'color.surface.raised'),
  'rgb-surface-primary-alt': perMode('color.background.subtle', 'color.background.canvas'),
  'rgb-surface-primary-contrast': perMode('color.surface.inset', 'color.neutral.800'),
  'rgb-surface-secondary': perMode('color.background.subtle', 'color.background.canvas'),
  'rgb-surface-secondary-alt': perMode('color.neutral.200', 'color.neutral.800'),
  'rgb-surface-tertiary': perMode('color.surface.inset', 'color.surface.raised'),
  'rgb-surface-tertiary-alt': 'color.surface.raised',
  'rgb-surface-dialog': 'color.surface.raised',
  'rgb-surface-code': 'color.background.sunken',
  'rgb-surface-overlay': perMode('color.neutral.500', 'color.neutral.950'),
  'rgb-surface-inverted': 'color.background.inverse',
  'rgb-surface-inverted-hover': perMode('color.neutral.800', 'color.neutral.100'),
  'rgb-header-primary': perMode('color.background.canvas', 'color.neutral.900'),
  'rgb-header-hover': perMode('color.neutral.50', 'color.neutral.800'),
  'rgb-header-button-hover': perMode('color.neutral.50', 'color.neutral.800'),
  'rgb-chart-widget-surface': 'color.surface.raised',
  'rgb-chart-widget-stroke': perMode('color.border.default', 'color.neutral.600'),
  'rgb-presentation': perMode('color.background.canvas', 'color.neutral.900'),

  /**
   * Hover and selection read as Klima blue rather than grey: the lightest tint
   * (blue-50 / blue-950) for hover, one step deeper (blue-100 / blue-900) for
   * pressed and selected. The dark page stays neutral-900; only the tints change.
   */
  'rgb-surface-hover': perMode(blueTint.hover.light, blueTint.hover.dark),
  'rgb-surface-hover-alt': perMode(blueTint.selected.light, blueTint.selected.dark),
  'rgb-surface-composer-hover': perMode(blueTint.hover.light, blueTint.hover.dark),
  'rgb-surface-active': perMode(blueTint.selected.light, blueTint.selected.dark),
  'rgb-surface-active-alt': perMode(blueTint.hover.light, blueTint.hover.dark),
  'rgb-surface-selected': perMode(blueTint.selected.light, blueTint.selected.dark),
  'rgb-text-accent': perMode('brand.klima.blue.700', 'brand.klima.blue.200'),

  /**
   * The text-bearing accent fill (the primary button) sits one step above the
   * brand default, on blue-600, because the white-100 label only reaches
   * 3.27:1 on blue-500. The send button and checked controls carry an icon or
   * mark alone, so they keep the brand blue-500 at the 3:1 mark floor.
   */
  'rgb-surface-accent': brandAction.hover,
  'rgb-surface-accent-hover': 'brand.klima.blue.700',
  'rgb-text-on-accent': brandAction.foreground,
  'rgb-composer-submit': brandAction.default,
  'rgb-ring-focus': perMode('brand.klima.blue.600', 'brand.klima.blue.400'),
  'rgb-border-focus': perMode('brand.klima.blue.500', 'brand.klima.blue.400'),
  'rgb-outline-focus': perMode('brand.klima.blue.600', 'brand.klima.blue.400'),
  'rgb-surface-tab-selected': perMode(blueTint.selected.light, blueTint.selected.dark),
  /** Checked controls carry a tick or thumb, not a label, so they keep the brand
   *  blue-500: 3.57:1 on the light canvas and 4.11:1 on the dark neutral-800 panels. */
  'rgb-surface-control-checked': brandAction.default,

  'rgb-surface-submit': brandAction.default,
  'rgb-surface-submit-hover': brandAction.hover,
  'rgb-surface-destructive': perMode('color.red.500', 'color.red.600'),
  'rgb-surface-destructive-hover': perMode('color.red.600', 'color.red.700'),
  'rgb-switch-unchecked': perMode('color.neutral.400', 'color.neutral.500'),

  /**
   * Dark borders start at neutral-600 so they stay at least 1.9:1 against both the
   * page and the panels; the DS `border.subtle`/`default` (800/700) vanish there.
   */
  'rgb-border-light': perMode('color.border.default', 'color.neutral.600'),
  'rgb-border-medium': perMode('color.neutral.300', 'color.neutral.500'),
  'rgb-border-medium-alt': perMode('color.neutral.300', 'color.neutral.500'),
  'rgb-border-heavy': 'color.neutral.400',
  'rgb-border-xheavy': perMode('color.neutral.500', 'color.neutral.300'),
  'rgb-border-destructive': 'color.feedback.critical.border',

  'rgb-status-success': 'color.feedback.success.text',
  'rgb-status-success-subtle': 'color.feedback.success.background',
  'rgb-status-success-border': 'color.feedback.success.border',
  'rgb-status-success-strong': perMode('color.mint.600', 'color.mint.500'),
  'rgb-status-info': 'color.feedback.info.text',
  'rgb-status-info-subtle': 'color.feedback.info.background',
  'rgb-status-info-border': 'color.feedback.info.border',
  'rgb-status-info-strong': perMode('color.royal-blue.500', 'color.royal-blue.300'),
  'rgb-status-warning': 'color.feedback.warning.text',
  'rgb-status-warning-subtle': 'color.feedback.warning.background',
  'rgb-status-warning-border': 'color.feedback.warning.border',
  'rgb-status-warning-strong': perMode('color.yellow.600', 'color.yellow.800'),
  'rgb-status-error': 'color.feedback.critical.text',
  'rgb-status-error-subtle': 'color.feedback.critical.background',
  'rgb-status-error-border': 'color.feedback.critical.border',
  'rgb-status-error-strong': perMode('color.red.500', 'color.red.800'),
  'rgb-status-neutral': 'color.text.body',
  'rgb-status-neutral-subtle': perMode('color.surface.inset', 'color.neutral.800'),
  'rgb-status-neutral-border': perMode('color.border.default', 'color.neutral.600'),
};

/** Slots that stay the same across modes, taken from the light palette. */
const fixedSources: Readonly<Partial<Record<keyof IThemeRGB, TokenPath>>> = {
  'rgb-text-fixed': 'color.text.primary',
  'rgb-surface-fixed': 'color.neutral.0',
  'rgb-surface-fixed-hover': 'color.neutral.100',
};

function buildKlimaColors(mode: Mode): IThemeRGB {
  const base = mode === 'dark' ? darkTheme : defaultTheme;
  const colors: IThemeRGB = {};

  keptTokens.forEach((token) => {
    colors[token] = base[token];
  });
  (Object.entries(slotSources) as Array<[keyof IThemeRGB, SlotSource]>).forEach(
    ([token, source]) => {
      const path = typeof source === 'string' ? source : source[mode];
      colors[token] = hexToChannels(values[mode][path]);
    },
  );
  (Object.entries(fixedSources) as Array<[keyof IThemeRGB, TokenPath]>).forEach(([token, path]) => {
    colors[token] = hexToChannels(values.light[path]);
  });

  return colors;
}

/**
 * Klima favours visible borders over elevation, so surfaces carry only a hairline
 * shadow, and its buttons are pills (Figma DS button set, node 1:1508).
 */
const klimaAppearance = Object.freeze({
  ...defaultAppearance,
  fontFamily: KLIMA_FONT_FAMILY,
  elevationSurface: '0 1px 2px rgb(0 0 0 / 0.05)',
  buttonRadius: '9999px',
});

/** Klima Design System theme, built from `@klima-ds/tokens` with the `klima` brand applied. */
export const klimaTheme: ThemeDefinition = Object.freeze({
  version: THEME_VERSION,
  name: KLIMA_THEME_NAME,
  modes: {
    light: { colors: buildKlimaColors('light'), appearance: klimaAppearance },
    dark: { colors: buildKlimaColors('dark'), appearance: klimaAppearance },
  },
  brands: defaultBrands,
});
