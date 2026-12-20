import {
  libreChatTheme,
  resolveTheme,
  themeColorTokens,
  validateThemeDefinition,
} from 'librechat-data-provider';
import type { ThemeMode, IThemeRGB } from 'librechat-data-provider';
import { bundledThemes, resolveDeploymentTheme } from './deployment';
import { snbDarkTheme, snbLightTheme, snbTheme } from './snb';

type Rgb = [number, number, number];

const WCAG_AA_NORMAL = 4.5;
/** WCAG 1.4.11 non-text contrast, for control boundaries, rings, fills and marks. */
const WCAG_NON_TEXT = 3;

const canvasSurfaces: Array<keyof IThemeRGB> = [
  'rgb-surface-primary',
  'rgb-surface-primary-alt',
  'rgb-surface-secondary',
  'rgb-surface-tertiary',
  'rgb-surface-dialog',
  'rgb-surface-chat',
  'rgb-surface-code',
  'rgb-surface-code-body',
  'rgb-presentation',
  'rgb-surface-canvas',
  'rgb-surface-card',
  'rgb-surface-card-hover',
  'rgb-surface-menu',
  'rgb-surface-popover',
  'rgb-surface-composer',
  'rgb-surface-search',
  'rgb-surface-sidebar',
];

const interactiveFills: Array<keyof IThemeRGB> = [
  'rgb-surface-active',
  'rgb-surface-active-alt',
  'rgb-surface-hover',
  'rgb-surface-hover-alt',
  'rgb-surface-pressed',
  'rgb-surface-composer-hover',
  'rgb-header-primary',
  'rgb-header-hover',
  'rgb-surface-user-message',
  'rgb-surface-nav-hover',
  'rgb-surface-nav-selected',
  'rgb-surface-tab-selected',
  'rgb-surface-code-inline',
];

const neutralText: Array<keyof IThemeRGB> = [
  'rgb-text-primary',
  'rgb-text-secondary',
  'rgb-text-secondary-alt',
  'rgb-text-tertiary',
  'rgb-text-muted',
];

const solidFills: Array<keyof IThemeRGB> = [
  'rgb-surface-submit',
  'rgb-surface-submit-hover',
  'rgb-surface-destructive',
  'rgb-surface-destructive-hover',
  'rgb-status-success-strong',
  'rgb-status-info-strong',
  'rgb-status-warning-strong',
  'rgb-status-error-strong',
];

const statusHues = ['success', 'info', 'warning', 'error', 'neutral'] as const;

const seriesTokens = Array.from(
  { length: 8 },
  (_, index) => `rgb-series-${index + 1}` as keyof IThemeRGB,
);

interface FloorCheck {
  minimum: number;
  foregrounds: Array<keyof IThemeRGB>;
  backgrounds: Array<keyof IThemeRGB>;
}

