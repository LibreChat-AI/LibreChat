import { join } from 'node:path';
import { defineConfig } from 'vite';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';

import type { Plugin } from 'vite';

const HERE = import.meta.dirname;
const CHAT = join(HERE, '..');
const ROOT = join(CHAT, '../..');
const STYLES = join(HERE, '.cache/standalone.css');
const LOCALES = join(CHAT, 'src/components/pane/locales.ts');

/* The app's own copy of the React plugin: a second one in this package would add a version to
   the lockfile for a page that is never published. */
const require = createRequire(join(ROOT, 'client/package.json'));
const { default: react } = await import(
  pathToFileURL(require.resolve('@vitejs/plugin-react')).href
);

const compile = (...options: string[]): Promise<void> =>
  new Promise((done, fail) => {
    execFile(
      process.execPath,
      [join(ROOT, 'scripts/css-chat.mts'), '--out', STYLES, ...options],
      (error, _out, message) => (error ? fail(new Error(message || error.message)) : done()),
    );
  });

/**
 * `standalone.css` as the package publishes it, compiled from the sources by the same script and
 * again whenever a source changes, since a class no component used before is not in it yet. The
 * served page leaves out the script's check against the app's stylesheet, so a save shows sooner.
 */
function styles(options: string[]): Plugin {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    name: 'workbench-styles',
    buildStart: () => compile(...options),
    configureServer(server) {
      const sources = [join(CHAT, 'src'), join(ROOT, 'packages/client/src')];
      server.watcher.add(sources[1]);
      server.watcher.on('change', (file) => {
        if (!sources.some((source) => join(file).startsWith(source))) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          compile(...options).catch((error: Error) => server.config.logger.error(error.message));
        }, 50);
      });
    },
  };
}

/** The strings the published build embeds, read from where they are translated. */
const locales: Plugin = {
  name: 'workbench-locales',
  async load(id) {
    if (join(id) !== LOCALES) return;
    const source = join(ROOT, 'client/src/locales/en/translation.json');
    const translation = JSON.parse(await readFile(source, 'utf8'));
    return `export const locales = ${JSON.stringify({ en: { translation } })};`;
  },
};

export default defineConfig(({ command }) => ({
  root: HERE,
  cacheDir: join(HERE, '.cache/vite'),
  clearScreen: false,
  plugins: [react(), styles(command === 'serve' ? ['--draft'] : []), locales],
  /* As in the published build: math styles come with the stylesheet, not from the loader. */
  define: { __PACKED_CHAT__: 'true', __LIVE__: 'false' },
  resolve: {
    dedupe: ['react', 'react-dom', 'jotai'],
    alias: [
      { find: '@librechat/chat/standalone.css', replacement: STYLES },
      { find: /^@librechat\/chat\/(\w+)$/, replacement: join(CHAT, 'src/$1.ts') },
      { find: /^@librechat\/chat$/, replacement: join(CHAT, 'src/index.ts') },
      /* The production renderer reports no timings; its profiling build does. */
      ...(command === 'build' ? [{ find: /^react-dom$/, replacement: 'react-dom/profiling' }] : []),
    ],
  },
  server: { host: '127.0.0.1', port: 4270, strictPort: true, fs: { allow: [ROOT] } },
  /* Any free port, so that two checkouts can measure at once. */
  preview: { host: '127.0.0.1', port: 0 },
  build: { outDir: join(HERE, '.cache/dist'), emptyOutDir: true, minify: false },
}));
