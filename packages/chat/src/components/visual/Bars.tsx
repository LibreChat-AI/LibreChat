import { cn } from '@librechat/client';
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
const LETTER = 7;
const THICKEST = 40;
/** Past this many the bars stay upright, and only some of their names are written. */
const MOST_ROWS = 20;

interface Range {
  low: number;
  high: number;
}

interface BarsProps {
  visual: ChartVisual;
  words: VisualWords;
}

/** Upright bars on a zero line. */
function Columns({
  visual,
  words,
  ticks,
  width,
  height,
}: BarsProps & { ticks: number[]; width: number; height: number }) {
  const { x, series, unit } = visual;
  const low = ticks[0];
  const high = ticks[ticks.length - 1];
  const labels = ticks.map((tick) => formatTick(tick, unit));
  const left = Math.max(...labels.map((label) => label.length)) * LETTER + 10 + EDGE;
  const band = Math.max(width - left - EDGE, 1) / x.length;
  const gap = series.length > 1 && band > 16 ? 2 : 0;
  const thick = Math.min(THICKEST, (band * 0.7) / series.length - gap);
  const place = (index: number) => left + band * (index + 0.5);
  /** The value of a bar that hangs down is written below it, above the names. */
  const bottom = low < 0 ? BOTTOM + TOP - 8 : BOTTOM;
  const rise = (value: number) =>
    TOP + (height - TOP - bottom) * (1 - (value - low) / (high - low));
  const longest = Math.max(...x.map((label) => label.length));
  const every = Math.max(1, Math.ceil((longest * LETTER + 8) / band));
  const zero = rise(0);
  const single = series.length === 1 ? series[0] : null;
  const widest = single
    ? Math.max(...single.values.map((value) => formatNumber(value ?? 0, unit).length)) * LETTER
    : 0;

  return (
    <Explorer
      visual={visual}
      words={words}
      width={width}
      place={place}
      nearest={(at) => Math.max(0, Math.min(x.length - 1, Math.floor((at - left) / band)))}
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
                d={`M${left} ${rise(tick)}H${width - EDGE}`}
                className={tick === 0 ? 'stroke-border-heavy' : 'stroke-border-light'}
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
              index % every === 0 && (
                <text
                  key={index}
                  x={place(index)}
                  y={height - 8}
                  textAnchor="middle"
                  className="fill-text-secondary text-xs"
                >
                  {label}
                </text>
              ),
          )}
          {series.map((item, order) => (
            <g key={order} className={inkOf(item)}>
              {item.values.map((value, index) => {
                if (value === null) {
                  return null;
                }
                const start = place(index) + (order - series.length / 2) * (thick + gap) + gap / 2;
                const length = Math.abs(rise(value) - zero);
                /** Rounded at the value, square where it stands on the zero line. */
                const corner = Math.min(4, length, thick / 2);
                const sign = value < 0 ? 1 : -1;
                const estimated = index >= measuredUntil(item);
                return (
                  <path
                    key={index}
                    d={`M${start} ${zero}v${sign * (length - corner)}q0 ${sign * corner} ${corner} ${sign * corner}h${thick - 2 * corner}q${corner} 0 ${corner} ${-sign * corner}v${-sign * (length - corner)}Z`}
                    fill="currentColor"
                    fillOpacity={estimated ? 0.4 : 1}
                    opacity={active !== null && active !== index ? 0.5 : 1}
                  />
                );
              })}
            </g>
          ))}
          {single &&
            active === null &&
            widest + 6 <= band &&
            single.values.map(
              (value, index) =>
                value !== null && (
                  <text
                    key={index}
                    x={place(index)}
                    y={rise(value) + (value < 0 ? 16 : -7)}
                    textAnchor="middle"
                    className="fill-text-primary text-xs font-medium tabular-nums"
                  >
                    {formatNumber(value, unit)}
                  </text>
                ),
            )}
        </svg>
      )}
    </Explorer>
  );
}

/** Bars that lie, each beside its name and value, for names too long to stand under a bar. */
function Rows({ visual: { x, series, unit }, words, low, high }: BarsProps & Range) {
  const textOf = ({ values, hidden }: VisualSeries, index: number) => {
    const value = values[index];
    if (value != null) {
      return formatNumber(value, unit);
    }
    return hidden.includes(index) ? words.hidden : '–';
  };
  const share = (value: number) => (Math.abs(value) / (high - low)) * 100;
  const zero = (-low / (high - low)) * 100;
  return (
    <div
      aria-hidden="true"
      className="grid grid-cols-[fit-content(38%)_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5"
    >
      {x.map((label, index) => (
        <div key={index} className="contents">
          <div dir="auto" className="text-text-secondary text-sm">
            {label}
          </div>
          <div className="flex flex-col gap-1">
            {series.map((item, order) => {
              const value = item.values[index];
              return (
                <div key={order} className={cn('flex h-3', inkOf(item))}>
                  {value != null && (
                    <div
                      className="shrink-0"
                      style={{ width: `${value < 0 ? zero - share(value) : zero}%` }}
                    />
                  )}
                  {value != null && (
                    <div
                      className={cn(
                        'min-w-0.5 shrink-0 bg-current',
                        value < 0 ? 'rounded-s-sm' : 'rounded-e-sm',
                        index >= measuredUntil(item) && 'opacity-40',
                      )}
                      style={{ width: `${share(value)}%` }}
                    />
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex flex-col gap-1">
            {series.map((item, order) => (
              <div key={order} className="text-end text-xs leading-3 font-medium tabular-nums">
                {textOf(item, index)}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** A bar chart. The bars lie down where their names would not fit beneath them. */
export function Bars({ visual, words }: BarsProps): ReactElement {
  const [box, width] = useWidth();
  const { x, series } = visual;
  const values = series.flatMap((item) => item.values.filter((value) => value !== null));
  const ticks = ticksOf(Math.min(0, ...values), Math.max(0, ...values));
  const legend = needsLegend(series);
  const height = HEIGHT - (legend ? LEGEND : 0);
  const longest = Math.max(...x.map((label) => label.length));
  const lying = x.length <= MOST_ROWS && longest * LETTER + 8 > (width - 40) / x.length;
  return (
    <div>
      {legend && <Legend series={series} estimate={words.estimate} bars />}
      <div ref={box}>
        {width > 0 && lying && (
          <Rows
            visual={visual}
            words={words}
            low={Math.min(0, ...values)}
            high={Math.max(0, ...values) || 1}
          />
        )}
        {width > 0 && !lying && (
          <Columns visual={visual} words={words} ticks={ticks} width={width} height={height} />
        )}
      </div>
    </div>
  );
}
