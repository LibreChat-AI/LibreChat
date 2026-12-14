import { TooltipAnchor } from '@librechat/client';
import { cn } from '~/utils';

const isOverflowing = (event: React.MouseEvent<HTMLElement>) =>
  event.currentTarget.scrollWidth > event.currentTarget.clientWidth;

/** One line of text that shows its whole value in a tooltip once it is cut off. */
export default function Truncated({
  text,
  dir = 'auto',
  className,
}: {
  text: string;
  dir?: 'auto' | 'ltr' | 'rtl';
  className?: string;
}) {
  return (
    <TooltipAnchor
      description={text}
      showOnHover={isOverflowing}
      className="cursor-default"
      render={<span dir={dir} className={cn('block truncate', className)} />}
    >
      {text}
    </TooltipAnchor>
  );
}
