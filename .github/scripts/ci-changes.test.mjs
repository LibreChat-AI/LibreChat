import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  classifyFiles,
  detectChanges,
  loadWorkspaceGraph,
  resolveChangedFiles,
} from './ci-changes.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const script = fileURLToPath(new URL('./ci-changes.mjs', import.meta.url));

const ALL_TRUE = {
  api: true,
  data_schemas: true,
  packages_api: true,
  golden: true,
  chat: true,
  client: true,
  full: true,
};

function flagsOf(result) {
  return {
    api: result.api,
    data_schemas: result.data_schemas,
    packages_api: result.packages_api,
    golden: result.golden,
    chat: result.chat,
    client: result.client,
    full: result.full,
  };
}

test('loadWorkspaceGraph reads all LibreChat workspaces and reverse dependencies', () => {
  const graph = loadWorkspaceGraph(repoRoot);
  assert.ok(graph.workspaces.includes('api'));
  assert.ok(graph.workspaces.includes('client'));
  assert.ok(graph.workspaces.includes('packages/data-provider'));
  assert.ok(graph.workspaces.includes('packages/data-schemas'));
  assert.ok(graph.workspaces.includes('packages/api'));
  assert.ok(graph.workspaces.includes('packages/client'));
  assert.ok(graph.workspaces.includes('packages/chat'));

  assert.ok(graph.dependents.get('packages/data-provider').has('packages/data-schemas'));
  assert.ok(graph.dependents.get('packages/data-provider').has('packages/api'));
  assert.ok(graph.dependents.get('packages/data-provider').has('packages/client'));
  assert.ok(graph.dependents.get('packages/data-provider').has('packages/chat'));
  assert.ok(graph.dependents.get('packages/data-provider').has('api'));
  assert.ok(graph.dependents.get('packages/data-provider').has('client'));

  assert.ok(graph.dependents.get('packages/data-schemas').has('packages/api'));
  assert.ok(graph.dependents.get('packages/data-schemas').has('api'));
  assert.ok(graph.dependents.get('packages/api').has('api'));
  assert.ok(graph.dependents.get('packages/client').has('packages/chat'));
  assert.ok(graph.dependents.get('packages/client').has('client'));
  assert.ok(graph.dependents.get('packages/chat').has('client'));
});

test('workspace graph routes changes to exact affected test suites', () => {
  const graph = loadWorkspaceGraph(repoRoot);

  // packages/data-provider affects everything.
  assert.deepEqual(flagsOf(classifyFiles(['packages/data-provider/src/types.ts'], graph)), {
    api: true,
    data_schemas: true,
    packages_api: true,
    golden: true,
    chat: true,
    client: true,
    full: false,
  });

  // packages/data-schemas affects data-schemas, packages/api, api, golden.
  assert.deepEqual(flagsOf(classifyFiles(['packages/data-schemas/src/models/user.ts'], graph)), {
    api: true,
    data_schemas: true,
    packages_api: true,
    golden: true,
    chat: false,
    client: false,
    full: false,
  });

  // packages/api affects packages/api, api, golden (skips data-schemas).
  assert.deepEqual(flagsOf(classifyFiles(['packages/api/src/agents/run.ts'], graph)), {
    api: true,
    data_schemas: false,
    packages_api: true,
    golden: true,
    chat: false,
    client: false,
    full: false,
  });

  // api/** leaf app affects api and golden only (skips 4 data-schemas + 6 packages/api shards).
  assert.deepEqual(flagsOf(classifyFiles(['api/server/routes/messages.js'], graph)), {
    api: true,
    data_schemas: false,
    packages_api: false,
    golden: true,
    chat: false,
    client: false,
    full: false,
  });

  // packages/client affects chat and client (plus always-on client-pkg checks).
  assert.deepEqual(flagsOf(classifyFiles(['packages/client/src/components/Button.tsx'], graph)), {
    api: false,
    data_schemas: false,
    packages_api: false,
    golden: false,
    chat: true,
    client: true,
    full: false,
  });

  // packages/chat affects chat, client, AND backend api + packages/api + golden.
  assert.deepEqual(flagsOf(classifyFiles(['packages/chat/src/core/protocol.ts'], graph)), {
    api: true,
    data_schemas: false,
    packages_api: true,
    golden: true,
    chat: true,
    client: true,
    full: false,
  });

  // client/** leaf app affects client only (skips 2 @librechat/chat shards).
  assert.deepEqual(flagsOf(classifyFiles(['client/src/components/Chat/ChatView.tsx'], graph)), {
    api: false,
    data_schemas: false,
    packages_api: false,
    golden: false,
    chat: false,
    client: true,
    full: false,
  });

  // client guard-spec assets read by packages/api specs also trigger backend api + packages/api.
  for (const file of ['client/public/mcp-sandbox.html', 'client/public/exhibit/index.html']) {
    assert.deepEqual(
      flagsOf(classifyFiles([file], graph)),
      {
        api: true,
        data_schemas: false,
        packages_api: true,
        golden: true,
        chat: false,
        client: true,
        full: false,
      },
      file,
    );
  }

  // Markdown edits alongside workspace code do not force fail-open.
  assert.deepEqual(flagsOf(classifyFiles(['api/server/routes/messages.js', 'README.md'], graph)), {
    api: true,
    data_schemas: false,
    packages_api: false,
    golden: true,
    chat: false,
    client: false,
    full: false,
  });
});

