import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveWithinRoot } from './paths';

let base: string;
let root: string;

beforeEach(async () => {
  base = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-plugin-paths-')),
  );
  root = path.join(base, 'plugin');
  await fs.promises.mkdir(path.join(root, 'bin'), { recursive: true });
  await fs.promises.mkdir(path.join(base, 'other'));
});

afterEach(async () => {
  await fs.promises.rm(base, { recursive: true, force: true });
});

function link(target: string, relativePath: string): Promise<void> {
  return fs.promises.symlink(target, path.join(root, relativePath));
}

describe('resolveWithinRoot', () => {
  it('returns the place a path inside the package stands for', async () => {
    await fs.promises.writeFile(path.join(root, 'bin', 'tool'), '');
    await link('tool', 'bin/alias');
    await link('bin', 'programs');
    const tool = path.join(root, 'bin', 'tool');
    expect(await resolveWithinRoot(root, 'bin/tool')).toBe(tool);
    expect(await resolveWithinRoot(root, 'programs/alias')).toBe(tool);
  });

  it('accepts a path inside the package that does not exist yet', async () => {
    await link('../data', 'bin/data');
    expect(await resolveWithinRoot(root, 'bin/later')).toBe(path.join(root, 'bin', 'later'));
    expect(await resolveWithinRoot(root, 'bin/data/later')).toBe(path.join(root, 'data', 'later'));
  });

  it.each(['other', 'other/later', 'later/tool'])(
    'returns null for a path that resolves to %s beside the package',
    async (target) => {
      await link(path.join(base, target), 'bin/absolute');
      await link(path.join('..', '..', target), 'bin/relative');
      await link('relative', 'bin/chained');
      expect(await resolveWithinRoot(root, 'bin/absolute')).toBeNull();
      expect(await resolveWithinRoot(root, 'bin/relative')).toBeNull();
      expect(await resolveWithinRoot(root, 'bin/chained/leaf')).toBeNull();
    },
  );

  it('returns null for links that lead to each other', async () => {
    await link('second', 'bin/first');
    await link('first', 'bin/second');
    expect(await resolveWithinRoot(root, 'bin/first')).toBeNull();
  });
});
