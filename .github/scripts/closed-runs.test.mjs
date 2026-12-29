import yaml from 'js-yaml';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { condition } from './expressions.mjs';
import { leftovers, outcomeOf, pages, replaced, sweep } from './closed-runs.mjs';

const REPO = 'LibreChat-AI/LibreChat';
const FORK = 'someone/LibreChat';
const SELF = 900;
const pull = { branch: 'fix/one', repository: REPO, closedAt: '2026-12-26T12:00:00Z' };
const run = (id, over = {}) => ({
  id,
  event: 'pull_request',
  status: 'queued',
  head_branch: 'fix/one',
  head_sha: 'a'.repeat(40),
  head_repository: { full_name: REPO },
  path: '.github/workflows/playwright-mock.yml',
  created_at: '2026-12-26T11:00:00Z',
  ...over,
});
const openPull = (ref, full_name = REPO) => ({ head: { ref, repo: { full_name } } });
const ids = (runs, { open = [], of = pull } = {}) =>
  leftovers({ pull: of, runs, open, self: SELF }).map(({ id }) => id);

test('every unfinished run of the closed pull request is a leftover, older commits included', () => {
  const statuses = ['requested', 'waiting', 'pending', 'queued', 'in_progress'];
  assert.deepEqual(ids(statuses.map((status, id) => run(id, { status }))), [0, 1, 2, 3, 4]);
  assert.deepEqual(ids([run(1), run(2, { head_sha: 'b'.repeat(40) })]), [1, 2]);
  assert.deepEqual(ids([run(1, { status: 'completed' })]), []);
});

test('a run of any other event on the same commit or branch is left alone', () => {
  assert.deepEqual(ids([run(1, { event: 'push', head_branch: 'dev' })]), []);
  for (const event of [
    'push',
    'schedule',
    'workflow_dispatch',
    'merge_group',
    'pull_request_target',
  ]) {
    assert.deepEqual(ids([run(1, { event })]), [], event);
  }
});

test('another open pull request keeps its runs', () => {
  /** On the same commit from its own branch: only the closed one's runs go. */
  const stacked = run(2, { head_branch: 'fix/two' });
  assert.deepEqual(ids([run(1), stacked], { open: [openPull('fix/two')] }), [1]);
  /** From the same branch: the runs cannot be told apart, so all of them stay. */
  assert.deepEqual(ids([run(1)], { open: [openPull('fix/one')] }), []);
});

test('a fork branch of the same name is another branch, in both directions', () => {
  const forked = run(2, { head_repository: { full_name: FORK } });
  assert.deepEqual(ids([run(1), forked], { open: [openPull('fix/one', FORK)] }), [1]);
  assert.deepEqual(ids([run(1), forked], { of: { ...pull, repository: FORK } }), [2]);
  /** GitHub reports no repository for a fork that was deleted. */
  const orphan = run(3, { head_repository: null });
  assert.deepEqual(ids([orphan], { open: [{ head: { ref: 'fix/one', repo: null } }] }), []);
});

test('runs created by or after the closing stay, this one included', () => {
  assert.deepEqual(ids([run(SELF)]), []);
  assert.deepEqual(ids([run(1, { created_at: pull.closedAt })]), []);
  assert.deepEqual(ids([run(1, { created_at: '2026-12-26T12:00:05Z' })]), []);
});

test('a push to a draft leaves only the browser tests of the commit it replaced', () => {
  const sha = 'a'.repeat(40);
  const kept = [
    run(1, { head_sha: 'b'.repeat(40) }),
    run(2, { path: '.github/workflows/backend-review.yml' }),
    run(3, { status: 'completed' }),
    run(4, { event: 'workflow_dispatch' }),
    run(5, { head_branch: 'fix/two' }),
    run(6, { head_repository: { full_name: FORK } }),
    run(7, { head_repository: null }),
  ];
  const runs = [...kept, run(8), run(9, { status: 'in_progress' })];
  const found = (head) =>
    replaced({ pull, runs, open: [{ head: { sha: head } }], sha }).map(({ id }) => id);
  assert.deepEqual(found('b'.repeat(40)), [8, 9]);
  /** Force-pushed back to that commit: its tests are the pull request's own again. */
  assert.deepEqual(found(sha), []);
});

