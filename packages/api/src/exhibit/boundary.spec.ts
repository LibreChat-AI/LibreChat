import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

/** Each `import` or `export … from` that is left after compiling, so none that has only types. */
const IMPORT = /^(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?'([^']+)';/gm;

/** Every file of this module that the given one loads, and the packages that those load. */
function loadedBy(start: string): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const follow = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const [, from] of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      if (!from.startsWith('.')) {
        packages.add(from);
        continue;
      }
      const target = path.resolve(path.dirname(file), from);
      follow([`${target}.ts`, path.join(target, 'index.ts')].find(existsSync) ?? target);
    }
  };
  follow(path.join(__dirname, start));
  return {
    files: Array.from(files, (file) => path.relative(__dirname, file).replace(/\\/g, '/')),
    packages: [...packages],
  };
}

const PARSERS = ['acorn', 'saxes', 'parse5'];
const ARCHIVES = /zip|^tar|unrar|yauzl|yazl|archive|libarchive/;

describe('what reads the content of an artifact', () => {
  it('parses it only in the process that a check may be ended with', () => {
    const worker = loadedBy('worker.ts');
    expect(worker.packages).toEqual(expect.arrayContaining(PARSERS));
    const server = loadedBy('index.ts');
    expect(server.files).toEqual(expect.arrayContaining(['checker.ts', 'tools/write.ts']));
    expect(server.packages.filter((name) => PARSERS.includes(name))).toEqual([]);
    expect(server.files).not.toContain('draft.ts');
  });

  it('never unpacks an archive', () => {
    const packages = ['index.ts', 'worker.ts'].flatMap((start) => loadedBy(start).packages);
    expect(packages.filter((name) => ARCHIVES.test(name))).toEqual([]);
  });
});
