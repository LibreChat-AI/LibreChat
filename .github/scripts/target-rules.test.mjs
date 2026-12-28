import yaml from 'js-yaml';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { check } from './target-rules.mjs';

const directory = new URL('../workflows/', import.meta.url);
const files = Object.fromEntries(
  readdirSync(directory)
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => [file, readFileSync(new URL(file, directory), 'utf8')]),
);

const RETARGET = 'pr-retarget-dev.yml';
const QUALITY = 'quality-decision.yml';
const OWN_CODE = '${{ github.event.pull_request.base.sha }}';

/** A small workflow that follows every rule. */
const safe = () => ({
  on: { pull_request_target: { types: ['opened'] }, workflow_dispatch: null },
  permissions: { contents: 'read', 'pull-requests': 'write' },
  jobs: {
    open: {
      if: "github.event_name == 'pull_request_target'",
      steps: [
        { uses: 'actions/checkout@v5', with: { ref: OWN_CODE, 'persist-credentials': false } },
        {
          env: {
            GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
            TITLE: '${{ github.event.pull_request.title }}',
          },
          run: 'node .github/scripts/example.mjs "$TITLE"',
        },
      ],
    },
    sweep: {
      if: "github.event_name == 'workflow_dispatch'",
      steps: [{ uses: 'actions/checkout@v5', with: { 'persist-credentials': false } }],
    },
  },
});

/** What the check says about that workflow after one edit. */
function edited(edit, file = RETARGET) {
  const workflow = safe();
  edit(workflow, workflow.jobs.open, workflow.jobs.open.steps);
  return check({ [file]: yaml.dump(workflow) });
}

test('every workflow in the repository follows the rules', () => {
  assert.ok(files[RETARGET] && files[QUALITY]);
  assert.deepEqual(check(files), []);
});

test('a workflow that follows every rule passes', () => {
  assert.deepEqual(
    edited(() => {}),
    [],
  );
});

test('no other workflow starts on pull_request_target, however it is written', () => {
  const message = `other.yml: only ${RETARGET} and ${QUALITY} may start on pull_request_target.`;
  for (const on of [
    'pull_request_target',
    '[push, pull_request_target]',
    '{ push: null, pull_request_target: { types: [opened] } }',
  ]) {
    assert.deepEqual(check({ 'other.yml': `on: ${on}\njobs: {}\n` }), [message], on);
  }
  assert.deepEqual(check({ 'other.yml': 'on: [push, pull_request]\njobs: {}\n' }), []);
  assert.deepEqual(check({ 'other.yml': 'on: [push\n' }), [
    'other.yml: the file must be valid YAML.',
  ]);
});

test('a checkout takes only our own code', () => {
  const ref =
    `${RETARGET}: a checkout in job "open" must take our own code, with ` +
    'github.workflow_sha or github.event.pull_request.base.sha as its ref.';
  for (const value of [
    undefined,
    'dev',
    '${{ github.event.pull_request.head.sha }}',
    'refs/pull/${{ github.event.number }}/merge',
    `${OWN_CODE}\${{ github.head_ref }}`,
    '${{ github.head_ref || github.workflow_sha }}',
  ]) {
    assert.deepEqual(
      edited((workflow, job, [checkout]) => {
        checkout.with = { 'persist-credentials': false, ...(value && { ref: value }) };
      }),
      [ref],
      value,
    );
  }
  assert.deepEqual(
    edited((workflow, job, [checkout]) => {
      checkout.with.ref = '${{ github.workflow_sha }}';
    }),
    [],
  );
  assert.deepEqual(
    edited((workflow, job, [checkout]) => {
      checkout.with.repository = 'someone/LibreChat';
    }),
    [
      `${RETARGET}: a checkout in job "open" may set only ref, persist-credentials, ` +
        'sparse-checkout, and it sets repository.',
    ],
  );
  for (const run of ['git fetch origin pull/1/head', 'gh pr checkout 1', 'gh repo clone a/b']) {
    assert.deepEqual(
      edited((workflow, job, steps) => steps.push({ run })),
      [
        `${RETARGET}: job "open" may fetch code only through actions/checkout, not in a run script.`,
      ],
      run,
    );
  }
});

test('a checkout goes without a ref only in a job that runs on workflow_dispatch alone', () => {
  assert.deepEqual(
    edited(({ jobs }) => {
      jobs.sweep.if += " || github.event.action == 'opened'";
    }),
    [
      `${RETARGET}: a checkout in job "sweep" must take our own code, with ` +
        'github.workflow_sha or github.event.pull_request.base.sha as its ref.',
    ],
  );
});

test('no checkout leaves its token behind', () => {
  for (const value of [undefined, true]) {
    assert.deepEqual(
      edited((workflow, job, [checkout]) => {
        checkout.with = { ref: OWN_CODE, ...(value && { 'persist-credentials': value }) };
      }),
      [`${RETARGET}: a checkout in job "open" must set persist-credentials: false.`],
    );
  }
});

