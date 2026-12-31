import path from 'node:path';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { defineConfig } from 'tsdown';

const here = import.meta.dirname;
const pdfjs = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const PACKAGE = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/;
const LICENSE = /^(licen[cs]e|notice)/i;

/** Lists the libraries whose code the bundle carries, each with its own licence text. */
const licenses = {
  name: 'documents-licenses',
  generateBundle(_options, bundle) {
    const roots = new Set();
    for (const chunk of Object.values(bundle)) {
      for (const id of chunk.moduleIds ?? []) {
        const root = PACKAGE.exec(id.replace(/^\0/, ''))?.[1];
        if (root) roots.add(root);
      }
    }
    const entries = [...roots].map((root) => {
      const { name, version, license } = JSON.parse(
        readFileSync(path.join(root, 'package.json'), 'utf8'),
      );
      const texts = readdirSync(root)
        .filter((file) => LICENSE.test(file))
        .sort()
        .map((file) => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n').trim());
      return [`${name} ${version} (${license ?? 'see below'})`, ...texts].join('\n\n');
    });
    this.emitFile({
      type: 'asset',
      fileName: 'LICENSES.txt',
      source: `${[...new Set(entries)].sort().join(`\n\n${'-'.repeat(80)}\n\n`)}\n`,
    });
  },
};

/** Everything the parsers need, in files that run without `node_modules`. `pictures` needs `sharp`. */
export default defineConfig({
  cwd: path.dirname(here),
  entry: {
    worker: 'src/files/documents/worker.ts',
    'emf-thread': 'src/files/documents/emf-thread.ts',
    pictures: 'src/files/pictures/worker.ts',
  },
  format: ['cjs'],
  platform: 'node',
  target: 'node22',
  dts: false,
  minify: true,
  outDir: 'documents/dist',
  // The file names go into the published package, so that equal sources give equal packages.
  hash: false,
  alias: {
    '@librechat/data-schemas': path.join(here, 'logger.mjs'),
    // From source, unused modules are left out, the HTTP client among them.
    'librechat-data-provider': path.join(here, '../../data-provider/src/index.ts'),
  },
  // pdf.js draws with `@napi-rs/canvas` if it is there. Reading text and pages needs no drawing.
  // `sharp` is made of native libraries, so it is a dependency of the package.
  deps: { alwaysBundle: (id) => !/^(@napi-rs\/canvas|sharp$)/.test(id), onlyBundle: false },
  plugins: [licenses],
  // pdf.js opens these by name while it reads a PDF. They come with their licence.
  copy: [{ from: path.join(pdfjs, 'cmaps'), to: path.join(here, 'dist') }],
});
