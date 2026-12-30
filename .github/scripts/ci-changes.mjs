#!/usr/bin/env node
/**
 * Workspace-graph PR change detector for backend-review.yml and frontend-review.yml.
 *
 * Reads the monorepo workspace dependency graph from root `package.json` and each
 * workspace `package.json`, loads `.github/guard-specs.json` for cross-workspace
 * filesystem guard specs, applies explicit path-level rules for direct cross-workspace
 * test imports, computes transitive dependents for a pull request diff, and emits
 * per-suite boolean outputs (`true`/`false`) to `GITHUB_OUTPUT`.
 *
 * Strictly fail-open: on push, merge_group, workflow_dispatch, root/shared/unknown
 * file changes, or any git/graph/manifest error, every suite output is `true`.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUTPUT_KEYS = Object.freeze([
  'api',
  'data_schemas',
  'packages_api',
  'golden',
  'chat',
  'client',
]);

const GUARD_SPECS_PATH = '.github/guard-specs.json';
/** Changing one of these affects the suite that runs it and nothing that depends on its workspace. */
const UNIT_TEST = /\.(?:spec|test)\.[cm]?[jt]sx?$/;
/** The recorded agent runs: read by the golden job, and type checked in the checks job. */
const GOLDEN = 'e2e/golden/';
/** Run by channel-gateway.yml; no suite here reads it. */
const DISCORD = 'e2e/discord/';
const INVALID_GUARD_PATH = /\s|[*?[\]{}$`\\]|(^|\/)\.\.(\/|$)|^\//;

/**
 * Direct cross-workspace test imports and non-guard-manifest filesystem reads that
 * workspace `package.json` manifests do not declare. Each rule maps a changed
 * target path to the workspace(s) whose test suite imports or reads it.
 */
export const CROSS_WORKSPACE_TEST_RULES = Object.freeze([
  // packages/api specs importing ~/api/server/utils/{staticCache,files} via Jest moduleNameMapper
  Object.freeze({
    match: /^api\/server\/utils\/staticCache(?:\.|\/|$)/,
    targets: Object.freeze(['packages/api']),
  }),
  Object.freeze({
    match: /^api\/server\/utils\/files(?:\.|\/|$)/,
    targets: Object.freeze(['packages/api']),
  }),
  // backend specs (packages/api & api) importing packages/chat/src/core/* protocol/transport helpers
  Object.freeze({
    match: /^packages\/chat\/(?:src\/core\/|package\.json$)/,
    targets: Object.freeze(['packages/api', 'api']),
  }),
  // api/server/controllers/agents/__tests__/hitlCheckpoint.e2e.spec.js importing client fixed stream
  Object.freeze({
    match:
      /^client\/src\/(?:components\/Automations\/fixed\/stream|data-provider\/SSE\/protocol)(?:\.|\/|$)/,
    targets: Object.freeze(['api']),
  }),
  // client/src/hooks/Chat/__tests__/turn.messageIds.spec.ts importing packages/api/src/middleware/messageIds
  Object.freeze({
    match:
      /^packages\/api\/src\/(?:middleware\/messageIds|utils\/message|langfuse\/trace)(?:\.|\/|$)/,
    targets: Object.freeze(['client']),
  }),
  // packages/chat locale and stylesheet tests reading client/src/{locales/,style.css,mobile.css}
  Object.freeze({
    match: /^client\/src\/(?:locales\/|style\.css$|mobile\.css$)/,
    targets: Object.freeze(['packages/chat']),
  }),
  // packages/api exhibit and mcp-apps specs referencing client/public/
  Object.freeze({
    match: /^client\/public\//,
    targets: Object.freeze(['packages/api']),
  }),
]);

export function allTrue(reason) {
  const result = { full: true, reason };
  for (const key of OUTPUT_KEYS) {
    result[key] = true;
  }
  return result;
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function expandWorkspacePatterns(repoRoot, patterns) {
  const dirs = new Set();
  for (const raw of patterns) {
    const pattern = String(raw).replace(/\/+$/, '');
    if (pattern.endsWith('/*')) {
      const parent = pattern.slice(0, -2);
      const absParent = join(repoRoot, parent);
      if (!existsSync(absParent)) {
        continue;
      }
      for (const entry of readdirSync(absParent, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const rel = `${parent}/${entry.name}`;
        if (existsSync(join(repoRoot, rel, 'package.json'))) {
          dirs.add(rel);
        }
      }
    } else if (existsSync(join(repoRoot, pattern, 'package.json'))) {
      dirs.add(pattern);
    }
  }
  return [...dirs].sort();
}

/**
 * Loads the workspace list and reverse dependency map (`workspaceDir -> Set<dependentDir>`)
 * from root `package.json` and each workspace's `package.json`.
 */
export function loadWorkspaceGraph(repoRoot) {
  const rootPkg = readJson(join(repoRoot, 'package.json'));
  let patterns = null;
  if (Array.isArray(rootPkg.workspaces)) {
    patterns = rootPkg.workspaces;
  } else if (Array.isArray(rootPkg.workspaces?.packages)) {
    patterns = rootPkg.workspaces.packages;
  }
  if (!patterns || patterns.length === 0) {
    throw new Error('root package.json defines no workspaces');
  }

  const workspaces = expandWorkspacePatterns(repoRoot, patterns);
  if (workspaces.length === 0) {
    throw new Error('no workspace package.json files discovered');
  }

  const byName = new Map();
  const manifests = new Map();
  for (const dir of workspaces) {
    const pkg = readJson(join(repoRoot, dir, 'package.json'));
    manifests.set(dir, pkg);
    if (typeof pkg.name === 'string' && pkg.name.length > 0) {
      byName.set(pkg.name, dir);
    }
  }

  const dependents = new Map(workspaces.map((dir) => [dir, new Set()]));
  for (const [dir, pkg] of manifests.entries()) {
    const depBlocks = [
      pkg.dependencies,
      pkg.devDependencies,
      pkg.peerDependencies,
      pkg.optionalDependencies,
    ];
    for (const block of depBlocks) {
      if (!block || typeof block !== 'object') {
        continue;
      }
      for (const depName of Object.keys(block)) {
        const depDir = byName.get(depName);
        if (depDir && depDir !== dir) {
          dependents.get(depDir).add(dir);
        }
      }
    }
  }

  return { workspaces, byName, dependents };
}

/**
 * Loads `.github/guard-specs.json` and validates its `guards` map.
 * Throws when missing or malformed so callers fail open.
 */
export function loadGuardSpecs(repoRoot) {
  const manifestPath = join(repoRoot, GUARD_SPECS_PATH);
  const parsed = readJson(manifestPath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${GUARD_SPECS_PATH} must be a JSON object`);
  }
  const { guards } = parsed;
  if (!guards || typeof guards !== 'object' || Array.isArray(guards)) {
    throw new Error(`${GUARD_SPECS_PATH} must define a "guards" object`);
  }

  const entries = [];
  for (const [spec, paths] of Object.entries(guards)) {
    if (typeof spec !== 'string' || !spec || INVALID_GUARD_PATH.test(spec)) {
      throw new Error(`Invalid guard spec path: ${spec}`);
    }
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new Error(`Guard spec ${spec} must list at least one watched path`);
    }
    for (const target of paths) {
      if (typeof target !== 'string' || !target || INVALID_GUARD_PATH.test(target)) {
        throw new Error(`Invalid watched path ${String(target)} for ${spec}`);
      }
    }
    entries.push({ spec, paths });
  }
  return entries;
}

