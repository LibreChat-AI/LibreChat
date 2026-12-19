import { resolve, sep } from 'node:path';
import { normalizePath } from 'vite';
import { defineConfig } from 'vitest/config';
import { slices, workers } from './slices.mjs';

const pilot = import.meta.dirname;
const repo = resolve(pilot, '../..');
const backend = process.env.PILOT_SLICE === 'backend';
const slice = backend ? slices.backend : slices.frontend;
const root = resolve(repo, slice.workspace);
const cache = process.env.PILOT_CACHE ?? resolve(pilot, 'node_modules/.cache');
const [, copyLink, uploadToast] = slices.frontend.files.map((file) =>
  normalizePath(resolve(root, file)),
);

export default defineConfig({
  root,
  cacheDir: resolve(cache, 'vite'),
  resolve: {
    alias: [
      ...(backend
        ? [
            { find: /^~\/api\//, replacement: resolve(repo, 'api') + sep },
            { find: '@src', replacement: resolve(root, 'src') },
          ]
        : [
            { find: 'test', replacement: resolve(root, 'test') },
            { find: 'micromark-extension-math', replacement: 'micromark-extension-llm-math' },
          ]),
      { find: '~', replacement: resolve(root, 'src') },
    ],
  },
  oxc: { jsx: { runtime: 'automatic' } },
  plugins: backend
    ? []
    : [
        {
          name: 'vitest-frontend-pilot',
          enforce: 'pre',
          transform(source, id) {
            // Keep Jest's files and assertions intact. Adapt the two mock APIs for Vitest only.
            if (id === uploadToast) return source.replaceAll('jest.', 'vi.');
            if (id !== copyLink) return;
            return source
              .replaceAll('jest.', 'vi.')
              .replace("import '@testing-library/jest-dom/extend-expect';\n", '')
              .replace(
                'const mockShowToast = vi.fn();',
                'const { mockShowToast } = vi.hoisted(() => ({ mockShowToast: vi.fn() }));',
              )
              .replace(
                "vi.mock('@librechat/client', () => {\n  const actual = vi.requireActual('@librechat/client');",
                "vi.mock('@librechat/client', async (importOriginal) => {\n  const actual = await importOriginal();",
              );
          },
        },
      ],
  test: {
    include: slice.files,
    globals: true,
    environment: backend ? 'node' : 'jsdom',
    environmentOptions: backend ? {} : { jsdom: { url: 'http://localhost:3080' } },
    pool: 'forks',
    isolate: true,
    maxWorkers: workers,
    fsModuleCache: true,
    fsModuleCachePath: resolve(cache, 'transforms'),
    clearMocks: !backend,
    restoreMocks: true,
    testTimeout: backend ? 15_000 : 5_000,
    sequence: { hooks: 'list' },
    setupFiles: [resolve(pilot, backend ? 'backend.mjs' : 'frontend.mjs')],
  },
});