test('fail-open triggers on shared, root, config, workflow, e2e, scripts, unknown, or empty diffs', () => {
  const graph = loadWorkspaceGraph(repoRoot);
  const failOpenCases = [
    [],
    ['README.md'],
    ['package.json'],
    ['package-lock.json'],
    ['.bun-version'],
    ['.github/workflows/backend-review.yml'],
    ['.github/scripts/ci-changes.mjs'],
    ['config/jest.swc.cjs'],
    ['e2e/golden/run.mts'],
    ['scripts/typecheck.mts'],
    ['formal/authz/vectors/cases.json'],
    ['vendor/code/bridge.js'],
    ['.env.example'],
    ['librechat.example.yaml'],
    ['unknown-dir/file.ts'],
    ['api/server/index.js', 'package-lock.json'],
  ];

  for (const files of failOpenCases) {
    assert.deepEqual(flagsOf(classifyFiles(files, graph)), ALL_TRUE, JSON.stringify(files));
  }
});

test('non-PR events and --full always fail open to all true', () => {
  for (const eventName of ['push', 'merge_group', 'workflow_dispatch', 'schedule', '']) {
    const result = detectChanges({
      repoRoot,
      eventName,
      files: ['api/server/index.js'],
    });
    assert.deepEqual(flagsOf(result), ALL_TRUE, eventName || '<empty>');
  }

  const forced = detectChanges({
    repoRoot,
    eventName: 'pull_request',
    full: true,
    files: ['client/src/App.jsx'],
  });
  assert.deepEqual(flagsOf(forced), ALL_TRUE);
});

test('broken workspace or git diff resolution fails open cleanly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-broken-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing package.json -> fail open.
  assert.deepEqual(flagsOf(detectChanges({ repoRoot: dir, eventName: 'pull_request' })), ALL_TRUE);

  // Valid package.json but not a git repo -> fail open.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: ['api'] }));
  mkdirSync(join(dir, 'api'), { recursive: true });
  writeFileSync(join(dir, 'api/package.json'), JSON.stringify({ name: '@librechat/backend' }));
  assert.deepEqual(flagsOf(detectChanges({ repoRoot: dir, eventName: 'pull_request' })), ALL_TRUE);
});

