import { join } from 'path';
import { parse } from 'postcss';
import { readFileSync } from 'fs';

/**
 * The named primitives, read the strict way: a primitive is theme-driven only when its files
 * paint color, radius, border, shadow and size from theme roles alone. Each file is checked for
 * raw palette utilities, hex/rgb/hsl literals, arbitrary corners and shadows, fixed size
 * utilities (`h-4`, `size-10`, `min-w-[8rem]`; a fraction such as `w-11/12`, a viewport unit or a
 * value read from the component library is relative, and a `0` is a reset, not a size), literal
 * corners and shadows in its stylesheet, and design-rule suppressions. These are theme-driven,
 * so a new literal in any of them fails by name.
 */

const components = join(__dirname, '../components');
const repoRoot = join(__dirname, '../../../..');

const primitives: Record<string, string[]> = {
  Button: ['Button.tsx'],
  IconButton: ['IconButton.tsx'],
  Input: ['Input.tsx', 'Field.ts'],
  Select: ['Dropdown.tsx', 'Dropdown.css'],
  Dialog: ['OriginalDialog.tsx', 'OGDialogTemplate.tsx'],
  Menu: ['DropdownPopup.tsx', 'Dropdown.css'],
  Tabs: ['Tabs.tsx'],
  Switch: ['Switch.tsx'],
  Checkbox: ['Checkbox.tsx'],
  Table: ['Table.tsx'],
  Tooltip: ['Tooltip.tsx', 'Tooltip.css'],
};

const suppressions: Record<string, Record<string, { count: number }>> = JSON.parse(
  readFileSync(join(repoRoot, 'eslint-suppressions.json'), 'utf8'),
);

/** Every Tailwind palette hue, black and white, under any color utility. */
const rawPalette = new RegExp(
  `\\b(?:bg|text|border(?:-[xytblrse])?|ring(?:-offset)?|outline|fill|stroke|divide|accent|caret|decoration|placeholder|from|via|to|shadow)-(?:${[
    'black',
    'white',
    'slate',
    'gray',
    'zinc',
    'neutral',
    'stone',
    'red',
    'orange',
    'amber',
    'yellow',
    'lime',
    'green',
    'emerald',
    'teal',
    'cyan',
    'sky',
    'blue',
    'indigo',
    'violet',
    'purple',
    'fuchsia',
    'pink',
    'rose',
  ].join('|')})(?:-[0-9]+)?\\b`,
  'g',
);

