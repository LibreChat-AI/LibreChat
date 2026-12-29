import postcss from 'postcss';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  darkTheme,
  defaultTheme,
  highContrastDarkTheme,
  highContrastLightTheme,
} from 'librechat-data-provider';

/** The pre-React canvas is painted by an inline bootstrap in `index.html`, which
 *  no bundle imports, so the only way to hold it to the resolved palette is to
 *  run the script the document actually ships. */
const bootstrap = (() => {
  const html = readFileSync(join(__dirname, '..', '..', 'index.html'), 'utf8');
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(([, body]) => body)
    .find((body) => body.includes('#loading-container'));

  if (!script) {
    throw new Error('index.html no longer carries a #loading-container bootstrap');
  }

  return script;
})();

const hexFromToken = (triplet: string | undefined): string => {
  if (!triplet) {
    throw new Error('Missing theme RGB triplet');
  }
  const channels = triplet.trim().split(/\s+/).map(Number);
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
};

const LIGHT_CANVAS = hexFromToken(defaultTheme['rgb-surface-canvas']);
const DARK_CANVAS = hexFromToken(darkTheme['rgb-surface-canvas']);
const LIGHT_PRIMARY = hexFromToken(defaultTheme['rgb-surface-primary']);
const DARK_PRIMARY = hexFromToken(darkTheme['rgb-surface-primary']);
const HC_LIGHT = hexFromToken(highContrastLightTheme['rgb-surface-primary']);
const HC_DARK = hexFromToken(highContrastDarkTheme['rgb-surface-primary']);

const canvasFor = (
  stored: string | null,
  matching: string[],
  pathname = '/c/new',
): string | undefined => {
  window.localStorage.clear();
  if (stored !== null) {
    window.localStorage.setItem('color-theme', stored);
  }
  window.history.pushState({}, '', pathname);
  window.matchMedia = ((query: string) =>
    ({ matches: matching.includes(query) }) as MediaQueryList) as typeof window.matchMedia;
  document.head.querySelectorAll('style').forEach((node) => node.remove());

  new Function(bootstrap)();

  return document.head
    .querySelector('style')
    ?.innerHTML.match(/background-color:\s*([^;\s]+)/)?.[1];
};

const DARK_SCHEME = '(prefers-color-scheme: dark)';
const MORE_CONTRAST = '(prefers-contrast: more)';
const CUSTOM_CONTRAST = '(prefers-contrast: custom)';
const FORCED_COLORS = '(forced-colors: active)';

describe('loading canvas', () => {
  it.each([
    ['high-contrast-dark', [], HC_DARK],
    ['high-contrast-light', [], HC_LIGHT],
    ['dark', [], DARK_CANVAS],
    ['light', [], LIGHT_CANVAS],
  ])('paints the stored %s mode on app routes from theme tokens', (stored, matching, expected) => {
    for (const pathname of ['/c/new', '/', '/workspace/agents', '/search']) {
      expect(canvasFor(stored, matching as string[], pathname)).toBe(expected);
    }
  });

  /** Sign-in and other standalone routes render on `surface-primary`, not `surface-canvas`. */
  it('keeps surface-primary on sign-in and other standalone routes', () => {
    for (const pathname of ['/login', '/register', '/oauth/success', '/share/abc', '/code/setup']) {
      expect(canvasFor('dark', [], pathname)).toBe(DARK_PRIMARY);
      expect(canvasFor('light', [], pathname)).toBe(LIGHT_PRIMARY);
      expect(canvasFor('high-contrast-dark', [], pathname)).toBe(HC_DARK);
      expect(canvasFor('high-contrast-light', [], pathname)).toBe(HC_LIGHT);
    }
  });

  /** The mismatch this guards: `system` plus `prefers-contrast: more` resolves to
   *  the pure-black palette, so the standard-dark canvas would flash behind it
   *  for the whole application load. */
  it('follows both OS preferences under system', () => {
    expect(canvasFor('system', [DARK_SCHEME, MORE_CONTRAST])).toBe(HC_DARK);
    expect(canvasFor('system', [DARK_SCHEME])).toBe(DARK_CANVAS);
    expect(canvasFor('system', [MORE_CONTRAST])).toBe(HC_LIGHT);
    expect(canvasFor('system', [])).toBe(LIGHT_CANVAS);
  });

  /** A Windows Contrast Theme reports `forced-colors: active` with
   *  `prefers-contrast: custom`, never `more`, so keying the canvas off `more`
   *  alone flashes dark grey on the platform the theme README names. */
  it('treats a forced-colors palette as a contrast request', () => {
    expect(canvasFor('system', [DARK_SCHEME, CUSTOM_CONTRAST, FORCED_COLORS])).toBe(HC_DARK);
    expect(canvasFor('system', [DARK_SCHEME, FORCED_COLORS])).toBe(HC_DARK);
  });

  /** An unset or unrecognised value is what `getInitialTheme` resolves as
   *  `system`, so the canvas has to resolve it the same way. */
  it('treats an unset or unknown mode as system', () => {
    expect(canvasFor(null, [DARK_SCHEME])).toBe(DARK_CANVAS);
    expect(canvasFor(null, [DARK_SCHEME, MORE_CONTRAST])).toBe(HC_DARK);
    expect(canvasFor('sepia', [DARK_SCHEME, MORE_CONTRAST])).toBe(HC_DARK);
  });

  /** Once React removes `#loading-container`, the document root is exposed until the chat
   *  mounts; painting `body, html` with `--page-canvas` in both schemes prevents a white
   *  flash in light mode. */
  it('paints the document background from --page-canvas in both light and dark modes', () => {
    const root = postcss.parse(readFileSync(join(__dirname, '..', 'style.css'), 'utf8'));
    const backgrounds = new Map<string, string>();
    root.walkRules((rule) => {
      if (rule.parent?.type !== 'root') {
        return;
      }
      rule.walkDecls('background-color', (decl) => {
        for (const selector of rule.selectors) {
          backgrounds.set(selector.trim(), decl.value.trim());
        }
      });
    });
    expect(backgrounds.get('html')).toBe('rgb(var(--page-canvas))');
    expect(backgrounds.get('body')).toBe('rgb(var(--page-canvas))');
  });
});
