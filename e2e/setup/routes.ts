import fs from 'fs';
import path from 'path';

/**
 * What a spec must not do itself once one of its route handlers calls `route.fetch()`, because
 * `specs/mock/fixtures.ts` does it without failing the test over a handler still running (see
 * "Route handlers that fetch" in `e2e/README.md`).
 */
const RULES: ReadonlyArray<{ breaks: (source: string) => boolean; reason: string }> = [
  {
    breaks: (source) => /import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*'@playwright\/test'/.test(source),
    reason: "takes `test` from '@playwright/test', not from the fixtures",
  },
  {
    breaks: (source) => /\.unroute\(/.test(source),
    reason: 'removes a route with `page.unroute()`, not with `unroute()`',
  },
  {
    breaks: (source) =>
      [...source.matchAll(/\b(\w+)\s*=\s*await\s+[\w.]+\.newContext\(/g)].some(([, name]) =>
        new RegExp(`\\b${name}\\.close\\(`).test(source),
      ),
    reason: 'closes a context it opened with `context.close()`, not with `closeContext()`',
  },
];

const FETCHES = /\b\w*[rR]oute\.fetch\(/;
/** Value imports only: a type import runs none of the module it names. */
const LOCAL_IMPORT = /(?:import|export)\s+(?!type\b)[^;]*?from\s*'(\.[^']+)'/g;

/** `file` and every local module it loads, directly or through another one, with their source. */
function modules(file: string, read: (file: string) => string): Map<string, string> {
  const found = new Map<string, string>();
  const pending = [file];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (found.has(next)) {
      continue;
    }
    const source = read(next);
    found.set(next, source);
    for (const [, specifier] of source.matchAll(LOCAL_IMPORT)) {
      const target = `${path.resolve(path.dirname(next), specifier)}.ts`;
      if (fs.existsSync(target)) {
        pending.push(target);
      }
    }
  }
  return found;
}

/**
 * One line per rule broken by a spec under `testDir` that fetches in a route handler, its own or
 * one from a helper it imports.
 */
export function unguardedRoutes(testDir: string): string[] {
  const sources = new Map<string, string>();
  const read = (file: string) => {
    const source = sources.get(file) ?? fs.readFileSync(file, 'utf8');
    sources.set(file, source);
    return source;
  };
  return fs
    .readdirSync(testDir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.spec.ts'))
    .sort()
    .flatMap((file) => {
      const spec = path.join(testDir, file);
      const loaded = modules(spec, read);
      /** The fixtures only describe `route.fetch()`. */
      loaded.delete(path.join(testDir, 'fixtures.ts'));
      if (![...loaded.values()].some((source) => FETCHES.test(source))) {
        return [];
      }
      return RULES.filter(({ breaks }) => breaks(read(spec))).map(
        ({ reason }) => `${file.split(path.sep).join('/')} ${reason}`,
      );
    });
}
