import { dirname, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { globSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ESLint hashes the resolved config, but not plugin implementations or
// configuration read separately by Prettier.
function cacheLocation() {
  const inputs = [
    'eslint.config.mjs',
    'eslint-suppressions.json',
    'scripts/eslint/**/*.mjs',
    'package.json',
    'package-lock.json',
    'node_modules/.package-lock.json',
    'node_modules/{eslint-plugin-*,@typescript-eslint/eslint-plugin,@shadcn/lint}/package.json',
    'node_modules/{eslint-plugin-*,@typescript-eslint/eslint-plugin}/{*.js,lib/**/*.js,dist/**/*.js}',
    '.prettierrc',
    'client/tailwind.config.cjs',
    'packages/client/tailwind.*.cjs',
    '{client,api,packages/*}/{package,tsconfig*}.json',
    '.prettierignore',
  ];
  const hash = createHash('sha256');
  for (const file of globSync(inputs).sort()) {
    hash.update(file).update('\0').update(readFileSync(file)).update('\0');
  }
  return `node_modules/.cache/eslint-${hash.digest('hex')}`;
}

const args = process.argv.slice(2);
// The design plugin writes contract warnings directly to stderr. Cache hits
// would hide those warnings, so leave UI, mixed lists and globs uncached.
const files = args.slice(args.indexOf('--') + 1).filter((arg) => !arg.startsWith('-'));
function backend(file) {
  const path = relative(process.cwd(), file).split(sep).join('/');
  return (
    /^(api|packages\/(api|data-provider|data-schemas))\//.test(path) &&
    statSync(file, { throwIfNoEntry: false })?.isFile()
  );
}

if (!process.env.CI && !args.includes('--no-cache') && files.length && files.every(backend)) {
  args.unshift('--cache', '--cache-strategy', 'content', '--cache-location', cacheLocation());
}
const root = dirname(fileURLToPath(import.meta.resolve('eslint/package.json')));
const result = spawnSync(process.execPath, [resolve(root, 'bin/eslint.js'), ...args], {
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