test('GITHUB_TOKEN is the only secret', () => {
  const message = `${RETARGET}: the workflow may use no secret other than GITHUB_TOKEN.`;
  for (const value of [
    '${{ secrets.NPM_TOKEN }}',
    '${{ secrets.GITHUB_TOKEN_2 }}',
    "${{ secrets['NPM_TOKEN'] }}",
    '${{ toJSON(secrets) }}',
    "${{ format('}}{0}', secrets.NPM_TOKEN) }}",
    '${{ secrets.GITHUB_TOKEN || Secrets.NPM_TOKEN }}',
  ]) {
    assert.deepEqual(
      edited((workflow, job, steps) => {
        steps[1].env.OTHER = value;
      }),
      [message],
      value,
    );
  }
  assert.deepEqual(
    edited((workflow) => {
      workflow.env = { OTHER: '${{ secrets.NPM_TOKEN }}' };
    }),
    [message],
  );
  assert.deepEqual(
    edited((workflow, job) => {
      job.secrets = 'inherit';
    }),
    [message],
  );
});

test('the workflow has no more permissions than its limit', () => {
  const message = (grant) =>
    `${RETARGET}: the workflow may not have more permissions than its limit, and it asks for ${grant}.`;
  for (const [permissions, grant] of [
    [{ contents: 'write' }, 'contents: write'],
    [{ 'id-token': 'write' }, 'id-token: write'],
    [{ issues: 'read' }, 'issues: read'],
    ['write-all', 'scopes that are not listed one by one'],
    [undefined, 'scopes that are not listed one by one'],
  ]) {
    assert.deepEqual(
      edited((workflow) => {
        workflow.permissions = permissions;
        if (permissions === undefined) delete workflow.permissions;
      }),
      [message(grant)],
    );
  }
  assert.deepEqual(
    edited((workflow) => {
      workflow.permissions = { contents: 'none', 'pull-requests': 'read' };
    }),
    [],
  );
});

test('a job has no more permissions than its limit', () => {
  assert.deepEqual(
    edited((workflow, job) => {
      job.permissions = { contents: 'write' };
    }),
    [
      `${RETARGET}: job "open" may not have more permissions than its limit, and it gets contents: write.`,
    ],
  );
  /** A job with a limit of its own must not fall back to what the whole workflow has. */
  assert.deepEqual(
    edited(({ jobs }) => {
      jobs.resolve = { steps: [] };
    }, QUALITY),
    ['contents: read', 'pull-requests: write'].map(
      (grant) =>
        `${QUALITY}: job "resolve" may not have more permissions than its limit, and it gets ${grant}.`,
    ),
  );
});

test('a run script takes no value through an expression', () => {
  const message = `${RETARGET}: a run script in job "open" must read values from env, not from an expression.`;
  for (const run of [
    'echo "${{ github.event.pull_request.title }}"',
    'echo "${{ github.event.pull_request.body }}"',
    'echo "${{ github.head_ref }}"',
    'echo "${{ needs.other.outputs.title }}"',
  ]) {
    assert.deepEqual(
      edited((workflow, job, steps) => steps.push({ run })),
      [message],
      run,
    );
  }
  const shell = 'bash -c "${{ github.head_ref }}" {0}';
  assert.deepEqual(
    edited((workflow, job, steps) => steps.push({ run: 'true', shell })),
    [message],
  );
  assert.deepEqual(
    edited((workflow, job) => {
      job.defaults = { run: { shell } };
    }),
    [message],
  );
  assert.deepEqual(
    edited((workflow) => {
      workflow.defaults = { run: { shell } };
    }),
    [`${RETARGET}: the default shell must not contain an expression.`],
  );
});

test('only the listed actions run', () => {
  const message = (what) =>
    `${RETARGET}: job "open" may use only the listed actions, and it ${what}.`;
  for (const uses of [
    'someone/action@v1',
    'actions/github-script@v8',
    'actions/setup-node@main',
    './.github/actions/example',
    'docker://alpine:3',
  ]) {
    assert.deepEqual(
      edited((workflow, job, steps) => steps.push({ uses })),
      [message(`uses ${uses}`)],
    );
  }
  assert.deepEqual(
    edited(({ jobs }) => {
      jobs.open = { uses: './.github/workflows/example.yml' };
    }),
    [message('uses ./.github/workflows/example.yml')],
  );
  assert.deepEqual(
    edited((workflow, job) => {
      job.container = 'someone/image';
    }),
    [message('runs a container')],
  );
});

test('this check runs on every pull request, whatever it changes', () => {
  const workflow = yaml.load(files['repository-safety.yml']);
  /** No filter on paths, branches or types, so GitHub starts it for any diff. */
  assert.equal(workflow.on.pull_request, null);
  const jobs = Object.values(workflow.jobs).filter(({ steps }) =>
    steps.some(({ run }) => run === 'node --test .github/scripts/target-rules.test.mjs'),
  );
  assert.equal(jobs.length, 1);
  /** Nothing decides whether the job or a step runs, and a failure is not ignored. */
  for (const part of [...jobs, ...jobs[0].steps]) {
    for (const key of ['if', 'needs', 'continue-on-error']) {
      assert.equal(Object.hasOwn(part, key), false, key);
    }
  }
});
