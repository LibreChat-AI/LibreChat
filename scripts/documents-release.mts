/**
 * Decides whether `.github/workflows/documents.yml` publishes, and as which version.
 *
 * The package is a build of code that changes with the server and its libraries, so nobody bumps
 * its patch number by hand: a build that differs from the newest release becomes the next patch.
 * The committed version sets the series. Raise its minor number when the job or result format
 * changes.
 *
 * Usage, after `npm run build:documents`:
 *   node scripts/documents-release.mts  # stamps the version, writes `ready` to GITHUB_OUTPUT
 */
import path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';

export interface Input {
  /** The version in the committed manifest. */
  committed: string;
  /** Every version on npm, or `null` when the package was never published. */
  published: string[] | null;
  /** Whether the build differs from a published version. Asked at most once. */
  differs: (version: string) => Promise<boolean>;
}

interface Registry {
  versions: Record<string, { dist: { tarball: string } }>;
}

const DIRECTORY = path.resolve(import.meta.dirname, '../packages/api/documents');
const MANIFEST = path.join(DIRECTORY, 'package.json');

function parse(version: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** The version to publish, or the reason there is none. */
export async function plan({
  committed,
  published,
  differs,
}: Input): Promise<{ version: string } | { reason: string }> {
  const series = parse(committed);
  if (!series) throw new Error(`Not a release version: ${committed}`);
  if (!published) return { reason: 'The first publish must be done by a maintainer.' };
  const [major, minor] = series;
  let latest = -1;
  for (const entry of published) {
    const version = parse(entry);
    if (version?.[0] === major && version[1] === minor) latest = Math.max(latest, version[2]);
  }
  if (latest < 0) return { version: committed };
  const newest = `${major}.${minor}.${latest}`;
  return (await differs(newest))
    ? { version: `${major}.${minor}.${latest + 1}` }
    : { reason: `The build equals ${newest}.` };
}

const list = (directory: string): string[] =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
    .sort();

/** Whether two directories hold other files, or files with other content. */
export function differ(a: string, b: string): boolean {
  const names = list(a);
  return (
    names.join('\n') !== list(b).join('\n') ||
    names.some((name) => !readFileSync(path.join(a, name)).equals(readFileSync(path.join(b, name))))
  );
}

async function get(url: string): Promise<Response | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

async function main(): Promise<void> {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { name: string; version: string };
  const response = await get(`https://registry.npmjs.org/${manifest.name.replace('/', '%2f')}`);
  const registry = response && ((await response.json()) as Registry);
  const result = await plan({
    committed: manifest.version,
    published: registry && Object.keys(registry.versions),
    async differs(version) {
      const tarball = registry && (await get(registry.versions[version].dist.tarball));
      if (!tarball) throw new Error(`Could not download ${manifest.name}@${version}`);
      const scratch = mkdtempSync(path.join(tmpdir(), 'documents-release-'));
      try {
        writeFileSync(path.join(scratch, 'package.tgz'), Buffer.from(await tarball.arrayBuffer()));
        execFileSync('tar', ['-xzf', 'package.tgz'], { cwd: scratch });
        return differ(path.join(DIRECTORY, 'dist'), path.join(scratch, 'package/dist'));
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  });
  if ('reason' in result) {
    console.log(`Nothing to publish. ${result.reason}`);
    return;
  }
  const { version } = result;
  console.log(`Publishing ${manifest.name}@${version}.`);
  const output = process.env.GITHUB_OUTPUT;
  if (!output) throw new Error('GITHUB_OUTPUT is not set');
  writeFileSync(MANIFEST, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
  appendFileSync(output, 'ready=true\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
