import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { constants } from 'zlib';
import { defineConfig } from 'vite';
import { Features } from 'lightningcss';
import { THEME_BOOT_FILE } from 'librechat-data-provider';
import { createRequire } from 'module';
import { VitePWA } from 'vite-plugin-pwa';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { compression, defineAlgorithm } from 'vite-plugin-compression2';
import type { Plugin, Rollup } from 'vite';
import { sandpackConsoleIsolation } from './src/lib/sandpack.ts';
import { bundledThemeBoot, injectThemeCacheVersion } from './src/Providers/bootVersion.ts';
import { localeAliases, resolveLocale, supportedLocales } from './src/locales/resolve.ts';
import { sharePointMock } from './dev/sharepoint/index.ts';

const require = createRequire(import.meta.url);

/**
 * vite-plugin-node-polyfills uses @rollup/plugin-inject to replace bare globals (e.g. `process`)
 * with imports like `import process from 'vite-plugin-node-polyfills/shims/process'`. When the
 * consuming module (e.g. recoil) is hoisted to the monorepo root, Vite's ESM resolver walks up
 * from there and never finds the shims (installed only in client/node_modules). This map resolves
 * the shim specifiers to absolute paths via CJS require.resolve anchored to the client directory.
 */
const NODE_POLYFILL_SHIMS: Record<string, string> = {
  'vite-plugin-node-polyfills/shims/process': require.resolve(
    'vite-plugin-node-polyfills/shims/process',
  ),
  'vite-plugin-node-polyfills/shims/buffer': require.resolve(
    'vite-plugin-node-polyfills/shims/buffer',
  ),
  'vite-plugin-node-polyfills/shims/global': require.resolve(
    'vite-plugin-node-polyfills/shims/global',
  ),
};

// https://vitejs.dev/config/
const backendPort = (process.env.BACKEND_PORT && Number(process.env.BACKEND_PORT)) || 3080;
/** IPv6 hosts arrive unbracketed (valid for the listen address) but must be
 *  bracketed inside a URL, or the proxy target parses as host `:` port soup. */
const backendHost = process.env.HOST?.includes(':') ? `[${process.env.HOST}]` : process.env.HOST;
const backendURL = backendHost
  ? `http://${backendHost}:${backendPort}`
  : `http://localhost:${backendPort}`;
const buildSourceMap = process.env.NODE_ENV === 'development';
const QUERY_DEVTOOLS_CHUNK_MODULES = [
  '@tanstack/react-query-devtools',
  '@tanstack/match-sorter-utils',
  'node_modules/superjson',
  'node_modules/copy-anything',
  'node_modules/is-what',
];

/** Click UI and the packages only it uses. */
const CLICK_UI_PACKAGES =
  /node_modules[\\/](?:@clickhouse[\\/]click-ui|@h6s[\\/]calendar|@radix-ui[\\/]react-(?:avatar|context-menu|dropdown-menu|menu|tooltip)|react-sortablejs|sortablejs|react-syntax-highlighter|refractor|react-virtualized-auto-sizer)[\\/]/;

const devShims = Object.fromEntries(
  ['buffer', 'process'].flatMap((name) => {
    const shim = NODE_POLYFILL_SHIMS[`vite-plugin-node-polyfills/shims/${name}`];
    return [
      [name, shim],
      [`node:${name}`, shim],
    ];
  }),
);

/**
 * Folders the dev server may read. Bun's global store keeps shared packages outside the
 * repository, where a font or stylesheet of one would otherwise be refused.
 */
function readableRoots(): string[] {
  const root = path.resolve(import.meta.dirname, '..');
  const entry = path.dirname(fs.realpathSync(require.resolve('katex/package.json')));
  const store = path.resolve(entry, '../../..');
  return path.basename(store) === 'links' ? [root, store] : [root];
}

