import yaml from 'js-yaml';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { rmSync, mkdirSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { condition, interpolate } from './expressions.mjs';
import { groups } from '../../e2e/setup/tooling.ts';

const scriptsDir = fileURLToPath(new URL('.', import.meta.url));
const workflow = yaml.load(
  readFileSync(new URL('../workflows/playwright-mock.yml', import.meta.url), 'utf8'),
);
const shards = workflow.jobs.e2e_shards;
/** The matrix's literals in the order its expression tries them: the pull request profile, the
 *  nightly whose head already passed a push run (Redis shards only), then the full nightly. */
const defaults = [...shards.strategy.matrix.matchAll(/fromJSON\('([^']+)'\)/g)].map((match) =>
  JSON.parse(match[1]),
);
const [prMatrix, coveredNight, fullNight] = defaults;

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

const REPOSITORY = 'LibreChat-AI/LibreChat';
const event = (event_name, ref, payload = {}, sha = 'a'.repeat(40)) => ({
  workflow: workflow.name,
  event_name,
  ref,
  sha,
  repository: REPOSITORY,
  event: payload,
});
const pushToDev = event('push', 'refs/heads/dev', {}, '1'.repeat(40));
const nightly = event('schedule', 'refs/heads/main', {}, '3'.repeat(40));
const manual = event('workflow_dispatch', 'refs/heads/dev', {}, '4'.repeat(40));
const pullRequest = (action, association = 'MEMBER', head = REPOSITORY) =>
  event(
    'pull_request',
    'refs/pull/1/merge',
    {
      action,
      pull_request: {
        number: 1,
        author_association: association,
        head: { repo: { full_name: head } },
      },
    },
    '5'.repeat(40),
  );

/** What the workflow's own expressions resolve to for one event, before any job has run. */
function resolve(github, { inputs = {}, coverage = {}, vars = {} } = {}) {
  const context = {
    github,
    inputs,
    vars,
    needs: { coverage: { outputs: coverage } },
  };
  const functions = { cancelled: () => false };
  const runs = (job) => condition(workflow.jobs[job].if, context, functions);
  return {
    jobs: {
      coverage: runs('coverage'),
      shards: runs('e2e_shards'),
      tooling: runs('e2e_tooling'),
      mcp: runs('mcp_tool_list_changed'),
      recovery: runs('replica_recovery'),
      host: runs('agent_host'),
      apps: runs('mcp_apps'),
      gate: runs('e2e'),
      window: runs('window'),
    },
    matrix: interpolate(shards.strategy.matrix, context, functions),
    toolingMatrix: interpolate(workflow.jobs.e2e_tooling.strategy.matrix, context, functions),
    group: interpolate(workflow.concurrency.group, context, functions),
    cancels: interpolate(workflow.concurrency['cancel-in-progress'], context, functions),
  };
}

const everyLane = {
  coverage: false,
  shards: true,
  tooling: true,
  mcp: true,
  recovery: true,
  host: true,
  apps: true,
  gate: true,
  window: false,
};

/** True when the gate's last step runs, which is the step that fails the required check. */
function gateFails(results, event = 'push') {
  return condition(workflow.jobs.e2e.steps.at(-1).if, {
    github: { event_name: event },
    needs: {
      coverage: { result: results.coverage ?? (event === 'schedule' ? 'success' : 'skipped') },
      e2e_shards: { result: results.shards ?? 'success' },
      mcp_apps: { result: results.apps ?? 'success' },
      mcp_tool_list_changed: { result: results.mcp ?? 'success' },
      replica_recovery: { result: results.recovery ?? 'success' },
      agent_host: { result: results.host ?? 'success' },
      e2e_tooling: { result: results.tooling ?? 'success' },
    },
  });
}

test('the pull request profile splits memory and redis transport across 40 workers=1 lanes', () => {
  assert.equal(defaults.length, 3);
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
  assert.deepEqual(resolve(nightly, { coverage: { memory_covered: 'true' } }).matrix, coveredNight);
  for (const memory_covered of ['', 'false', undefined]) {
    assert.deepEqual(resolve(nightly, { coverage: { memory_covered } }).matrix, fullNight);
  }
});

test('only the schedule can drop the memory shards', () => {
  const covered = { memory_covered: 'true' };
  assert.deepEqual(
    resolve(manual, { inputs: { coverage: 'full' }, coverage: covered }).matrix,
    fullNight,
  );
  assert.deepEqual(
    resolve(manual, { inputs: { coverage: 'pr' }, coverage: covered }).matrix,
    prMatrix,
  );
  assert.deepEqual(resolve(pushToDev, { coverage: covered }).matrix, prMatrix);
  assert.deepEqual(resolve(pullRequest('opened'), { coverage: covered }).matrix, prMatrix);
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
  const step = workflow.jobs.coverage.steps.find((entry) => entry.id === 'covered');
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
  const resolver = workflow.jobs.coverage;
  assert.equal(resolver.outputs.memory_covered, '${{ steps.covered.outputs.memory_covered }}');
  assert.deepEqual(resolver.permissions, { actions: 'read' });
  const step = resolver.steps.find((entry) => entry.id === 'covered');
  assert.equal(step['continue-on-error'], true);
  /** Only the schedule asks; every other event skips the job, which then holds no shard back. */
  for (const [event, runs] of [
    ['schedule', true],
    ['push', false],
    ['pull_request', false],
    ['merge_group', false],
    ['workflow_dispatch', false],
  ]) {
    assert.equal(condition(resolver.if, { github: { event_name: event } }), runs, event);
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
  for (const matrix of defaults) {
    for (const key of ['name', 'artifact']) {
      assert.equal(new Set(matrix.include.map((lane) => lane[key])).size, matrix.include.length);
    }
  }
});

test('every lane plans its shard statically and runs with workers=1', () => {
  const step = shards.steps.find((entry) => entry.id === 'suite');
  assert.equal(step.if, undefined);
  assert.match(
    step.run,
    /playwright-shards\.mjs plan[\s\S]*--dir e2e\/specs\/mock[\s\S]*--config "\$E2E_CONFIG"[\s\S]*--project all[\s\S]*--shard '\$\{\{ matrix\.shard \}\}'/,
  );
  assert.doesNotMatch(step.run, /--list/);
  assert.match(
    step.run,
    /npx playwright test --config="\$E2E_CONFIG" --test-list=e2e\/\.generated\/shard-tests\.txt/,
  );
  /** Every shard runs its whole partition; no step subtracts specs from the plan. */
  assert.doesNotMatch(step.run, /--skip/);
  assert.equal(step.env.E2E_SKIP, undefined);
  /** No step shards a lane by test count any more. */
  assert.ok(shards.steps.every((entry) => !/--shard=/.test(entry.run ?? '')));
  const lane = (suite, store) =>
    Object.fromEntries(
      ['E2E_CONFIG', 'E2E_SHARD_RESERVE'].map((key) => [
        key,
        interpolate(step.env[key], { matrix: { suite, stream_store: store } }, {}),
      ]),
    );
  assert.deepEqual(lane('full', 'memory'), {
    E2E_CONFIG: 'e2e/playwright.config.mock.ts',
    E2E_SHARD_RESERVE: '1:160',
  });
  assert.deepEqual(lane('full', 'redis'), {
    E2E_CONFIG: 'e2e/playwright.config.mock.ts',
    E2E_SHARD_RESERVE: '',
  });
  assert.deepEqual(lane('transport', 'redis'), {
    E2E_CONFIG: 'e2e/playwright.config.redis.ts',
    E2E_SHARD_RESERVE: '',
  });
  const config = readFileSync(
    new URL('../../e2e/playwright.config.mock.ts', import.meta.url),
    'utf8',
  );
  assert.match(config, /workers: 1,/);
  assert.equal(shards['runs-on'], 'ubuntu-latest');
  /** Shards restore caches read-only on PRs and save only from shard 1 on push to dev/main. */
  const cacheSteps = shards.steps.filter((entry) => /^actions\/cache(@|\/)/.test(entry.uses ?? ''));
  assert.ok(cacheSteps.length > 0);
  for (const entry of cacheSteps) {
    assert.doesNotMatch(entry.uses, /^actions\/cache@/, `${entry.name} must split restore/save`);
    if (entry.uses.startsWith('actions/cache/save@')) {
      assert.match(entry.if, /github\.event_name == 'push'/, entry.name);
      assert.match(entry.if, /matrix\.artifact == 'memory-1-of-36'/, entry.name);
    }
  }
});

const timingsStep = shards.steps.find((entry) => entry.id === 'timings');
const RUN_CREATED = '2026-12-10T12:00:00Z';
const COMMITTED = '{"files":{"committed.spec.ts":1}}\n';
const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const key = (lane) => lane.replaceAll('-', '_');

/**
 * Runs the shards' timings step for one lane against a fake `gh` that serves this run, these
 * artifacts and a zip of `recorded`. `fail` names the request (`run`, `list` or `zip`) that
 * fails, and `failures` how many times in a row before it answers.
 */
function resolveTimings(
  t,
  {
    artifacts = [],
    recorded = '{"files":{"a.spec.ts":2}}',
    lane = 'memory-3-of-36',
    fail = '',
    failures = 99,
  } = {},
) {
  const scratch = mkdtempSync(join(scriptsDir, '.playwright-matrix-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  mkdirSync(join(scratch, 'e2e'));
  mkdirSync(join(scratch, 'tmp'));
  writeFileSync(join(scratch, 'e2e', 'timings.mock.json'), COMMITTED);
  writeFileSync(join(scratch, 'run.json'), JSON.stringify({ id: 42, created_at: RUN_CREATED }));
  writeFileSync(join(scratch, 'list.json'), JSON.stringify({ artifacts }));
  writeFileSync(join(scratch, 'shard-timings.json'), recorded);
  const zipped = spawnSync('zip', ['-q', 'timings.zip', 'shard-timings.json'], { cwd: scratch });
  assert.equal(zipped.status, 0, String(zipped.stderr));
  rmSync(join(scratch, 'shard-timings.json'));
  writeFileSync(join(scratch, 'output'), '');
  writeFileSync(
    join(scratch, 'gh'),
    [
      '#!/usr/bin/env bash',
      'case "$2" in',
      '  */actions/runs/*) kind=run; body=run.json ;;',
      '  *"/artifacts?"*) kind=list; echo "$2" >> listed',
      '    page=${2##*page=}; jq "{artifacts: .artifacts[($page - 1) * 100:$page * 100]}" list.json > page.json',
      '    body=page.json ;;',
      '  */zip) kind=zip; body=timings.zip; echo "$2" >> fetched ;;',
      '  *) exit 2 ;;',
      'esac',
      'if [ "$kind" = "$FAIL" ]; then',
      '  echo x >> "failed-$kind"',
      '  [ "$(wc -l < "failed-$kind")" -gt "$FAILURES" ] || { echo partial; exit 1; }',
      'fi',
      'cat "$body"',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  const result = spawnSync('bash', ['-e', '-c', timingsStep.run], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      PATH: `${scratch}:${process.env.PATH}`,
      REPO: 'fixture/repo',
      RUN: '42',
      LANE: lane,
      GH_TOKEN: 'test-fixture',
      RUNNER_TEMP: join(scratch, 'tmp'),
      GITHUB_OUTPUT: join(scratch, 'output'),
      RETRY_DELAY: '0',
      FAIL: fail,
      FAILURES: String(failures),
    },
  });
  const read = (name) => {
    try {
      return readFileSync(join(scratch, name), 'utf8');
    } catch {
      return undefined;
    }
  };
  const outputs = Object.fromEntries(
    read('output')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return {
    status: result.status,
    log: result.stdout + result.stderr,
    outputs,
    fetched: read('fetched'),
    pages: (read('listed') ?? '').split('\n').filter(Boolean).length,
    planned: outputs.file === undefined ? undefined : read(outputs.file),
  };
}

const minutes = (offset) => new Date(Date.parse(RUN_CREATED) + offset * 60_000).toISOString();
const artifact = (id, created_at, { branch = 'dev', head = 1, expired = false } = {}) => ({
  id,
  expired,
  created_at,
  workflow_run: { head_branch: branch, head_repository_id: head, repository_id: 1 },
});

test('every shard reads the timings itself, so no job ahead of it adds a runner wait', () => {
  assert.deepEqual(shards.needs, ['coverage']);
  assert.deepEqual(shards.permissions, { contents: 'read', actions: 'read' });
  /** The step runs right after the checkout, before anything costly, and fails the shard. */
  assert.equal(shards.steps.indexOf(timingsStep), 1);
  assert.equal(timingsStep['continue-on-error'], undefined);
  assert.equal(timingsStep.env.RUN, '${{ github.run_id }}');
  assert.equal(timingsStep.env.LANE, '${{ matrix.artifact }}');
  const suite = shards.steps.find((entry) => entry.id === 'suite');
  assert.equal(suite.env.E2E_SHARD_TIMINGS, '${{ steps.timings.outputs.file }}');
  assert.match(suite.run, /--timings "\$\{E2E_SHARD_TIMINGS:\?\}"/);
  assert.ok(shards.steps.every((step) => !JSON.stringify(step.with ?? {}).includes('timings')));
});

test('every lane of every matrix reports its plan under its own output name', () => {
  const lanes = [
    ...new Set(defaults.flatMap((matrix) => matrix.include.map((lane) => lane.artifact))),
  ];
  assert.equal(lanes.length, 50);
  assert.deepEqual(
    shards.outputs,
    Object.fromEntries(
      lanes.map((lane) => [key(lane), `\${{ steps.timings.outputs.${key(lane)} }}`]),
    ),
  );
});

test('shards resolve the newest dev timings created ten minutes before their run', (t) => {
  const artifacts = [
    artifact(1, minutes(-600)),
    artifact(2, minutes(-11)),
    artifact(3, minutes(-30), { head: 2 }),
    artifact(4, minutes(-20), { branch: 'feature' }),
    artifact(5, minutes(-15), { expired: true }),
    /** Still uploading, perhaps, when the first shard looked: no shard takes it. */
    artifact(6, minutes(-9)),
    artifact(7, minutes(3)),
  ];
  const recorded = JSON.stringify({ files: { 'a.spec.ts': 2, 'gone.spec.ts': 'slow' } }, null, 2);
  const planned = '{"files":{"a.spec.ts":2}}\n';
  const plans = ['memory-3-of-36', 'redis-transport-2-of-4'].map((lane) => {
    const resolved = resolveTimings(t, { artifacts, recorded, lane });
    assert.equal(resolved.status, 0, resolved.log);
    assert.equal(resolved.fetched, 'repos/fixture/repo/actions/artifacts/2/zip\n');
    assert.equal(resolved.outputs.file, 'e2e/.generated/shard-timings.json');
    assert.equal(resolved.planned, planned);
    assert.deepEqual(Object.keys(resolved.outputs), ['file', key(lane)]);
    return resolved.outputs[key(lane)];
  });
  assert.deepEqual(plans, [`${sha(planned)} artifact 2`, `${sha(planned)} artifact 2`]);
});

test('a re-run reads past the pages of artifacts published after its run', (t) => {
  /** Two pages of newer artifacts, then the one the run's first attempt planned from. */
  const newer = Array.from({ length: 150 }, (_, index) =>
    artifact(100 + index, minutes(60 + index)),
  );
  const older = [artifact(2, minutes(-11)), artifact(1, minutes(-600))];
  const resolved = resolveTimings(t, { artifacts: [...newer.reverse(), ...older] });
  assert.equal(resolved.status, 0, resolved.log);
  assert.equal(resolved.pages, 2);
  assert.equal(resolved.fetched, 'repos/fixture/repo/actions/artifacts/2/zip\n');
  /** A fresh run stops at the first page, and an exhausted listing leaves the committed file. */
  assert.equal(resolveTimings(t, { artifacts: older }).pages, 1);
  const none = resolveTimings(t, { artifacts: newer.slice(0, 100) });
  assert.equal(none.status, 0, none.log);
  assert.equal(none.pages, 2);
  assert.equal(none.outputs.file, 'e2e/timings.mock.json');
});

test('missing or malformed recorded timings put every shard on the committed file', (t) => {
  const none = resolveTimings(t, { artifacts: [artifact(7, minutes(3))] });
  assert.equal(none.status, 0, none.log);
  assert.equal(none.fetched, undefined);
  for (const recorded of [
    '',
    '{not json',
    '[]',
    '{"files":[1]}',
    '{"files":{}}',
    '{"files":{"a":"slow"}}',
  ]) {
    const malformed = resolveTimings(t, { artifacts: [artifact(2, minutes(-11))], recorded });
    assert.equal(malformed.status, 0, malformed.log);
    assert.match(malformed.log, /malformed/);
  }
  for (const resolved of [
    none,
    resolveTimings(t, { artifacts: [artifact(2, minutes(-11))], recorded: '[]' }),
  ]) {
    assert.equal(resolved.outputs.file, 'e2e/timings.mock.json');
    assert.equal(resolved.planned, COMMITTED);
    assert.equal(
      resolved.outputs.memory_3_of_36,
      `${sha(COMMITTED)} the committed e2e/timings.mock.json`,
    );
  }
});

test('a lookup that keeps failing fails the shard rather than planning from the committed file', (t) => {
  const artifacts = [artifact(2, minutes(-11))];
  for (const fail of ['run', 'list', 'zip']) {
    const failed = resolveTimings(t, { artifacts, fail });
    assert.notEqual(failed.status, 0, fail);
    assert.deepEqual(failed.outputs, {}, fail);
    assert.match(failed.log, /re-run the shard/);
    /** A transient failure is retried, and the retry's answer is the one used. */
    const recovered = resolveTimings(t, { artifacts, fail, failures: 2 });
    assert.equal(recovered.status, 0, `${fail}: ${recovered.log}`);
    assert.equal(recovered.outputs.file, 'e2e/.generated/shard-timings.json', fail);
  }
});

/** Runs the gate's agreement check over the lanes' reported plans. */
function agreement(plans) {
  const step = workflow.jobs.e2e.steps.find((entry) => entry.env?.PLANS);
  assert.equal(step.env.PLANS, '${{ toJSON(needs.e2e_shards.outputs) }}');
  return spawnSync('bash', ['-e', '-c', step.run], {
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: process.env.PATH, PLANS: JSON.stringify(plans) },
  });
}

test('the gate fails a run whose shards planned from different timings', () => {
  const same = { memory_1_of_36: 'abc artifact 2', memory_2_of_36: 'abc artifact 2' };
  assert.equal(agreement(same).status, 0);
  /** Two artifacts with the same content plan the same partition. */
  assert.equal(agreement({ ...same, memory_3_of_36: 'abc artifact 9' }).status, 0);
  assert.equal(agreement({}).status, 0);
  const split = agreement({ ...same, memory_3_of_36: 'def the committed e2e/timings.mock.json' });
  assert.equal(split.status, 1);
  assert.match(split.stdout, /memory_3_of_36: def/);
  assert.match(split.stdout + split.stderr, /re-run all jobs/);
});

test('timings are published only by a push, as the artifact the shards download', () => {
  const recorder = yaml.load(
    readFileSync(new URL('../workflows/playwright-timings.yml', import.meta.url), 'utf8'),
  ).jobs.record;
  const find = recorder.steps.find((entry) => entry.id === 'runs');
  assert.match(find.run, /--workflow playwright-mock\.yml --branch dev --event push/);
  assert.match(find.run, /--status success/);
  const publish = recorder.steps.find((entry) =>
    entry.uses?.startsWith('actions/upload-artifact@'),
  );
  assert.ok(timingsStep.run.includes(`name=${publish.with.name}&`));
  assert.equal(publish.with.path, 'e2e/.generated/shard-timings.json');
  assert.match(timingsStep.run, / shard-timings\.json -d /);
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
    'coverage',
    'e2e_shards',
    'mcp_tool_list_changed',
    'replica_recovery',
    'agent_host',
    'mcp_apps',
    'e2e_tooling',
  ]);
  assert.equal(shards.strategy['fail-fast'], false);
  assert.match(gate.if, /!cancelled\(\)/);
  assert.match(shards.if, /!cancelled\(\)/);
  const verify = gate.steps.at(-1);
  assert.match(verify.if, /needs\.e2e_shards\.result != 'success'/);
  assert.match(verify.if, /needs\.mcp_apps\.result != 'success'/);
  assert.match(verify.if, /needs\.replica_recovery\.result != 'success'/);
  assert.match(verify.if, /needs\.agent_host\.result != 'success'/);
  assert.match(verify.if, /needs\.mcp_tool_list_changed\.result != 'success'/);
  assert.equal(verify.run, 'exit 1');
  assert.equal(resolve(pullRequest('synchronize')).cancels, true);
});

test('no lane waits for a codegraph decision', () => {
  const text = readFileSync(new URL('../workflows/playwright-mock.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /codegraph/i);
  assert.deepEqual(shards.needs, ['coverage']);
  for (const id of [
    'mcp_tool_list_changed',
    'replica_recovery',
    'agent_host',
    'mcp_apps',
    'e2e_tooling',
  ]) {
    assert.equal(workflow.jobs[id].needs, undefined, id);
  }
});

test('a push to dev runs every lane on the pull request matrix with nothing narrowed', () => {
  assert.deepEqual(workflow.on.push.branches, ['dev']);
  /** A pull request that no lane reads starts no run; a push to dev has no such list. */
  const { paths } = workflow.on.push;
  assert.deepEqual(workflow.on.pull_request.paths.slice(0, paths.length), paths);
  assert.ok(workflow.on.pull_request.paths.slice(paths.length).every((path) => path[0] === '!'));
  const { jobs, matrix } = resolve(pushToDev);
  assert.deepEqual(jobs, { ...everyLane, window: true });
  assert.deepEqual(matrix, prMatrix);
  assert.equal(gateFails({}), false);
  assert.equal(gateFails({ shards: 'failure' }), true);
  assert.equal(gateFails({ apps: 'failure' }), true);
  assert.equal(gateFails({ mcp: 'failure' }), true);
  assert.equal(gateFails({ recovery: 'failure' }), true);
  /** No event skips the MCP or recovery lanes, so a skipped one is always a fault. */
  assert.equal(gateFails({ mcp: 'skipped' }), true);
  assert.equal(gateFails({ recovery: 'skipped' }), true);
  /** Like a tooling lane, this one succeeds when nothing it exercises changed. */
  assert.equal(gateFails({ host: 'failure' }), true);
  assert.equal(gateFails({ host: 'skipped' }), true);
  /** A tooling lane with nothing to check still succeeds, so a skipped one is always a fault. */
  assert.equal(gateFails({ tooling: 'failure' }), true);
  assert.equal(gateFails({ tooling: 'skipped' }), true);
  /** The nightly coverage lookup is skipped by design everywhere but on the schedule. */
  assert.equal(gateFails({ coverage: 'failure' }), true);
  assert.equal(gateFails({}, 'schedule'), false);
  assert.equal(gateFails({ coverage: 'skipped' }, 'schedule'), true);
  assert.equal(gateFails({ coverage: 'failure' }, 'schedule'), true);
});

/**
 * The serial job levels a run waits through, each a runner wait of its own: the gate's depth in
 * the graph of the jobs that run, where a skipped job costs nothing.
 */
function levels(github, options) {
  const { jobs } = resolve(github, options);
  const ids = {
    coverage: jobs.coverage,
    e2e_shards: jobs.shards,
    mcp_tool_list_changed: jobs.mcp,
    replica_recovery: jobs.recovery,
    agent_host: jobs.host,
    mcp_apps: jobs.apps,
    e2e_tooling: jobs.tooling,
    e2e: jobs.gate,
    window: jobs.window,
  };
  assert.deepEqual(Object.keys(ids).sort(), Object.keys(workflow.jobs).sort());
  const depth = (id) => {
    const own = ids[id] ? 1 : 0;
    return own + Math.max(0, ...[workflow.jobs[id].needs ?? []].flat().map(depth));
  };
  return depth('e2e');
}

test('every run but the nightly waits for two job levels: the lanes, then the gate', () => {
  assert.equal(levels(pushToDev), 2);
  assert.equal(levels(pullRequest('opened')), 2);
  assert.equal(levels(pullRequest('synchronize')), 2);
  assert.equal(levels(pullRequest('synchronize', 'NONE')), 2);
  assert.equal(levels(event('merge_group', 'refs/heads/gh-readonly-queue/dev/pr-1')), 2);
  assert.equal(levels(manual), 2);
  /** The nightly coverage lookup adds the level its output decides. */
  assert.equal(levels(nightly), 3);
});

test('the two-process lane runs on pull requests that touch it and on every other event', () => {
  const { steps, if: starts } = workflow.jobs.agent_host;
  assert.equal(starts, workflow.jobs.replica_recovery.if);
  const [paths, ...rest] = steps;
  assert.equal(paths.id, 'paths');
  assert.equal(paths.if, "github.event_name == 'pull_request'");
  const runs = (step, event_name, hosted) => {
    const scope = {
      github: { event_name },
      steps: {
        paths: { outputs: { hosted } },
        'cache-node-modules': { outputs: {} },
        'cache-client-app': { outputs: {} },
        'cache-ffmpeg': { outputs: {} },
      },
    };
    const text = String(step.if).replace(/^\$\{\{([\s\S]*)\}\}$/, '$1');
    return Boolean(condition(text, scope, { cancelled: () => false, failure: () => false }));
  };
  for (const step of rest.filter((step) => step.if !== 'failure()')) {
    const label = step.name ?? step.uses;
    assert.equal(runs(step, 'pull_request', 'false'), false, label);
    assert.equal(runs(step, 'pull_request', 'true'), true, label);
    for (const event of ['push', 'merge_group', 'schedule', 'workflow_dispatch']) {
      assert.equal(runs(step, event, undefined), true, `${label} on ${event}`);
    }
  }
  /** A path that no longer exists would quietly stop the lane from running. */
  const { hosted } = yaml.load(paths.with.filters);
  for (const path of hosted.filter((path) => !path.startsWith('!'))) {
    const [fixed] = path.split('*');
    const parent = fixed.slice(0, fixed.lastIndexOf('/'));
    const target = fixed === path ? path : parent;
    assert.ok(existsSync(new URL(`../../${target}`, import.meta.url)), path);
  }
});

test('tooling collapses to one runner on PRs and keeps the 3-way matrix on push/merge_group/schedule', () => {
  const tooling = workflow.jobs.e2e_tooling;
  const names = Object.keys(groups);
  assert.equal(tooling.needs, undefined);
  assert.deepEqual(resolve(pullRequest('opened')).toolingMatrix, { group: ['pr'] });
  for (const github of [
    pushToDev,
    nightly,
    manual,
    event('merge_group', 'refs/heads/gh-readonly-queue/dev/pr-1'),
  ]) {
    assert.deepEqual(resolve(github).toolingMatrix, { group: names }, github.event_name);
  }
  assert.equal(tooling.if, shards.if.replace(/^!cancelled\(\) &&\s*\(([\s\S]*)\)$/, '$1'));
  const paths = tooling.steps.find((step) => step.id === 'paths');
  assert.deepEqual(Object.keys(yaml.load(paths.with.filters)), names);
  assert.equal(paths.if, "github.event_name == 'pull_request'");
  const scope = tooling.steps.find((step) => step.id === 'scope');
  /** Every step after the decision runs only when at least one group is selected. */
  const after = tooling.steps.slice(tooling.steps.indexOf(scope) + 1);
  assert.ok(after.length > 10);
  for (const step of after) {
    assert.match(step.if ?? '', /steps\.scope\.outputs\.run == 'true'/, step.name ?? step.uses);
  }
  assert.ok(tooling.steps.indexOf(paths) < tooling.steps.indexOf(scope));
  const decide = (event, changes, group) => {
    const output = join(mkdtempSync(join(scriptsDir, '.playwright-matrix-test-')), 'output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-e', '-c', scope.run], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        EVENT: event,
        CHANGES: changes,
        E2E_TOOLING_GROUP: group,
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const decided = Object.fromEntries(
      readFileSync(output, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    rmSync(dirname(output), { recursive: true, force: true });
    return decided;
  };
  assert.deepEqual(decide('pull_request', '["inline","theme"]', 'pr'), {
    run: 'true',
    groups: 'inline theme',
  });
  assert.deepEqual(decide('pull_request', '["baseline"]', 'pr'), {
    run: 'true',
    groups: 'baseline',
  });
  assert.deepEqual(decide('pull_request', '[]', 'pr'), {});
  for (const event of ['push', 'merge_group', 'schedule', 'workflow_dispatch']) {
    assert.deepEqual(decide(event, '', 'baseline'), { run: 'true', groups: 'baseline' }, event);
  }

  /** Restored client-package dist timestamps are refreshed so static-checks does not rebuild mid-run. */
  const refreshClientDist = tooling.steps.find(
    (step) => step.name === 'Refresh restored client-package dist timestamps',
  );
  assert.ok(refreshClientDist, 'e2e_tooling must refresh restored client-package dist timestamps');
  assert.match(refreshClientDist.if, /steps\.cache-client-package\.outputs\.cache-hit == 'true'/);

  /** Multiple matched PR groups run pre-push.spec.ts solo first (it rebuilds dist/), then concurrently. */
  const runStep = tooling.steps.find((step) => step.id === 'run-tooling');
  assert.ok(runStep, 'e2e_tooling must have a run-tooling step');
  const repoRootDir = join(scriptsDir, '..', '..');
  const runTooling = (groupsValue, failMatch = '') => {
    const dir = mkdtempSync(join(scriptsDir, '.playwright-matrix-test-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'npx'),
      [
        '#!/usr/bin/env bash',
        'echo "$E2E_TOOLING_GROUP:$*" >> "$RAN_FILE"',
        'echo "ran:$E2E_TOOLING_GROUP:$*"',
        'if [ -n "$FAIL_MATCH" ] && [[ "$E2E_TOOLING_GROUP:$*" == *"$FAIL_MATCH"* ]]; then exit 1; fi',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const ranFile = join(dir, 'ran');
    const result = spawnSync('bash', ['-e', '-c', runStep.run], {
      cwd: repoRootDir,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GROUPS: groupsValue,
        RUNNER_TEMP: dir,
        RAN_FILE: ranFile,
        FAIL_MATCH: failMatch,
      },
    });
    const calls = readFileSync(ranFile, 'utf8').split('\n').filter(Boolean);
    rmSync(dir, { recursive: true, force: true });
    return { status: result.status, stdout: result.stdout, calls };
  };
  const single = runTooling('inline');
  assert.equal(single.status, 0);
  assert.equal(single.calls.length, 1);
  assert.match(
    single.calls[0],
    /^inline:playwright test --config=e2e\/playwright\.config\.tooling\.ts$/,
  );

  const multi = runTooling('inline baseline theme');
  assert.equal(multi.status, 0);
  assert.equal(multi.calls.length, 4);
  assert.match(
    multi.calls[0],
    /^inline:playwright test --config=e2e\/playwright\.config\.tooling\.ts scenarios\/pre-push\.spec\.ts$/,
    'pre-push.spec.ts must finish before concurrent tooling groups start',
  );
  const inlineRestCall = multi.calls.slice(1).find((call) => call.startsWith('inline:'));
  assert.ok(inlineRestCall, 'remaining inline specs must still run');
  assert.doesNotMatch(inlineRestCall, /pre-push\.spec\.ts/);
  assert.match(inlineRestCall, /suppression-inline\.spec\.ts/);
  assert.deepEqual(
    multi.calls
      .slice(1)
      .map((call) => call.split(':')[0])
      .sort(),
    ['baseline', 'inline', 'theme'],
  );
  assert.match(multi.stdout, /::group::e2e tooling \(baseline\) \[exit 0\]/);

  const noInline = runTooling('baseline theme');
  assert.equal(noInline.status, 0);
  assert.deepEqual(noInline.calls.map((call) => call.split(':')[0]).sort(), ['baseline', 'theme']);

  const failedConcurrent = runTooling('inline baseline theme', 'baseline:');
  assert.equal(failedConcurrent.status, 1);
  assert.match(failedConcurrent.stdout, /::group::e2e tooling \(baseline\) \[exit 1\]/);

  const failedPrepush = runTooling('inline baseline theme', 'scenarios/pre-push.spec.ts');
  assert.equal(failedPrepush.status, 1);
  assert.match(failedPrepush.stdout, /e2e tooling \(inline pre-push\.spec\.ts\) \[exit 1\]/);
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

/** Runs a step of the window job against a fake `gh` and a `sleep` that records its argument. */
function hold(t, id, gh) {
  const scratch = mkdtempSync(join(scriptsDir, '.playwright-matrix-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  for (const file of ['summary', 'slept', 'asked']) writeFileSync(join(scratch, file), '');
  const script = (name, body) =>
    writeFileSync(join(scratch, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o700 });
  script('gh', `echo "$2" >> asked\n${gh}`);
  script('sleep', 'echo "$1" > slept');
  const step = workflow.jobs.window.steps.find((entry) => entry.id === id);
  assert.equal(step['continue-on-error'], true, id);
  const result = spawnSync('bash', ['-e', '-c', step.run], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      PATH: `${scratch}:${process.env.PATH}`,
      REPO: 'fixture/repo',
      SHA: 'b'.repeat(40),
      JOBS: 'repos/fixture/repo/actions/runs/7/attempts/1/jobs',
      WINDOW_MINUTES: String(step.env.WINDOW_MINUTES),
      GITHUB_STEP_SUMMARY: join(scratch, 'summary'),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const read = (file) => readFileSync(join(scratch, file), 'utf8').trim();
  return { slept: Number(read('slept')), summary: read('summary'), asked: read('asked') };
}

test('a dev run stays in progress until an hour after its first job started', (t) => {
  const { window } = workflow.jobs;
  assert.deepEqual(window.needs, ['e2e']);
  assert.match(window.if, /!cancelled\(\)/, 'a red run holds the window too');
  assert.ok(window['timeout-minutes'] > 60);
  const started = (minutes) =>
    `echo ${new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+/, '')}`;
  const near = (actual, minutes) =>
    assert.ok(Math.abs(actual - minutes * 60) <= 15, `${actual}s is not about ${minutes} min`);
  const held = hold(t, 'wait', started(20));
  near(held.slept, 40);
  assert.equal(held.asked, 'repos/fixture/repo/actions/runs/7/attempts/1/jobs?per_page=100');
  /** A run that waited for runners past the hour lets the next one start. */
  assert.equal(hold(t, 'wait', started(75)).slept, 0);
  /** A failed or empty lookup still holds, for the rest of the hour after a usual run. */
  near(hold(t, 'wait', 'exit 1').slept, 40);
  near(hold(t, 'wait', 'true').slept, 40);
});

test('a dev run lists the merges since the last green one', (t) => {
  const base = 'a'.repeat(40);
  const listed = hold(
    t,
    'merges',
    `case "$2" in *compare*) echo "- 1234567890 fix: One (#1)";; *) echo ${base};; esac`,
  );
  assert.deepEqual(listed.asked.split('\n'), [
    'repos/fixture/repo/actions/workflows/playwright-mock.yml/runs?branch=dev&event=push&status=success&per_page=1',
    `repos/fixture/repo/compare/${base}...${'b'.repeat(40)}`,
  ]);
  assert.match(listed.summary, /last green run on dev \(aaaaaaaaaa\):\n\n- 1234567890 fix: One/);
  assert.equal(hold(t, 'merges', 'true').summary, '');
});

test('a draft runs no lane and no gate until it is marked ready', () => {
  assert.deepEqual(workflow.on.pull_request.types, [
    'opened',
    'synchronize',
    'reopened',
    'ready_for_review',
  ]);
  const none = Object.fromEntries(Object.keys(everyLane).map((lane) => [lane, false]));
  const withDraft = (action, draft) => {
    const github = pullRequest(action);
    github.event.pull_request.draft = draft;
    return resolve(github);
  };
  for (const action of ['opened', 'synchronize', 'reopened']) {
    assert.deepEqual(withDraft(action, true).jobs, none, action);
    assert.deepEqual(withDraft(action, false).jobs, everyLane, action);
  }
  const ready = withDraft('ready_for_review', false);
  assert.deepEqual(ready.jobs, everyLane);
  assert.deepEqual(ready.matrix, prMatrix);
});

test('a run that skips everything never cancels a real one, whichever starts last', () => {
  const start = (action, draft) => {
    const github = pullRequest(action);
    github.event.pull_request.draft = draft;
    return resolve(github);
  };
  /** The runs still going after these started in this order, as `cancel-in-progress` decides. */
  const surviving = (runs) =>
    runs.filter(
      ({ group }, index) =>
        !runs.slice(index + 1).some((later) => later.group === group && later.cancels),
    );
  const ready = start('ready_for_review', false);
  /** A push delivered after the "ready for review" that followed it still says draft. */
  const late = start('synchronize', true);
  assert.equal(late.jobs.shards, false);
  assert.ok(surviving([ready, late]).includes(ready));
  assert.ok(surviving([late, ready]).includes(ready));
  /** A real run keeps replacing the older one of its pull request, and a draft's the draft's. */
  const pushed = start('synchronize', false);
  assert.deepEqual(surviving([ready, pushed]), [pushed]);
  assert.deepEqual(surviving([late, start('synchronize', true)]).length, 1);
});

/** GitHub's path filter for one changed file: the last pattern that matches it decides. */
function starts(file, patterns = workflow.on.pull_request.paths) {
  const matches = (pattern) =>
    new RegExp(
      `^${pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(
          /\*\*\/|\*\*|\*/g,
          (star) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*' })[star],
        )}$`,
    ).test(file);
  const last = patterns.findLast((pattern) => matches(pattern.replace(/^!/, '')));
  return last !== undefined && last[0] !== '!';
}

test('only files that no browser lane reads leave the suite out, and never on dev', () => {
  const unneeded = [
    'api/server/index.spec.js',
    'packages/api/src/user/erasure.spec.ts',
    'packages/data-schemas/src/methods/token.spec.ts',
    'e2e/golden/recordings/schedules/due-approved.json',
    'e2e/discord/cluster.cjs',
    'config/jest.setup.mongo.cjs',
    'scripts/readme/lib.mjs',
    'scripts/documents-release.test.mts',
    '.github/readme-i18n.json',
    '.github/scripts/target-rules.mjs',
  ];
  for (const file of unneeded) {
    assert.equal(starts(file), false, file);
    assert.equal(starts(file, workflow.on.push.paths), true, `${file} on dev`);
  }
  for (const file of [
    'api/server/index.js',
    'packages/api/src/user/erasure.ts',
    'packages/chat/src/components/errors/registry.spec.ts',
    'client/src/__tests__/hosts.test.tsx',
    'client/src/locales/de/translation.json',
    'config/jest.workers.cjs',
    'e2e/setup/start-server.js',
    'e2e/specs/mock/mcp-apps.spec.ts',
    'scripts/static-checks.mts',
    '.github/scripts/merge-gate.mjs',
    '.github/workflows/playwright-mock.yml',
    'package-lock.json',
    'some-new-folder/file.ts',
  ]) {
    assert.equal(starts(file), true, file);
  }
});

test('no file of the browser suite names one that leaves the suite out', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = spawnSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).stdout.split('\n');
  const { paths } = workflow.on.push;
  const listed = new Set(files.filter((file) => file && starts(file, paths) && !starts(file)));
  assert.ok(listed.size > 1000, `${listed.size} files`);
  /** A folder counts too: a spec may read all of it. */
  const folders = ['e2e/golden', 'e2e/discord', 'scripts/readme', 'config/__tests__'];
  const readers = files.filter(
    (file) =>
      /^(e2e|scripts|client)\/.*\.([cm]?[jt]s|json)$/.test(file) &&
      !file.startsWith('client/src/') &&
      !listed.has(file),
  );
  readers.push('.github/workflows/playwright-mock.yml');
  const named = readers.flatMap((reader) => {
    /** Without the lines of a comment, which may name a unit test. */
    const text = readFileSync(join(root, reader), 'utf8').replace(/^\s*(?:\*|\/\/|#).*$/gm, '');
    return [...text.matchAll(/['"`\s]((?:\.{0,2}\/)*[\w@.-]+(?:\/[\w@.-]+)+)(?=['"`\s])/g)]
      .flatMap(([, path]) => [path, join(dirname(reader), path).replaceAll('\\', '/')])
      .map((path) => path.replace(/^(\.{1,2}\/)+/, ''))
      .filter((path) => listed.has(path) || folders.includes(path.replace(/\/$/, '')))
      .map((path) => `${reader}: ${path}`);
  });
  assert.deepEqual([...new Set(named)], []);
});

test('pull request, nightly and manual runs resolve as they did without the push trigger', () => {
  /** Opening a pull request and pushing to it run the same lanes on the same matrix. */
  for (const action of ['opened', 'synchronize']) {
    const run = resolve(pullRequest(action));
    assert.deepEqual(run.jobs, everyLane, action);
    assert.deepEqual(run.matrix, prMatrix, action);
  }

  const outsider = resolve(pullRequest('synchronize', 'CONTRIBUTOR', 'someone/LibreChat'));
  assert.deepEqual(outsider.jobs, {
    coverage: false,
    shards: false,
    tooling: false,
    mcp: false,
    recovery: false,
    host: false,
    apps: false,
    gate: false,
    window: false,
  });
  const sameRepositoryBot = resolve(pullRequest('opened', 'NONE'));
  assert.deepEqual(sameRepositoryBot.jobs, everyLane);

  for (const github of [nightly, manual]) {
    const run = resolve(github);
    assert.deepEqual(run.jobs, { ...everyLane, coverage: github === nightly });
    assert.deepEqual(run.matrix, fullNight);
  }
});
