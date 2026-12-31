import yaml from 'js-yaml';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  classifyFiles,
  detectChanges,
  loadGuardSpecs,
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

/** Maps each workspace with a gated shard job to its output flag in ci-changes.mjs. */
const WORKSPACE_TO_FLAG = new Map([
  ['api', 'api'],
  ['packages/api', 'packages_api'],
  ['packages/data-schemas', 'data_schemas'],
  ['packages/chat', 'chat'],
  ['client', 'client'],
]);

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.turbo']);
const TEST_FILE =
  /(?:\.(?:spec|test)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|__fixtures__|__test-utils__|test)\/[^/]+\.[cm]?[jt]sx?$)/;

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

function walkTestFiles(dir, relPrefix = dir, out = []) {
  const absDir = join(repoRoot, dir);
  if (!existsSync(absDir)) {
    return out;
  }
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) {
      continue;
    }
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      walkTestFiles(rel, rel, out);
    } else if (TEST_FILE.test(rel)) {
      out.push(rel);
    }
  }
  return out;
}

function resolveImportToFile(candidate) {
  const clean = candidate.replace(/\/+$/, '');
  const candidates = [
    clean,
    `${clean}.ts`,
    `${clean}.tsx`,
    `${clean}.js`,
    `${clean}.jsx`,
    `${clean}.cjs`,
    `${clean}.mjs`,
    `${clean}/index.ts`,
    `${clean}/index.tsx`,
    `${clean}/index.js`,
  ];
  for (const rel of candidates) {
    if (existsSync(join(repoRoot, rel))) {
      return rel;
    }
  }
  return clean;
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

test('workspace graph, guard specs, and cross-workspace rules route changes accurately', () => {
  const graph = loadWorkspaceGraph(repoRoot);
  const guardSpecs = loadGuardSpecs(repoRoot);

  // packages/data-provider affects everything.
  assert.deepEqual(
    flagsOf(classifyFiles(['packages/data-provider/src/types.ts'], graph, guardSpecs)),
    {
      api: true,
      data_schemas: true,
      packages_api: true,
      golden: true,
      chat: true,
      client: true,
      full: false,
    },
  );

  // packages/data-schemas affects data-schemas, packages/api, api, golden.
  assert.deepEqual(
    flagsOf(classifyFiles(['packages/data-schemas/src/models/user.ts'], graph, guardSpecs)),
    {
      api: true,
      data_schemas: true,
      packages_api: true,
      golden: true,
      chat: false,
      client: false,
      full: false,
    },
  );

  // packages/api/src/** is scanned by documentdb.spec.ts in packages/data-schemas.
  assert.deepEqual(flagsOf(classifyFiles(['packages/api/src/agents/run.ts'], graph, guardSpecs)), {
    api: true,
    data_schemas: true,
    packages_api: true,
    golden: true,
    chat: false,
    client: false,
    full: false,
  });

  // packages/api non-src files (such as OpenAPI specs) skip data-schemas shards.
  assert.deepEqual(
    flagsOf(classifyFiles(['packages/api/openapi/agents.openapi.json'], graph, guardSpecs)),
    {
      api: true,
      data_schemas: false,
      packages_api: true,
      golden: true,
      chat: false,
      client: false,
      full: false,
    },
  );

  // api/server/utils/staticCache.js selects packages/api (and api) both with and without guardSpecs.
  for (const guards of [guardSpecs, []]) {
    const result = classifyFiles(['api/server/utils/staticCache.js'], graph, guards);
    assert.equal(result.packages_api, true);
    assert.equal(result.api, true);
    assert.equal(result.golden, true);
    assert.equal(result.data_schemas, guards.length > 0);
  }

  // Without api/ guard specs, an unrelated api/ file still skips packages/api and data-schemas.
  assert.deepEqual(flagsOf(classifyFiles(['api/server/routes/messages.js'], graph, [])), {
    api: true,
    data_schemas: false,
    packages_api: false,
    golden: true,
    chat: false,
    client: false,
    full: false,
  });

  // With the real guard manifest, api/** changes select data-schemas (documentdb.spec.ts) and packages/api.
  assert.deepEqual(flagsOf(classifyFiles(['api/server/routes/messages.js'], graph, guardSpecs)), {
    api: true,
    data_schemas: true,
    packages_api: true,
    golden: true,
    chat: false,
    client: false,
    full: false,
  });

  // packages/client affects chat and client while skipping all backend test shards.
  assert.deepEqual(
    flagsOf(classifyFiles(['packages/client/src/components/Button.tsx'], graph, guardSpecs)),
    {
      api: false,
      data_schemas: false,
      packages_api: false,
      golden: false,
      chat: true,
      client: true,
      full: false,
    },
  );

  // packages/chat/src/core/* affects chat, client, AND backend api + packages/api (skips data-schemas).
  assert.deepEqual(
    flagsOf(classifyFiles(['packages/chat/src/core/protocol.ts'], graph, guardSpecs)),
    {
      api: true,
      data_schemas: false,
      packages_api: true,
      golden: true,
      chat: true,
      client: true,
      full: false,
    },
  );

  // packages/chat UI components skip all backend test shards.
  assert.deepEqual(
    flagsOf(classifyFiles(['packages/chat/src/components/Message.tsx'], graph, guardSpecs)),
    {
      api: false,
      data_schemas: false,
      packages_api: false,
      golden: false,
      chat: true,
      client: true,
      full: false,
    },
  );

  // Ordinary client/** leaf app changes affect client only (skips 2 @librechat/chat shards).
  assert.deepEqual(
    flagsOf(classifyFiles(['client/src/components/Chat/ChatView.tsx'], graph, guardSpecs)),
    {
      api: false,
      data_schemas: false,
      packages_api: false,
      golden: false,
      chat: false,
      client: true,
      full: false,
    },
  );

  // client/src/locales/* and client/src/style.css trigger packages/chat tests.
  for (const file of ['client/src/locales/en/translation.json', 'client/src/style.css']) {
    const result = classifyFiles([file], graph, guardSpecs);
    assert.equal(result.chat, true, file);
    assert.equal(result.client, true, file);
    assert.equal(result.api, false, file);
  }

  // client/public/* guard-spec assets trigger packages/api and api while skipping data-schemas and chat.
  for (const file of ['client/public/mcp-sandbox.html', 'client/public/exhibit/index.html']) {
    assert.deepEqual(
      flagsOf(classifyFiles([file], graph, guardSpecs)),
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
  assert.deepEqual(
    flagsOf(
      classifyFiles(['client/src/components/Chat/ChatView.tsx', 'README.md'], graph, guardSpecs),
    ),
    {
      api: false,
      data_schemas: false,
      packages_api: false,
      golden: false,
      chat: false,
      client: true,
      full: false,
    },
  );
});

test('every entry in .github/guard-specs.json triggers its owning suite when a watched path changes', () => {
  const graph = loadWorkspaceGraph(repoRoot);
  const guardSpecs = loadGuardSpecs(repoRoot);
  assert.ok(guardSpecs.length > 0, 'guard-specs.json must contain guard entries');

  for (const { spec, paths } of guardSpecs) {
    const ownerWs = graph.workspaces.find((ws) => spec === ws || spec.startsWith(`${ws}/`));
    assert.ok(ownerWs, `guard spec ${spec} must belong to a workspace`);
    const flag = WORKSPACE_TO_FLAG.get(ownerWs);

    for (const watched of paths) {
      const sampleFile = watched.endsWith('/') ? `${watched}probe.ts` : watched;
      const result = classifyFiles([sampleFile], graph, guardSpecs);
      if (flag) {
        assert.equal(
          result[flag],
          true,
          `changing ${sampleFile} (watched by ${spec}) must enable ${flag}`,
        );
      } else {
        // packages/client and packages/data-provider run inside always-on checks jobs,
        // or fail open when watched paths live outside workspaces.
        assert.equal(typeof result.full, 'boolean');
      }
    }
  }
});

test('every cross-workspace test import across packages/, api/, and client/ selects the importing suite', () => {
  const graph = loadWorkspaceGraph(repoRoot);
  const guardSpecs = loadGuardSpecs(repoRoot);
  const wsOf = (rel) =>
    graph.workspaces.find((ws) => rel === ws || rel.startsWith(`${ws}/`)) ?? null;

  const relativeImportRe =
    /(?:from\s+|import\s*\(|require\s*\(|require\.resolve\s*\(|jest\.(?:mock|doMock|unmock|requireActual|requireMock)\s*\()\s*["'](\.[^"'\n]+)["']/g;
  const apiAliasRe =
    /(?:from\s+|import\s*\(|require\s*\(|jest\.(?:mock|doMock|unmock|requireActual|requireMock)\s*\()\s*["'](~\/api\/[^"'\n]+)["']/g;
  const workspacePkgRe =
    /(?:from\s+|import\s*\(|require\s*\(|jest\.(?:mock|doMock|unmock|requireActual|requireMock)\s*\()\s*["'](@librechat\/[^/"'\n]+|librechat-data-provider)(?:\/[^"'\n]*)?["']/g;

  const missing = [];
  let checkedCrossEdges = 0;

  for (const srcWs of graph.workspaces) {
    const flag = WORKSPACE_TO_FLAG.get(srcWs);
    if (!flag) {
      continue;
    }

    for (const file of walkTestFiles(srcWs)) {
      const text = readFileSync(join(repoRoot, file), 'utf8');
      const targets = [];

      for (const match of text.matchAll(relativeImportRe)) {
        const resolved = posix.normalize(posix.join(posix.dirname(file), match[1]));
        const dstWs = wsOf(resolved);
        if (dstWs && dstWs !== srcWs) {
          targets.push(resolveImportToFile(resolved));
        }
      }

      if (srcWs === 'packages/api') {
        for (const match of text.matchAll(apiAliasRe)) {
          const resolved = `api/${match[1].slice('~/api/'.length)}`;
          targets.push(resolveImportToFile(resolved));
        }
      }

      for (const match of text.matchAll(workspacePkgRe)) {
        const dstWs = graph.byName.get(match[1]);
        if (dstWs && dstWs !== srcWs) {
          targets.push(`${dstWs}/package.json`);
        }
      }

      for (const target of new Set(targets)) {
        checkedCrossEdges += 1;
        const result = classifyFiles([target], graph, guardSpecs);
        if (!result[flag]) {
          missing.push(`${file} (${srcWs} -> ${target}) did not enable ${flag}`);
        }
      }
    }
  }

  assert.ok(
    checkedCrossEdges > 50,
    `expected >50 cross-workspace test imports, got ${checkedCrossEdges}`,
  );
  assert.deepEqual(missing, []);
});

test('workflows check out .github/guard-specs.json in the changes job sparse-checkout', () => {
  for (const file of ['backend-review.yml', 'frontend-review.yml']) {
    const workflow = yaml.load(
      readFileSync(new URL(`../workflows/${file}`, import.meta.url), 'utf8'),
    );
    const checkout = workflow.jobs.changes.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    const paths = String(checkout.with['sparse-checkout'])
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    assert.ok(paths.includes('/.github/guard-specs.json'), `${file} missing guard-specs.json`);
    assert.ok(paths.includes('/.github/scripts/ci-changes.mjs'), `${file} missing ci-changes.mjs`);
  }
});

test('fail-open triggers on shared, root, config, workflow, e2e, scripts, unknown, or empty diffs', () => {
  const graph = loadWorkspaceGraph(repoRoot);
  const guardSpecs = loadGuardSpecs(repoRoot);
  const failOpenCases = [
    [],
    ['README.md'],
    ['package.json'],
    ['package-lock.json'],
    ['.bun-version'],
    ['.github/workflows/backend-review.yml'],
    ['.github/scripts/ci-changes.mjs'],
    ['.github/guard-specs.json'],
    ['config/jest.swc.cjs'],
    ['e2e/setup/start-server.js'],
    ['e2e/golden/run.mts', 'e2e/setup/mongo.js'],
    ['packages/api/src/app/theme.spec.ts', 'package-lock.json'],
    ['scripts/typecheck.mts'],
    ['formal/authz/vectors/cases.json'],
    ['vendor/code/bridge.js'],
    ['.env.example'],
    ['librechat.example.yaml'],
    ['unknown-dir/file.ts'],
    ['client/src/App.jsx', 'package-lock.json'],
  ];

  for (const files of failOpenCases) {
    assert.deepEqual(
      flagsOf(classifyFiles(files, graph, guardSpecs)),
      ALL_TRUE,
      JSON.stringify(files),
    );
  }
});

test('a unit test selects its own suite, and the recorded runs select the golden job', () => {
  const graph = loadWorkspaceGraph(repoRoot);
  const guardSpecs = loadGuardSpecs(repoRoot);
  const selected = (...files) => {
    const { full, ...flags } = flagsOf(classifyFiles(files, graph, guardSpecs));
    assert.equal(full, false, files.join());
    return Object.keys(flags).filter((flag) => flags[flag]);
  };
  const core = 'packages/api/src/user/erasure.spec.ts';
  const chat = 'packages/chat/src/components/errors/registry.spec.ts';
  assert.deepEqual(selected('client/src/__tests__/hosts.test.tsx'), ['client']);
  /** Suites whose guard specs read these trees run as well; the golden runs do not. */
  assert.deepEqual(selected(chat), ['chat', 'client']);
  assert.deepEqual(selected(core), ['api', 'data_schemas', 'packages_api']);
  assert.deepEqual(selected('api/server/index.spec.js'), ['api', 'data_schemas', 'packages_api']);
  assert.deepEqual(selected('packages/data-schemas/src/methods/token.spec.ts'), [
    'data_schemas',
    'packages_api',
  ]);
  /** The checks jobs always run these two packages' tests; what is selected are guard readers. */
  assert.deepEqual(selected('packages/data-provider/src/config.spec.ts'), ['api']);
  assert.deepEqual(selected('packages/client/src/theme/tailwind.spec.js'), ['client']);

  assert.deepEqual(selected('e2e/golden/ending.mts', 'e2e/golden/recordings/a.json'), ['golden']);
  assert.deepEqual(selected('e2e/golden/code.mts', 'e2e/discord/cluster.cjs', core), [
    'api',
    'data_schemas',
    'packages_api',
    'golden',
  ]);
  /** Next to a source file, the dependents of that file's workspace run as always. */
  assert.deepEqual(selected(chat, 'packages/data-schemas/src/methods/token.ts'), [
    'api',
    'data_schemas',
    'packages_api',
    'golden',
    'chat',
    'client',
  ]);
});

test('non-PR events and --full always fail open to all true', () => {
  for (const eventName of ['push', 'merge_group', 'workflow_dispatch', 'schedule', '']) {
    const result = detectChanges({
      repoRoot,
      eventName,
      files: ['client/src/App.jsx'],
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

test('broken workspace, missing or malformed guard-specs.json, or git failure fails open cleanly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-broken-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing package.json -> fail open.
  assert.deepEqual(flagsOf(detectChanges({ repoRoot: dir, eventName: 'pull_request' })), ALL_TRUE);

  // Valid package.json but missing .github/guard-specs.json -> fail open.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: ['api'] }));
  mkdirSync(join(dir, 'api'), { recursive: true });
  writeFileSync(join(dir, 'api/package.json'), JSON.stringify({ name: '@librechat/backend' }));
  assert.deepEqual(
    flagsOf(detectChanges({ repoRoot: dir, eventName: 'pull_request', files: ['api/index.js'] })),
    ALL_TRUE,
  );

  // Malformed .github/guard-specs.json -> fail open.
  mkdirSync(join(dir, '.github'), { recursive: true });
  writeFileSync(join(dir, '.github/guard-specs.json'), '{invalid');
  assert.deepEqual(
    flagsOf(detectChanges({ repoRoot: dir, eventName: 'pull_request', files: ['api/index.js'] })),
    ALL_TRUE,
  );

  // Valid .github/guard-specs.json but not a git repo -> fail open.
  writeFileSync(join(dir, '.github/guard-specs.json'), JSON.stringify({ guards: {} }));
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
  write(origin, '.github/guard-specs.json', JSON.stringify({ guards: {} }));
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
    '/.github/guard-specs.json',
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

  // The base branch moves on, and the pull request is merged onto its newer commit.
  write(origin, 'packages/api/index.ts', 'export {};\n');
  git(origin, ['add', '.']);
  git(origin, ['commit', '-q', '-m', 'landed in between']);
  git(origin, ['checkout', '-q', '--detach', 'dev']);
  git(origin, ['merge', '-q', '--no-ff', '-m', 'Merge PR again', 'feature']);
  const laterSha = git(origin, ['rev-parse', 'HEAD']);
  const later = `+${laterSha}:refs/remotes/pull/1/merge`;
  git(checkout, ['fetch', '-q', '--depth=2', '--filter=blob:none', 'origin', later]);
  git(checkout, ['checkout', '-q', '--force', 'refs/remotes/pull/1/merge']);

  // The event still names the older base commit, which can be read.
  git(checkout, ['cat-file', '-e', `${baseSha}^{commit}`]);
  assert.deepEqual(resolveChangedFiles({ cwd: checkout, baseSha }), ['api/index.js']);
  assert.deepEqual(resolveChangedFiles({ cwd: checkout }), ['api/index.js']);

  // Without the parent of the merge commit there is nothing to compare with: every suite runs.
  const cut = join(root, 'cut');
  git(root, ['init', '-q', cut]);
  git(cut, ['fetch', '-q', '--depth=1', `file://${origin}`, laterSha]);
  git(cut, ['checkout', '-q', 'FETCH_HEAD']);
  const unread = detectChanges({ repoRoot: cut, eventName: 'pull_request', baseSha });
  assert.deepEqual(flagsOf(unread), ALL_TRUE);
  assert.match(unread.reason, /first parent/);

  // A commit that is no merge is compared with the named base, or with its parent without one.
  git(origin, ['checkout', '-q', 'feature']);
  write(origin, 'client/index.js', '');
  git(origin, ['add', '.']);
  git(origin, ['commit', '-q', '-m', 'second change']);
  assert.deepEqual(resolveChangedFiles({ cwd: origin, baseSha }), [
    'api/index.js',
    'client/index.js',
  ]);
  assert.deepEqual(resolveChangedFiles({ cwd: origin }), ['client/index.js']);

  // There, a named base that is neither readable nor the parent fails open.
  const mismatched = detectChanges({
    repoRoot: origin,
    eventName: 'pull_request',
    baseSha: '0'.repeat(40),
  });
  assert.deepEqual(flagsOf(mismatched), ALL_TRUE);
});

test('resolveChangedFiles includes both source and destination paths when moving files across workspaces', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-rename-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const git = (args) => {
    const result = spawnSync('git', args, {
      cwd: dir,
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

  const write = (rel, content) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };

  git(['init', '-q', '-b', 'dev']);
  write('package.json', JSON.stringify({ workspaces: ['api', 'client', 'packages/*'] }));
  write(
    'api/package.json',
    JSON.stringify({
      name: '@librechat/backend',
      dependencies: { '@librechat/api': '*', '@librechat/data-schemas': '*' },
    }),
  );
  write('client/package.json', JSON.stringify({ name: '@librechat/frontend' }));
  write(
    'packages/api/package.json',
    JSON.stringify({ name: '@librechat/api', dependencies: { '@librechat/data-schemas': '*' } }),
  );
  write('packages/data-schemas/package.json', JSON.stringify({ name: '@librechat/data-schemas' }));
  write(
    '.github/guard-specs.json',
    JSON.stringify({
      guards: {
        'packages/data-schemas/src/methods/documentdb.spec.ts': ['api/', 'packages/api/src/'],
      },
    }),
  );
  write(
    'api/server/utils/staticCache.js',
    'module.exports = function staticCache() { return 1; };\n',
  );
  write('client/src/utils/.keep', '');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);

  git(['checkout', '-q', '-b', 'move-file']);
  git(['mv', 'api/server/utils/staticCache.js', 'client/src/utils/moved.js']);
  git(['commit', '-q', '-m', 'move staticCache across workspaces']);

  const changed = resolveChangedFiles({ cwd: dir, baseSha });
  assert.deepEqual([...changed].sort(), [
    'api/server/utils/staticCache.js',
    'client/src/utils/moved.js',
  ]);

  const detected = detectChanges({ repoRoot: dir, eventName: 'pull_request', baseSha });
  assert.deepEqual(flagsOf(detected), {
    api: true,
    data_schemas: true,
    packages_api: true,
    golden: true,
    chat: false,
    client: true,
    full: false,
  });

  // Even without guard-specs watching api/, moving staticCache.js still selects api + packages/api + client.
  const graph = loadWorkspaceGraph(dir);
  assert.deepEqual(flagsOf(classifyFiles(changed, graph, [])), {
    api: true,
    data_schemas: false,
    packages_api: true,
    golden: true,
    chat: false,
    client: true,
    full: false,
  });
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
