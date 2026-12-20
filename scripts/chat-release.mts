/**
 * Decides what `.github/workflows/chat.yml` publishes, and under which npm tag.
 *
 * `main` publishes `X.Y.Z-next.N` as it is committed, under `next`. npm accepts a version once, so
 * `dev` cannot publish that version first: the same bump goes out there as `X.Y.Z-dev.N`, under
 * `dev`. The rename exists only in the CI checkout that is packed.
 *
 * Usage, with GITHUB_REF set to the branch being published:
 *   node scripts/chat-release.mts plan   # writes `ready`, `tag` and `previous` to GITHUB_OUTPUT
 *   node scripts/chat-release.mts stamp  # renames the checkout's version to the one `plan` chose
 */
import { pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

export type Tag = 'dev' | 'next';

export interface Plan {
  tag: Tag;
  version: string;
  /** The version or dist-tag the packed-host check upgrades from. */
  previous: string;
}

export interface Input {
  tag: Tag;
  /** The version committed in `packages/chat/package.json`. */
  source: string;
  /** The version committed before the push, or `undefined` when the workflow was dispatched. */
  before: () => string | undefined;
  /** Every version on npm, or `null` when the package was never published. */
  versions: () => string[] | null;
}

export interface Files {
  manifest: string;
  changelog: string;
}

const NAME = '@librechat/chat';
const MANIFEST = 'packages/chat/package.json';
const CHANGELOG = 'packages/chat/CHANGELOG.md';
const RELEASE = /^(\d+)\.(\d+)\.(\d+)-(dev|next)\.(\d+)$/;

export function tagFor(ref: string | undefined): Tag {
  if (ref === 'refs/heads/main') return 'next';
  if (ref === 'refs/heads/dev') return 'dev';
  throw new Error(`${NAME} publishes from main or dev only, not ${ref}`);
}

/** The version a committed one is published as, or `undefined` when it is not a prerelease. */
export function target(source: string, tag: Tag): string | undefined {
  const match = RELEASE.exec(source);
  if (match?.[4] !== 'next') return;
  const [, major, minor, patch, , build] = match;
  return `${major}.${minor}.${patch}-${tag}.${build}`;
}

/** Orders releases by number alone: semver puts every `dev` build below every `next` one. */
function compare(a: RegExpExecArray, b: RegExpExecArray): number {
  for (const part of [1, 2, 3, 5]) {
    const order = Number(a[part]) - Number(b[part]);
    if (order !== 0) return order;
  }
  return 0;
}

/**
 * The newest release numbered below `version`, from either tag, because a host on `dev` upgrades
 * from whichever came last. `next` wins a tie, and stands in when nothing is numbered below.
 */
export function previousTo(version: string, versions: string[]): string {
  const current = RELEASE.exec(version);
  if (!current) throw new Error(`Not a prerelease: ${version}`);
  let latest: RegExpExecArray | undefined;
  for (const entry of versions) {
    const match = RELEASE.exec(entry);
    if (!match || compare(match, current) >= 0) continue;
    const order = latest ? compare(match, latest) : 1;
    if (order > 0 || (order === 0 && match[4] === 'next')) latest = match;
  }
  return latest?.[0] ?? 'next';
}

/** What to publish, or the reason there is nothing to. Reads git and npm only when it has to. */
export function plan({ tag, source, before, versions }: Input): Plan | string {
  const version = target(source, tag);
  if (!version) return `${source} is not an X.Y.Z-next.N prerelease.`;
  if (source === before()) return `The push did not change the version, ${source}.`;
  const published = versions();
  if (!published) return 'The first publish must be done by a maintainer.';
  if (published.includes(version)) return `${version} is already on npm.`;
  return { tag, version, previous: tag === 'next' ? 'next' : previousTo(version, published) };
}

/** Reads `npm view <package> versions --json`. Only a missing package counts as unpublished. */
export function parseVersions(status: number | null, output: string): string[] | null {
  const data = JSON.parse(output) as { error?: { code?: string } } | string[];
  if (status === 0 && Array.isArray(data) && data.length > 0) return data;
  if (status !== 0 && !Array.isArray(data) && data.error?.code === 'E404') return null;
  throw new Error(`Could not read the published versions of ${NAME}`);
}

function versionIn(manifest: string): string {
  const { version } = JSON.parse(manifest) as { version?: string };
  if (!version) throw new Error(`${MANIFEST} has no version`);
  return version;
}

/**
 * Renames the version in the two files that carry it. `publishConfig.tag` changes too, so that
 * the packed manifest never names a tag other than the one it is published under.
 */
export function stamp({ manifest, changelog }: Files, tag: Tag): Files {
  const source = versionIn(manifest);
  const version = target(source, tag);
  if (!version) throw new Error(`Not a prerelease: ${source}`);
  const data = JSON.parse(manifest) as { publishConfig?: Record<string, string> };
  const renamed = { ...data, version, publishConfig: { ...data.publishConfig, tag } };
  return {
    manifest: `${JSON.stringify(renamed, null, 2)}\n`,
    changelog: changelog
      .split('\n')
      .map((line) => (line.trim() === `## ${source}` ? `## ${version}` : line))
      .join('\n'),
  };
}

function versionBefore(): string | undefined {
  const commit = process.env.BEFORE;
  if (!commit) return;
  return versionIn(execFileSync('git', ['show', `${commit}:${MANIFEST}`], { encoding: 'utf8' }));
}

function fetchVersions(): string[] | null {
  const result = spawnSync('npm', ['view', `${NAME}@next`, 'versions', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (result.error) throw result.error;
  return parseVersions(result.status, result.stdout);
}

function main(command: string | undefined): void {
  const tag = tagFor(process.env.GITHUB_REF);
  const manifest = readFileSync(MANIFEST, 'utf8');
  if (command === 'stamp') {
    const files = stamp({ manifest, changelog: readFileSync(CHANGELOG, 'utf8') }, tag);
    writeFileSync(MANIFEST, files.manifest);
    writeFileSync(CHANGELOG, files.changelog);
    return;
  }
  if (command !== 'plan') throw new Error('Usage: node scripts/chat-release.mts <plan|stamp>');
  const result = plan({
    tag,
    source: versionIn(manifest),
    before: versionBefore,
    versions: fetchVersions,
  });
  if (typeof result === 'string') {
    console.log(`Nothing to publish. ${result}`);
    return;
  }
  console.log(`Publishing ${result.version} on ${tag}, upgrading from ${result.previous}.`);
  const output = process.env.GITHUB_OUTPUT;
  if (!output) throw new Error('GITHUB_OUTPUT is not set');
  appendFileSync(output, `ready=true\ntag=${tag}\nprevious=${result.previous}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv[2]);
