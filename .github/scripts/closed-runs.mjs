#!/usr/bin/env node
/**
 * Cancels the workflow runs a closed or merged pull request leaves behind. GitHub keeps them
 * queued, and `cancel-in-progress` only acts when a newer run joins the same group. After a push
 * to a draft it cancels the browser tests of the commit that was replaced, for the same reason.
 */
import { fileURLToPath } from 'node:url';
import { github, read, summarize } from './merge-gate.mjs';

/** In the order a run moves through them, so one that moves on between two lookups is seen again. */
const ACTIVE = ['requested', 'waiting', 'pending', 'queued', 'in_progress'];
const PAGE_SIZE = 100;
const MAX_PASSES = 5;
const BROWSER_TESTS = '.github/workflows/playwright-mock.yml';

/**
 * The runs that belong to the closed pull request `pull` ({ branch, repository, closedAt }).
 *
 * A run names its head branch and repository but not its pull request, so while another pull
 * request is open from the same branch (`open`), or this one was reopened, nothing is returned.
 * A run created once the pull request was closed is not its leftover: that is this workflow's
 * own run (`self`) and whatever else reacts to the closing.
 */
export function leftovers({ pull, runs, open, self }) {
  const ours = (branch, repository) => branch === pull.branch && repository === pull.repository;
  if (open.some(({ head }) => ours(head.ref, head.repo?.full_name))) {
    return [];
  }
  return runs.filter(
    (run) =>
      run.event === 'pull_request' &&
      run.status !== 'completed' &&
      run.id !== self &&
      ours(run.head_branch, run.head_repository?.full_name) &&
      Date.parse(run.created_at) < Date.parse(pull.closedAt),
  );
}

/**
 * The browser tests of `sha`, the commit a push to the draft `pull` ({ branch, repository })
 * replaced. Only that commit's: this event can arrive after the pull request was marked ready,
 * when the tests of the pushed commit, or of a later one, already run. And none at all when `sha`
 * is the head of an open pull request (`open`), as after a force-push back to it.
 */
export function replaced({ pull, runs, open, sha }) {
  if (open.some(({ head }) => head.sha === sha)) {
    return [];
  }
  return runs.filter(
    (run) =>
      run.event === 'pull_request' &&
      run.status !== 'completed' &&
      run.path === BROWSER_TESTS &&
      run.head_sha === sha &&
      run.head_branch === pull.branch &&
      run.head_repository?.full_name === pull.repository,
  );
}

/**
 * Cancels what `find` returns until a pass finds nothing new: runs that start or finish between
 * two pages of a listing shift the pages, so one pass can miss some.
 */
export async function sweep({ find, cancel }) {
  const outcomes = new Map();
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const fresh = (await find()).filter((run) => !outcomes.has(run.id));
    if (fresh.length === 0) {
      break;
    }
    for (const run of fresh) {
      outcomes.set(run.id, { run, outcome: await cancel(run) });
    }
  }
  return [...outcomes.values()];
}

/** GitHub answers 409 for a run that finished before the request arrived. */
export function outcomeOf(status) {
  if (status === 202) {
    return 'cancelled';
  }
  return status === 409 ? 'already finished' : `HTTP ${status}`;
}

export async function pages(fetchPage) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await fetchPage(page);
    items.push(...batch);
    if (batch.length < PAGE_SIZE) {
      return items;
    }
  }
}

async function main() {
  const { HEAD_BRANCH, HEAD_REPOSITORY, CLOSED_AT, REPLACED_SHA, GITHUB_RUN_ID } = process.env;
  if (!HEAD_BRANCH || !HEAD_REPOSITORY) {
    throw new Error('HEAD_BRANCH and HEAD_REPOSITORY must describe the pull request');
  }
  if (!REPLACED_SHA && Number.isNaN(Date.parse(CLOSED_AT))) {
    throw new Error('Either CLOSED_AT or REPLACED_SHA must say what happened to the pull request');
  }
  const pull = { branch: HEAD_BRANCH, repository: HEAD_REPOSITORY, closedAt: CLOSED_AT };
  const branch = encodeURIComponent(pull.branch);
  const owner = pull.repository.split('/')[0];
  const listOpen = () =>
    pages((page) =>
      read(`pulls?state=open&head=${owner}:${branch}&per_page=${PAGE_SIZE}&page=${page}`),
    );
  const listRuns = (status) =>
    pages(async (page) => {
      const query = `event=pull_request&branch=${branch}&status=${status}`;
      const body = await read(`actions/runs?${query}&per_page=${PAGE_SIZE}&page=${page}`);
      return body.workflow_runs;
    });

  const swept = await sweep({
    find: async () => {
      const runs = [];
      for (const status of ACTIVE) {
        runs.push(...(await listRuns(status)));
      }
      const unique = [...new Map(runs.map((run) => [run.id, run])).values()];
      const open = await listOpen();
      if (REPLACED_SHA) {
        return replaced({ pull, runs: unique, open, sha: REPLACED_SHA });
      }
      return leftovers({ pull, runs: unique, open, self: Number(GITHUB_RUN_ID) });
    },
    cancel: async (run) => {
      const response = await github(`actions/runs/${run.id}/cancel`, { method: 'POST' });
      return outcomeOf(response.status);
    },
  });

  summarize([
    REPLACED_SHA
      ? `### Browser tests of the replaced commit ${REPLACED_SHA.slice(0, 10)}`
      : '### Runs of the closed pull request',
    ...(swept.length === 0
      ? ['None to cancel.']
      : swept.map(({ run, outcome }) => `- [${run.name}](${run.html_url}): ${outcome}`)),
  ]);
  if (swept.some(({ outcome }) => outcome.startsWith('HTTP'))) {
    throw new Error('Some runs could not be cancelled');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
