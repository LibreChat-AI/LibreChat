import yaml from 'js-yaml';
import { test } from 'node:test';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { condition, interpolate } from './expressions.mjs';
import { groups } from '../../e2e/setup/tooling.ts';

const scriptsDir = fileURLToPath(new URL('.', import.meta.url));
const workflow = yaml.load(
  readFileSync(new URL('../workflows/playwright-mock.yml', import.meta.url), 'utf8'),
);
const selector = workflow.jobs.codegraph_select.steps.find((step) => step.id === 'sel');
const shards = workflow.jobs.e2e_shards;
/** The matrix's literals in the order its expression tries them: the pull request profile, the
 *  nightly whose head already passed a push run (Redis shards only), then the full nightly. */
const defaults = [...shards.strategy.matrix.matchAll(/fromJSON\('([^']+)'\)/g)].map((match) =>
  JSON.parse(match[1]),
);
const [, coveredNight, fullNight] = defaults;
const prMatrix = JSON.parse(selector.env.FULL_INCLUDE);

function assertPartition(matrix, store, suite, count) {
  const lanes = matrix.include.filter(
    (lane) => lane.stream_store === store && lane.suite === suite,
  );
  assert.equal(lanes.length, count);
  assert.deepEqual(
    lanes.map((lane) => lane.shard),
    Array.from({ length: count }, (_, index) => `${index + 1}/${count}`),
  );
  assert.ok(
    lanes.every((lane) => lane.redis_image === (store === 'redis' ? 'redis:7-alpine' : '')),
  );
}

