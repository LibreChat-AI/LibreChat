/**
 * Guard specs and the CI triggers they depend on.
 *
 * backend-review.yml and frontend-review.yml start only when a path in their filters changes. A
 * spec that reads a repository file with `fs` can be broken by a change its workspace's filters
 * do not cover, and nothing in the spec's imports shows it. `.github/guard-specs.json` lists
 * every such spec with the paths it reads, and guard-specs.test.mjs fails when a workflow would
 * not start for one of those paths.
 */
import { readFileSync } from 'node:fs';

export const MANIFEST_PATH = '.github/guard-specs.json';
const MANIFEST_URL = new URL('../guard-specs.json', import.meta.url);

/** A spec file, by the suffixes jest matches in the gated workspaces. */
export const SPEC_FILE = /\.(?:spec|test)\.[cm]?[jt]sx?$/;

/**
 * What marks a spec as reading the repository: a filesystem read or walk, together with a path
 * anchored at the spec's own location or the working directory. A spec that only uses temp
 * directories has no anchor; one that only imports has no read.
 */
const FS_READ =
  /\b(?:read(?:File|dir)(?:Sync)?|opendir(?:Sync)?|createReadStream|glob(?:Sync)?|globby)\s*\(/;
const REPO_ANCHOR =
  /__dirname|__filename|process\.cwd\(\)|import\.meta\.(?:url|dirname|filename)|require\.resolve/;

export const readsRepository = (source) => FS_READ.test(source) && REPO_ANCHOR.test(source);

/** Plain repository-relative paths only: no spaces, globs or `..`. */
const SAFE_PATH = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/?$/;
const isSafePath = (path) =>
  typeof path === 'string' && SAFE_PATH.test(path) && !path.split('/').includes('..');

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseManifest(text) {
  const { guards, exempt = {} } = JSON.parse(text);
  if (!isRecord(guards) || !isRecord(exempt)) {
    throw new Error(`${MANIFEST_PATH}: "guards" and "exempt" must be objects`);
  }
  for (const [spec, scans] of Object.entries(guards)) {
    if (!isSafePath(spec) || !SPEC_FILE.test(spec)) {
      throw new Error(`${MANIFEST_PATH}: guard is not a plain spec path: ${spec}`);
    }
    if (!Array.isArray(scans) || scans.length === 0 || !scans.every(isSafePath)) {
      throw new Error(`${MANIFEST_PATH}: ${spec} must list the repository paths it reads`);
    }
    if (spec in exempt) {
      throw new Error(`${MANIFEST_PATH}: ${spec} is both a guard and exempt`);
    }
  }
  for (const [spec, reason] of Object.entries(exempt)) {
    if (!isSafePath(spec) || typeof reason !== 'string' || reason.trim() === '') {
      throw new Error(`${MANIFEST_PATH}: exempt spec needs a plain path and a reason: ${spec}`);
    }
  }
  return { guards, exempt };
}

export const loadManifest = () => parseManifest(readFileSync(MANIFEST_URL, 'utf8'));
