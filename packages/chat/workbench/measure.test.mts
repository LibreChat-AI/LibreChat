import { test } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';

import type { PhaseReport, RunReport, ViewReport } from './report.mts';
import { compareRuns } from './compare.mts';

/** Well above what these runs take and below what a page that never answers would. */
const GUARD_MS = 90_000;

type Run = { code: number | null; report: RunReport; out: string };

/** Runs the command as a person does. The guard fails a run the command did not end itself. */
function measure(out: string, ...options: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const command = [join(import.meta.dirname, 'measure.mts'), '--out', out, ...options];
    const child = spawn(process.execPath, command, { stdio: ['ignore', 'ignore', 'inherit'] });
    const guard = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`The command was still running after ${GUARD_MS} ms`));
    }, GUARD_MS);
    child.on('exit', (code) => {
      clearTimeout(guard);
      resolve({ code, out, report: JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')) });
    });
  });
}

test('a run whose page locks up', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'workbench-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await t.test('marks the view, replaces the browser and measures the next view', async () => {
    const only = ['--only', 'short-panel-reference'];
    const hang = ['--hang', 'short-panel-reference', '--deadline', '10000'];
    const { code, report, out } = await measure(join(root, 'view'), ...only, ...hang);
    const { 'short-panel-reference': stuck, 'short-panel-reference-dark': next } = report.views;
    assert.equal(stuck.status, 'timeout');
    assert.equal(next.status, 'ok');
    assert.ok(existsSync(join(out, 'short-panel-reference-dark.png')));
    assert.equal(report.status, 'complete');
    assert.equal(code, 1);
  });

  await t.test('ends at its own deadline with the views it has', async () => {
    const only = ['--only', 'short-panel-reference'];
    const hang = ['--hang', 'short-panel-reference-dark', '--deadline', '600000'];
    const limit = ['--limit', '30000'];
    const { code, report } = await measure(join(root, 'run'), ...only, ...hang, ...limit);
    assert.equal(report.views['short-panel-reference'].status, 'ok');
    assert.equal(report.views['short-panel-reference-dark'], undefined);
    assert.equal(report.status, 'partial');
    assert.equal(code, 1);
  });
});

const phase = (over: Partial<PhaseReport> = {}): PhaseReport => {
  const count = { mounts: 0, renders: 10, ms: 5 };
  return {
    commits: 100,
    reactMs: 100,
    settledRows: 0,
    parts: {
      history: count,
      header: count,
      composer: count,
      settled: { ...count, renders: 0 },
      live: count,
      shell: count,
    },
    again: {},
    ...over,
  };
};

const run = (view: Partial<Extract<ViewReport, { status: 'ok' }>> = {}): RunReport => ({
  startedAt: '2026-01-01T00:00:00.000Z',
  machine: 'one',
  status: 'complete',
  ms: 1,
  views: {
    reply: {
      url: '?',
      ms: 1,
      status: 'ok',
      saved: 1,
      firstContentMs: 100,
      phases: { open: phase(), send: phase(), stream: phase(), settle: phase() },
      gaps: { frames: 100, p95: 17, worst: 20, over50: 0 },
      longTasks: { count: 1, ms: 60 },
      nodes: 1000,
      heapMb: 20,
      ...view,
    },
  },
});

const metrics = (after: RunReport) =>
  compareRuns(run(), after).map(({ metric, strict }) => (strict ? `${metric}!` : metric));

test('compare reports only what moved beyond its tolerance', async (t) => {
  const phases = { open: phase(), send: phase(), stream: phase(), settle: phase() };

  await t.test('nothing between equal runs, or within the tolerances', () => {
    assert.deepEqual(metrics(run()), []);
    const open = phase({ commits: 102, reactMs: 190 });
    assert.deepEqual(metrics(run({ phases: { ...phases, open }, heapMb: 21 })), []);
  });

  await t.test('one more render while a reply streams', () => {
    const { parts, ...rest } = phase();
    const composer = { ...parts.composer, renders: parts.composer.renders + 1 };
    const stream = { ...rest, parts: { ...parts, composer } };
    assert.deepEqual(metrics(run({ phases: { ...phases, stream } })), ['stream.composer.renders']);
  });

  await t.test('a saved row redrawn while a reply streams, strictly', () => {
    const stream = phase({ settledRows: 1 });
    assert.deepEqual(metrics(run({ phases: { ...phases, stream } })), ['stream.settledRows!']);
  });

  await t.test('a slower reply, unless another machine measured it', () => {
    const slow = run({ phases: { ...phases, stream: phase({ reactMs: 200 }) } });
    assert.deepEqual(metrics(slow), ['stream.reactMs']);
    assert.deepEqual(metrics({ ...slow, machine: 'another' }), []);
  });
});
