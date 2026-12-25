import fs from 'fs';
import path from 'path';

/**
 * A host that loads only `@librechat/client` gets `parts.css` through its ThemeProvider and nothing
 * from the app's `style.css`. Every class the composer palette draws its motion with has to be
 * defined there, together with its reduced-motion override, or that host sees no transition.
 */
const root = path.resolve(__dirname, '../../../..');
const parts = fs.readFileSync(path.join(__dirname, 'parts.css'), 'utf8');
const appStyles = fs.readFileSync(path.join(root, 'client/src/style.css'), 'utf8');
const palette = fs.readFileSync(
  path.join(root, 'packages/chat/src/components/composer/Palette.tsx'),
  'utf8',
);

/** The bodies of every block `marker` opens, so a rule outside one cannot satisfy a check. */
function bodiesOf(css: string, marker: string): string {
  const bodies: string[] = [];
  let from = css.indexOf(marker);
  while (from !== -1) {
    let depth = 1;
    let end = from + marker.length;
    while (depth > 0 && end < css.length) {
      if (css[end] === '{') {
        depth += 1;
      } else if (css[end] === '}') {
        depth -= 1;
      }
      end += 1;
    }
    bodies.push(css.slice(from + marker.length, end - 1));
    from = css.indexOf(marker, end);
  }
  return bodies.join('\n');
}

const reducedMotion = bodiesOf(parts, '@media (prefers-reduced-motion: reduce) {');

describe('composer palette styles', () => {
  const classes = Array.from(
    new Set(
      palette.match(/\b(?:animate-composer-[a-z-]+|composer-palette-(?:scroll|rows|instant))\b/g) ??
        [],
    ),
  );

  it('finds the classes the palette draws with', () => {
    expect(classes).toEqual(
      expect.arrayContaining(['animate-composer-popover', 'animate-composer-icon']),
    );
  });

  it.each(classes)('ships .%s with the client package', (name) => {
    expect(parts).toMatch(new RegExp(`^\\.${name}[\\s,{:[]`, 'm'));
  });

  it.each(classes)('leaves .%s out of the app stylesheet', (name) => {
    expect(appStyles).not.toMatch(new RegExp(`^\\s*\\.${name}[\\s,{:[]`, 'm'));
  });

  it.each(['animate-composer-popover', 'animate-composer-icon'])(
    'calms .%s under reduced motion',
    (name) => {
      expect(reducedMotion).toMatch(new RegExp(`\\.${name}[\\s,{:[]`));
    },
  );

  it('keeps virtualized palette grid height and resizable popovers free of layout transitions', () => {
    expect(parts).not.toMatch(/\.composer-palette-rows\s+\.ReactVirtualized__Grid/);
    expect(parts).not.toMatch(/\.animate-composer-popover-resize[\s,{]/);
  });

  it('uses an ease-out curve for departing palette rows', () => {
    expect(parts).toMatch(
      /\.animate-composer-palette-row-out\s*\{[^}]*cubic-bezier\(0\.23,\s*1,\s*0\.32,\s*1\)/,
    );
    expect(parts).not.toMatch(
      /\.animate-composer-palette-row-out\s*\{[^}]*cubic-bezier\(0\.4,\s*0,\s*1,\s*1\)/,
    );
  });
});

/** The plain top-level rules of the app stylesheet: what can outrank a rule of `parts.css`. */
function plainRules(css: string): string {
  const rules: string[] = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  let start = 0;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '{') {
      depth += 1;
    } else if (clean[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        const rule = clean.slice(start, i + 1).trim();
        if (!rule.startsWith('@')) {
          rules.push(rule);
        }
        start = i + 1;
      }
    } else if (clean[i] === ';' && depth === 0) {
      start = i + 1;
    }
  }
  return rules.join('\n');
}

/**
 * `main.jsx` loads the client package styles before `style.css`, so a later app rule of equal
 * weight beats `parts.css`. The motion has to come out the way it did when the app defined it.
 */
describe('composer motion in the app cascade', () => {
  let sheet: HTMLStyleElement;

  beforeAll(() => {
    sheet = document.createElement('style');
    sheet.textContent = `${parts}\n${plainRules(appStyles)}`;
    document.head.appendChild(sheet);
  });

  afterAll(() => sheet.remove());

  const render = (className: string, attribute?: string): CSSStyleDeclaration => {
    const element = document.createElement('div');
    element.className = className;
    if (attribute != null) {
      element.setAttribute(attribute, '');
    }
    document.body.appendChild(element);
    const style = getComputedStyle(element);
    element.remove();
    return style;
  };

  it('keeps the popover closed, scaled and on its own curves', () => {
    const style = render('animate-composer-popover');
    expect(style.opacity).toBe('0');
    expect(style.transform).toBe('scale(0.94)');
    expect(style.transition).toContain('opacity 190ms cubic-bezier(0.32, 0.72, 0, 1)');
    expect(style.transition).toContain('transform 260ms cubic-bezier(0.32, 0.72, 0, 1)');
    expect(style.willChange).toBe('transform, opacity');
  });

  it('opens to full size and leaves faster than it enters', () => {
    const entered = render('animate-composer-popover', 'data-enter');
    expect(entered.opacity).toBe('1');
    expect(entered.transform).toBe('scale(1)');
    expect(render('animate-composer-popover', 'data-leave').transitionDuration).toBe(
      '120ms, 140ms',
    );
  });

  it('turns the trigger glyph on the same curve', () => {
    const style = render('animate-composer-icon');
    expect(style.transitionProperty).toBe('transform, rotate');
    expect(style.transitionDuration).toBe('260ms');
    expect(style.transitionTimingFunction).toBe('cubic-bezier(0.32, 0.72, 0, 1)');
  });
});