const floorChecks: Record<string, FloorCheck[]> = {
  neutralText: [{ minimum: WCAG_AA_NORMAL, foregrounds: neutralText, backgrounds: canvasSurfaces }],
  interactiveFills: [
    { minimum: WCAG_AA_NORMAL, foregrounds: ['rgb-text-primary'], backgrounds: interactiveFills },
  ],
  statusFillText: [
    {
      minimum: WCAG_AA_NORMAL,
      foregrounds: [...neutralText, 'rgb-text-destructive'],
      backgrounds: statusHues.map((hue) => `rgb-status-${hue}-subtle` as keyof IThemeRGB),
    },
  ],
  statusHues: statusHues.map((hue) => ({
    minimum: WCAG_AA_NORMAL,
    foregrounds: [`rgb-status-${hue}` as keyof IThemeRGB],
    backgrounds: [`rgb-status-${hue}-subtle` as keyof IThemeRGB],
  })),
  warningText: [
    {
      minimum: WCAG_AA_NORMAL,
      foregrounds: ['rgb-text-warning', 'rgb-text-destructive'],
      backgrounds: canvasSurfaces,
    },
  ],
  links: [
    {
      minimum: WCAG_AA_NORMAL,
      foregrounds: [
        'rgb-link',
        'rgb-link-hover',
        'rgb-link-visited',
        'rgb-link-prose',
        'rgb-link-inline',
        'rgb-accent-primary',
        'rgb-accent-primary-hover',
        'rgb-brand-purple',
      ],
      backgrounds: ['rgb-surface-primary', 'rgb-surface-secondary', 'rgb-surface-chat'],
    },
  ],
  primaryButton: [
    {
      minimum: WCAG_AA_NORMAL,
      foregrounds: ['rgb-text-inverted'],
      backgrounds: [
        'rgb-button-primary',
        'rgb-button-primary-hover',
        'rgb-surface-inverted',
        'rgb-surface-inverted-hover',
        'rgb-surface-inverted-pressed',
      ],
    },
  ],
  statusLabel: [
    { minimum: WCAG_AA_NORMAL, foregrounds: ['rgb-text-on-status'], backgrounds: solidFills },
  ],
  tooltip: [
    {
      minimum: WCAG_AA_NORMAL,
      foregrounds: ['rgb-text-tooltip'],
      backgrounds: ['rgb-surface-tooltip'],
    },
  ],
  syntax: [
    {
      minimum: WCAG_AA_NORMAL,
      foregrounds: [
        'rgb-syntax-text',
        'rgb-syntax-comment',
        'rgb-syntax-meta',
        'rgb-syntax-builtin',
        'rgb-syntax-keyword',
        'rgb-syntax-string',
        'rgb-syntax-attr',
        'rgb-syntax-title',
      ],
      backgrounds: ['rgb-surface-code', 'rgb-surface-code-body'],
    },
  ],
  controlBoundaries: [
    {
      minimum: WCAG_NON_TEXT,
      foregrounds: [
        'rgb-border-control',
        'rgb-border-xheavy',
        'rgb-border-destructive',
        'rgb-ring-primary',
        'rgb-focus-outline',
        'rgb-border-field-focus',
      ],
      backgrounds: [
        'rgb-surface-primary',
        'rgb-surface-secondary',
        'rgb-surface-tertiary',
        'rgb-surface-dialog',
        'rgb-surface-sidebar',
      ],
    },
  ],
  solidFills: [
    {
      minimum: WCAG_NON_TEXT,
      foregrounds: [...solidFills, 'rgb-status-verified'],
      backgrounds: ['rgb-surface-primary', 'rgb-surface-secondary', 'rgb-surface-dialog'],
    },
  ],
  switchTrack: [
    {
      minimum: WCAG_NON_TEXT,
      foregrounds: ['rgb-switch-unchecked'],
      backgrounds: ['rgb-switch-thumb', 'rgb-surface-inverted'],
    },
  ],
  proseMarks: [
    {
      minimum: WCAG_NON_TEXT,
      foregrounds: ['rgb-prose-bullet', 'rgb-prose-quote-bar'],
      backgrounds: ['rgb-surface-chat', 'rgb-surface-primary', 'rgb-surface-user-message'],
    },
  ],
  series: [
    {
      minimum: WCAG_NON_TEXT,
      foregrounds: seriesTokens,
      backgrounds: [
        'rgb-surface-primary',
        'rgb-surface-secondary',
        'rgb-surface-tertiary',
        'rgb-surface-chat',
        'rgb-surface-dialog',
      ],
    },
  ],
};

/**
 * The light chart scale holds DESIGN.md's official palette order (chart-1 to chart-6). Lime,
 * Peach and Lemon are brand colours SNB uses for graphics, and they miss the 3:1 mark floor on
 * the pale surfaces; each pair is pinned with its ratio so a change on either side fails here.
 */
const brandBelowFloor: Record<ThemeMode, string[]> = {
  light: [
    'rgb-series-2 on rgb-surface-primary: 2.27:1 (needs 3:1)',
    'rgb-series-2 on rgb-surface-secondary: 2.07:1 (needs 3:1)',
    'rgb-series-2 on rgb-surface-tertiary: 1.95:1 (needs 3:1)',
    'rgb-series-2 on rgb-surface-chat: 2.27:1 (needs 3:1)',
    'rgb-series-2 on rgb-surface-dialog: 2.27:1 (needs 3:1)',
    'rgb-series-4 on rgb-surface-secondary: 2.74:1 (needs 3:1)',
    'rgb-series-4 on rgb-surface-tertiary: 2.58:1 (needs 3:1)',
    'rgb-series-5 on rgb-surface-primary: 1.39:1 (needs 3:1)',
    'rgb-series-5 on rgb-surface-secondary: 1.27:1 (needs 3:1)',
    'rgb-series-5 on rgb-surface-tertiary: 1.19:1 (needs 3:1)',
    'rgb-series-5 on rgb-surface-chat: 1.39:1 (needs 3:1)',
    'rgb-series-5 on rgb-surface-dialog: 1.39:1 (needs 3:1)',
  ],
  dark: [],
};

/** Slate is both DESIGN.md's `info` colour and its `chart-3`. */
const sharedSeries: Record<ThemeMode, string[]> = { light: ['rgb-series-3'], dark: [] };

function toRgb(theme: IThemeRGB, token: keyof IThemeRGB): Rgb {
  const parts = theme[token]?.trim().split(/\s+/).map(Number);
  if (parts?.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`theme token "${token}" is not an "R G B" triplet`);
  }
  return [parts[0], parts[1], parts[2]];
}

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

