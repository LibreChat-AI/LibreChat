import { resolve } from 'node:path';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { git } from './changes.mts';

/** One night's range ends at this UTC hour, before the nightly run starts. */
const HOUR = 6;
const DAY = 86_400_000;

/** The latest 06:00 UTC that has passed. The range does not depend on when the run starts, so a
 * late start neither skips a merge nor tests one twice. */
export function boundary(now: Date): Date {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), HOUR);
  return new Date(today > now.getTime() ? today - DAY : today);
}

/** The branch as it stood at the last two boundaries. Both are the same commit when nothing
 * merged in between. */
export function range(ref: string, now = new Date(), cwd = process.cwd()) {
  const end = boundary(now).getTime();
  const tip = (time: number) => {
    const sha = git(
      ['rev-list', '-1', '--first-parent', `--min-age=${time / 1000}`, ref, '--'],
      cwd,
    ).trim();
    if (!sha) throw new Error(`${ref} has no commit by ${new Date(time).toISOString()}`);
    return sha;
  };
  return { base: tip(end - DAY), head: tip(end) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { base, head } = range('origin/dev');
  console.log(`Merges to dev in this range: ${base}...${head}`);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `base=${base}\nhead=${head}\n`);
}
