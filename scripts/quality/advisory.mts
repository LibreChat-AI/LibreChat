import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { QualityFindings } from './findings.mts';
import type { API } from './comment.mts';

import { loadFindingsFile, validateFindings } from './findings.mts';
import { client, pages, upsertSample } from './comment.mts';
import { COMMENT_LIMIT, renderSections } from './render.mts';

/** First line of the rolling issue that collects surviving mutants found after merge. */
export const WEAK_TESTS_MARKER = '<!-- quality-weak-tests -->';
export const WEAK_TESTS_TITLE = 'Weak tests: surviving mutants after merge';
const BOT = 'github-actions[bot]';
const SHA = /^[a-f0-9]{40}$/u;
/** Room left for the heading, status line, and links. */
const SHELL_MARGIN = 2_000;

export type Outcome =
  | { kind: 'findings'; data: QualityFindings }
  | { kind: 'empty' }
  | { kind: 'unavailable'; note: string };

export interface OutcomeInput {
  /** `needs.select.result` */
  select: string;
  /** `needs.select.outputs.hasMutations` */
  hasMutations: string;
  /** `needs.summary.result` */
  summary: string;
  /** Directory holding only the downloaded `findings.json`, or nothing. */
  findingsDir: string;
  identity: { repository: string; pr: number; base: string; head: string };
}

/** What one mutation run produced. Findings are trusted only after they validate against this
 * exact run's repository, PR, base, and head. */
export function resolveOutcome(input: OutcomeInput): Outcome {
  if (input.select !== 'success')
    return { kind: 'unavailable', note: `Source selection did not finish (${input.select}).` };
  if (input.hasMutations !== 'true') return { kind: 'empty' };
  const loaded = loadFindingsFile(input.findingsDir);
  if (!loaded.ok)
    return { kind: 'unavailable', note: `Mutation results were rejected: ${loaded.error}.` };
  if (loaded.value === undefined)
    return {
      kind: 'unavailable',
      note: `No mutation results were uploaded (the report job ended with ${input.summary}).`,
    };
  const checked = validateFindings(loaded.value, input.identity);
  if (!checked.ok)
    return { kind: 'unavailable', note: `Mutation results were rejected: ${checked.error}.` };
  const [section] = checked.value.mutation;
  if (checked.value.risk.length || checked.value.mutation.length !== 1)
    return { kind: 'unavailable', note: 'Mutation results were rejected: unexpected sections.' };
  if (section.status === 'unavailable')
    return {
      kind: 'unavailable',
      note: 'A shard failed, is missing, or has mismatched results, so no combined result exists.',
    };
  return { kind: 'findings', data: checked.value };
}

/** Heading and context of one night's comment: the range of merges it covers, as a compare link. */
export function renderNight(repositoryUrl: string, base: string, head: string) {
  const range = `${base.slice(0, 10)}...${head.slice(0, 10)}`;
  return {
    heading: `### Merges to \`dev\`: [\`${range}\`](${repositoryUrl}/compare/${base}...${head})`,
    context: [
      'Nightly mutation testing of the `data-schemas` lines changed by the merges in this range.',
    ],
  };
}

/** Survivors, untested changed lines, or unfinished mutants: what the rolling issue records. */
export function hasWeakTests(outcome: Outcome): boolean {
  if (outcome.kind !== 'findings') return false;
  const [section] = outcome.data.mutation;
  return (
    section.status === 'partial' ||
    section.counts.survived > 0 ||
    section.counts.noCoverage > 0 ||
    section.omitted.findings > 0
  );
}

export interface RenderInput {
  heading: string;
  /** Lines between the heading and the status, such as the commit and sample size. */
  context: string[];
  outcome: Outcome;
  repositoryUrl: string;
  head: string;
  run: string;
}

function status(outcome: Outcome): string {
  if (outcome.kind === 'empty') return 'No changed `data-schemas` source to mutate.';
  if (outcome.kind === 'unavailable') return `**Unavailable.** ${outcome.note}`;
  return outcome.data.mutation[0].status === 'partial'
    ? '**Incomplete: execution budget reached.** Unfinished mutants never ran; they are neither detected nor surviving.'
    : '**Complete.**';
}

