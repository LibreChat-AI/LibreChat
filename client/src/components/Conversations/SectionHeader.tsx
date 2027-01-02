import { memo } from 'react';
import { ChevronDown } from 'lucide-react';
import { buttonVariants } from '@librechat/client';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

interface SectionHeaderProps {
  title: string;
  isExpanded: boolean;
  onToggle: () => void;
  /** Actions of the section, at the end of its heading. */
  trailing?: ReactNode;
  /** Drop-target affordance while a conversation is dragged over the section. */
  highlight?: boolean;
  /** Starts the title on the line of the icons under it, in the page layout's menu. */
  compact?: boolean;
}

/** The heading of a list of chats in the sidebar, which folds the list away. */
function SectionHeader({
  title,
  isExpanded,
  onToggle,
  trailing,
  highlight,
  compact = false,
}: SectionHeaderProps) {
  return (
    <div
      className={cn(
        'flex h-8 w-full items-center pe-1',
        /* In line with the rows' actions, which are wider on a phone. */
        compact && 'max-md:pe-2',
        highlight && 'bg-surface-nav-selected rounded-lg',
      )}
    >
      <button
        onClick={onToggle}
        className={cn(
          buttonVariants({ variant: 'section-header' }),
          'group min-w-0 flex-1',
          compact && 'px-2',
        )}
        type="button"
        aria-expanded={isExpanded}
      >
        <span className="truncate select-none">{title}</span>
        <span
          aria-hidden="true"
          className={cn(
            'no-touch:opacity-0 no-touch:group-hover/section:opacity-100 no-touch:group-focus-within/section:opacity-100 flex shrink-0 transition-transform duration-200 motion-reduce:transition-none',
            isExpanded ? '' : '-rotate-90 rtl:rotate-90',
          )}
        >
          <ChevronDown className="h-3 w-3" />
        </span>
      </button>
      {trailing}
    </div>
  );
}

export default memo(SectionHeader);