test('resolveChangedFiles works on a fetch-depth=2 sparse pull_request merge checkout', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-changes-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const origin = join(root, 'origin');
  const checkout = join(root, 'checkout');
  mkdirSync(origin);
  mkdirSync(checkout);

  const git = (cwd, args) => {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'ci',
        GIT_AUTHOR_EMAIL: 'ci@example.invalid',
        GIT_COMMITTER_NAME: 'ci',
        GIT_COMMITTER_EMAIL: 'ci@example.invalid',
      },
    });
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
    return result.stdout.trim();
  };

  const write = (dir, rel, content) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };

  git(origin, ['init', '-q', '-b', 'dev']);
  write(origin, 'package.json', JSON.stringify({ workspaces: ['api', 'packages/*'] }));
  write(
    origin,
    'api/package.json',
    JSON.stringify({ name: '@librechat/backend', dependencies: { '@librechat/api': '*' } }),
  );
  write(origin, 'packages/api/package.json', JSON.stringify({ name: '@librechat/api' }));
  write(origin, 'api/index.js', 'module.exports = 1;\n');
  git(origin, ['add', '.']);
  git(origin, ['commit', '-q', '-m', 'base']);
  const baseSha = git(origin, ['rev-parse', 'HEAD']);

  git(origin, ['checkout', '-q', '-b', 'feature']);
  write(origin, 'api/index.js', 'module.exports = 2;\n');
  git(origin, ['add', '.']);
  git(origin, ['commit', '-q', '-m', 'pr change']);

  git(origin, ['checkout', '-q', '--detach', baseSha]);
  git(origin, ['merge', '-q', '--no-ff', '-m', 'Merge PR', 'feature']);
  const mergeSha = git(origin, ['rev-parse', 'HEAD']);
  git(origin, ['update-ref', 'refs/pull/1/merge', mergeSha]);
  git(origin, ['checkout', '-q', 'dev']);
  git(origin, ['config', 'uploadpack.allowFilter', 'true']);
  git(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

  // Mirror the workflow's shallow sparse blobless checkout.
  git(checkout, ['init', '-q']);
  git(checkout, ['remote', 'add', 'origin', `file://${origin}`]);
  git(checkout, ['sparse-checkout', 'init', '--no-cone']);
  git(checkout, [
    'sparse-checkout',
    'set',
    '/package.json',
    '/api/package.json',
    '/packages/*/package.json',
  ]);
  git(checkout, [
    'fetch',
    '-q',
    '--depth=2',
    '--filter=blob:none',
    'origin',
    `+${mergeSha}:refs/remotes/pull/1/merge`,
  ]);
  git(checkout, ['checkout', '-q', '--force', 'refs/remotes/pull/1/merge']);

  const changed = resolveChangedFiles({ cwd: checkout, baseSha });
  assert.deepEqual(changed, ['api/index.js']);

  const detected = detectChanges({ repoRoot: checkout, eventName: 'pull_request', baseSha });
  assert.deepEqual(flagsOf(detected), {
    api: true,
    data_schemas: false,
    packages_api: false,
    golden: true,
    chat: false,
    client: false,
    full: false,
  });

  // Wrong expected base fails open rather than risking a wrong diff.
  const mismatched = detectChanges({
    repoRoot: checkout,
    eventName: 'pull_request',
    baseSha: '0'.repeat(40),
  });
  assert.deepEqual(flagsOf(mismatched), ALL_TRUE);
});

test('CLI writes expected key=value lines to GITHUB_OUTPUT', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'github-output');
  writeFileSync(output, '');

  const result = spawnSync(
    process.execPath,
    [
      script,
      '--repo',
      repoRoot,
      '--event',
      'pull_request',
      '--files',
      'client/src/App.jsx',
      '--output',
      output,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(output, 'utf8').trim().split('\n');
  assert.ok(lines.includes('client=true'));
  assert.ok(lines.includes('chat=false'));
  assert.ok(lines.includes('api=false'));
  assert.ok(lines.includes('full=false'));
});
