import yaml from 'js-yaml';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { condition } from './expressions.mjs';
import { leftovers, outcomeOf, pages, sweep } from './closed-runs.mjs';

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

test('the workflow runs trusted code with a narrow token, on closed pull requests of this repository', () => {
  const file = new URL('../workflows/cancel-closed-prs.yml', import.meta.url);
  const workflow = yaml.load(readFileSync(file, 'utf8'));
  assert.deepEqual(workflow.on, { pull_request: { types: ['closed'] } });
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
  const starts = (full_name) =>
    condition(cancel.if, {
      github: { repository: REPO, event: { pull_request: { head: { repo: { full_name } } } } },
    });
  assert.equal(starts(REPO), true);
  assert.equal(starts(FORK), false);
});
