import type { Slip } from './arrange';
import type { Size } from './model';
import { arrange } from './arrange';
import { cn } from '~/utils';

/** What is written at the marks, on the page. For the eye only: the list below has it all. */
export default function Slips({ slips, size }: { slips: readonly Slip[]; size: Size }) {
  return arrange(slips, size).map(({ id, text, author, isBefore, box: [x, y, width, height] }) => (
    <foreignObject
      key={id}
      x={x}
      y={y}
      width={width}
      height={height}
      className="pointer-events-none overflow-visible"
    >
      <div dir="ltr" className={cn('flex', isBefore && 'justify-end')}>
        <div
          dir="auto"
          className="border-border-medium bg-surface-primary text-text-primary max-w-full rounded-lg border px-3 py-1.5 text-xs shadow-md"
        >
          {author && <div className="text-text-secondary truncate font-semibold">{author}</div>}
          <div className="line-clamp-3 wrap-anywhere">{text}</div>
        </div>
      </div>
    </foreignObject>
  ));
}