export default defineConfig(({ command }) => ({
  base: '',
  server: {
    allowedHosts:
      (process.env.VITE_ALLOWED_HOSTS && process.env.VITE_ALLOWED_HOSTS.split(',')) || [],
    host: process.env.HOST || 'localhost',
    port: (process.env.PORT && Number(process.env.PORT)) || 3090,
    strictPort: false,
    fs: { allow: readableRoots() },
    proxy: {
      '/api': {
        target: backendURL,
        changeOrigin: true,
      },
      '/oauth': {
        target: backendURL,
        changeOrigin: true,
      },
    },
  },
  // Set the directory where environment variables are loaded from and restrict prefixes
  envDir: '../',
  envPrefix: ['VITE_', 'SCRIPT_', 'DOMAIN_', 'ALLOW_', 'REACT_APP_THEME_'],
  plugins: [
    /** A fake SharePoint tenant for working on the picker; dev server only, opt-in. */
    ...(command === 'serve' && process.env.DEV_SHAREPOINT_MOCK === 'true'
      ? [sharePointMock(backendURL)]
      : []),
    sandpackConsoleIsolation(),
    react(),
    {
      name: 'node-polyfills-shims-resolver',
      resolveId(id) {
        return NODE_POLYFILL_SHIMS[id] ?? null;
      },
    },
    nodePolyfills(),
    {
      /** The dev server's dependency optimizer goes by these aliases, not the resolver above. */
      name: 'node-polyfills-dev-shims',
      apply: 'serve',
      config: () => ({
        resolve: { alias: devShims },
        optimizeDeps: { rolldownOptions: { resolve: { alias: devShims } } },
      }),
    },
    {
      name: 'emit-sw-heal',
      apply: 'build',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'sw-heal.js',
          source: fs.readFileSync(path.resolve(import.meta.dirname, 'sw/heal.js'), 'utf8'),
        });
      },
    },
    themeCacheVersion(),
    bootLoadingLabels(),
    lazyChunkGuard(),
    copyPublicAssets(),
    VitePWA({
      /** `auto` emits a parser-blocking `<script>` at the end of `<head>`. On a slow
       *  HTTP/1.1 link it queues behind every modulepreload, so the body, and with it
       *  the loading canvas, cannot paint until most of the bundle has downloaded.
       *  Registration itself waits for `load` either way. */
      injectRegister: 'script-defer',
      registerType: 'autoUpdate', // 'prompt' | 'autoUpdate'
      devOptions: {
        enabled: false, // disable service worker registration in development mode
      },
      useCredentials: true,
      includeManifestIcons: false,
      workbox: {
        globPatterns: [
          '**/*.{js,css,html}',
          'assets/favicon*.png',
          'assets/icon-*.png',
          'assets/apple-touch-icon*.png',
          /** `manifest.webmanifest` is not listed: vite-plugin-pwa always appends it as an
           * additional manifest entry, so globbing it too duplicates the precache entry. */
          'assets/maskable-icon.png',
        ],
        globIgnores: [
          'images/**/*',
          '**/*.map',
          'index.html',
          'sw-heal.js',
          'assets/rum.*.js',
          'assets/locale-*.js',
          'assets/query-devtools*.js',
          'assets/click-ui.*',
        ],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        /**
         * vite-plugin-pwa defaults this to `/^assets\//`, which is only true for the
         * hashed bundle output: the icons live in `assets/` under stable filenames, so the
         * default marks them immutable (`revision: null`) and an installed PWA would keep
         * a rebranded icon forever. Match Vite's `[name].[hash].[ext]` shape instead so
         * hashed chunks stay revision-free while the icons get content revisions.
         */
        dontCacheBustURLsMatching: /\.[\w-]{8}\.(?:js|css)$/,
        /** LibreChat mutates index.html per request for subpath and language support. */
        navigateFallback: null,
        /** Reloads window clients that cannot answer a ping after activation —
         * pages stuck on a previous build's purged precache (stale index.html)
         * have no working code of their own to recover with. */
        importScripts: ['sw-heal.js'],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => /\/assets\/locale-[^/]+\.js$/.test(url.pathname),
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'locale-chunks',
              cacheableResponse: {
                statuses: [0, 200],
              },
              expiration: {
                maxEntries: 80,
                maxAgeSeconds: 30 * 24 * 60 * 60,
              },
            },
          },
        ],
      },
      includeAssets: [],
      manifest: {
        name: 'LibreChat',
        short_name: 'LibreChat',
        display: 'standalone',
        background_color: '#000000',
        theme_color: '#009688',
        icons: [
          {
            src: 'assets/favicon-32x32.png',
            sizes: '32x32',
            type: 'image/png',
          },
          {
            src: 'assets/favicon-16x16.png',
            sizes: '16x16',
            type: 'image/png',
          },
          {
            src: 'assets/apple-touch-icon-180x180.png',
            sizes: '180x180',
            type: 'image/png',
          },
          {
            src: 'assets/icon-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'assets/maskable-icon.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
    }),
    ...(buildSourceMap ? [sourcemapExclude({ excludeNodeModules: true })] : []),
    compression({
      threshold: 10240,
      /**
       * Brotli's default quality of 11 costs ~13s of single-threaded CPU on this bundle
       * against ~0.5s for gzip, and the plugin's scheduler serializes quality >= 10 as a
       * high-memory operation. Quality 5 compresses in ~0.2s, still lands under gzip
       * (4.3MB vs 5.0MB), and parallelizes. `.br` is only served when
       * ENABLE_STATIC_ASSET_BROTLI is set, so the extra 0.5MB buys far less than it costs
       * on every build of every platform.
       */
      algorithms: [
        defineAlgorithm('gzip', { level: 9 }),
        defineAlgorithm('brotliCompress', {
          params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
        }),
      ],
    }),
  ],
  optimizeDeps: {
    rolldownOptions: { plugins: [sandpackConsoleIsolation()] },
    include: [
      'vite-plugin-node-polyfills/shims/buffer',
      'vite-plugin-node-polyfills/shims/process',
      'vite-plugin-node-polyfills/shims/global',
    ],
  },
  publicDir: command === 'serve' ? './public' : false,
  css: {
    /** The CSS minifier lowers `:dir()` for `build.cssTarget` browsers into a `:lang()` list,
     *  which mirrors by UI language instead of the element's direction and breaks LTR islands
     *  in an RTL page. Tailwind keeps `:dir()` for the same reason; the minifier has to agree. */
    lightningcss: { exclude: Features.DirSelector },
  },
  build: {
    sourcemap: buildSourceMap,
    outDir: './dist',
    minify: 'oxc',
    rolldownOptions: {
      preserveEntrySignatures: 'strict',
      output: {
        codeSplitting: {
          groups: [
            /**
             * The boot chunks import Vite's dynamic-import preload helper, the Buffer and
             * process shims, DOMPurify, uuid and dayjs. The catch-all group below captures each
             * module's dependencies with it, so these used to land in the mermaid chunk, which
             * depends on them too, and every page then downloaded and evaluated that whole chunk
             * before its first request. Claiming them first keeps mermaid lazy.
             */
            {
              name: 'runtime-shims',
              test: /vite[\\/]preload-helper|node_modules[\\/]vite-plugin-node-polyfills[\\/]/,
              priority: 1,
            },
            {
              name: 'shared-libs',
              test: /node_modules[\\/](dompurify|uuid|dayjs)[\\/]/,
              priority: 1,
            },
            {
              name: 'utilities',
              test: /node_modules[\\/]lodash(?:\.[^\\/]+)?[\\/]/,
              priority: 1,
            },
            /**
             * Click UI uses one function of it and mermaid many. In mermaid's chunk it would make the
             * card for ClickHouse tools download mermaid.
             */
            {
              name: 'lodash-es',
              test: /node_modules[\\/]lodash-es[\\/]/,
              priority: 1,
            },
            /**
             * A flow drawn in a reply is laid out with it, as mermaid's own charts are. In mermaid's
             * chunk one small drawing would download all of mermaid.
             */
            {
              name: 'dagre',
              test: /node_modules[\\/]dagre-d3-es[\\/]/,
              priority: 1,
            },
            /**
             * The data layer imports zod at boot, and the MCP bridge chunk imports it too. Without
             * this claim the bridge chunk captured zod as a dependency and every page loaded it.
             */
            {
              name: 'validation',
              test: /node_modules[\\/]zod[\\/]/,
              priority: 1,
            },
            /**
             * Telemetry needs this package, and the MCP client library names it too. Without this
             * claim the bridge chunk captured it, and telemetry loaded that chunk on every page.
             */
            {
              name: 'telemetry-api',
              test: /node_modules[\\/]@opentelemetry[\\/]api[\\/]/,
              priority: 1,
            },
            /**
             * The lazy devtools import the query core and the external-store shim, which every
             * page uses. Unclaimed, the `query-devtools` group captured them, so the boot chunks
             * imported it and loaded the devtools and superjson on every visit.
             */
            /**
             * Math and highlighting load on first need (`components/Chat/Messages/Content/rehype`).
             * The catch-all puts every `rehype-` package in `markdown-processing`, which boot loads,
             * so without these claims the lazy import resolved to code already downloaded.
             */
            /**
             * The syntax-tree utilities are shared with react-markdown at boot. Left unclaimed,
             * the groups below captured them as dependencies, and boot then imported (and
             * downloaded) those chunks for the utilities, KaTeX and highlight.js included.
             */
            {
              name: 'markdown-processing',
              test: /node_modules[\\/](unist-util-[^\\/]+|hast-util-[^\\/]+|hastscript|property-information|comma-separated-tokens|space-separated-tokens|web-namespaces)[\\/]/,
              priority: 2,
            },
            {
              name: 'math-katex',
              test: /node_modules[\\/](katex|rehype-katex)[\\/]/,
              priority: 1,
            },
            {
              name: 'markdown_highlight',
              test: /node_modules[\\/](highlight\.js|lowlight|rehype-highlight)[\\/]/,
              priority: 1,
            },
            {
              name: 'tanstack-vendor',
              test: /node_modules[\\/](@tanstack[\\/](query-core|react-query)|use-sync-external-store)[\\/]/,
              priority: 1,
            },
            {
              name(id: string) {
                const fullId = id.replace(/\\/g, '/');
                const dependencyStart = fullId.indexOf('/node_modules/');
                /** Rules match package names, never the checkout: a repository under a path that
                 *  contains `fetch`, `ky` or `zod` would otherwise send every dependency to that
                 *  rule's chunk. The first `node_modules` stays, so nested dependencies still
                 *  match their parent package (mermaid's own lodash-es, for one). */
                const normalizedId =
                  dependencyStart === -1 ? fullId : fullId.slice(dependencyStart);
                if (dependencyStart !== -1) {
                  /* The group after this one takes these. */
                  if (CLICK_UI_PACKAGES.test(normalizedId)) {
                    return null;
                  }
                  if (normalizedId.includes('/node_modules/regenerator-runtime/')) {
                    return 'polyfills';
                  }

                  if (
                    normalizedId.includes('@hyperdx/') ||
                    normalizedId.includes('@opentelemetry/') ||
                    /* HyperDX's exception instrumentation; nothing else imports it. */
                    normalizedId.includes('/@sentry/') ||
                    /\/node_modules\/(?:rrweb(?:-snapshot)?|@rrweb\/[^/]+|fflate|protobufjs|long)\//.test(
                      normalizedId,
                    )
                  ) {
                    return 'rum';
                  }

                  // IMPORTANT: mermaid and ALL its dependencies must be in the same chunk
                  // to avoid initialization order issues. This includes chevrotain, langium,
                  // dagre-d3-es, and their nested lodash-es dependencies.
                  if (
                    normalizedId.includes('mermaid') ||
                    normalizedId.includes('dagre-d3-es') ||
                    normalizedId.includes('chevrotain') ||
                    normalizedId.includes('langium') ||
                    normalizedId.includes('lodash-es')
                  ) {
                    return 'mermaid';
                  }

                  if (normalizedId.includes('@codesandbox/sandpack')) {
                    return 'sandpack';
                  }
                  if (normalizedId.includes('react-vtree')) {
                    return 'react-vtree';
                  }
                  if (normalizedId.includes('react-virtualized')) {
                    return 'virtualization';
                  }
                  if (normalizedId.includes('i18next') || normalizedId.includes('react-i18next')) {
                    return 'i18n';
                  }
                  // Only regular lodash (not lodash-es which goes to mermaid chunk)
                  if (normalizedId.includes('/lodash/')) {
                    return 'utilities';
                  }
                  if (normalizedId.includes('date-fns')) {
                    return 'date-utils';
                  }
                  if (normalizedId.includes('@dicebear')) {
                    return 'avatars';
                  }
                  if (
                    normalizedId.includes('react-dnd') ||
                    normalizedId.includes('dnd-core') ||
                    normalizedId.includes('react-flip-toolkit') ||
                    normalizedId.includes('flip-toolkit')
                  ) {
                    return 'react-interactions';
                  }
                  if (normalizedId.includes('react-hook-form')) {
                    return 'forms';
                  }
                  if (normalizedId.includes('react-router')) {
                    return 'routing';
                  }
                  if (
                    normalizedId.includes('qrcode.react') ||
                    normalizedId.includes('@marsidev/react-turnstile')
                  ) {
                    return 'security-ui';
                  }

                  if (normalizedId.includes('@codemirror/view')) {
                    return 'codemirror-view';
                  }
                  if (normalizedId.includes('@codemirror/state')) {
                    return 'codemirror-state';
                  }
                  if (normalizedId.includes('@codemirror/language')) {
                    return 'codemirror-language';
                  }
                  if (normalizedId.includes('@codemirror')) {
                    return 'codemirror-core';
                  }

                  if (
                    normalizedId.includes('react-markdown') ||
                    normalizedId.includes('remark-') ||
                    normalizedId.includes('rehype-')
                  ) {
                    return 'markdown-processing';
                  }
                  if (
                    normalizedId.includes('monaco-editor') ||
                    normalizedId.includes('@monaco-editor')
                  ) {
                    return 'code-editor';
                  }
                  if (
                    normalizedId.includes('react-window') ||
                    normalizedId.includes('react-virtual')
                  ) {
                    return 'virtualization';
                  }
                  if (
                    normalizedId.includes('zod') ||
                    normalizedId.includes('yup') ||
                    normalizedId.includes('joi')
                  ) {
                    return 'validation';
                  }
                  /* Package names, not substrings: `fetch` matched Sentry's fetch instrumentation
                     and put it in this boot chunk. */
                  if (/\/node_modules\/(?:axios|ky)\//.test(normalizedId)) {
                    return 'http-client';
                  }
                  if (
                    normalizedId.includes('react-spring') ||
                    normalizedId.includes('react-transition-group')
                  ) {
                    return 'animations';
                  }
                  if (normalizedId.includes('react-select') || normalizedId.includes('downshift')) {
                    return 'advanced-inputs';
                  }
                  if (normalizedId.includes('heic-to')) {
                    return 'heic-converter';
                  }

                  // Existing chunks
                  if (normalizedId.includes('@radix-ui')) {
                    return 'radix-ui';
                  }
                  if (normalizedId.includes('framer-motion')) {
                    return 'framer-motion';
                  }
                  if (
                    normalizedId.includes('node_modules/highlight.js') ||
                    normalizedId.includes('node_modules/lowlight')
                  ) {
                    return 'markdown_highlight';
                  }
                  if (
                    normalizedId.includes('katex') ||
                    normalizedId.includes('node_modules/katex')
                  ) {
                    return 'math-katex';
                  }
                  if (normalizedId.includes('node_modules/hast-util-raw')) {
                    return 'markdown_large';
                  }
                  if (
                    QUERY_DEVTOOLS_CHUNK_MODULES.some((moduleName) =>
                      normalizedId.includes(moduleName),
                    )
                  ) {
                    return 'query-devtools';
                  }
                  if (normalizedId.includes('@tanstack')) {
                    return 'tanstack-vendor';
                  }
                  if (normalizedId.includes('@headlessui')) {
                    return 'headlessui';
                  }

                  if (normalizedId.includes('@icons-pack/react-simple-icons/icons/')) {
                    return null;
                  }

                  /** Reached only through `import()`: without a chunk of their own the catch-all
                   *  below would put them in `vendor`, which every page loads at boot. */
                  if (normalizedId.includes('/@mcp-ui/')) {
                    return 'mcp-ui';
                  }
                  if (normalizedId.includes('/@modelcontextprotocol/')) {
                    return 'mcp-apps';
                  }
                  if (/\/(?:html-to-image|export-from-json|downloadjs)\//.test(normalizedId)) {
                    return 'export-tools';
                  }

                  // Everything else falls into a generic vendor chunk.
                  return 'vendor';
                }
                if (normalizedId.includes('/src/polyfills/')) {
                  return 'polyfills';
                }
                // Keep lazy-loaded locale files in one chunk per locale.
                const localeMatch = normalizedId.match(
                  /\/src\/locales\/([^/]+)\/translation\.json$/,
                );
                if (localeMatch) {
                  return localeMatch[1] === 'en' ? null : `locale-${localeMatch[1]}`;
                }
                // Let Rolldown decide automatically for any other files.
                return null;
              },
            },
            /**
             * Loaded when a ClickHouse tool's card is opened. It has to come after the catch-all: a
             * group takes the dependencies of its modules too, and ahead of it this one captured
             * React, so boot loaded all of Click UI.
             */
            {
              name: 'click-ui',
              test: CLICK_UI_PACKAGES,
            },
            /**
             * `@librechat/chat` ships one file per module so the message list, which it loads
             * through `import()`, can stay out of boot. Left alone, Rolldown gives each module
             * a boot chunk shares with a different set of lazy chunks its own small file; this
             * folds the ones every page loads back into one. `$initial` is decided on the
             * import graph before tree-shaking, and the entry files re-export the message list,
             * so the entries and the list's own modules are left out of the test.
             */
            {
              name: 'chat-boot',
              test: /packages[\\/]chat[\\/]dist[\\/](?!(?:components|react|index)\.mjs$|components[\\/](?:messages|pane[\\/]messages)[\\/.])/,
              tags: ['$initial'],
            },
          ],
        },
        entryFileNames: 'assets/[name].[hash].js',
        chunkFileNames: 'assets/[name].[hash].js',
        assetFileNames: (assetInfo) => {
          if (assetInfo.names?.[0] && /\.(woff|woff2|eot|ttf|otf)$/.test(assetInfo.names[0])) {
            return 'assets/fonts/[name][extname]';
          }
          return 'assets/[name].[hash][extname]';
        },
      },
      /**
       * Ignore "use client" warning since we are not using SSR
       * @see {@link https://github.com/TanStack/query/pull/5161#issuecomment-1477389761 Preserve 'use client' directives TanStack/query#5161}
       */
      onwarn(warning, warn) {
        if (warning.message.includes('Error when using sourcemap')) {
          return;
        }
        warn(warning);
      },
    },
    chunkSizeWarningLimit: 1500,
  },
  resolve: {
    alias: {
      '~': path.join(import.meta.dirname, 'src/'),
      'micromark-extension-math': 'micromark-extension-llm-math',
    },
  },
}));

