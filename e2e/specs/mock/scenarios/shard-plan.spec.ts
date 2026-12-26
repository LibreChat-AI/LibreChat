import yaml from 'js-yaml';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { inOneProject, repoRoot, run } from './lint.helpers';

/**
 * CI splits the mock suite across thirty-four parallel memory chrome shards and six chrome-serial
 * shards with `.github/scripts/playwright-shards.mjs`, planned from the recorded timings every
 * shard of a run resolves alike, or from `e2e/timings.mock.json` when there are none. These
 * scenarios run the real `plan` and `record` commands, and the workflow's own timings step against
 * a stand-in for `gh`, over temporary fixtures (and the committed timings) and read what they
 * write; no browser is involved.
 */

const SCRIPT = resolve(repoRoot, '.github/scripts/playwright-shards.mjs');
const TIMINGS = resolve(repoRoot, 'e2e/timings.mock.json');
const MOCK_DIR = resolve(repoRoot, 'e2e/specs/mock');
const MOCK_CONFIG = resolve(repoRoot, 'e2e/playwright.config.mock.ts');
const CHROME_SHARDS = 34;
const SERIAL_SHARDS = 6;

/** A `playwright test --list --reporter=json` report: tests nested in a describe per file. */
function listing(files: Record<string, number>) {
  return {
    errors: [],
    suites: Object.entries(files).map(([file, tests]) => ({
      file,
      specs: [],
      suites: [
        {
          file,
          specs: Array.from({ length: tests }, (_, i) => ({ title: `t${i}`, tests: [{}] })),
          suites: [],
        },
      ],
    })),
  };
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shard-plan-'));
  test.info().attach('scratch', { body: dir });
  return dir;
}

type Plan = { shards: string[][]; estimates: number[] };

/** Every shard's plan, the way the CI jobs each compute their own. */
function planAll(
  dir: string,
  options: { files: Record<string, number>; timings: string; reserve?: string; total?: number },
): Plan {
  const total = options.total ?? CHROME_SHARDS;
  const list = join(dir, 'list.json');
  writeFileSync(list, JSON.stringify(listing(options.files)));
  const shards: string[][] = [];
  let estimates: number[] = [];
  for (let index = 1; index <= total; index++) {
    const out = join(dir, `shard-${index}.txt`);
    const result = run(process.execPath, [
      SCRIPT,
      'plan',
      '--list',
      list,
      '--timings',
      options.timings,
      '--shard',
      `${index}/${total}`,
      '--reserve',
      options.reserve ?? '',
      '--out',
      out,
    ]);
    expect(result.status, result.output).toBe(0);
    shards.push(readFileSync(out, 'utf8').split('\n').filter(Boolean));
    const line = /estimated seconds per shard: ([\d ]+)/.exec(result.stdout);
    expect(line, result.output).not.toBeNull();
    estimates = line![1].trim().split(' ').map(Number);
  }
  return { shards, estimates };
}

/** Plans every shard of a project via static discovery, as CI shards do. */
function planProject(
  dir: string,
  options: {
    project: 'chrome' | 'chrome-serial';
    total: number;
    timings: string;
    reserve?: string;
  },
): Plan {
  const shards: string[][] = [];
  let estimates: number[] = [];
  for (let index = 1; index <= options.total; index++) {
    const out = join(dir, `${options.project}-shard-${index}.txt`);
    const result = run(process.execPath, [
      SCRIPT,
      'plan',
      '--dir',
      MOCK_DIR,
      '--config',
      MOCK_CONFIG,
      '--project',
      options.project,
      '--timings',
      options.timings,
      '--shard',
      `${index}/${options.total}`,
      '--reserve',
      options.reserve ?? '',
      '--out',
      out,
    ]);
    expect(result.status, result.output).toBe(0);
    shards.push(readFileSync(out, 'utf8').split('\n').filter(Boolean));
    const line = /estimated seconds per shard: ([\d ]+)/.exec(result.stdout);
    expect(line, result.output).not.toBeNull();
    estimates = line![1].trim().split(' ').map(Number);
  }
  return { shards, estimates };
}

type Step = { id?: string; if?: string; run?: string };
type Workflow = { jobs: Record<string, { steps: Step[] }> };

/** The Playwright workflow as GitHub reads it. */
function mockWorkflow(): Workflow {
  return yaml.load(
    readFileSync(resolve(repoRoot, '.github/workflows/playwright-mock.yml'), 'utf8'),
  ) as Workflow;
}