function measure(theme: IThemeRGB, checks: FloorCheck[]): string[] {
  return checks.flatMap(({ minimum, foregrounds, backgrounds }) =>
    foregrounds.flatMap((foreground) =>
      backgrounds.flatMap((background) => {
        const ratio = contrast(toRgb(theme, foreground), toRgb(theme, background));
        return ratio < minimum
          ? [`${foreground} on ${background}: ${ratio.toFixed(2)}:1 (needs ${minimum}:1)`]
          : [];
      }),
    ),
  );
}

const modes: Array<[ThemeMode, IThemeRGB]> = [
  ['light', snbLightTheme],
  ['dark', snbDarkTheme],
];

describe.each(modes)('snb %s palette', (mode, theme) => {
  it('declares every registry token, so nothing falls back to the LibreChat palette', () => {
    expect(Object.keys(theme).sort()).toEqual([...themeColorTokens].sort());
  });

  it.each(Object.keys(floorChecks))('meets its contrast floor: %s', (name) => {
    const failures = measure(theme, floorChecks[name]).filter(
      (failure) => !brandBelowFloor[mode].includes(failure),
    );
    expect(failures).toEqual([]);
  });

  it('pins exactly the brand chart pairs that sit below the floor', () => {
    const measured = measure(theme, Object.values(floorChecks).flat());
    expect(measured.sort()).toEqual([...brandBelowFloor[mode]].sort());
  });

  it('steps each layer off the one it sits on, so hover and selection stay apart', () => {
    const layers: Array<[keyof IThemeRGB, keyof IThemeRGB]> = [
      ['rgb-surface-user-message', 'rgb-surface-canvas'],
      ['rgb-surface-card-hover', 'rgb-surface-card'],
      ['rgb-surface-nav-selected', 'rgb-surface-nav-hover'],
      ['rgb-surface-nav-hover', 'rgb-surface-sidebar'],
      ['rgb-surface-tab-selected', 'rgb-surface-dialog'],
      ['rgb-surface-search', 'rgb-surface-sidebar'],
      ['rgb-border-menu', 'rgb-surface-menu'],
      ['rgb-surface-code-inline', 'rgb-surface-user-message'],
    ];
    expect(layers.filter(([layer, ground]) => theme[layer] === theme[ground])).toEqual([]);
  });

  it('never reuses a status colour for series identity, beyond the slate DESIGN.md shares', () => {
    const reserved = new Set(
      statusHues.map((hue) => theme[`rgb-status-${hue}` as keyof IThemeRGB]),
    );
    expect(
      seriesTokens.filter(
        (token) => reserved.has(theme[token]) && !sharedSeries[mode].includes(token),
      ),
    ).toEqual([]);
  });
});

describe('snb theme definition', () => {
  it('validates as a data-only theme definition', () => {
    expect(validateThemeDefinition(snbTheme)).toEqual([]);
  });

  it('is registered as the bundled "snb" theme', () => {
    expect(bundledThemes.snb).toBe(snbTheme);
    expect(resolveDeploymentTheme('snb')).toBe(snbTheme);
  });

  it.each(modes)('resolves %s mode to its own palette without fallback', (mode, palette) => {
    const resolved = resolveTheme(snbTheme, mode);

    expect(resolved.name).toBe('snb');
    expect(resolved.colors).toEqual(palette);
    expect(resolved.appearance).toMatchObject({
      controlRadius: '0.25rem',
      surfaceRadius: '0.5rem',
      largeSurfaceRadius: '0.5rem',
      checkboxRadius: '0.125rem',
      radiusLg: '0.25rem',
      radiusXl: '0.5rem',
    });
    expect(resolved.appearance.fontFamily).toMatch(/^'Neo Sans', Inter/);
    expect(resolved.appearance.displayFontFamily).toMatch(/^'Neo Sans', Inter/);
  });

  it.each(modes)('repaints the %s brand roles away from LibreChat', (mode) => {
    const snb = resolveTheme(snbTheme, mode);
    const libreChat = resolveTheme(libreChatTheme, mode);
    const brandRoles: Array<keyof IThemeRGB> = [
      'rgb-surface-secondary',
      'rgb-text-primary',
      'rgb-border-light',
      'rgb-surface-submit',
      'rgb-link',
      'rgb-ring-primary',
    ];
    expect(brandRoles.filter((token) => snb.colors[token] === libreChat.colors[token])).toEqual([]);
  });

  it('paints the primary action Dark Green in light and Lime with a Forest label in dark', () => {
    expect(snbLightTheme['rgb-surface-submit']).toBe('0 106 82');
    expect(snbLightTheme['rgb-text-inverted']).toBe('255 255 255');
    expect(snbDarkTheme['rgb-surface-submit']).toBe('132 189 0');
    expect(snbDarkTheme['rgb-text-inverted']).toBe('3 70 56');
    expect(snbDarkTheme['rgb-ring-primary']).toBe('197 232 108');
  });
});
