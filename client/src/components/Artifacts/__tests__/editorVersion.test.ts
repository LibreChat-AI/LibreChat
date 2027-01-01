import { readFileSync } from 'fs';

/** The app's types and the browser tests use the installed `monaco-editor`; people get the one
 *  the loader fetches. Apart, both pass on an editor nobody has. */
it('installs the monaco-editor version the loader asks for', () => {
  const loader = readFileSync(
    require.resolve('@monaco-editor/loader/lib/cjs/config/index.js'),
    'utf8',
  );
  const requested = /monaco-editor@([^/]+)\//.exec(loader)?.[1];
  const manifest = readFileSync(require.resolve('monaco-editor/package.json'), 'utf8');

  expect(requested).toBeDefined();
  expect(JSON.parse(manifest).version).toBe(requested);
});