/** A workflow step's script, run the way the runner runs it, in a scratch checkout. */
function bash(dir: string, script: string, env: Record<string, string>): string {
  const result = spawnSync('bash', ['-e', '-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout;
}

/**
 * Runs the shards' timings step in a scratch checkout, as the runner does, against a stand-in
 * for `gh` that serves a run created at noon and one timings artifact built on dev at 11:30
 * holding `recorded` (no artifact when it is undefined). Returns the file the shard plans from
 * and the plan digest it reports for the gate.
 */
function shardTimings(
  dir: string,
  lane: string,
  recorded?: string,
): { file: string; plan: string } {
  mkdirSync(join(dir, 'e2e'), { recursive: true });
  mkdirSync(join(dir, 'bin'), { recursive: true });
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  writeFileSync(join(dir, 'e2e/timings.mock.json'), readFileSync(TIMINGS));
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ created_at: '2026-12-10T12:00:00Z' }));
  const artifacts =
    recorded === undefined
      ? []
      : [
          {
            id: 9,
            expired: false,
            created_at: '2026-12-10T11:30:00Z',
            workflow_run: { head_branch: 'dev', head_repository_id: 1, repository_id: 1 },
          },
        ];
  writeFileSync(join(dir, 'list.json'), JSON.stringify({ artifacts }));
  if (recorded !== undefined && !existsSync(join(dir, 'timings.zip'))) {
    writeFileSync(join(dir, 'shard-timings.json'), recorded);
    const zipped = spawnSync('zip', ['-q', 'timings.zip', 'shard-timings.json'], { cwd: dir });
    expect(zipped.status, String(zipped.stderr)).toBe(0);
    rmSync(join(dir, 'shard-timings.json'));
  }
  writeFileSync(
    join(dir, 'bin/gh'),
    [
      '#!/usr/bin/env bash',
      'case "$2" in',
      '  */actions/runs/*) cat run.json ;;',
      '  *"/artifacts?"*) cat list.json ;;',
      '  */zip) cat timings.zip ;;',
      '  *) exit 2 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  const output = join(dir, `github-output-${lane}`);
  writeFileSync(output, '');
  const step = mockWorkflow().jobs.e2e_shards.steps.find((entry) => entry.id === 'timings');
  bash(dir, step?.run ?? 'exit 1', {
    PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
    REPO: 'fixture/repo',
    RUN: '42',
    LANE: lane,
    RUNNER_TEMP: join(dir, 'tmp'),
    GITHUB_OUTPUT: output,
  });
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return { file: outputs.file, plan: outputs[lane.replaceAll('-', '_')] };
}

function expectExactCover(shards: string[][], expected: string[]): void {
  const planned = shards.flat();
  expect(new Set(planned).size, 'no file is planned on two shards').toBe(planned.length);
  expect([...planned].sort()).toEqual([...expected].sort());
}

/** Files of every shape the planner meets: recorded, unrecorded, empty, nested. */
const FIXTURE: Record<string, number> = Object.fromEntries([
  ...Array.from({ length: 30 }, (_, i) => [`scenarios/recorded-${i}.spec.ts`, 1 + (i % 5)]),
  ...Array.from({ length: 8 }, (_, i) => [`unrecorded-${i}.spec.ts`, 2 + i]),
  ['scenarios/empty.spec.ts', 0],
]);
const FIXTURE_TIMINGS = Object.fromEntries(
  Array.from({ length: 30 }, (_, i) => [`scenarios/recorded-${i}.spec.ts`, 5 + i * 7]),
);

test.beforeEach(() => {
  inOneProject();
});

test('the committed timings plan chrome and chrome-serial memory shards close to an even split @scenario:pr-memory-shards-finish-balanced', () => {
  const dir = scratch();
  try {
    const chrome = planProject(dir, {
      project: 'chrome',
      total: CHROME_SHARDS,
      timings: TIMINGS,
      reserve: '1:200',
    });
    const chromeAvg = chrome.estimates.reduce((sum, seconds) => sum + seconds, 0) / CHROME_SHARDS;
    expect(
      Math.max(...chrome.estimates),
      `per-shard chrome estimates ${chrome.estimates.join(' ')}`,
    ).toBeLessThan(chromeAvg * 1.05);
    expect(
      Math.min(...chrome.estimates),
      `per-shard chrome estimates ${chrome.estimates.join(' ')}`,
    ).toBeGreaterThan(chromeAvg * 0.95);

    const serial = planProject(dir, {
      project: 'chrome-serial',
      total: SERIAL_SHARDS,
      timings: TIMINGS,
    });
    const serialAvg = serial.estimates.reduce((sum, seconds) => sum + seconds, 0) / SERIAL_SHARDS;
    expect(
      Math.max(...serial.estimates),
      `per-shard serial estimates ${serial.estimates.join(' ')}`,
    ).toBeLessThan(serialAvg * 1.05);
    expect(
      Math.min(...serial.estimates),
      `per-shard serial estimates ${serial.estimates.join(' ')}`,
    ).toBeGreaterThan(serialAvg * 0.95);

    const combined = [...chrome.shards.flat(), ...serial.shards.flat()];
    expect(new Set(combined).size, 'chrome and chrome-serial shards must be disjoint').toBe(
      combined.length,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every listed spec runs in exactly one shard @scenario:every-listed-spec-runs-in-exactly-one-shard', () => {
  const dir = scratch();
  try {
    const timings = join(dir, 'timings.json');
    writeFileSync(timings, JSON.stringify({ files: FIXTURE_TIMINGS }));
    const { shards } = planAll(dir, { files: FIXTURE, timings, reserve: '1:130' });
    expectExactCover(shards, Object.keys(FIXTURE));
    expect(planAll(dir, { files: FIXTURE, timings, reserve: '1:130' }).shards).toEqual(shards);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recorded timings reach every shard as the one copy the run resolved @scenario:recorded-timings-reach-every-shard-as-one-copy', () => {
  const dir = scratch();
  try {
    // An artifact as the recorder writes it, with one value no plan can use.
    const recorded = { ...FIXTURE_TIMINGS, 'scenarios/recorded-0.spec.ts': 400 };
    const published = JSON.stringify(
      { files: { ...recorded, 'scenarios/gone.spec.ts': 'slow' } },
      null,
      2,
    );
    // Lanes resolve on their own runners and report the same plan to the gate.
    const lanes = ['memory-1-of-34', 'memory-34-of-34', 'redis-transport-2-of-4'].map((lane) =>
      shardTimings(dir, lane, published),
    );
    expect(new Set(lanes.map(({ plan }) => plan)).size).toBe(1);
    expect(lanes[0].plan).toMatch(/^[0-9a-f]{16} artifact 9$/);
    const timings = resolve(dir, lanes[0].file);
    expect(JSON.parse(readFileSync(timings, 'utf8'))).toEqual({ files: recorded });
    const { shards, estimates } = planAll(dir, { files: FIXTURE, timings });
    expectExactCover(shards, Object.keys(FIXTURE));
    // The fixture's own timings put that spec at 5 s; the recorded 400 s is what was balanced.
    expect(Math.max(...estimates), `per-shard estimates ${estimates.join(' ')}`).toBe(400);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recorded timings that cannot be read leave every shard on the committed file @scenario:unreadable-recorded-timings-fall-back-to-the-committed-file', () => {
  const unreadable = [
    undefined,
    '',
    '{not json',
    '[]',
    '{"files":[1]}',
    '{"files":{}}',
    '{"files":{"a.spec.ts":"slow"}}',
  ];
  for (const recorded of unreadable) {
    const dir = scratch();
    try {
      const { file, plan } = shardTimings(dir, 'memory-1-of-34', recorded);
      expect(file, String(recorded)).toBe('e2e/timings.mock.json');
      expect(plan, String(recorded)).toMatch(/ the committed e2e\/timings\.mock\.json$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('record times a spec at the mean of the runs that measured it @scenario:record-averages-a-spec-over-runs', () => {
  const dir = scratch();
  try {
    const report = (entries: [string, number[]][]) => ({
      suites: entries.map(([file, durations]) => ({
        file,
        specs: [],
        suites: [
          {
            file,
            specs: [{ tests: [{ results: durations.map((duration) => ({ duration })) }] }],
            suites: [],
          },
        ],
      })),
    });
    const runs: Record<string, Record<string, [string, number[]][]>> = {
      'run-1': {
        'playwright-report-memory-1-of-40': [['a.spec.ts', [10000]]],
        'playwright-report-memory-2-of-40': [['b.spec.ts', [4000, 2000]]],
      },
      'run-2': {
        'playwright-report-memory-1-of-40': [['b.spec.ts', [3000]]],
        'playwright-report-memory-2-of-40': [['a.spec.ts', [20000]]],
      },
      'run-3': {
        'playwright-report-memory-1-of-40': [['a.spec.ts', [30000]]],
      },
    };
    for (const [runName, shards] of Object.entries(runs)) {
      for (const [shard, entries] of Object.entries(shards)) {
        mkdirSync(join(dir, runName, shard), { recursive: true });
        writeFileSync(join(dir, runName, shard, 'results.json'), JSON.stringify(report(entries)));
      }
    }
    const out = join(dir, 'timings.json');
    const result = run(process.execPath, [
      SCRIPT,
      'record',
      '--out',
      out,
      ...Object.keys(runs).map((name) => join(dir, name)),
    ]);
    expect(result.status, result.output).toBe(0);
    /** a: 10, 20 and 30 s in three runs; b: 6 s (both attempts) and 3 s in two runs. */
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({
      files: { 'a.spec.ts': 20, 'b.spec.ts': 4.5 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