/** Runs the script as the workflow does, against a server that answers like GitHub. */
async function cancelledBy(t, env) {
  const cancelled = [];
  const active = [run(1), run(2, { head_sha: 'b'.repeat(40) })];
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://localhost');
    const id = Number(pathname.match(/runs\/(\d+)\/cancel$/)?.[1]);
    if (id) {
      cancelled.push(id);
      response.writeHead(202).end('{}');
      return;
    }
    const runs = active.filter(({ status }) => status === searchParams.get('status'));
    response.end(JSON.stringify(pathname.endsWith('/pulls') ? [] : { workflow_runs: runs }));
  });
  t.after(() => server.close());
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('closed-runs.mjs', import.meta.url))],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
        GITHUB_REPOSITORY: REPO,
        GITHUB_RUN_ID: String(SELF),
        HEAD_BRANCH: pull.branch,
        HEAD_REPOSITORY: REPO,
        ...env,
      },
    },
  );
  const [code] = await once(child, 'exit');
  return { code, cancelled };
}

test('the script cancels every run after a closing, and one commit after a push', async (t) => {
  assert.deepEqual(await cancelledBy(t, { CLOSED_AT: pull.closedAt, REPLACED_SHA: '' }), {
    code: 0,
    cancelled: [1, 2],
  });
  assert.deepEqual(await cancelledBy(t, { CLOSED_AT: '', REPLACED_SHA: 'a'.repeat(40) }), {
    code: 0,
    cancelled: [1],
  });
  assert.deepEqual(await cancelledBy(t, { CLOSED_AT: '', REPLACED_SHA: '' }), {
    code: 1,
    cancelled: [],
  });
});

test('a listing is read past one hundred runs', async () => {
  const all = Array.from({ length: 230 }, (_, id) => run(id));
  const asked = [];
  const read = await pages(async (page) => {
    asked.push(page);
    return all.slice((page - 1) * 100, page * 100);
  });
  assert.equal(read.length, 230);
  assert.deepEqual(asked, [1, 2, 3]);
});

test('a run that a listing missed is cancelled by the next pass, and none twice', async () => {
  const passes = [[run(1)], [run(1), run(2)], [run(1), run(2)]];
  const cancelled = [];
  const swept = await sweep({
    find: async () => passes.shift(),
    cancel: async ({ id }) => {
      cancelled.push(id);
      return 'cancelled';
    },
  });
  assert.deepEqual(cancelled, [1, 2]);
  assert.equal(swept.length, 2);
  assert.equal(passes.length, 0);
});

test('a run that finished meanwhile is no error, and any other refusal is', () => {
  assert.equal(outcomeOf(202), 'cancelled');
  assert.equal(outcomeOf(409), 'already finished');
  assert.match(outcomeOf(403), /^HTTP/);
});

test('the workflow runs trusted code with a narrow token, on closed and draft pull requests of this repository', () => {
  const file = new URL('../workflows/cancel-closed-prs.yml', import.meta.url);
  const workflow = yaml.load(readFileSync(file, 'utf8'));
  assert.deepEqual(workflow.on, { pull_request: { types: ['closed', 'synchronize'] } });
  assert.deepEqual(workflow.permissions, {});
  const { cancel } = workflow.jobs;
  assert.deepEqual(cancel.permissions, {
    actions: 'write',
    contents: 'read',
    'pull-requests': 'read',
  });
  const [checkout, step] = cancel.steps;
  assert.equal(checkout.with.ref, 'dev');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.doesNotMatch(step.run, /\$\{\{/, 'event values reach the script through env');
  assert.equal(step.env.REPLACED_SHA, '${{ github.event.before }}');
  const starts = (full_name, action = 'closed', draft = false) =>
    condition(cancel.if, {
      github: {
        repository: REPO,
        event: { action, pull_request: { draft, head: { repo: { full_name } } } },
      },
    });
  assert.equal(starts(REPO), true);
  assert.equal(starts(REPO, 'closed', true), true);
  assert.equal(starts(REPO, 'synchronize', true), true);
  /** The real run of a pushed commit replaces the older one by itself. */
  assert.equal(starts(REPO, 'synchronize', false), false);
  assert.equal(starts(FORK), false);
  assert.equal(starts(FORK, 'synchronize', true), false);
});
