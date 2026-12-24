import type { LiveCalls } from './live.mts';

/** Made-up artifacts, one for each thing a person can meet when opening a version. */
export interface Fixture {
  title: string;
  kind: 'html' | 'document' | 'diagram';
  entry: string;
  files: Record<string, string>;
  /** The address is signed for a time that is over. */
  expired?: true;
  /** The version lists its files, but their content cannot be read. */
  unreadable?: true;
  /** Milliseconds before any file is answered. */
  delay?: number;
  /** A live version, with the addresses that its page may ask to open. */
  live?: { links: string[]; calls?: LiveCalls };
  /** What it shows inside itself, in version 1. */
  embeds?: {
    name: string;
    artifactId: string;
    /** It may read live data there. */
    isLive?: true;
    /** What goes wrong when it is asked for: only the first time, or for ten seconds. */
    trouble?: 'fails' | 'waits';
  }[];
}

const css = `
:root { color-scheme: light; --bg: #ffffff; --fg: #1f2430; --soft: #667085; --line: #e4e7ec; --bar: #3b6ef5; }
[data-theme='dark'] { color-scheme: dark; --bg: #16181d; --fg: #eceef2; --soft: #98a2b3; --line: #2b303b; --bar: #7c9cff; }
body { margin: 0; padding: 28px; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; }
h1 { margin: 0 0 4px; font-size: 22px; }
p { margin: 0 0 20px; color: var(--soft); }
.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 24px; }
.tile { border: 1px solid var(--line); border-radius: 10px; padding: 14px; }
.tile b { display: block; font-size: 22px; }
.tile span { color: var(--soft); font-size: 13px; }
svg text { fill: var(--soft); font-size: 12px; }
svg rect { fill: var(--bar); }
a { color: var(--bar); }
`;

const charts = `
import { total, format } from './lib/numbers.js';

const rows = await (await fetch('data.json')).json();
const tiles = [
  ['Visits', format(total(rows, 'visits'))],
  ['Orders', format(total(rows, 'orders'))],
  ['Best month', rows.reduce((a, b) => (b.orders > a.orders ? b : a)).month],
];
document.querySelector('.tiles').innerHTML = tiles
  .map(([name, value]) => \`<div class="tile"><b>\${value}</b><span>\${name}</span></div>\`)
  .join('');

const top = Math.max(...rows.map((row) => row.orders));
document.querySelector('svg').innerHTML = rows
  .map((row, i) => {
    const height = (row.orders / top) * 150;
    return \`<rect x="\${i * 90 + 10}" y="\${170 - height}" width="60" height="\${height}" rx="4"/><text x="\${i * 90 + 40}" y="190" text-anchor="middle">\${row.month}</text>\`;
  })
  .join('');
`;

const dashboard = `<!doctype html>
<html lang="en">
<head><title>Garden shop, first half</title><link rel="stylesheet" href="style.css"></head>
<body>
  <h1>Garden shop, first half</h1>
  <p>Numbers come from <a href="data.json">data.json</a>. Seeds by <a href="https://example.com/seeds">a supplier</a>.</p>
  <div class="tiles"></div>
  <svg viewBox="0 0 560 200" width="100%" role="img" aria-label="Orders by month"></svg>
  <script type="module" src="charts.js"></script>
</body>
</html>`;

const data = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'].map((month, i) => ({
  month,
  visits: [4100, 4600, 7200, 9800, 11300, 10400][i],
  orders: [120, 138, 260, 391, 452, 418][i],
}));

const report = `# Moving the seed catalogue

We have three ways to move the catalogue, and one is **clearly cheaper**. The [supplier](https://example.com/seeds) confirmed the dates.

| Option | Days | Risk |
|---|---:|---|
| Export and import | 2 | Low |
| Write to both | 6 | Medium |
| Start again | 15 | High |

> Export and import needs one quiet evening.

1. Freeze changes
2. Export
3. Check the counts

\`\`\`js
const moved = rows.filter((row) => row.ok).length;
\`\`\`

## Order of work

\`\`\`mermaid
flowchart LR
  Freeze --> Export --> Import --> Check
\`\`\`

## What it saves

$$
\\text{saved} = \\sum_{i=1}^{n} (d_i - 2)
$$

![Bars by option](bars.svg)

![Photo of the store](https://example.com/store.png)
`;

const bars = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 80" width="300" height="80"><rect width="40" height="20" fill="#3b6ef5"/><rect y="28" width="120" height="20" fill="#3b6ef5"/><rect y="56" width="300" height="20" fill="#3b6ef5"/></svg>`;

const flow = `flowchart LR
  A[Order placed] --> B{In stock?}
  B -- yes --> C[Pack]
  B -- no --> D[Ask supplier]
  D --> C
  C --> E[Send]
`;

export const fixtures: Record<string, Fixture> = {
  dashboard: {
    title: 'Page with a data file, a style sheet and modules',
    kind: 'html',
    entry: 'index.html',
    files: {
      'index.html': dashboard,
      'style.css': css,
      'charts.js': charts,
      'data.json': JSON.stringify(data, null, 2),
      'lib/numbers.js':
        "export const total = (rows, key) => rows.reduce((sum, row) => sum + row[key], 0);\nexport const format = (value) => value.toLocaleString('en-US');\n",
    },
  },
  document: {
    title: 'Document',
    kind: 'document',
    entry: 'report.md',
    files: { 'report.md': report, 'bars.svg': bars },
  },
  diagram: { title: 'Diagram', kind: 'diagram', entry: 'flow.mmd', files: { 'flow.mmd': flow } },
  broken: {
    title: 'Diagram that cannot be drawn',
    kind: 'diagram',
    entry: 'flow.mmd',
    files: { 'flow.mmd': 'flowchart LR\n  A[Order placed --> B\n' },
  },
  error: {
    title: 'Page whose script fails',
    kind: 'html',
    entry: 'index.html',
    files: {
      'style.css': css,
      'index.html': `<!doctype html><link rel="stylesheet" href="style.css"><h1>Stock list</h1><p id="state">Loading…</p>
<script>const rows = { items: [] };\ndocument.getElementById('state').textContent = rows.map((row) => row.name).join();</script>`,
    },
  },
  blank: {
    title: 'Page that shows nothing',
    kind: 'html',
    entry: 'index.html',
    files: { 'index.html': '<!doctype html><title>Blank</title><div id="app"></div>' },
  },
  unreadable: {
    title: 'Document that cannot be read',
    kind: 'document',
    entry: 'report.md',
    unreadable: true,
    files: { 'report.md': report },
  },
  slow: {
    title: 'Page that takes twelve seconds',
    kind: 'html',
    entry: 'index.html',
    delay: 12_000,
    files: {
      'index.html':
        '<!doctype html><style>body { font: 15px system-ui; padding: 28px }</style><h1>Here at last</h1>',
    },
  },
  expired: {
    title: 'Address that has expired',
    kind: 'html',
    entry: 'index.html',
    expired: true,
    files: { 'index.html': '<!doctype html><h1>You should not see this</h1>' },
  },
};