/**
 * Writes the deployment-theme cache version into the boot script's check, the same value
 * `themeCache.ts` stamps on the entries it stores, so a role added to the registry retires
 * every entry stored before it without anyone remembering to bump a number. It also emits
 * the bundled themes resolved for the boot script, which the server embeds in a first visit.
 */
export function themeCacheVersion(): Plugin {
  return {
    name: 'theme-cache-version',
    transformIndexHtml: injectThemeCacheVersion,
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: THEME_BOOT_FILE,
        source: JSON.stringify(bundledThemeBoot()),
      });
    },
  };
}

/**
 * The shell's loading indicator announces itself before i18n loads, so the build inlines each
 * locale's `com_ui_loading` and the boot script picks the one for the language it detected.
 */
export function bootLoadingLabels(): Plugin {
  return {
    name: 'boot-loading-labels',
    transformIndexHtml: (html) =>
      html.replace(
        "'__BOOT_LOADING_LABELS__'",
        JSON.stringify(readLoadingLabels()).replace(/</g, '\\u003c'),
      ),
  };
}

function readLoadingLabels(): Record<string, string> {
  const localesDir = path.join(import.meta.dirname, 'src/locales');
  const labelOf = (locale: string): string | undefined => {
    const file = path.join(localesDir, locale, 'translation.json');
    const label = fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, 'utf8')).com_ui_loading
      : undefined;
    return typeof label === 'string' ? label : undefined;
  };
  const english = labelOf('en') ?? 'Loading...';
  /* Every key the app's `resolveLocale` accepts, exact or alias, mapped through it, so the
     shell announces the locale the app is about to load (`zh-tw` is Traditional, `pt` is
     European Portuguese). The shell falls back to the base language, then to English. */
  const labels: Record<string, string> = {};
  for (const key of [
    ...supportedLocales.map((locale) => locale.toLowerCase()),
    ...Object.keys(localeAliases),
  ]) {
    labels[key] = labelOf(resolveLocale(key)) ?? english;
  }
  return labels;
}

