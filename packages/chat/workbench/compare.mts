import type { Phase, PhaseReport, RunReport, ViewReport } from './report.mts';
import { parts, phases } from './report.mts';

export type Move = {
  view: string;
  metric: string;
  before: number;
  after: number;
  /** A count two runs of one build never disagree on, and that only a change can raise. */
  strict: boolean;
};

export type Tolerance = {
  /** The part of the old value a metric may move by, and the least it must move by to count. */
  share: number;
  least: number;
  /** Depends on the machine, so it is compared only with a run of the same one. */
  timed?: boolean;
};

/**
 * Set from repeated runs of one build. A turn the page sends itself is counted the same every
 * time. Opening a chat, or joining its reply half way, races a few requests against React's
 * batching, so those counts shift a little. Work done at load swings with whatever else the
 * machine runs, and only a change of its size can be told from that.
 */
const exact: Tolerance = { share: 0, least: 0 };
const raced: Tolerance = { share: 0.1, least: 3 };
/** The control that scrolls to the newest message shows for a moment after some joins, not all. */
const joined: Tolerance = { share: 0.25, least: 5 };
const paced: Tolerance = { share: 0.5, least: 20, timed: true };
const loading: Tolerance = { share: 1, least: 150, timed: true };
const heap: Tolerance = { share: 0.1, least: 2 };

type Measured = Extract<ViewReport, { status: 'ok' }>;
type Reading = { value: number; tolerance: Tolerance; strict?: boolean };

function phaseReadings(phase: Phase, held: PhaseReport, sent: boolean): [string, Reading][] {
  const opening = phase === 'open';
  let count = phase === 'stream' ? joined : raced;
  if (sent) count = opening ? raced : exact;
  return [
    [
      `${phase}.settledRows`,
      {
        value: held.settledRows,
        tolerance: opening ? raced : exact,
        strict: phase === 'stream',
      },
    ],
    [`${phase}.commits`, { value: held.commits, tolerance: phase === 'send' ? raced : count }],
    [`${phase}.reactMs`, { value: held.reactMs, tolerance: opening ? loading : paced }],
    ...parts.flatMap((part): [string, Reading][] => [
      [`${phase}.${part}.mounts`, { value: held.parts[part].mounts, tolerance: count }],
      [`${phase}.${part}.renders`, { value: held.parts[part].renders, tolerance: count }],
    ]),
  ];
}

function readings({ phases: held, ...view }: Measured): Map<string, Reading> {
  const all: [string, Reading][] = [
    ['firstContentMs', { value: view.firstContentMs ?? 0, tolerance: loading }],
    ['longTasks.ms', { value: view.longTasks.ms, tolerance: loading }],
    ['nodes', { value: view.nodes, tolerance: exact }],
    ['heapMb', { value: view.heapMb, tolerance: heap }],
  ];
  if (view.gaps) all.push(['gaps.p95', { value: view.gaps.p95, tolerance: paced }]);
  for (const phase of phases) {
    const report = held[phase];
    if (report) all.push(...phaseReadings(phase, report, held.send != null));
  }
  return new Map(all);
}

/** What moved between two runs by more than its tolerance, for the views both measured. */
export function compareRuns(before: RunReport, after: RunReport): Move[] {
  const same = before.machine === after.machine;
  return Object.entries(after.views).flatMap(([view, now]) => {
    const was = before.views[view];
    if (was?.status !== 'ok' || now.status !== 'ok') return [];
    const old = readings(was);
    return [...readings(now)].flatMap(([metric, { value, tolerance, strict }]): Move[] => {
      const held = old.get(metric)?.value ?? 0;
      const allowed = Math.max(held * tolerance.share, tolerance.least);
      if ((tolerance.timed && !same) || Math.abs(value - held) <= allowed) return [];
      return [
        { view, metric, before: held, after: value, strict: strict === true && value > held },
      ];
    });
  });
}

export function printMoves(moves: Move[], before: RunReport, after: RunReport): void {
  console.log(`Compared with the run of ${before.startedAt}`);
  if (before.machine !== after.machine) {
    console.log(`Timings left out: that run is from another machine (${before.machine}).`);
  }
  const added = Object.keys(after.views).filter((view) => !before.views[view]);
  if (added.length > 0) console.log(`Not in that run: ${added.join(', ')}`);
  if (moves.length === 0) console.log('Nothing moved beyond its tolerance.');
  for (const { view, metric, before: was, after: now, strict } of moves) {
    console.log(`${strict ? 'ROSE ' : 'moved'} ${view} ${metric}: ${was} -> ${now}`);
  }
}