function select(t, response, overrides = {}) {
  const scratch = mkdtempSync(join(scriptsDir, '.playwright-matrix-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  writeFileSync(join(scratch, 'response.json'), JSON.stringify(response));
  writeFileSync(join(scratch, 'output'), '');
  writeFileSync(join(scratch, 'selector.sh'), selector.run);
  writeFileSync(
    join(scratch, 'gh'),
    '#!/usr/bin/env bash\nprintf \'%s\\n\' \'{"path":"client/src/example.ts","status":"modified"}\'\nexit "${GH_EXIT:-0}"\n',
    { mode: 0o700 },
  );
  writeFileSync(
    join(scratch, 'curl'),
    '#!/usr/bin/env bash\ncat response.json\nexit "${CURL_EXIT:-0}"\n',
    { mode: 0o700 },
  );
  const result = spawnSync('bash', ['selector.sh'], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      PATH: `${scratch}:${process.env.PATH}`,
      FULL_INCLUDE: selector.env.FULL_INCLUDE,
      URL: 'https://selector.invalid',
      TOKEN: 'test-fixture',
      REPO: 'fixture/repo',
      PR: '1',
      BASE_SHA: 'base',
      HEAD_SHA: 'head',
      CHANGED: '1',
      E2E_SKIP_ARMED: '',
      GITHUB_OUTPUT: join(scratch, 'output'),
      GITHUB_STEP_SUMMARY: join(scratch, 'summary'),
      ...overrides,
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const outputs = Object.fromEntries(
    readFileSync(join(scratch, 'output'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
  return { outputs, matrix: outputs.e2e_include ? JSON.parse(outputs.e2e_include) : defaults[0] };
}

function decision(redis, mcp = true) {
  return { matrix: { 'playwright-mock': { redis_transport: redis, mcp_tool_list_changed: mcp } } };
}

const REPOSITORY = 'LibreChat-AI/LibreChat';
const event = (event_name, ref, payload = {}) => ({
  event_name,
  ref,
  repository: REPOSITORY,
  event: payload,
});
const pushToDev = event('push', 'refs/heads/dev');
const nightly = event('schedule', 'refs/heads/main');
const manual = event('workflow_dispatch', 'refs/heads/dev');
const pullRequest = (action, association = 'MEMBER', head = REPOSITORY) =>
  event('pull_request', 'refs/pull/1/merge', {
    action,
    pull_request: { author_association: association, head: { repo: { full_name: head } } },
  });

/** What the workflow's own expressions resolve to for one event, before any job has run. */
function resolve(github, { inputs = {}, select = {}, timings = {} } = {}) {
  const context = {
    github,
    inputs,
    vars: {},
    needs: { codegraph_select: { outputs: select }, shard_timings: { outputs: timings } },
  };
  const functions = { cancelled: () => false };
  const runs = (job) => condition(workflow.jobs[job].if, context, functions);
  return {
    jobs: {
      select: runs('codegraph_select'),
      shards: runs('e2e_shards'),
      mcp: runs('mcp_tool_list_changed'),
      apps: runs('mcp_apps'),
      gate: runs('e2e'),
    },
    matrix: interpolate(shards.strategy.matrix, context, functions),
    group: interpolate(workflow.concurrency.group, context, functions),
    cancels: interpolate(workflow.concurrency['cancel-in-progress'], context, functions),
  };
}

const everyLane = { select: true, shards: true, mcp: true, apps: true, gate: true };

/** True when the gate's only step runs, which is the step that fails the required check. */
function gateFails(results, mcpRun = '', groups = '') {
  return condition(workflow.jobs.e2e.steps[0].if, {
    needs: {
      shard_timings: { result: results.timings ?? 'success' },
      e2e_shards: { result: results.shards ?? 'success' },
      mcp_apps: { result: results.apps ?? 'success' },
      mcp_tool_list_changed: { result: results.mcp ?? 'success' },
      codegraph_select: { outputs: { mcp_run: mcpRun } },
      tooling_select: { result: results.selection ?? 'success', outputs: { groups } },
      e2e_tooling: { result: results.tooling ?? 'success' },
    },
  });
}

test('PR selection and fail-open defaults use thirty-six memory shards and four Redis transport shards', () => {
  assert.equal(defaults.length, 3);
  assert.deepEqual(defaults[0], prMatrix);
  assert.equal(prMatrix.include.length, 40);
  assertPartition(prMatrix, 'memory', 'full', 36);
  assertPartition(prMatrix, 'redis', 'transport', 4);
});

test('nightly and default manual runs retain full-suite coverage on both stores', () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.coverage.default, 'full');
  assert.equal(fullNight.include.length, 46);
  assertPartition(fullNight, 'memory', 'full', 36);
  assertPartition(fullNight, 'redis', 'full', 10);
});

test('a night whose head already passed a push run drops the memory shards and keeps every Redis shard', () => {
  assert.equal(coveredNight.include.length, 10);
  assertPartition(coveredNight, 'redis', 'full', 10);
  assert.deepEqual(
    coveredNight.include,
    fullNight.include.filter((lane) => lane.stream_store === 'redis'),
  );
  assert.deepEqual(resolve(nightly, { timings: { memory_covered: 'true' } }).matrix, coveredNight);
  for (const memory_covered of ['', 'false', undefined]) {
    assert.deepEqual(resolve(nightly, { timings: { memory_covered } }).matrix, fullNight);
  }
});

test('only the schedule can drop the memory shards', () => {
  const covered = { memory_covered: 'true' };
  assert.deepEqual(
    resolve(manual, { inputs: { coverage: 'full' }, timings: covered }).matrix,
    fullNight,
  );
  assert.deepEqual(
    resolve(manual, { inputs: { coverage: 'pr' }, timings: covered }).matrix,
    prMatrix,
  );
  assert.deepEqual(resolve(pushToDev, { timings: covered }).matrix, prMatrix);
  assert.deepEqual(resolve(pullRequest('opened'), { timings: covered }).matrix, prMatrix);
});

/** Runs the lookup step against a fake `gh` that prints this run id (or nothing), or fails. */
function lookup(t, { run = '', exit = 0 } = {}) {
  const scratch = mkdtempSync(join(scriptsDir, '.playwright-matrix-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  writeFileSync(join(scratch, 'output'), '');
  writeFileSync(join(scratch, 'summary'), '');
  writeFileSync(
    join(scratch, 'gh'),
    '#!/usr/bin/env bash\necho "$2" > asked\n[ "$FAKE_RUN" = "" ] || echo "$FAKE_RUN"\nexit "$FAKE_EXIT"\n',
    { mode: 0o700 },
  );
  const step = workflow.jobs.shard_timings.steps.find((entry) => entry.id === 'covered');
  const result = spawnSync('bash', ['-e', '-c', step.run], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      PATH: `${scratch}:${process.env.PATH}`,
      REPO: 'fixture/repo',
      SHA: 'a'.repeat(40),
      GH_TOKEN: 'test-fixture',
      FAKE_RUN: String(run),
      FAKE_EXIT: String(exit),
      GITHUB_OUTPUT: join(scratch, 'output'),
      GITHUB_STEP_SUMMARY: join(scratch, 'summary'),
    },
  });
  return {
    status: result.status,
    output: readFileSync(join(scratch, 'output'), 'utf8'),
    summary: readFileSync(join(scratch, 'summary'), 'utf8'),
    asked: readFileSync(join(scratch, 'asked'), 'utf8').trim(),
  };
}

test('the nightly asks whether a green push run exists for its own commit, and any doubt keeps the lane', (t) => {
  const resolver = workflow.jobs.shard_timings;
  assert.equal(resolver.outputs.memory_covered, '${{ steps.covered.outputs.memory_covered }}');
  const step = resolver.steps.find((entry) => entry.id === 'covered');
  assert.equal(step['continue-on-error'], true);
  for (const [event, runs] of [
    ['schedule', true],
    ['push', false],
    ['pull_request', false],
    ['merge_group', false],
    ['workflow_dispatch', false],
  ]) {
    assert.equal(condition(step.if, { github: { event_name: event } }), runs, event);
  }
  const found = lookup(t, { run: 47870621808 });
  assert.equal(found.status, 0);
  assert.equal(found.output, 'memory_covered=true\n');
  assert.match(found.summary, /runs\/47870621808/);
  assert.equal(
    found.asked,
    `repos/fixture/repo/actions/workflows/playwright-mock.yml/runs?head_sha=${'a'.repeat(40)}&event=push&status=success&per_page=1`,
  );
  const none = lookup(t);
  assert.equal(none.status, 0);
  assert.equal(none.output, '');
  const failed = lookup(t, { exit: 1 });
  assert.notEqual(failed.status, 0);
  assert.equal(failed.output, '');
});

test('PR and nightly matrices preserve both registered-email change modes on one memory shard', () => {
  for (const matrix of [prMatrix, fullNight]) {
    const emailLanes = matrix.include.filter((lane) => lane.email_change === 'true');
    assert.equal(emailLanes.length, 1);
    assert.equal(emailLanes[0].stream_store, 'memory');
    assert.match(emailLanes[0].shard, /^1\//);
  }
  assert.equal(
    shards.steps.filter((step) => step.if === "matrix.email_change == 'true'").length,
    2,
  );
});

test('manual PR coverage opts into the PR fallback matrix without bypassing the PR author gate', () => {
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.coverage.options, ['full', 'pr']);
  assert.deepEqual(resolve(manual, { inputs: { coverage: 'pr' } }).matrix, prMatrix);
  assert.deepEqual(resolve(manual, { inputs: { coverage: 'full' } }).matrix, fullNight);
  assert.match(shards.if, /github\.event_name == 'workflow_dispatch'/);
  assert.match(shards.if, /github\.event\.pull_request\.author_association/);
});

test('every shard has a unique job name and artifact namespace', () => {
  for (const matrix of [prMatrix, ...defaults]) {
    for (const key of ['name', 'artifact']) {
      assert.equal(new Set(matrix.include.map((lane) => lane[key])).size, matrix.include.length);
    }
  }
});

test('every lane plans its shard from the recorded timings in its own config, on one worker', () => {
  const step = shards.steps.find((entry) => entry.id === 'suite');
  assert.equal(step.if, undefined);
  assert.match(step.run, /playwright-shards\.mjs plan[\s\S]*--shard '\$\{\{ matrix\.shard \}\}'/);
  assert.match(step.run, /--config="\$E2E_CONFIG" --list/);
  assert.match(step.run, /--config="\$E2E_CONFIG" --test-list=e2e\/\.generated\/shard-tests\.txt/);
  assert.doesNotMatch(step.run, /--workers/);
  /** No step shards a lane by test count any more. */
  assert.ok(shards.steps.every((entry) => !/--shard=/.test(entry.run ?? '')));
  const lane = (suite, store) =>
    Object.fromEntries(
      ['E2E_CONFIG', 'E2E_SKIP', 'E2E_SHARD_RESERVE'].map((key) => [
        key,
        interpolate(
          step.env[key],
          {
            matrix: { suite, stream_store: store },
            needs: { codegraph_select: { outputs: { e2e_skip: 'specs/mock/a.spec.ts' } } },
          },
          {},
        ),
      ]),
    );
  assert.deepEqual(lane('full', 'memory'), {
    E2E_CONFIG: 'e2e/playwright.config.mock.ts',
    E2E_SKIP: 'specs/mock/a.spec.ts',
    E2E_SHARD_RESERVE: '1:160',
  });
  assert.deepEqual(lane('full', 'redis'), {
    E2E_CONFIG: 'e2e/playwright.config.mock.ts',
    E2E_SKIP: 'specs/mock/a.spec.ts',
    E2E_SHARD_RESERVE: '',
  });
  assert.deepEqual(lane('transport', 'redis'), {
    E2E_CONFIG: 'e2e/playwright.config.redis.ts',
    E2E_SKIP: '',
    E2E_SHARD_RESERVE: '',
  });
  const config = readFileSync(
    new URL('../../e2e/playwright.config.mock.ts', import.meta.url),
    'utf8',
  );
  assert.match(config, /workers: 1,/);
  assert.equal(shards['runs-on'], 'ubuntu-latest');
});

test('an explicit Redis skip drops every transport shard and no memory shard', (t) => {
  const { matrix, outputs } = select(t, decision(false, false));
  assert.equal(outputs.decided, 'true');
  assert.equal(outputs.mcp_run, 'false');
  assert.equal(matrix.include.length, 36);
  assertPartition(matrix, 'memory', 'full', 36);
});

test('missing or non-boolean Redis decisions retain every transport shard', (t) => {
  for (const redis of [true, 'false', null, undefined]) {
    const { matrix } = select(t, decision(redis));
    assert.deepEqual(matrix, prMatrix);
    assertPartition(matrix, 'redis', 'transport', 4);
  }
});

test('unavailable configuration, failed requests, and incomplete file lists fall back to the full PR matrix', (t) => {
  for (const overrides of [
    { URL: '' },
    { TOKEN: '' },
    { CURL_EXIT: '28' },
    { GH_EXIT: '1' },
    { CHANGED: '2' },
  ]) {
    const { matrix, outputs } = select(t, decision(false, false), overrides);
    assert.equal(outputs.e2e_include, undefined);
    assert.equal(outputs.mcp_run, undefined);
    assert.deepEqual(matrix, prMatrix);
  }
  const { matrix, outputs } = select(t, {});
  assert.equal(outputs.e2e_include, undefined);
  assert.deepEqual(matrix, prMatrix);
});

test('graduated spec skips keep the same pool across shards and remain opt-in', (t) => {
  const response = {
    ...decision(true),
    e2e: { fail_open: false, graduated: ['e2e/specs/mock/sidebar.spec.ts'] },
  };
  const dark = select(t, response);
  assert.equal(dark.outputs.e2e_skip, '');
  const armed = select(t, response, { E2E_SKIP_ARMED: 'on' });
  assert.equal(armed.outputs.e2e_skip, 'specs/mock/sidebar.spec.ts');
  assert.deepEqual(armed.matrix, prMatrix);
  const fallback = select(
    t,
    { ...response, e2e: { ...response.e2e, fail_open: true } },
    { E2E_SKIP_ARMED: 'on' },
  );
  assert.equal(fallback.outputs.e2e_skip, '');
  assert.deepEqual(fallback.matrix, prMatrix);
});

/** What the `shard_timings` hand-off step outputs for one downloaded file, or for none. */
function handOff(t, cached) {
  const scratch = mkdtempSync(join(scriptsDir, '.playwright-matrix-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  if (cached !== undefined) {
    mkdirSync(join(scratch, 'e2e', '.generated'), { recursive: true });
    writeFileSync(join(scratch, 'e2e', '.generated', 'shard-timings.json'), cached);
  }
  writeFileSync(join(scratch, 'output'), '');
  const step = workflow.jobs.shard_timings.steps.find((entry) => entry.id === 'read');
  const result = spawnSync('bash', ['-e', '-c', step.run], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(scratch, 'output') },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return readFileSync(join(scratch, 'output'), 'utf8');
}

test('every shard plans from the one copy of the timings its run resolved', (t) => {
  const resolver = workflow.jobs.shard_timings;
  assert.equal(resolver.outputs.timings, '${{ steps.read.outputs.timings }}');
  assert.ok(shards.needs.includes('shard_timings'));
  const full = shards.steps.find((entry) => entry.id === 'suite');
  assert.equal(full.env.E2E_SHARD_TIMINGS, '${{ needs.shard_timings.outputs.timings }}');
  assert.match(full.run, /--timings "\$TIMINGS"/);
  assert.ok(shards.steps.every((step) => !JSON.stringify(step.with ?? {}).includes('timings')));
  assert.equal(
    handOff(t, JSON.stringify({ files: { 'a.spec.ts': 1.5, 'b.spec.ts': 'slow' } }, null, 2)),
    'timings={"files":{"a.spec.ts":1.5}}\n',
  );
});

test('missing or malformed recorded timings leave every shard on the committed file', (t) => {
  const full = shards.steps.find((entry) => entry.id === 'suite');
  assert.match(full.run, /^TIMINGS=e2e\/timings\.mock\.json\nif \[ -n "\$E2E_SHARD_TIMINGS" \]/);
  for (const cached of [undefined, '', '{not json', '[]', '{"files":[1]}', '{"files":{}}']) {
    assert.equal(handOff(t, cached), '', String(cached));
  }
});

/** Runs the `shard_timings` download step against a fake `gh` serving these artifacts. */
function download(t, artifacts) {
  const scratch = mkdtempSync(join(scriptsDir, '.playwright-matrix-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  writeFileSync(join(scratch, 'list.json'), JSON.stringify({ artifacts }));
  writeFileSync(join(scratch, 'shard-timings.json'), '{"files":{"a.spec.ts":2}}');
  const zipped = spawnSync('zip', ['-q', 'timings.zip', 'shard-timings.json'], { cwd: scratch });
  assert.equal(zipped.status, 0, String(zipped.stderr));
  rmSync(join(scratch, 'shard-timings.json'));
  writeFileSync(
    join(scratch, 'gh'),
    [
      '#!/usr/bin/env bash',
      'case "$2" in',
      '  *"/artifacts?"*) jq -r "$4" list.json ;;',
      '  */zip) echo "$2" >> fetched; cat timings.zip ;;',
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  const step = workflow.jobs.shard_timings.steps.find((entry) => entry.id === 'restore');
  const result = spawnSync('bash', ['-e', '-c', step.run], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      PATH: `${scratch}:${process.env.PATH}`,
      REPO: 'fixture/repo',
      GH_TOKEN: 'test-fixture',
      RUNNER_TEMP: scratch,
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const read = (name) => {
    try {
      return readFileSync(join(scratch, name), 'utf8');
    } catch {
      return undefined;
    }
  };
  return { fetched: read('fetched'), timings: read('e2e/.generated/shard-timings.json') };
}

const artifact = (id, created_at, { branch = 'dev', head = 1, expired = false } = {}) => ({
  id,
  expired,
  created_at,
  workflow_run: { head_branch: branch, head_repository_id: head, repository_id: 1 },
});

test('every ref downloads the newest timings published from dev in this repository', (t) => {
  const resolver = workflow.jobs.shard_timings;
  assert.deepEqual(resolver.permissions, { actions: 'read' });
  const restore = resolver.steps.find((entry) => entry.id === 'restore');
  assert.equal(restore['continue-on-error'], true);
  assert.equal(restore.uses, undefined);
  const { fetched, timings } = download(t, [
    artifact(1, '2026-11-20T00:00:00Z'),
    artifact(5, '2026-11-24T12:00:00Z', { expired: true }),
    artifact(2, '2026-11-24T10:00:00Z'),
    artifact(3, '2026-11-24T11:00:00Z', { head: 2 }),
    artifact(4, '2026-11-24T11:30:00Z', { branch: 'feature' }),
  ]);
  assert.equal(fetched, 'repos/fixture/repo/actions/artifacts/2/zip\n');
  assert.equal(timings, '{"files":{"a.spec.ts":2}}');
});

test('with no published timings the download leaves the shards on the committed file', (t) => {
  const { fetched, timings } = download(t, [
    artifact(3, '2026-11-24T11:00:00Z', { head: 2 }),
    artifact(4, '2026-11-24T11:30:00Z', { branch: 'feature' }),
  ]);
  assert.equal(fetched, undefined);
  assert.equal(timings, undefined);
});

test('timings are published only by a push, as the artifact the shards download', () => {
  const recorder = yaml.load(
    readFileSync(new URL('../workflows/playwright-timings.yml', import.meta.url), 'utf8'),
  ).jobs.record;
  const find = recorder.steps.find((entry) => entry.id === 'runs');
  assert.match(find.run, /--workflow playwright-mock\.yml --branch dev --event push/);
  assert.match(find.run, /--status success/);
  const restore = workflow.jobs.shard_timings.steps.find((entry) => entry.id === 'restore');
  const publish = recorder.steps.find((entry) =>
    entry.uses?.startsWith('actions/upload-artifact@'),
  );
  assert.ok(restore.run.includes(`name=${publish.with.name}&`));
  assert.equal(publish.with.path, 'e2e/.generated/shard-timings.json');
  assert.match(restore.run, / shard-timings\.json -d e2e\/\.generated/);
  const marker = recorder.steps.find((entry) => entry.uses?.startsWith('actions/cache/save@'));
  const lookup = recorder.steps.find((entry) => entry.id === 'recorded');
  assert.equal(marker.with.key, lookup.with.key);
  const runs = (step, event, built) =>
    condition(step.if, {
      github: { event_name: event },
      steps: { build: { outputs: { built } } },
    });
  for (const step of [publish, marker]) {
    assert.equal(runs(step, 'push', 'true'), true);
    assert.equal(runs(step, 'push', ''), false);
    assert.equal(runs(step, 'pull_request', 'true'), false);
  }
  assert.ok(recorder.steps.indexOf(publish) < recorder.steps.indexOf(marker));
});

test('the required gate still waits for all shards and rejects failures without fighting cancellation', () => {
  const gate = workflow.jobs.e2e;
  assert.equal(gate.name, 'e2e');
  assert.deepEqual(gate.needs, [
    'codegraph_select',
    'shard_timings',
    'e2e_shards',
    'mcp_tool_list_changed',
    'mcp_apps',
    'tooling_select',
    'e2e_tooling',
  ]);
  assert.equal(shards.strategy['fail-fast'], false);
  assert.match(gate.if, /!cancelled\(\)/);
  assert.match(shards.if, /!cancelled\(\)/);
  assert.match(gate.steps[0].if, /needs\.e2e_shards\.result != 'success'/);
  assert.match(gate.steps[0].if, /needs\.mcp_apps\.result != 'success'/);
  assert.match(gate.steps[0].if, /needs\.mcp_tool_list_changed\.result != 'success'/);
  assert.match(gate.steps[0].if, /needs\.codegraph_select\.outputs\.mcp_run == 'false'/);
  assert.equal(gate.steps[0].run, 'exit 1');
  assert.equal(resolve(pullRequest('synchronize')).cancels, true);
});

test('a push to dev runs every lane on the pull request matrix with nothing narrowed', () => {
  assert.deepEqual(workflow.on.push.branches, ['dev']);
  assert.deepEqual(workflow.on.push.paths, workflow.on.pull_request.paths);
  const { jobs, matrix } = resolve(pushToDev);
  assert.deepEqual(jobs, { ...everyLane, select: false });
  assert.deepEqual(matrix, prMatrix);
  assert.equal(gateFails({}), false);
  assert.equal(gateFails({ shards: 'failure' }), true);
  assert.equal(gateFails({ timings: 'failure' }), true);
  assert.equal(gateFails({ apps: 'failure' }), true);
  assert.equal(gateFails({ mcp: 'failure' }), true);
  /** No selector ran on a push, so a skipped MCP lane is a fault there, not a decision. */
  assert.equal(gateFails({ mcp: 'skipped' }), true);
  assert.equal(gateFails({ mcp: 'skipped' }, 'false'), false);
  assert.equal(gateFails({ tooling: 'failure' }), true);
  assert.equal(gateFails({ selection: 'failure' }), true);
  /** The tooling specs may skip only when the selection named no group, which a push never does. */
  assert.equal(gateFails({ tooling: 'skipped' }), true);
  assert.equal(gateFails({ tooling: 'skipped' }, '', '[]'), false);
});

test('the tooling selection runs every group of e2e/setup/tooling.ts and filters each one', () => {
  const select = workflow.jobs.tooling_select;
  const all = JSON.parse(select.outputs.groups.match(/'(\[[^']*\])'/)[1]);
  const paths = select.steps.find((step) => step.id === 'paths');
  const filters = Object.keys(yaml.load(paths.with.filters));
  const names = Object.keys(groups);
  assert.deepEqual(all, names);
  assert.deepEqual(filters, names);
  assert.equal(
    workflow.jobs.e2e_tooling.strategy.matrix.group,
    '${{ fromJSON(needs.tooling_select.outputs.groups) }}',
  );
});

test('dev pushes never cancel each other and share no group with any other event', () => {
  const pushed = resolve(pushToDev);
  assert.equal(pushed.group, 'playwright-mock-post-merge-refs/heads/dev');
  assert.equal(pushed.cancels, false);
  const others = [pullRequest('opened'), pullRequest('synchronize'), nightly, manual].map(
    (github) => resolve(github),
  );
  assert.deepEqual(
    others.map(({ group }) => group),
    [
      'playwright-mock-refs/pull/1/merge',
      'playwright-mock-refs/pull/1/merge',
      'playwright-mock-refs/heads/main',
      'playwright-mock-refs/heads/dev',
    ],
  );
  assert.ok(others.every(({ cancels }) => cancels === true));
});

test('pull request, nightly and manual runs resolve as they did without the push trigger', () => {
  const opened = resolve(pullRequest('opened'));
  assert.deepEqual(opened.jobs, { ...everyLane, select: false });
  assert.deepEqual(opened.matrix, prMatrix);

  const memoryOnly = { include: prMatrix.include.filter((lane) => lane.suite === 'full') };
  const narrowed = resolve(pullRequest('synchronize'), {
    select: { e2e_include: JSON.stringify(memoryOnly), mcp_run: 'false' },
  });
  assert.deepEqual(narrowed.jobs, { ...everyLane, mcp: false });
  assert.deepEqual(narrowed.matrix, memoryOnly);

  const outsider = resolve(pullRequest('synchronize', 'CONTRIBUTOR', 'someone/LibreChat'));
  assert.deepEqual(outsider.jobs, {
    select: false,
    shards: false,
    mcp: false,
    apps: false,
    gate: false,
  });
  const sameRepositoryBot = resolve(pullRequest('opened', 'NONE'));
  assert.deepEqual(sameRepositoryBot.jobs, { ...everyLane, select: false });

  for (const github of [nightly, manual]) {
    const run = resolve(github);
    assert.deepEqual(run.jobs, { ...everyLane, select: false });
    assert.deepEqual(run.matrix, fullNight);
  }
});
