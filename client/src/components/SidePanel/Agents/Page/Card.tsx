import { useId } from 'react';
import type { ReactNode } from 'react';
import { CardContext, HeadingContext } from '~/components/Workspace/Page/Section';
import { cn } from '~/utils';

/** One group of the agent page inside its own edge. The parts in it bring the headings that are
 *  seen. A group of several parts gets a `title` for screen readers above them, which keeps the
 *  page's outline whole; a part that fills the card alone titles it. */
export default function Card({
  title,
  grow = false,
  children,
}: {
  title?: string;
  /** Takes the height its column has left. */
  grow?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const Root = title ? 'section' : 'div';
  return (
    <Root
      aria-labelledby={title && id}
      data-agent-grow={grow ? '' : undefined}
      className={cn(
        'border-border-light flex min-w-0 flex-col gap-2 rounded-xl border p-4',
        grow && 'flex-1',
      )}
    >
      {title && (
        <h2 id={id} className="sr-only">
          {title}
        </h2>
      )}
      <HeadingContext.Provider value={title ? 'h3' : 'h2'}>
        <CardContext.Provider value={true}>{children}</CardContext.Provider>
      </HeadingContext.Provider>
    </Root>
  );
}