/**
 * Libraries the app reaches only through `import()`. A chunk rule that captures one into a boot
 * chunk, or captures a boot module into a lazy chunk, ships it to every page without any build
 * error: it happened to the query devtools, KaTeX, highlight.js and Sentry. The guard fails the
 * build instead. It goes by the innermost package, because an install may nest a small dependency
 * that boot also uses inside a lazy library's folder.
 */
const LAZY_ONLY_PACKAGES =
  /\/node_modules\/(?:@sentry|@hyperdx|@opentelemetry|katex|rehype-katex|highlight\.js|lowlight|rehype-highlight|mermaid|@codesandbox|@tanstack\/react-query-devtools|superjson|@mcp-ui|@clickhouse\/click-ui|html-to-image|heic-to|monaco-editor)\/(?!(?:.*\/)?node_modules\/)/;

/**
 * App modules that only message surfaces load. A static import of a barrel that registers them
 * (the message parts barrel registers the full markdown renderer) puts them on every page.
 */
const LAZY_ONLY_MODULES =
  /\/client\/src\/components\/(?:Chat\/Messages\/Content\/(?:Markdown|ContentParts|Parts\/renderers)\.tsx|Chat\/Messages\/hosts\.ts)$/;

export function lazyChunkGuard(): Plugin {
  return {
    name: 'lazy-chunk-guard',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks = new Map<string, Rollup.OutputChunk>();
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk') {
          chunks.set(output.fileName, output);
        }
      }
      /* Everything these chunks load before any `import()`: their static import closure. */
      const closure = (picks: (chunk: Rollup.OutputChunk) => boolean): Set<string> => {
        const loaded = new Set<string>();
        const pending = [...chunks.values()].filter(picks).map((chunk) => chunk.fileName);
        while (pending.length > 0) {
          const fileName = pending.pop() as string;
          if (loaded.has(fileName)) {
            continue;
          }
          loaded.add(fileName);
          pending.push(...(chunks.get(fileName)?.imports ?? []));
        }
        return loaded;
      };
      const holds = (chunk: Rollup.OutputChunk | undefined, name: string): boolean =>
        chunk?.moduleIds.some((id) => id.replace(/\\/g, '/').includes(`/node_modules/${name}/`)) ===
        true;
      const boot = closure((chunk) => chunk.isEntry);
      const leaks: string[] = [];
      /* Where an operator turned telemetry on, every page loads it, so it counts as boot here. */
      for (const fileName of closure((chunk) => holds(chunk, '@hyperdx/otel-web'))) {
        if (holds(chunks.get(fileName), '@modelcontextprotocol')) {
          leaks.push(`@modelcontextprotocol in ${fileName}, loaded by telemetry`);
        }
      }
      for (const fileName of boot) {
        for (const id of chunks.get(fileName)?.moduleIds ?? []) {
          const path = id.replace(/\\/g, '/');
          const match = path.match(LAZY_ONLY_PACKAGES);
          if (match) {
            leaks.push(`${match[0].slice(14, -1)} in ${fileName}`);
          }
          const module = path.match(LAZY_ONLY_MODULES);
          if (module) {
            leaks.push(`${module[0].slice(1)} in ${fileName}`);
          }
        }
      }
      if (leaks.length > 0) {
        this.error(
          `Lazy-only libraries or modules reached by static imports at boot: ${[...new Set(leaks)].join(', ')}. ` +
            'A chunk rule in vite.config.ts probably grouped them with code the boot path imports.',
        );
      }
    },
  };
}