function matchWorkspace(filePath, workspaces) {
  let matched = null;
  for (const ws of workspaces) {
    if (filePath === ws || filePath.startsWith(`${ws}/`)) {
      if (!matched || ws.length > matched.length) {
        matched = ws;
      }
    }
  }
  return matched;
}

function matchesGuardPath(filePath, watchedPath) {
  return watchedPath.endsWith('/') ? filePath.startsWith(watchedPath) : filePath === watchedPath;
}

/**
 * Classifies a list of changed repo-relative file paths into per-suite flags.
 * Incorporates workspace package dependencies, `.github/guard-specs.json` watched
 * paths, and explicit cross-workspace test import rules. A unit test selects its own suite
 * without the dependents of its workspace, and `e2e/golden` selects the golden runs. Any root,
 * config, workflow, tooling, other e2e, or unrecognized path fails open.
 */
export function classifyFiles(files, graph, guardSpecs = []) {
  if (!Array.isArray(files) || files.length === 0) {
    return allTrue('empty-diff');
  }

  const normalized = files
    .map((file) => String(file).replaceAll('\\', '/').replace(/^\.\//, '').trim())
    .filter(Boolean);

  const codeFiles = normalized.filter((file) => !/\.md$/i.test(file));
  if (codeFiles.length === 0) {
    return allTrue('markdown-only-diff');
  }

  const changedWorkspaces = new Set();
  const extraTargets = new Set();
  const tested = new Set();
  let recorded = false;

  for (const file of codeFiles) {
    if (file.startsWith(GOLDEN)) {
      recorded = true;
      continue;
    }
    if (file.startsWith(DISCORD)) {
      continue;
    }
    const ws = matchWorkspace(file, graph.workspaces);
    if (!ws) {
      return allTrue(`fail-open:${file}`);
    }
    const unit = UNIT_TEST.test(file);
    const readers = unit ? tested : extraTargets;
    (unit ? tested : changedWorkspaces).add(ws);

    for (const entry of guardSpecs) {
      if (!entry.paths.some((watched) => matchesGuardPath(file, watched))) {
        continue;
      }
      const owner = matchWorkspace(entry.spec, graph.workspaces);
      if (!owner) {
        return allTrue(`fail-open:guard-owner:${entry.spec}`);
      }
      readers.add(owner);
    }

    for (const rule of CROSS_WORKSPACE_TEST_RULES) {
      if (rule.match.test(file)) {
        for (const target of rule.targets) {
          readers.add(target);
        }
      }
    }
  }

  const affected = new Set([...changedWorkspaces, ...extraTargets]);
  const queue = [...affected];

  while (queue.length > 0) {
    const current = queue.shift();
    const deps = graph.dependents.get(current);
    if (!deps) {
      continue;
    }
    for (const dependent of deps) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }

  const backend = ['api', 'packages/api', 'packages/data-schemas'];
  const selected = (ws) => affected.has(ws) || tested.has(ws);

  return {
    api: selected('api'),
    data_schemas: selected('packages/data-schemas'),
    packages_api: selected('packages/api'),
    golden: recorded || backend.some((ws) => affected.has(ws)),
    chat: selected('packages/chat'),
    client: selected('client'),
    full: false,
    reason: `workspaces:${[...new Set([...changedWorkspaces, ...tested])].sort().join(',')}`,
  };
}

function runGit(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

/**
 * The base branch commit that a pull_request merge commit was made on: its first parent. Empty
 * when `HEAD` is no merge commit. The parents are read from the commit itself, since a shallow
 * checkout hides the ones it did not fetch. Throws when that parent cannot be read.
 */
function mergeBase(cwd) {
  const commit = runGit(['cat-file', 'commit', 'HEAD'], cwd);
  if (commit.status !== 0) {
    throw new Error('cannot read the checked out commit');
  }
  const [header] = commit.stdout.split('\n\n', 1);
  const parents = [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map(([, sha]) => sha);
  if (parents.length < 2) {
    return '';
  }
  if (runGit(['cat-file', '-e', `${parents[0]}^{commit}`], cwd).status !== 0) {
    throw new Error(`cannot read the first parent of the merge commit (${parents[0]})`);
  }
  return parents[0];
}

/**
 * Resolves the changed file list for a GitHub Actions pull_request checkout.
 * A merge commit is compared with its first parent: `baseSha` is the base branch when the event
 * was sent, and what landed there before the merge commit was made is not the pull request's.
 * Any other commit is compared with `baseSha` when reachable locally, otherwise with `HEAD^1`.
 * Throws on any git ambiguity so callers fail open.
 */
export function resolveChangedFiles({ cwd, baseSha = '' }) {
  let diffBase = mergeBase(cwd);
  if (!diffBase && baseSha) {
    const check = runGit(['cat-file', '-e', `${baseSha}^{commit}`], cwd);
    if (check.status === 0) {
      diffBase = baseSha;
    }
  }

  if (!diffBase) {
    const parent = runGit(['rev-parse', '--verify', '--quiet', 'HEAD^1'], cwd);
    if (parent.status !== 0) {
      throw new Error('cannot resolve PR diff base commit');
    }
    const parentSha = parent.stdout.trim();
    if (baseSha && parentSha !== baseSha) {
      throw new Error(`HEAD^1 (${parentSha}) does not match expected base (${baseSha})`);
    }
    diffBase = parentSha;
  }

  // Disable rename detection so cross-workspace moves emit both the removed source path
  // and the added destination path; -z keeps paths null-delimited without C-quoting.
  const diff = runGit(['diff', '--no-renames', '-z', '--name-only', diffBase, 'HEAD'], cwd);
  if (diff.status !== 0) {
    throw new Error(`git diff failed: ${(diff.stderr || '').trim() || `exit ${diff.status}`}`);
  }
  return diff.stdout.split('\0').filter(Boolean);
}

/**
 * Top-level fail-open detector combining event check, workspace graph, guard manifest,
 * and git diff.
 */
export function detectChanges({
  repoRoot = process.cwd(),
  eventName = process.env.GITHUB_EVENT_NAME ?? '',
  full = false,
  baseSha = process.env.BASE_SHA ?? '',
  files = null,
} = {}) {
  if (full) {
    return allTrue('forced-full');
  }
  if (eventName !== 'pull_request') {
    return allTrue(`event:${eventName || 'unknown'}`);
  }
  try {
    const graph = loadWorkspaceGraph(repoRoot);
    const guardSpecs = loadGuardSpecs(repoRoot);
    const changed = files ?? resolveChangedFiles({ cwd: repoRoot, baseSha });
    return classifyFiles(changed, graph, guardSpecs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return allTrue(`fail-open:${message}`);
  }
}

function parseArgs(argv) {
  const options = {
    repoRoot: process.cwd(),
    eventName: process.env.GITHUB_EVENT_NAME ?? '',
    full: false,
    baseSha: process.env.BASE_SHA ?? '',
    files: null,
    output: process.env.GITHUB_OUTPUT ?? '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--full') {
      options.full = true;
    } else if (arg === '--event') {
      options.eventName = argv[++i] ?? '';
    } else if (arg === '--base') {
      options.baseSha = argv[++i] ?? '';
    } else if (arg === '--repo') {
      options.repoRoot = resolve(argv[++i] ?? '.');
    } else if (arg === '--files') {
      const raw = argv[++i] ?? '';
      options.files = raw ? raw.split(',').filter(Boolean) : [];
    } else if (arg === '--output') {
      options.output = argv[++i] ?? '';
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = detectChanges(options);
  const lines = [
    ...OUTPUT_KEYS.map((key) => `${key}=${result[key]}`),
    `full=${result.full}`,
    `reason=${String(result.reason).replace(/[\r\n]+/g, ' ')}`,
  ];

  if (options.output) {
    appendFileSync(options.output, `${lines.join('\n')}\n`);
  }
  for (const line of lines) {
    console.log(line);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
