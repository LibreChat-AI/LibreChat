import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { formatSessionHint } from 'librechat-data-provider';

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

const shellStyle = (stored: string | null, matching: string[]): string | undefined => {
  window.localStorage.clear();
  if (stored !== null) {
    window.localStorage.setItem('color-theme', stored);
  }
  window.matchMedia = ((query: string) =>
    ({ matches: matching.includes(query) }) as MediaQueryList) as typeof window.matchMedia;
  document.head.querySelectorAll('style').forEach((node) => node.remove());

  new Function(bootstrap)();

  return document.head.querySelector('style')?.innerHTML;
};

const canvasFor = (stored: string | null, matching: string[]): string | undefined =>
  shellStyle(stored, matching)?.match(/background-color:\s*([^;\s]+)/)?.[1];

const DARK_SCHEME = '(prefers-color-scheme: dark)';
const MORE_CONTRAST = '(prefers-contrast: more)';
const CUSTOM_CONTRAST = '(prefers-contrast: custom)';
const FORCED_COLORS = '(forced-colors: active)';

describe('loading canvas', () => {
  it.each([
    ['high-contrast-dark', [], '#000000'],
    ['high-contrast-light', [], '#ffffff'],
    ['dark', [], '#0d0d0d'],
    ['light', [], '#ffffff'],
  ])('paints the stored %s mode', (stored, matching, expected) => {
    expect(canvasFor(stored, matching as string[])).toBe(expected);
  });

  /** The mismatch this guards: `system` plus `prefers-contrast: more` resolves to
   *  the pure-black palette, so the standard-dark canvas would flash behind it
   *  for the whole application load. */
  it('follows both OS preferences under system', () => {
    expect(canvasFor('system', [DARK_SCHEME, MORE_CONTRAST])).toBe('#000000');
    expect(canvasFor('system', [DARK_SCHEME])).toBe('#0d0d0d');
    expect(canvasFor('system', [MORE_CONTRAST])).toBe('#ffffff');
    expect(canvasFor('system', [])).toBe('#ffffff');
  });

  /** A Windows Contrast Theme reports `forced-colors: active` with
   *  `prefers-contrast: custom`, never `more`, so keying the canvas off `more`
   *  alone flashes #0d0d0d on the platform the theme README names. */
  it('treats a forced-colors palette as a contrast request', () => {
    expect(canvasFor('system', [DARK_SCHEME, CUSTOM_CONTRAST, FORCED_COLORS])).toBe('#000000');
    expect(canvasFor('system', [DARK_SCHEME, FORCED_COLORS])).toBe('#000000');
  });

  /** An unset or unrecognised value is what `getInitialTheme` resolves as
   *  `system`, so the canvas has to resolve it the same way. */
  it('treats an unset or unknown mode as system', () => {
    expect(canvasFor(null, [DARK_SCHEME])).toBe('#0d0d0d');
    expect(canvasFor(null, [DARK_SCHEME, MORE_CONTRAST])).toBe('#000000');
    expect(canvasFor('sepia', [DARK_SCHEME, MORE_CONTRAST])).toBe('#000000');
  });

  /** The chat is drawn on `--surface-canvas`, the sign-in page on `--surface-primary`. An
   *  address of the chat leads to either, and the session hint says which. */
  describe('on the way to the chat', () => {
    const PAGE = 'html:not(.high-contrast) body { background-color: rgb(var(--surface-canvas)); }';
    const signIn = (expires: number) => {
      document.cookie = `session_hint=${encodeURIComponent(formatSessionHint({ expires, owner: 'user-1' }))}; path=/`;
    };

    beforeEach(() => signIn(Date.now() + 60_000));

    afterEach(() => {
      document.cookie = 'session_hint=; path=/; max-age=0';
      window.history.replaceState(null, '', '/');
    });

    it.each(['/', '/c/new', '/c/2f0c', '/prompts', '/d'])(
      'paints the chat canvas at %s',
      (path) => {
        window.history.replaceState(null, '', path);
        expect(canvasFor('dark', [])).toBe('#171717');
        expect(canvasFor('light', [])).toBe('#f7f7f8');
        expect(shellStyle('light', [])).toContain(PAGE);
      },
    );

    it.each(['/login', '/register', '/share/abc', '/oauth/success'])(
      'keeps the sign-in canvas at %s',
      (path) => {
        window.history.replaceState(null, '', path);
        expect(canvasFor('dark', [])).toBe('#0d0d0d');
        expect(canvasFor('light', [])).toBe('#ffffff');
        expect(shellStyle('light', [])).not.toContain('body');
      },
    );

    it('keeps the sign-in canvas when the session has ended', () => {
      window.history.replaceState(null, '', '/c/new');
      signIn(Date.now() - 1);
      expect(canvasFor('dark', [])).toBe('#0d0d0d');
      expect(shellStyle('light', [])).not.toContain('body');
    });

    it('keeps the contrast canvas', () => {
      window.history.replaceState(null, '', '/c/new');
      expect(canvasFor('high-contrast-dark', [])).toBe('#000000');
      expect(canvasFor('high-contrast-light', [])).toBe('#ffffff');
      expect(shellStyle('high-contrast-light', [])).not.toContain('body');
    });

    /** The script cannot read the palette, so its copy of the two colours is held to it here. */
    it('names the colours the palette gives the canvas', () => {
      const css = readFileSync(
        join(__dirname, '../../../packages/client/src/theme/defaults.css'),
        'utf8',
      );
      const hex = (name: string) =>
        `#${(css.match(new RegExp(`--${name}: (\\d+) (\\d+) (\\d+);`)) ?? [])
          .slice(1)
          .map((channel) => Number(channel).toString(16).padStart(2, '0'))
          .join('')}`;
      const canvases = [...css.matchAll(/--surface-primary-alt: var\(--([\w-]+)\);/g)];
      expect(canvases.map(([, name]) => hex(name))).toEqual([
        canvasFor('light', []),
        canvasFor('dark', []),
      ]);
    });
  });
});
