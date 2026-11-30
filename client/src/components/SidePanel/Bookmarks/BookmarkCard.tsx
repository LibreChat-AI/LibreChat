import { GripVertical } from 'lucide-react';
import type { TConversationTag } from 'librechat-data-provider';
import BookmarkCardActions from './BookmarkCardActions';
import useBookmarkReorder from './useBookmarkReorder';
import { cn } from '~/utils';

interface BookmarkCardProps {
  bookmark: TConversationTag;
  rows: TConversationTag[];
  moveRow: (dragIndex: number, hoverIndex: number) => void;
}

export default function BookmarkCard({ bookmark, rows, moveRow }: BookmarkCardProps) {
  const { ref, isOver, isDragging, onMoveEarlier, onMoveLater } = useBookmarkReorder(
    bookmark,
    rows,
    moveRow,
  );

  return (
    <div
      ref={ref}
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
      <BookmarkCardActions
        bookmark={bookmark}
        onMoveEarlier={onMoveEarlier}
        onMoveLater={onMoveLater}
      />
    </div>
  );
}
