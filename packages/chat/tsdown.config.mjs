import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig } from 'tsdown';

const packed = process.env.PACK_CHAT === 'true';
const locales = path.resolve(import.meta.dirname, 'src/components/pane/locales.ts');
/* Left to the host's bundler, which puts each in a file of its own beside the code it belongs to. */
const stylesheet = /\.css$/;
const bundled = /^(?:@librechat\/client|librechat-data-provider)(?:\/|$)/;

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    host: 'src/host.ts',
    markdown: 'src/markdown.ts',
    react: 'src/react.ts',
    components: 'src/components.ts',
    clickhouse: 'src/clickhouse.ts',
  },
  format: ['esm', 'cjs'],
  platform: 'browser',
  define: { __PACKED_CHAT__: JSON.stringify(packed) },
  dts: { oxc: true, ...(packed && { resolver: 'tsc' }) },
  outDir: 'dist',
  clean: !packed,
  plugins: packed
    ? [
        {
          name: 'packed-chat-locales',
          async load(id) {
            if (id !== locales) return;
            const resources = {};
            for (const language of ['en', 'fr']) {
              const text = await readFile(
                new URL(`./dist/locales/${language}.json`, import.meta.url),
                'utf8',
              );
              resources[language] = { translation: JSON.parse(text) };
            }
            return `import type { Resource } from 'i18next'; export const locales: Resource = ${JSON.stringify(resources)};`;
          },
        },
      ]
    : [],
  // One file per source module. A bundled entry is a single module to the app's bundler, which
  // cannot split it, so code the entry shares with a lazy chunk (the message list) would ride in
  // with every page. The app groups the modules it loads at boot (see `chat-boot` in its Vite
  // config), so this does not add requests.
  unbundle: !packed,
  sourcemap: true,
  checks: { circularDependency: !packed },
  // Same as @librechat/client: the package stays CommonJS for its jest and babel configs while
  // shipping .mjs/.cjs pairs.
  fixedExtension: true,
  // The hand-written rules ship as they are written: `@librechat/chat/style.css`, and the rules
  // the ClickHouse card imports itself.
  copy: [
    { from: 'src/style.css', to: 'dist' },
    { from: 'src/clickhouse.css', to: 'dist' },
  ],
  // Workspace builds share the app’s package instances. The npm tarball inlines the companions.
  deps: packed
    ? {
        alwaysBundle: bundled,
        neverBundle: stylesheet,
        dts: { alwaysBundle: bundled, neverBundle: ['winston', /^zod(?:\/|$)/] },
        onlyBundle: false,
      }
    : {
        neverBundle: (id) => stylesheet.test(id) || (!id.startsWith('.') && !path.isAbsolute(id)),
        onlyBundle: false,
      },
});
