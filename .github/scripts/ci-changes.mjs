#!/usr/bin/env node
/**
 * Workspace-graph PR change detector for backend-review.yml and frontend-review.yml.
 *
 * Reads the monorepo workspace dependency graph from root `package.json` and each
 * workspace `package.json`, computes transitive dependents for a pull request diff,
 * and emits per-suite boolean outputs (`true`/`false`) to `GITHUB_OUTPUT`.
 *
 * Strictly fail-open: on push, merge_group, workflow_dispatch, root/shared/unknown
 * file changes, or any git/graph error, every suite output is `true`.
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

/**
 * Implicit test-only cross-workspace edges not declared in package.json:
 * backend specs (`background.spec.ts`, `hitl/edits.spec.ts`, `hitlCheckpoint.e2e.spec.js`)
 * import protocol/transport helpers from `packages/chat`.
 */
const IMPLICIT_DEPENDENTS = Object.freeze({
  'packages/chat': Object.freeze(['api', 'packages/api']),
});

/**
 * Guard-spec files under `client/` that backend `packages/api` specs read via `fs`.
 */
const CLIENT_BACKEND_GUARD_FILES = Object.freeze(['client/public/mcp-sandbox.html']);
const CLIENT_BACKEND_GUARD_PREFIXES = Object.freeze(['client/public/exhibit/']);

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

function matchesClientBackendGuard(filePath) {
  if (CLIENT_BACKEND_GUARD_FILES.includes(filePath)) {
    return true;
  }
  return CLIENT_BACKEND_GUARD_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

/**
 * Classifies a list of changed repo-relative file paths into per-suite flags.
 * Any root, config, workflow, tooling, e2e, or unrecognized path fails open.
 */
export function classifyFiles(files, graph) {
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
  for (const file of codeFiles) {
    const ws = matchWorkspace(file, graph.workspaces);
    if (!ws) {
      return allTrue(`fail-open:${file}`);
    }
    changedWorkspaces.add(ws);
    if (matchesClientBackendGuard(file)) {
      changedWorkspaces.add('packages/api');
    }
  }

  const affected = new Set(changedWorkspaces);
  const queue = [...changedWorkspaces];

  // Apply explicit non-transitive test edges only for directly changed workspaces.
  for (const ws of changedWorkspaces) {
    const extra = IMPLICIT_DEPENDENTS[ws];
    if (!extra) {
      continue;
    }
    for (const target of extra) {
      if (!affected.has(target)) {
        affected.add(target);
        queue.push(target);
      }
    }
  }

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

  const api = affected.has('api');
  const data_schemas = affected.has('packages/data-schemas');
  const packages_api = affected.has('packages/api');
  const golden = api || packages_api || data_schemas;
  const chat = affected.has('packages/chat');
  const client = affected.has('client');

  return {
    api,
    data_schemas,
    packages_api,
    golden,
    chat,
    client,
    full: false,
    reason: `workspaces:${[...changedWorkspaces].sort().join(',')}`,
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
 * Resolves the changed file list for a GitHub Actions pull_request checkout.
 * Uses `baseSha` when reachable locally, otherwise `HEAD^1` (first parent of the
 * pull_request merge commit). Throws on any git ambiguity so callers fail open.
 */
export function resolveChangedFiles({ cwd, baseSha = '' }) {
  let diffBase = '';
  if (baseSha) {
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

  const diff = runGit(['diff', '-z', '--name-only', diffBase, 'HEAD'], cwd);
  if (diff.status !== 0) {
    throw new Error(`git diff failed: ${(diff.stderr || '').trim() || `exit ${diff.status}`}`);
  }
  return diff.stdout.split('\0').filter(Boolean);
}

/**
 * Top-level fail-open detector combining event check, workspace graph, and git diff.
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
    const changed = files ?? resolveChangedFiles({ cwd: repoRoot, baseSha });
    return classifyFiles(changed, graph);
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
