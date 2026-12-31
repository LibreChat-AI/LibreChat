import { useId, useMemo, useState } from 'react';
import { Slider, cn } from '@librechat/client';
import type { ReactElement } from 'react';
import type { CalculatorVisual } from '../../core/visual';
import { formatNumber, formatResult } from '../../core/visual/number';
import { readFormula } from '../../core/visual/formula';
import { useWidth } from './size';

/** Below this a slider goes under its name instead of beside it. */
const NARROW = 440;

/** A few inputs with a slider each, and what comes out of them. */
export function Calculator({
  visual: { inputs, outputs },
}: {
  visual: CalculatorVisual;
}): ReactElement {
  const base = useId();
  const [box, width] = useWidth();
  const [changed, setChanged] = useState<ReadonlyMap<string, number>>(new Map());
  const formulas = useMemo(() => {
    const ids = inputs.map(({ id }) => id);
    return outputs.map((output) => ({ ...output, work: readFormula(output.formula, ids) }));
  }, [inputs, outputs]);
  const scope = Object.fromEntries(inputs.map(({ id, value }) => [id, changed.get(id) ?? value]));
  const narrow = width > 0 && width < NARROW;

  return (
    <div ref={box} className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        {inputs.map(({ id, label, min, max, step, unit }) => {
          const text = formatNumber(scope[id], unit);
          return (
            <div
              key={id}
              className={cn('flex items-center gap-x-4 gap-y-2', narrow && 'flex-wrap')}
            >
              <span
                id={`${base}${id}`}
                dir="auto"
                className={cn('text-text-secondary min-w-0', narrow ? 'flex-1' : 'w-44')}
              >
                {label}
              </span>
              <Slider
                look="chart"
                min={min}
                max={max}
                step={step}
                value={[scope[id]]}
                aria-labelledby={`${base}${id}`}
                aria-valuetext={text}
                onValueChange={([next]) => setChanged((all) => new Map(all).set(id, next))}
                className={cn('h-4', narrow ? 'order-last basis-full' : 'w-auto flex-1')}
              />
              <span aria-hidden="true" className="min-w-18 text-end font-medium tabular-nums">
                {text}
              </span>
            </div>
          );
        })}
      </div>
      <dl aria-live="polite" className="flex flex-wrap gap-x-10 gap-y-3">
        {formulas.map(({ label, unit, decimals, work }, index) => (
          <div key={index}>
            <dt className="text-text-secondary text-xs">{label}</dt>
            <dd
              className={cn(
                'mt-1 leading-7 tabular-nums',
                index === 0 ? 'text-2xl font-medium' : 'text-lg',
              )}
            >
              {work ? formatResult(work(scope), unit, decimals) : '–'}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
