import { cn } from '@librechat/client';
import { Check, X } from 'lucide-react';
import type { ReactElement } from 'react';
import type { CompareVisual, VisualWords } from '../../core/visual';
import type { VisualCell } from '../../core/visual/format';
import { formatNumber } from '../../core/visual/number';
import { useWidth } from './size';

type Option = CompareVisual['options'][number];

/** The least room an option needs beside the others, and the names of the rows beside them. */
const COLUMN = 118;
const NAMES = 130;

function Cell({ value, words }: { value?: VisualCell; words: VisualWords }) {
  if (value === true) {
    return (
      <Check role="img" aria-label={words.yes} className="text-status-success inline size-4" />
    );
  }
  if (value === false) {
    return <X role="img" aria-label={words.no} className="text-text-tertiary inline size-4" />;
  }
  return <>{typeof value === 'number' ? formatNumber(value) : (value ?? '–')}</>;
}

function Head({ option, words }: { option: Option; words: VisualWords }) {
  return (
    <div dir="auto">
      <div className="text-text-primary flex flex-wrap items-center gap-x-2 gap-y-1 text-base font-medium">
        {option.name}
        {option.recommended && (
          <span className="bg-series-1/15 rounded-full px-2 py-0.5 text-xs font-normal">
            {words.recommended}
          </span>
        )}
      </div>
      {option.note && (
        <div className="text-text-secondary mt-0.5 text-xs font-normal">{option.note}</div>
      )}
    </div>
  );
}

/** Options side by side, or one below the other where they do not fit. */
export function Compare({
  visual: { options, rows, title },
  words,
}: {
  visual: CompareVisual;
  words: VisualWords;
}): ReactElement {
  const [box, width] = useWidth();
  const tint = ({ recommended }: Option) => recommended && 'bg-series-1/10';
  if (width > 0 && width < NAMES + options.length * COLUMN) {
    return (
      <div ref={box} className="flex flex-col gap-1">
        {options.map((option, at) => (
          <section key={at} className={cn('rounded-xl px-3 py-2.5', tint(option))}>
            <Head option={option} words={words} />
            <dl className="mt-1.5">
              {rows.map((row, index) => (
                <div key={index} className="flex justify-between gap-4 py-1">
                  <dt className="text-text-secondary">{row.label}</dt>
                  <dd className="min-w-0 text-end break-words">
                    <Cell value={row.values[at]} words={words} />
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    );
  }
  return (
    <div ref={box}>
      <table aria-label={title} className="w-full table-fixed border-collapse text-sm">
        <thead>
          <tr>
            <td className="w-1/5" />
            {options.map((option, at) => (
              <th
                key={at}
                scope="col"
                className={cn('rounded-t-xl px-3 pt-2.5 pb-2 text-start align-top', tint(option))}
              >
                <Head option={option} words={words} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className="border-border-light border-t">
              <th
                scope="row"
                className="text-text-secondary py-2 pe-3 text-start align-top font-normal"
              >
                {row.label}
              </th>
              {options.map((option, at) => (
                <td
                  key={at}
                  className={cn(
                    'px-3 py-2 align-top break-words',
                    tint(option),
                    index === rows.length - 1 && 'rounded-b-xl',
                  )}
                >
                  <Cell value={row.values[at]} words={words} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
