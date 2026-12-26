import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import type { Finding, MutationSection, QualityFindings } from './findings.mts';
import type { API } from './comment.mts';

import {
  WEAK_TESTS_MARKER,
  WEAK_TESTS_TITLE,
  hasWeakTests,
  renderAdvisory,
  renderNight,
  resolveOutcome,
  weakTestsIssue,
} from './advisory.mts';
import { SCHEMA, unavailableMutation } from './findings.mts';
import { COMMENT_LIMIT } from './render.mts';

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const identity = { repository: 'owner/repo', pr: 0, base, head };

const survivor = (index: number, original = 'a > b'): Finding => ({
  key: createHash('sha256').update(`${index}:${original}`).digest('hex'),
  file: 'packages/data-schemas/src/x.js',
  line: index + 1,
  column: 1,
  endLine: index + 1,
  endColumn: 5,
  mutator: 'EqualityOperator',
  original,
  replacement: 'a >= b',
  source: `  if (${original}) {`,
  mutated: '  if (a >= b) {',
  status: 'Survived',
  rank: 41,
  tags: ['behavior'],
  reason: 'Survived',
});

const section = (findings: Finding[], overrides: Partial<MutationSection> = {}) => ({
  ...unavailableMutation(),
  status: 'complete' as const,
  planDigest: 'abc123',
  counts: { ...unavailableMutation().counts, killed: 3, survived: findings.length },
  scores: { killedByAssertion: 50, stryker: 50 },
  findings,
  ...overrides,
});

const findings = (
  mutation: MutationSection,
  overrides: Partial<QualityFindings> = {},
): QualityFindings => ({
  schema: SCHEMA,
  ...identity,
  risk: [],
  mutation: [mutation],
  ...overrides,
});

