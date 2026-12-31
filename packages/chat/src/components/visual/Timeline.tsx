import { cn } from '@librechat/client';
import type { TimelineVisual, VisualWords } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { useWidth } from './size';

/** The least room an event needs beside the others. */
const COLUMN = 118;

/** Events in their order: across where they fit, down where they do not. */
export function Timeline({
  visual: { events, title },
  words,
}: {
  visual: TimelineVisual;
  words: VisualWords;
}): ReactElement {
  const [box, width] = useWidth();
  const across = events.length > 1 && width >= events.length * COLUMN;
  const reached = (at: number) => events[at]?.state === 'done' || events[at]?.state === 'now';
  return (
    <div ref={box}>
      {width > 0 && (
        <ol aria-label={title} className={cn('flex list-none', across ? 'flex-row' : 'flex-col')}>
          {events.map(({ when, title: name, detail, state }, at) => (
            <li
              key={at}
              aria-current={state === 'now' ? 'step' : undefined}
              className={cn(
                'relative min-w-0',
                across ? 'flex-1 pe-4' : 'flex gap-4 pb-5 last:pb-0',
              )}
            >
              {at < events.length - 1 && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'absolute',
                    across ? 'start-3 end-0 top-1.25 h-0.5' : 'start-1.25 top-4 -bottom-1 w-0.5',
                    reached(at + 1) ? 'bg-series-1' : 'bg-border-medium',
                  )}
                />
              )}
              <span
                aria-hidden="true"
                className={cn(
                  'block size-3 shrink-0 rounded-full',
                  !across && 'mt-1',
                  state === 'done' && 'bg-series-1',
                  state === 'now' &&
                    'border-series-1 ring-series-1/20 border-4 ring-4 ring-offset-0',
                  state !== 'done' && state !== 'now' && 'border-border-heavy border-2',
                )}
              />
              <div dir="auto" className={cn('min-w-0 break-words', across && 'mt-3')}>
                {(when || state === 'now') && (
                  <div className="text-text-secondary text-xs">
                    {when}
                    {state === 'now' && (
                      <span className="text-text-primary font-medium">
                        {when ? ` · ${words.now}` : words.now}
                      </span>
                    )}
                  </div>
                )}
                <div className="mt-0.5 font-medium">{name}</div>
                {detail && <div className="text-text-secondary mt-0.5 text-xs">{detail}</div>}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