/** A 3, 4, 6 or 8 digit hex color, or an rgb/hsl function with literal channels. */
const hexOrRgb =
  /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|rgba?\(\s*[0-9]|hsla?\(/g;

const isComment = (line: string) => /^\s*(\*|\/\/|\/\*)/.test(line);

/** A stylesheet with every theme role's `var(--theme-*, fallback)` reduced to `var(--theme-*)`;
 *  any other custom property keeps its fallback, which is then scanned like any literal. */
function withoutVarFallbacks(css: string): string {
  let result = '';
  let index = 0;
  for (let start = css.indexOf('var(', index); start !== -1; start = css.indexOf('var(', index)) {
    let depth = 0;
    let end = start + 3;
    for (; end < css.length; end++) {
      if (css[end] === '(') {
        depth += 1;
      } else if (css[end] === ')') {
        depth -= 1;
      }
      if (depth === 0) {
        break;
      }
    }
    const call = css.slice(start, end + 1);
    const name = /^var\(\s*(--[\w-]+)/.exec(call)?.[1] ?? '';
    result += css.slice(index, start) + (name.startsWith('--theme-') ? `var(${name})` : call);
    index = end + 1;
  }
  return result + css.slice(index);
}

/** Include the selector and media query so another rule cannot reuse an exception. */
const fixedLimits = [
  // Preserve the desktop tooltip's existing line length.
  'Tooltip.css .tooltip max-width: 320px',
  // Narrow screens use the shorter tooltip line length.
  'Tooltip.css @media (max-width: 640px) .tooltip max-width: 200px',
  // The action popover caps its legacy fallback and its available height at 1700px.
  'Dropdown.css .popover-ui max-height: min(var(--popover-available-height, 1700px), 1700px)',
];

function fixedSizes(file: string, css: string): string[] {
  const allowed = new Set(fixedLimits);
  const hits: string[] = [];
  parse(css).walkDecls(/^max-(width|height)$/, (decl) => {
    // A viewport dimension with a gutter is relative to the available space.
    const value = withoutVarFallbacks(decl.value).replace(
      /calc\(\s*100(?:d?v[wh]|%)\s*-\s*[\d.]+(?:rem|px)\s*\)/g,
      '',
    );
    if (!/(?:^|[^\w.-])(?:\d*\.)?\d+(?:px|rem|em|cm|mm|in|pt|pc|q)\b/i.test(value)) {
      return;
    }
    const context: string[] = [];
    for (let parent = decl.parent; parent; parent = parent.parent) {
      if (parent.type === 'rule') {
        context.unshift(parent.selector);
      } else if (parent.type === 'atrule') {
        context.unshift(`@${parent.name} ${parent.params}`);
      }
    }
    const entry = [file, ...context, `${decl.prop}: ${decl.value}`].join(' ');
    if (!allowed.delete(entry)) {
      hits.push(entry);
    }
  });
  return hits;
}

function hardCoded(file: string): string[] {
  const source = readFileSync(join(components, file), 'utf8');
  const code = source.split('\n').filter((line) => !isComment(line));
  const found = new Set<string>();
  if (file.endsWith('.css')) {
    /** A role's `var()` fallback restates the default for a host without the stock stylesheet;
     *  it is not a value the rule paints while the role is set, so it is set aside first. */
    fixedSizes(file, source).forEach((hit) => found.add(hit));
    const rules = withoutVarFallbacks(source.replace(/\/\*[\s\S]*?\*\//g, ''));
    for (const match of rules.matchAll(/(border-radius|box-shadow):\s*[0-9][^;]*/g)) {
      found.add(`${file}: literal ${match[0]}`);
    }
    for (const match of rules.matchAll(hexOrRgb)) {
      found.add(`${file}: color literal ${match[0]}`);
    }
  } else {
    const text = code.join('\n');
    for (const match of text.matchAll(rawPalette)) {
      found.add(`${file}: raw palette ${match[0]}`);
    }
    for (const match of text.matchAll(hexOrRgb)) {
      found.add(`${file}: color literal ${match[0]}`);
    }
    for (const match of text.matchAll(/\b(?:rounded|shadow)(?:-[a-z]{1,2})?-\[[^\]]*\]/g)) {
      found.add(`${file}: arbitrary ${match[0]}`);
    }
    for (const match of text.matchAll(/(?<=['"` ])(?:rounded|shadow)(?=['"` ])/g)) {
      found.add(`${file}: bare ${match[0]}`);
    }
    for (const match of text.matchAll(/\b(?:h|w|size|min-h)-(?:[1-9][0-9.]*|0\.[0-9]+)\b(?!\/)/g)) {
      found.add(`${file}: fixed size ${match[0]}`);
    }
    for (const match of text.matchAll(
      /\b(?:h|w|size|min-h|min-w|max-h|max-w)-\[[0-9.]+(?:px|rem|em)\]/g,
    )) {
      found.add(`${file}: arbitrary size ${match[0]}`);
    }
  }
  Object.keys(suppressions[`packages/client/src/components/${file}`] ?? {})
    .filter((rule) => rule.startsWith('shadcn/'))
    .forEach((rule) => found.add(`${file}: suppression ${rule}`));
  return [...found].sort();
}

const values = Object.fromEntries(
  Object.entries(primitives).map(([name, files]) => [name, files.flatMap(hardCoded).sort()]),
);

describe('the named primitives', () => {
  it.each(Object.keys(primitives))('draws %s from theme roles alone', (name) => {
    expect(values[name]).toEqual([]);
  });

  it('rejects new fixed limits in functions and other selectors @scenario:primitive-audit-limits', () => {
    expect(fixedSizes('Tooltip.css', '.tooltip {max-width: 320px}')).toEqual([]);
    expect(
      fixedSizes('Tooltip.css', '.other {max-width: 320px; max-height: min(10rem, 100vh)}'),
    ).toHaveLength(2);
  });

  it('reads any raw palette hue under any color utility', () => {
    const hits = (classes: string) => classes.match(rawPalette) ?? [];
    expect(
      hits('bg-orange-500 text-pink-600 border-emerald-500 fill-white ring-offset-red-500'),
    ).toHaveLength(5);
    expect('text-[#00000080] bg-[#fff]'.match(hexOrRgb)).toEqual(['#00000080', '#fff']);
    expect(hits('bg-surface-primary text-text-secondary border-border-light')).toEqual([]);
  });

  it('sets aside a role fallback in a stylesheet but keeps a painted literal', () => {
    expect(
      withoutVarFallbacks(
        '.a { box-shadow: var(--theme-menu-shadow, 0 1px rgb(0 0 0 / 0.1)); color: #fff; }',
      ),
    ).toBe('.a { box-shadow: var(--theme-menu-shadow); color: #fff; }');
    expect(withoutVarFallbacks('.a { box-shadow: var(--local-shadow, 0 1px #000); }')).toBe(
      '.a { box-shadow: var(--local-shadow, 0 1px #000); }',
    );
  });
});
