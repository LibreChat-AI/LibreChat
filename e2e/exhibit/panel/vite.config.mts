import { defineConfig } from 'vite';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const client = fileURLToPath(new URL('../../../client/', import.meta.url));
/** The app's own copy of the plugin, so that this page adds nothing to the lockfile. */
const { resolve } = createRequire(`${client}package.json`);
const { default: react } = await import(pathToFileURL(resolve('@vitejs/plugin-react')).href);

/** Builds the page that shows LibreChat's artifact panel without LibreChat. */
export default defineConfig({
  root: import.meta.dirname,
  base: '/panel/',
  plugins: [react()],
  css: { postcss: client },
  resolve: { alias: { '~': `${client}src` }, dedupe: ['react', 'react-dom', 'i18next'] },
  build: {
    outDir: '../.panel',
    emptyOutDir: true,
    minify: false,
    chunkSizeWarningLimit: 99_999,
    /** One file, so that the polyfill at the top of `main.tsx` runs before everything else. */
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
