/**
 * The rule a change's time to first token must pass (`first.mts`). Its numbers come from runs of
 * the same build against itself; `e2e/README.md` lists them.
 */
export const RULE = {
  /** Milliseconds added per query in the case that decides, as with a database elsewhere. */
  delayMs: 5,
  /** There, each median is less than this much slower. */
  share: 0.02,
  /** How far the range of the same build against itself may reach; it must also include 0. */
  noise: 0.025,
  /** With no delay, each median is at most this much slower. */
  floorMs: 2,
  /** A same-build gap above this makes the rows with no delay information only. */
  driftMs: 1,
};

export interface Row {
  scene: string;
  delayMs: number;
  point: 'model' | 'text';
  before: { p10: number; p50: number; p90: number };
  after: { p10: number; p50: number; p90: number };
  change: number;
  /** The 95% confidence interval of `change`. */
  range: [number, number];
}

/** `faster` passes too: the whole range is below what the same build shows against itself. */
export type Verdict = 'yes' | 'no' | 'faster' | 'reported only';

const gap = (row: Row) => row.after.p50 - row.before.p50;

/** Whether the same build passes for itself, so that the comparison in the same run counts. */
export function calibrated(rows: Row[]): boolean {
  return rows.every(
    ({ range: [low, high] }) => low <= 0 && high >= 0 && low >= -RULE.noise && high <= RULE.noise,
  );
}

/** Judges a row of the change, against the calibration of the same run where there is one. */
export function verdict(row: Row, calibration: Row[] = []): Verdict {
  if (row.delayMs !== RULE.delayMs) {
    if (calibration.some((same) => Math.abs(gap(same)) > RULE.driftMs)) return 'reported only';
    return gap(row) <= RULE.floorMs ? 'yes' : 'no';
  }
  const [low, high] = row.range;
  const same = calibration.find(({ point }) => point === row.point)?.range;
  const slower = same !== undefined && low > same[1];
  if (row.change >= RULE.share || slower) return 'no';
  return same !== undefined && high < same[0] ? 'faster' : 'yes';
}