describe('subagent card pulse in the app cascade', () => {
  let sheet: HTMLStyleElement;

  beforeAll(() => {
    sheet = document.createElement('style');
    sheet.textContent = `${parts}\n${plainRules(appStyles)}`;
    document.head.appendChild(sheet);
  });

  afterAll(() => sheet.remove());

  it.each(['animate-pulse-slow', 'activity-card'])(
    'keeps the three second pulse for %s after the app stylesheet loads',
    (className) => {
      const element = document.createElement('div');
      element.className = className;
      if (className === 'activity-card') element.setAttribute('data-activity-card', 'true');
      element.setAttribute('data-running', 'true');
      document.body.appendChild(element);
      const style = getComputedStyle(element);
      element.remove();
      // jsdom exposes this shorthand and leaves the animation longhands empty.
      expect(style.animation).toBe('pulse-slow 3s cubic-bezier(0.4, 0, 0.6, 1) infinite');
    },
  );

  it('dims a disabled card without changing its surface or its descendant ink', () => {
    const card = document.createElement('button');
    card.setAttribute('data-activity-card', 'true');
    card.disabled = true;
    document.body.appendChild(card);
    expect(getComputedStyle(card).opacity).toBe('0.8');
    expect(getComputedStyle(card).cursor).toBe('default');
    card.remove();
  });

  it('ships the pulse with the client package and leaves it out of the app sheet', () => {
    expect(parts).toMatch(/^\.animate-pulse-slow[\s,{]/m);
    expect(appStyles).not.toMatch(/^\s*\.animate-pulse-slow[\s,{]/m);
    expect(reducedMotion).toMatch(/\.animate-pulse-slow[\s,{]/);
    expect(reducedMotion).toContain("[data-activity-card][data-running='true']");
    expect(parts).toMatch(/@keyframes pulse-slow \{\s*50% \{\s*opacity: 0\.5;/);
  });
});

describe('shared streaming effects', () => {
  it.each(['result-thinking', 'result-streaming', 'data-lc-fade', 'lc-dot-breathe', 'lc-fade-in'])(
    'ships %s in the package and removes the app duplicate',
    (hook) => {
      expect(parts).toContain(hook);
      expect(appStyles).not.toContain(hook);
    },
  );

  it('ships the fade and waiting-dot reduced-motion overrides', () => {
    expect(reducedMotion).toContain('[data-lc-fade]');
    expect(reducedMotion).toContain('.submitting .result-thinking:empty:last-child:after');
    expect(parts).toContain('animation-delay: var(--lc-delay, 0ms)');
    expect(parts).toContain('@supports not (selector(:has(*)))');
    expect(parts).toContain('background-color: rgb(var(--text-primary))');
  });
});

/**
 * Firefox does not keep the two compositor transforms of the label sweep in step once the band
 * carries a mask, so there the band stays still and the mask slides over the copy. Every other
 * browser keeps the compositor sweep.
 */
describe('in-flight label sweep in Firefox', () => {
  const firefox = bodiesOf(parts, '@supports (-moz-appearance: none) {');
  const elsewhere = parts.replace(firefox, '');

  it('is one block that only Firefox applies', () => {
    expect(parts.match(/@supports \(-moz-appearance: none\) \{/g)).toHaveLength(1);
    expect(firefox).not.toBe('');
  });

  it('leaves the band still and unmasked and slides the mask over the copy', () => {
    expect(firefox).toMatch(/\.shimmer-band \{[^}]*mask: none;[^}]*animation: none;/);
    expect(firefox).toMatch(
      /\.shimmer-copy \{[^}]*mask: var\(--shimmer-mask\) 0 0 \/ 200% 100% repeat-x;[^}]*animation: shimmer-mask 2s linear infinite;/,
    );
  });

  it('slides the mask one image width per loop, so the loop has no seam', () => {
    /** The mask image is two labels wide and repeats. A position of P% offsets it by P% of the
     *  label width minus the image width, so 200% to 0% slides it by exactly its own width. */
    expect(firefox).toMatch(
      /@keyframes shimmer-mask \{\s*from \{\s*mask-position: 200% 0;\s*\}\s*to \{\s*mask-position: 0% 0;\s*\}\s*\}/,
    );
  });

  it('leaves the compositor sweep to every other browser', () => {
    expect(elsewhere).not.toMatch(/@keyframes shimmer-mask|animation: shimmer-mask/);
    expect(elsewhere).toMatch(
      /\.shimmer-band \{[^}]*mask: var\(--shimmer-mask\)[^}]*animation: shimmer-band 2s linear infinite;/,
    );
    expect(elsewhere).toMatch(/\.shimmer-copy \{[^}]*animation: shimmer-copy 2s linear infinite;/);
  });
});

describe('attachment settle styles', () => {
  it('keeps transform-origin without permanent will-change and scopes transitions to settling', () => {
    const baseRule = parts.match(/\.attachment-settle\s*\{([^}]*)\}/);
    expect(baseRule).not.toBeNull();
    expect(baseRule?.[1]).toContain('transform-origin: center top;');
    expect(baseRule?.[1]).not.toContain('will-change');

    expect(parts).toMatch(/\.attachment-settle\[data-settle='entering'\]/);
    expect(parts).toMatch(
      /\.attachment-settle\[data-settle='settling'\][\s\S]*?opacity 200ms cubic-bezier\(0\.23, 1, 0\.32, 1\)/,
    );
    expect(reducedMotion).toContain(".attachment-settle[data-settle='entering']");
    expect(reducedMotion).toContain(".attachment-settle[data-settle='settling']");
    expect(reducedMotion).toContain('transition: none;');
  });
});
