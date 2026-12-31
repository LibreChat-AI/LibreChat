import type { ReactElement } from 'react';
import type { ChartVisual, VisualWords } from '../../core/visual';
import type { VisualSeries } from '../../core/visual/format';
import { formatNumber, formatTick } from '../../core/visual/number';
import { EDGE, inkOf, measuredUntil, ticksOf } from './series';
import { Legend, needsLegend } from './Legend';
import { Explorer } from './Explorer';
import { useWidth } from './size';

const HEIGHT = 256;
const LEGEND = 24;
const TOP = 24;
const BOTTOM = 28;
const RIGHT = 14;
/** The mean width of a character of the axis, in its 12 pixel text. */
const LETTER = 7;
const DOT = 4;

interface Point {
  x: number;
  y: number;
}

/** One line per run of points, so a point without a value leaves a gap. */
function runsOf(points: (Point | null)[]): Point[][] {
  const runs: Point[][] = [[]];
  for (const point of points) {
    if (point) {
      runs[runs.length - 1].push(point);
    } else if (runs[runs.length - 1].length > 0) {
      runs.push([]);
    }
  }
  return runs.filter((run) => run.length > 0);
}

const lineOf = (points: Point[]): string =>
  points.map(({ x, y }, index) => `${index ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');

/** The points without a neighbor, to which no line leads. */
const alone = (points: (Point | null)[]): number[] =>
  points.flatMap((point, at) => (point && !points[at - 1] && !points[at + 1] ? at : []));

const pathOf = (points: (Point | null)[]): string => runsOf(points).map(lineOf).join('');

const areaOf = (points: (Point | null)[], floor: number): string =>
  runsOf(points)
    .map((run) => `${lineOf(run)}L${run[run.length - 1].x} ${floor}L${run[0].x} ${floor}Z`)
    .join('');

/** The end of a dashed line stops at the edge of the open dot that closes it. */
function untilDot(points: (Point | null)[]): (Point | null)[] {
  const end = points[points.length - 1];
  const before = points[points.length - 2];
  if (!end || !before) {
    return points;
  }
  const length = Math.hypot(end.x - before.x, end.y - before.y);
  const share = length > DOT ? (length - DOT) / length : 0;
  return [
    ...points.slice(0, -1),
    { x: before.x + (end.x - before.x) * share, y: before.y + (end.y - before.y) * share },
  ];
}

/** Lines leave out the zero only where it would press them flat. An area always stands on it. */
function rangeOf(series: VisualSeries[], area: boolean): number[] {
  const values = series.flatMap((item) => item.values.filter((value) => value !== null));
  const low = Math.min(...values);
  const high = Math.max(...values);
  const flat = !area && (low > 0 || high < 0) && high - low < 0.3 * Math.max(high, -low);
  return flat && high > low ? ticksOf(low, high) : ticksOf(Math.min(0, low), Math.max(0, high));
}

/** A line or area chart. Its estimated part is dashed and ends in an open dot. */
export function Lines({
  visual,
  whole,
  words,
}: {
  visual: ChartVisual;
  whole: boolean;
  words: VisualWords;
}): ReactElement {
  const [box, width] = useWidth();
  const { x, series, unit, kind } = visual;
  const ticks = rangeOf(series, kind === 'area');
  const low = ticks[0];
  const high = ticks[ticks.length - 1];
  const labels = ticks.map((tick) => formatTick(tick, unit));
  const legend = needsLegend(series);
  const height = HEIGHT - (legend ? LEGEND : 0);
  const left = Math.max(...labels.map((label) => label.length)) * LETTER + 10 + EDGE;
  const inner = Math.max(width - left - RIGHT, 1);
  const last = x.length - 1;
  const step = inner / Math.max(last, 1);
  const place = (index: number) => left + (last > 0 ? step * index : inner / 2);
  const rise = (value: number) =>
    TOP + (height - TOP - BOTTOM) * (1 - (value - low) / (high - low));
  const longest = Math.max(...x.map((label) => label.length));
  const every = Math.max(1, Math.ceil((longest * LETTER + 12) / step));
  /** The last label stays, so the one before it goes where the two would touch. */
  const labeled = (index: number) =>
    index === last || (index % every === 0 && last - index >= every);
  const anchorOf = (index: number) => {
    if (last > 0 && index === 0) {
      return 'start';
    }
    return last > 0 && index === last ? 'end' : 'middle';
  };

  return (
    <div>
      {legend && <Legend series={series} estimate={words.estimate} />}
      <div ref={box} style={{ minHeight: height }}>
        {width > 0 && (
          <Explorer
            visual={visual}
            words={words}
            width={width}
            place={place}
            nearest={(at) => Math.max(0, Math.min(last, Math.round((at - left) / step)))}
          >
            {(active) => (
              <svg
                width={width}
                height={height}
                viewBox={`0 0 ${width} ${height}`}
                aria-hidden="true"
                className="block h-auto max-w-full"
              >
                {ticks.map((tick, index) => (
                  <g key={tick}>
                    <path
                      d={`M${left} ${rise(tick)}H${width - RIGHT}`}
                      className={tick === low ? 'stroke-border-heavy' : 'stroke-border-light'}
                    />
                    <text
                      x={left - 8}
                      y={rise(tick) + 4}
                      textAnchor="end"
                      className="fill-text-secondary text-xs tabular-nums"
                    >
                      {labels[index]}
                    </text>
                  </g>
                ))}
                {x.map(
                  (label, index) =>
                    labeled(index) && (
                      <text
                        key={index}
                        x={place(index)}
                        y={height - 8}
                        textAnchor={anchorOf(index)}
                        className="fill-text-secondary text-xs"
                      >
                        {label}
                      </text>
                    ),
                )}
                {active !== null && (
                  <path
                    d={`M${place(active)} ${TOP}V${height - BOTTOM}`}
                    className="stroke-border-heavy"
                  />
                )}
                {series.map((item, index) => {
                  const points = item.values.map((value, at) =>
                    value === null ? null : { x: place(at), y: rise(value) },
                  );
                  const until = measuredUntil(item);
                  const estimated = until < points.length;
                  const filled = kind === 'area' || (series.length === 1 && low === 0);
                  const end = points[points.length - 1];
                  const turn = estimated ? points[until - 1] : null;
                  const labelsOf = series.length === 1 && active === null && whole;
                  return (
                    <g key={index} className={inkOf(item)}>
                      {filled && (
                        <path
                          d={areaOf(points.slice(0, kind === 'area' ? undefined : until), rise(0))}
                          fill="currentColor"
                          fillOpacity={0.1}
                        />
                      )}
                      <path
                        d={pathOf(points.slice(0, until))}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                      {estimated && (
                        <path
                          d={pathOf(untilDot(points.slice(Math.max(until - 1, 0))))}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={2}
                          strokeDasharray="5 5"
                          strokeLinejoin="round"
                          strokeLinecap="round"
                        />
                      )}
                      {alone(points).map((at) => (
                        <circle
                          key={at}
                          cx={points[at]?.x}
                          cy={points[at]?.y}
                          r={DOT}
                          fill={at < until ? 'currentColor' : 'none'}
                          stroke="currentColor"
                          strokeWidth={2}
                        />
                      ))}
                      {turn && <circle cx={turn.x} cy={turn.y} r={DOT} fill="currentColor" />}
                      {end && whole && (
                        <circle
                          cx={end.x}
                          cy={end.y}
                          r={DOT}
                          fill={estimated ? 'none' : 'currentColor'}
                          stroke="currentColor"
                          strokeWidth={2}
                        />
                      )}
                      {active !== null && points[active] && (
                        <circle
                          cx={points[active].x}
                          cy={points[active].y}
                          r={DOT + 1}
                          fill="currentColor"
                        />
                      )}
                      {labelsOf &&
                        [turn && until - 1, end && points.length - 1].map((at) => {
                          const point = typeof at === 'number' ? points[at] : null;
                          return point && typeof at === 'number' ? (
                            <text
                              key={at}
                              x={point.x + (at === last ? DOT + 2 : 0)}
                              y={point.y - 11}
                              textAnchor={anchorOf(at)}
                              className="fill-text-primary text-xs font-medium tabular-nums"
                            >
                              {formatNumber(item.values[at] ?? 0, unit)}
                            </text>
                          ) : null;
                        })}
                    </g>
                  );
                })}
              </svg>
            )}
          </Explorer>
        )}
      </div>
    </div>
  );
}
