/**
 * On Windows, Bun only writes `<name>.exe` to `node_modules/.bin`, but `npx` looks for `<name>`. It
 * then walks up the folders, and in a worktree it runs the tools of the main checkout. This adds the
 * file npx looks for, with the content that Git Bash needs.
 */
import { globSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const bins = ['node_modules', '*/node_modules', 'packages/*/node_modules'];

if (process.platform === 'win32') {
  for (const file of globSync(bins.map((dir) => `${dir}/.bin/*.exe`))) {
    const shim = `#!/bin/sh\nexec "$(dirname "$0")/${basename(file)}" "$@"\n`;
    writeFileSync(file.replace(/\.exe$/, ''), shim);
  }
}
