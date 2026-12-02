import { join, relative, resolve, sep } from 'node:path';
import { readdirSync, readFileSync, statSync } from 'node:fs';

const EVENTS = __dirname;
const SRC = resolve(EVENTS, '../..');
/** The one file that lists providers, and so the one that may import from their folders. */
const REGISTRY = join(EVENTS, 'providers.ts');
/** Code outside the events folder that makes connections to whichever provider is listed. */
const OUTSIDE = [join(SRC, 'admin', 'connections.ts')];

const SPEC = /\.(?:spec|test)\.ts$/;
const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;

/** Every folder directly under the events folder is one provider's own. */
const folders = readdirSync(EVENTS).filter((name) => statSync(join(EVENTS, name)).isDirectory());

/** The provider folder a specifier resolves into from `file`, or `undefined`. */
function reaches(file: string, specifier: string): string | undefined {
  let target: string;
  if (specifier.startsWith('~/')) {
    target = join(SRC, specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    target = resolve(file, '..', specifier);
  } else {
    return undefined;
  }
  const [first] = relative(EVENTS, target).split(sep);
  return folders.includes(first) ? first : undefined;
}

function imports(file: string): string[] {
  return Array.from(readFileSync(file, 'utf8').matchAll(IMPORT), (match) => match[1]);
}

/** `file: specifier` for every import of `file` that lands in a provider's folder. */
function crossings(file: string): string[] {
  return imports(file)
    .filter((specifier) => reaches(file, specifier) != null)
    .map((specifier) => `${relative(SRC, file)}: ${specifier}`);
}

describe('the provider boundary', () => {
  const core = readdirSync(EVENTS)
    .filter((name) => name.endsWith('.ts') && !SPEC.test(name))
    .map((name) => join(EVENTS, name));

  it('has a folder for GitHub, so there is something to keep out of', () => {
    expect(folders).toContain('github');
    expect(core.length).toBeGreaterThan(10);
  });

  it('lets only the registry import from a provider folder', () => {
    const crossed = [...core, ...OUTSIDE]
      .filter((file) => file !== REGISTRY)
      .flatMap((file) => crossings(file));
    expect(crossed).toEqual([]);
  });

  it('has the registry import from every provider folder, and from nowhere else in one', () => {
    const reached = new Set(imports(REGISTRY).map((specifier) => reaches(REGISTRY, specifier)));
    reached.delete(undefined);
    expect([...reached].sort()).toEqual([...folders].sort());
  });

  it('would catch each way a file can reach into a provider folder', () => {
    const file = join(EVENTS, 'route.ts');
    for (const specifier of [
      './github/app',
      './github',
      '~/agents/events/github/provider',
      '../events/github/app',
    ]) {
      expect(reaches(file, specifier)).toBe('github');
    }
    for (const specifier of ['./provider', './providers', '~/pulls/github', 'node:crypto']) {
      expect(reaches(file, specifier)).toBeUndefined();
    }
    expect(reaches(OUTSIDE[0], '~/agents/events/github/app')).toBe('github');
    expect(reaches(OUTSIDE[0], '~/agents/events/providers')).toBeUndefined();
  });
});
