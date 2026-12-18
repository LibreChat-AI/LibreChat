import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { compression, defineAlgorithm } from 'vite-plugin-compression2';

/**
 * Builds the page that shows documents and diagrams of the artifact library. It is served from
 * the artifact origin, apart from the app, so it has its own build. The server reads the file
 * names from the manifest.
 */
export default defineConfig({
  root: import.meta.dirname,
  base: './',
  publicDir: false,
  plugins: [
    react(),
    compression({ threshold: 10_240, algorithms: [defineAlgorithm('gzip', { level: 9 })] }),
  ],
  build: {
    outDir: 'dist/exhibit',
    emptyOutDir: true,
    assetsDir: '',
    manifest: 'manifest.json',
    /** The page may load files of its own folder and nothing from a `data:` address, such as a font. */
    assetsInlineLimit: 0,
    /** WebKit never asks again for a file it failed to preload, so trying again would not help. */
    modulePreload: false,
    rolldownOptions: { input: 'src/exhibit/reader/main.tsx' },
  },
});