function directory(t: { after(fn: () => void): void }, data?: unknown): string {
  const path = mkdtempSync(join(tmpdir(), 'quality-advisory-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  if (data !== undefined) writeFileSync(join(path, 'findings.json'), JSON.stringify(data));
  return path;
}

const input = (findingsDir: string, overrides = {}) => ({
  select: 'success',
  hasMutations: 'true',
  summary: 'success',
  findingsDir,
  identity,
  ...overrides,
});

test('an outcome trusts only findings for this exact run, and names why it has none', (t) => {
  const empty = directory(t);
  assert.deepEqual(resolveOutcome(input(empty, { select: 'failure' })), {
    kind: 'unavailable',
    note: 'Source selection did not finish (failure).',
  });
  assert.deepEqual(resolveOutcome(input(empty, { hasMutations: 'false' })), { kind: 'empty' });
  assert.deepEqual(resolveOutcome(input(empty, { summary: 'failure' })), {
    kind: 'unavailable',
    note: 'No mutation results were uploaded (the report job ended with failure).',
  });
  for (const [data, note] of [
    [findings(section([survivor(0)]), { head: 'c'.repeat(40) }), /rejected: .*head/u],
    [findings(section([survivor(0)]), { pr: 4 }), /rejected/u],
    [findings(unavailableMutation()), /A shard failed/u],
  ] as const) {
    const outcome = resolveOutcome(input(directory(t, data)));
    assert.equal(outcome.kind, 'unavailable');
    assert.match(outcome.kind === 'unavailable' ? outcome.note : '', note);
  }
  const outcome = resolveOutcome(input(directory(t, findings(section([survivor(0)])))));
  assert.equal(outcome.kind, 'findings');
});

test('the rolling issue records survivors, untested lines and unfinished runs only', () => {
  const outcome = (mutation: MutationSection) => ({
    kind: 'findings' as const,
    data: findings(mutation),
  });
  assert.equal(hasWeakTests(outcome(section([survivor(0)]))), true);
  assert.equal(hasWeakTests(outcome(section([]))), false);
  assert.equal(
    hasWeakTests(outcome(section([], { counts: { ...section([]).counts, noCoverage: 2 } }))),
    true,
  );
  assert.equal(hasWeakTests(outcome(section([], { status: 'partial' }))), true);
  assert.equal(hasWeakTests({ kind: 'empty' }), false);
  assert.equal(hasWeakTests({ kind: 'unavailable', note: 'x' }), false);
});

test('an advisory report states its status, escapes text, and fits one comment', () => {
  const render = (outcome: Parameters<typeof renderAdvisory>[0]['outcome']) =>
    renderAdvisory({
      heading: '### Mutation sample (advisory)',
      context: ['Sample: 120 of 431 mutants.'],
      outcome,
      repositoryUrl: 'https://github.com/owner/repo',
      head,
      run: 'https://github.com/owner/repo/actions/runs/9',
    });
  assert.match(render({ kind: 'empty' }), /No changed `data-schemas` source to mutate\./u);
  assert.match(render({ kind: 'unavailable', note: 'Gone.' }), /\*\*Unavailable\.\*\* Gone\./u);
  const partial = render({
    kind: 'findings',
    data: findings(
      section([survivor(0)], {
        status: 'partial',
        counts: { ...section([]).counts, survived: 1, pending: 4 },
      }),
    ),
  });
  assert.match(partial, /\*\*Incomplete: execution budget reached\.\*\*/u);
  assert.match(partial, /partial: budget reached, 4 mutants not run/u);
  assert.match(partial, /\[Run page\]\(https:\/\/github\.com\/owner\/repo\/actions\/runs\/9\)/u);
  const hostile = render({
    kind: 'findings',
    data: findings(section([survivor(0, '`x` @maintainers </summary>')])),
  });
  assert.match(hostile, /\*\*Complete\.\*\*/u);
  assert.doesNotMatch(hostile, /(^|[^`])@maintainers\b(?![^`]*`)/mu);
  assert.doesNotMatch(hostile, /#### Change risk/u);
  const many = Array.from({ length: 400 }, (_, index) => survivor(index, `value${index} > b`));
  const large = render({ kind: 'findings', data: findings(section(many)) });
  assert.ok(large.length <= COMMENT_LIMIT, `${large.length}`);
  assert.match(large, /more survivors?/u);
});

test('a nightly report links the range of merges it covers', () => {
  const body = renderAdvisory({
    ...renderNight('https://github.com/owner/repo', base, head),
    outcome: { kind: 'findings', data: findings(section([survivor(0)])) },
    repositoryUrl: 'https://github.com/owner/repo',
    head,
    run: 'https://github.com/owner/repo/actions/runs/9',
  });
  const [heading] = body.split('\n');
  assert.equal(
    heading,
    `### Merges to \`dev\`: [\`bbbbbbbbbb...aaaaaaaaaa\`](https://github.com/owner/repo/compare/${base}...${head})`,
  );
  assert.match(body, /Nightly mutation testing/u);
});

class Issues implements API {
  issues: { number: number; body: string; user: { login: string }; pull_request?: object }[] = [];
  calls: { method: string; path: string; body?: object }[] = [];
  async request<T>(method: string, path: string, body?: object): Promise<T> {
    this.calls.push({ method, path, body });
    if (method === 'GET' && path.startsWith('issues?')) {
      const query = new URLSearchParams(path.split('?')[1]);
      assert.equal(query.get('creator'), 'github-actions[bot]');
      assert.equal(query.get('state'), 'open');
      return (Number(query.get('page')) === 1 ? this.issues : []) as T;
    }
    if (method === 'POST' && path === 'issues') {
      const issue = {
        number: 500,
        user: { login: 'github-actions[bot]' },
        ...(body as { title: string; body: string }),
      };
      this.issues.push(issue);
      return issue as T;
    }
    throw new Error(`Unexpected API call: ${method} ${path}`);
  }
}

test('the weak-tests issue is reused only when our bot opened it with the marker', async () => {
  const api = new Issues();
  api.issues = [
    { number: 1, body: `${WEAK_TESTS_MARKER}\nquoted`, user: { login: 'someone' } },
    {
      number: 2,
      body: `${WEAK_TESTS_MARKER}\npr`,
      user: { login: 'github-actions[bot]' },
      pull_request: {},
    },
    { number: 3, body: 'other', user: { login: 'github-actions[bot]' } },
  ];
  assert.equal(await weakTestsIssue(api), 500);
  const created = api.calls.find(({ method }) => method === 'POST');
  assert.equal((created?.body as { title: string }).title, WEAK_TESTS_TITLE);
  assert.ok((created?.body as { body: string }).body.startsWith(WEAK_TESTS_MARKER));
  assert.equal(await weakTestsIssue(api), 500);
  assert.equal(api.calls.filter(({ method }) => method === 'POST').length, 1);
});
