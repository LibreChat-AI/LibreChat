import { join, relative, resolve } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';

/**
 * A color in the package belongs to a theme role, so a host's theme reaches it. This reads every
 * source and stylesheet the package ships and names each color a component would paint without
 * the theme: a palette utility (`bg-gray-100`), a hex value, or an `rgb()`/`hsl()` of numbers.
 * Tests and fixtures are left out; a fixture theme is data, and its values are the point.
 */
const SRC = resolve(__dirname, '../src');

/**
 * What `packages/client/src/theme/allowlist.md` records: Azure's own blue mark (entry 2), and of the
 * ClickHouse card the tokens of Click UI's code block and the series colors a host's chart is given
 * (entry 7).
 */
const ALLOWED = new Set([
  'style.css:.azure-bg-color',
  "clickhouse.css:[data-cui-theme='light'] .ch-code",
  "clickhouse.css:[data-cui-theme='dark'] .ch-code",
  'components/clickhouse/detect.ts',
]);

const PALETTE =
  /\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|divide|placeholder|caret|accent|decoration|shadow)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|black|white)\b/g;
const HEX = /(?<![\w&/])#[0-9a-fA-F]{3,8}\b/g;
const FUNCTION = /\b(?:rgba?|hsla?)\(\s*\d/g;

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return ['__tests__', '__fixtures__', 'locales'].includes(entry.name) ? [] : files(path);
    }
    return /\.(tsx?|css)$/.test(entry.name) && !/\.(spec|test)\./.test(entry.name) ? [path] : [];
  });
}

/** Comments name pull requests (`#14873`) and colors in prose; only code paints. */
const code = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');

/** The CSS rule a literal sits in, for the allowlist. */
function rule(text: string, index: number): string {
  const open = text.lastIndexOf('{', index);
  const start = text.lastIndexOf('}', open) + 1;
  return text.slice(start, open).trim();
}

describe('colors in the package', () => {
  it('come from theme roles only', () => {
    const found: string[] = [];
    for (const path of files(SRC)) {
      const text = code(readFileSync(path, 'utf8'));
      const name = relative(SRC, path).replace(/\\/g, '/');
      for (const pattern of [PALETTE, HEX, FUNCTION]) {
        for (const match of text.matchAll(pattern)) {
          const where = path.endsWith('.css') ? `${name}:${rule(text, match.index)}` : name;
          if (!ALLOWED.has(where)) found.push(`${where}: ${match[0]}`);
        }
      }
    }
    expect(found).toEqual([]);
  });

  it('still recognizes each kind of literal', () => {
    const sample = code(`'bg-gray-100 text-white' "#fafafa" rgb(1 2 3) // #123 rgb(4 5 6)`);
    expect(sample.match(PALETTE)).toEqual(['bg-gray-100', 'text-white']);
    expect(sample.match(HEX)).toEqual(['#fafafa']);
    expect(sample.match(FUNCTION)).toEqual(['rgb(1']);
  });
});
