import { GripVertical } from 'lucide-react';
import type { TConversationTag } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { PendingFocus } from './useBookmarkReorder';
import BookmarkCardActions from './BookmarkCardActions';
import useBookmarkReorder from './useBookmarkReorder';
import { cn } from '~/utils';

interface BookmarkCardProps {
  bookmark: TConversationTag;
  rows: TConversationTag[];
  moveRow: (dragIndex: number, hoverIndex: number) => void;
  pending: MutableRefObject<PendingFocus | null>;
  /** The text that says which keys move the bookmark. */
  hintId: string;
}

export default function BookmarkCard({
  bookmark,
  rows,
  moveRow,
  pending,
  hintId,
}: BookmarkCardProps) {
  const { ref, isOver, isDragging, onMoveEarlier, onMoveLater } = useBookmarkReorder(
    bookmark,
    rows,
    moveRow,
    pending,
  );

  return (
    <div
      ref={ref}
      role="group"
      aria-label={bookmark.tag}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
      onKeyDown={(event) => {
        if (
          !event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          !event.currentTarget.contains(event.target as Node)
        ) {
          return;
        }
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          event.stopPropagation();
          const move = event.key === 'ArrowUp' ? onMoveEarlier : onMoveLater;
          move?.();
        }
      }}
      className={cn(
        'group flex cursor-move items-center gap-2 rounded-lg px-3 py-2.5',
        'hover:bg-surface-active-alt bg-transparent',
        isOver && 'bg-surface-active-alt ring-border-heavy ring-2 ring-inset',
        isDragging && 'opacity-50',
      )}
    >
      {/* Drag handle */}
      <GripVertical className="text-text-tertiary size-4 shrink-0" aria-hidden="true" />

      {/* Tag name */}
      <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
        {bookmark.tag}
      </span>

      {/* Actions */}
      <BookmarkCardActions bookmark={bookmark} hintId={hintId} />
    </div>
  );
}