/** One advisory mutation report, cut by rank to fit one GitHub comment. */
export function renderAdvisory(input: RenderInput): string {
  const shell = (sections: string) =>
    [
      input.heading,
      '',
      ...input.context,
      '',
      status(input.outcome),
      ...(sections ? ['', sections] : []),
      '',
      `[Run page](${input.run}) · the \`quality-mutation-report\` artifact holds the full JSON and HTML reports.`,
    ].join('\n');
  if (input.outcome.kind !== 'findings') return shell('');
  const budget = COMMENT_LIMIT - shell('').length - SHELL_MARGIN;
  return shell(
    renderSections(input.outcome.data, {
      repositoryUrl: input.repositoryUrl,
      head: input.head,
      budget,
      hints: 0,
    }),
  );
}

interface Issue {
  number: number;
  body?: string | null;
  user: { login: string };
  pull_request?: object;
}

/** The open rolling issue, created on first use. Only an issue our bot opened with the marker
 * counts, so a user issue that quotes the marker is never reused. */
export async function weakTestsIssue(api: API): Promise<number> {
  const open = await pages<Issue>(
    api,
    `issues?state=open&creator=${encodeURIComponent(BOT)}&sort=created&direction=asc`,
  );
  const found = open.find(
    (issue) =>
      !issue.pull_request && issue.user.login === BOT && issue.body?.startsWith(WEAK_TESTS_MARKER),
  );
  if (found) return found.number;
  const created = await api.request<Issue>('POST', 'issues', {
    title: WEAK_TESTS_TITLE,
    body: [
      WEAK_TESTS_MARKER,
      'Mutation testing runs each night on the changes merged to `dev` in the past day that touch',
      '`packages/data-schemas/src`. Each comment below reports one night: surviving mutants (tests',
      'still passed after a change to the code), changed lines no test executed, and runs that',
      'reached their execution budget.',
      'Survivors are not confirmed bugs; they point at assertions worth strengthening. Nothing here',
      'blocks a merge. Close this issue to start a fresh one; the next run with findings opens it.',
    ].join('\n'),
  });
  return created.number;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const repository = env.GITHUB_REPOSITORY!;
  const repositoryUrl = `${env.GITHUB_SERVER_URL}/${repository}`;
  const pr = Number(env.QUALITY_PR ?? '0');
  const base = env.QUALITY_BASE ?? '';
  const head = env.QUALITY_HEAD ?? '';
  if (!Number.isSafeInteger(pr) || pr < 0) throw new Error('QUALITY_PR must be a PR number or 0');
  if (!SHA.test(head)) throw new Error('QUALITY_HEAD must be a commit SHA');
  const outcome = resolveOutcome({
    select: env.QUALITY_SELECT ?? '',
    hasMutations: env.QUALITY_HAS_MUTATIONS ?? '',
    summary: env.QUALITY_SUMMARY ?? '',
    findingsDir: 'findings',
    identity: { repository, pr, base, head },
  });
  const count = (raw: string | undefined) => (/^\d{1,7}$/u.test(raw ?? '') ? Number(raw) : null);
  const planned = count(env.QUALITY_PLANNED);
  const total = count(env.QUALITY_TOTAL);
  const sampled =
    env.QUALITY_SAMPLE === 'on'
      ? planned !== null && total !== null
        ? `Sample: ${planned} of ${total} mutants in the changed \`data-schemas\` code.`
        : 'Sample: a capped sample of the changed `data-schemas` code.'
      : undefined;
  const run = `${repositoryUrl}/actions/runs/${env.GITHUB_RUN_ID}`;
  const api = client(env);
  if (pr) {
    await upsertSample(
      api,
      pr,
      renderAdvisory({
        heading: '### Mutation sample (advisory)',
        context: [
          `Commit: \`${head}\`. This sample does not affect the \`Quality decision\` status.`,
          ...(sampled ? ['', sampled] : []),
        ],
        outcome,
        repositoryUrl,
        head,
        run,
      }),
    );
  } else if (env.QUALITY_EVENT === 'schedule' && hasWeakTests(outcome)) {
    const issue = await weakTestsIssue(api);
    await api.request('POST', `issues/${issue}/comments`, {
      body: renderAdvisory({
        ...renderNight(repositoryUrl, base, head),
        outcome,
        repositoryUrl,
        head,
        run,
      }),
    });
    console.log(`Recorded weak tests on issue #${issue}.`);
  } else {
    console.log(
      outcome.kind === 'unavailable'
        ? `No result to record: ${outcome.note}`
        : 'No PR to comment on, and nothing for the weak-tests issue.',
    );
    if (outcome.kind === 'unavailable') process.exitCode = 1;
  }
}