interface SourcemapExclude {
  excludeNodeModules?: boolean;
}

export function sourcemapExclude(opts?: SourcemapExclude): Plugin {
  return {
    name: 'sourcemap-exclude',
    transform(code: string, id: string) {
      if (opts?.excludeNodeModules && id.includes('node_modules')) {
        return {
          code,
          // https://github.com/rollup/rollup/blob/master/docs/plugin-development/index.md#source-code-transformations
          map: { mappings: '' },
        };
      }
    },
  };
}

/**
 * Production builds set `publicDir: false`, so nothing under public/ reaches dist on its
 * own. This copies what the server actually has to serve: all of public/assets (the PWA
 * icons plus the endpoint, tool and language logos referenced at runtime) and robots.txt.
 * The font files live in the component library (`packages/client/src/theme/fonts`) and are
 * emitted as bundle assets through the `@font-face` rules `tokens.css` imports, so only their
 * licence texts are copied, next to them in assets/fonts: the SIL OFL lets a font be
 * redistributed only with its licence.
 *
 * The copy MUST happen inside the build. vite-plugin-pwa globs dist/ for
 * `workbox.globPatterns` from its `closeBundle` hook, which runs after every plugin's
 * `writeBundle`, so copying here is what lets the `assets/*.png` icon patterns match. An
 * `npm run build && node scripts/post-build.cjs` chain cannot: it runs after the service
 * worker has already been generated, so the icons were silently absent from the precache
 * manifest.
 */
export function copyPublicAssets(): Plugin {
  const publicDir = path.resolve(import.meta.dirname, 'public');
  const fontsDir = path.resolve(import.meta.dirname, '../packages/client/src/theme/fonts');
  let outDir = path.resolve(import.meta.dirname, 'dist');
  return {
    name: 'copy-public-assets',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async writeBundle() {
      await fs.promises.cp(path.join(publicDir, 'assets'), path.join(outDir, 'assets'), {
        recursive: true,
      });
      await fs.promises.copyFile(
        path.join(publicDir, 'robots.txt'),
        path.join(outDir, 'robots.txt'),
      );
      const licences = (await fs.promises.readdir(fontsDir)).filter((name) =>
        name.endsWith('.txt'),
      );
      await fs.promises.mkdir(path.join(outDir, 'assets', 'fonts'), { recursive: true });
      await Promise.all(
        licences.map((name) =>
          fs.promises.copyFile(
            path.join(fontsDir, name),
            path.join(outDir, 'assets', 'fonts', name),
          ),
        ),
      );
    },
  };
}
