import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { loadReaderBundle } from './reader';

describe('loadReaderBundle', () => {
  let directory: string;
  const write = (name: string, text: string): Promise<void> =>
    writeFile(path.join(directory, name), text);

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'reader-'));
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('finds the entry and reads only files that were built', async () => {
    const entry = { file: 'main-1.js', css: ['main-2.css'] };
    await write('manifest.json', JSON.stringify({ 'src/exhibit/reader/main.tsx': entry }));
    await write('main-1.js', 'run();');
    const bundle = await loadReaderBundle(directory);
    expect(bundle).toMatchObject({ entry: 'main-1.js', styles: ['main-2.css'] });
    expect((await bundle.read('main-1.js'))?.toString()).toBe('run();');
    for (const name of ['missing.js', '../package.json', '..%2Fx', '', '.']) {
      expect(await bundle.read(name)).toBeUndefined();
    }
  });

  it('fails without a build or without its entry', async () => {
    await expect(loadReaderBundle(directory)).rejects.toThrow('manifest.json');
    await write('manifest.json', '{}');
    await expect(loadReaderBundle(directory)).rejects.toThrow('no entry');
  });
});
