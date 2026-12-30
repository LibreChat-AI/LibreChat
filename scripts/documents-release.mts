/**
 * Decides whether `.github/workflows/documents.yml` publishes, and as which version, and publishes.
 *
 * The package is a build of code that changes with the server and its libraries, so nobody bumps
 * its patch number by hand: a build that differs from the newest release becomes the next patch.
 * The committed version sets the series. Raise its minor number when the job or result format
 * changes.
 *
 * Usage, after `npm run build:documents`:
 *   node scripts/documents-release.mts  # stamps the version, writes `ready` to GITHUB_OUTPUT
 *   node scripts/documents-release.mts publish <tarball>
 */
import path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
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

export interface Npm {
  /** Publishes a directory. Returns what npm said when it refused. */
  publish: (directory: string) => string | undefined;
  /** The tarball of a published version. */
  download: (version: string) => Promise<Buffer>;
}

interface Manifest {
  name: string;
  version: string;
  /** The commit it was built from. */
  gitHead?: string;
}

const REGISTRY = 'https://registry.npmjs.org';
const TRIES = 3;

const DIRECTORY = path.resolve(import.meta.dirname, '../packages/api/documents');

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

/** Whether npm refused only because the version exists, or is about to. */
export const isTaken = (refusal: string): boolean =>
  /cannot publish over (the )?previously (published|staged) version/i.test(refusal);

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

const readManifest = (directory: string): Manifest =>
  JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));

const writeManifest = (directory: string, manifest: Manifest): void =>
  writeFileSync(path.join(directory, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

/** Unpacks a package for as long as `use` runs. */
async function unpack<T>(tarball: Buffer, use: (directory: string) => T | Promise<T>): Promise<T> {
  const scratch = mkdtempSync(path.join(tmpdir(), 'documents-release-'));
  try {
    writeFileSync(path.join(scratch, 'package.tgz'), tarball);
    execFileSync('tar', ['-xzf', 'package.tgz'], { cwd: scratch });
    return await use(path.join(scratch, 'package'));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const sameBuild = (ours: string, theirs: string): boolean => {
  const { gitHead } = readManifest(ours);
  return (
    (gitHead !== undefined && gitHead === readManifest(theirs).gitHead) ||
    !differ(path.join(ours, 'dist'), path.join(theirs, 'dist'))
  );
};

/**
 * Publishes the package, under the next number if another run took this one in the meantime.
 * Returns the version that holds this build, which may be the one of the other run.
 */
export async function publish(tarball: Buffer, npm: Npm): Promise<string> {
  return unpack(tarball, async (directory) => {
    const manifest = readManifest(directory);
    const [major, minor, patch] = parse(manifest.version) ?? [];
    if (patch === undefined) throw new Error(`Not a release version: ${manifest.version}`);
    for (let next = patch; next < patch + TRIES; next++) {
      const version = `${major}.${minor}.${next}`;
      writeManifest(directory, { ...manifest, version });
      const refusal = npm.publish(directory);
      if (refusal === undefined) return version;
      if (!isTaken(refusal)) throw new Error(`npm refused ${version}`);
      const theirs = await npm.download(version);
      if (await unpack(theirs, (other) => sameBuild(directory, other))) return version;
    }
    throw new Error(`npm has the ${TRIES} versions from ${manifest.version} on`);
  });
}

async function get(url: string): Promise<Response | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

const address = (name: string, version: string): string =>
  `${REGISTRY}/${name}/-/${path.posix.basename(name)}-${version}.tgz`;

/** A version that npm just took can take a moment to appear. */
async function download(name: string, version: string): Promise<Buffer> {
  for (let tries = 1; tries <= 6; tries++) {
    const response = await get(address(name, version));
    if (response) return Buffer.from(await response.arrayBuffer());
    await wait(10_000);
  }
  throw new Error(`Could not download ${name}@${version}`);
}

async function choose(): Promise<void> {
  const manifest = readManifest(DIRECTORY);
  /* Without `write`, npm's cache may answer with a list that is up to five minutes old. */
  const response = await get(`${REGISTRY}/${manifest.name.replace('/', '%2f')}?write=true`);
  const registry = response && ((await response.json()) as { versions: Record<string, unknown> });
  const result = await plan({
    committed: manifest.version,
    published: registry && Object.keys(registry.versions),
    differs: async (version) =>
      unpack(await download(manifest.name, version), (theirs) =>
        differ(path.join(DIRECTORY, 'dist'), path.join(theirs, 'dist')),
      ),
  });
  if ('reason' in result) {
    console.log(`Nothing to publish. ${result.reason}`);
    return;
  }
  const { version } = result;
  console.log(`Publishing ${manifest.name}@${version}.`);
  const output = process.env.GITHUB_OUTPUT;
  if (!output) throw new Error('GITHUB_OUTPUT is not set');
  writeManifest(DIRECTORY, { ...manifest, version, gitHead: process.env.GITHUB_SHA });
  appendFileSync(output, 'ready=true\n');
}

async function main([command, tarball]: string[]): Promise<void> {
  if (command === undefined) return choose();
  if (command !== 'publish' || !tarball) throw new Error('Usage: publish <tarball>');
  const { name } = readManifest(DIRECTORY);
  const version = await publish(readFileSync(tarball), {
    download: (taken) => download(name, taken),
    publish(directory) {
      const args = ['publish', '--access', 'public', '--provenance'];
      const { status, stderr, error } = spawnSync('npm', args, {
        cwd: directory,
        encoding: 'utf8',
        stdio: ['ignore', 'inherit', 'pipe'],
      });
      if (error) throw error;
      process.stderr.write(stderr);
      return status === 0 ? undefined : stderr;
    },
  });
  console.log(`npm has this build as ${name}@${version}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  await main(process.argv.slice(2));
