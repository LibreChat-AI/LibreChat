import { existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '../../..');

/** The workspaces the sources import from their builds, with a file each build writes. */
const builds = [
  ['packages/data-provider/dist/index.mjs', 'build:data-provider'],
  ['packages/client/dist/tokens.css', 'build:client-package'],
];

/** Builds a workspace a clean checkout has not built yet. A build that exists is left as it is. */
export function prepare(): void {
  for (const [file, script] of builds) {
    if (existsSync(join(ROOT, file))) continue;
    console.log(`Building once: npm run ${script}`);
    execSync(`npm run ${script}`, { cwd: ROOT, stdio: 'inherit' });
  }
}
