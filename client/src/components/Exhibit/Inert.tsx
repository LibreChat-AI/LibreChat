import { useEffect, useState } from 'react';
import { cn } from '@librechat/client';

/**
 * White in every theme, as below the real page: one that sets no background has black text. A
 * browser fills the ground of a frame whose own color scheme, light by default, is not this one.
 */
const PAPER = 'scheme-dark';

/**
 * Draws a page that can do nothing and cannot be used, see `buildPreview`. Each new state of it
 * loads below the one on display and takes its place once it is there, so that nothing flickers.
 */
export default function Inert({ html, title }: { html: string; title: string }) {
  const [{ pages, front }, setState] = useState<{ pages: [string, string]; front: 0 | 1 }>({
    pages: [html, ''],
    front: 0,
  });

  useEffect(
    () =>
      setState((state) => {
        if (state.pages[state.front] === html) {
          return state;
        }
        return {
          ...state,
          pages: state.front === 0 ? [state.pages[0], html] : [html, state.pages[1]],
        };
      }),
    [html],
  );

  const raise = (index: 0 | 1) =>
    setState((state) =>
      state.front === index || !state.pages[index] ? state : { ...state, front: index },
    );

  return (
    <div aria-hidden="true" className="relative isolate min-h-0 flex-1">
      {([0, 1] as const).map((index) => (
        <iframe
          key={index}
          inert=""
          sandbox=""
          title={title}
          tabIndex={-1}
          srcDoc={pages[index]}
          referrerPolicy="no-referrer"
          onLoad={() => raise(index)}
          className={cn('absolute inset-0 size-full border-0', PAPER, index === front && 'z-10')}
        />
      ))}
    </div>
  );
}
