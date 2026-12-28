import { useState } from 'react';
import { GripVertical } from 'lucide-react';
import type { TConversationTag } from 'librechat-data-provider';
import type { BookmarkOrder } from './useBookmarkReorder';
import BookmarkCardActions from './BookmarkCardActions';
import useBookmarkReorder from './useBookmarkReorder';
import BookmarkMoveMenu from './BookmarkMoveMenu';
import { cn } from '~/utils';

interface BookmarkCardProps {
  bookmark: TConversationTag;
  order: BookmarkOrder;
}

export default function BookmarkCard({ bookmark, order }: BookmarkCardProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { ref, step, places, isOver, isDragging } = useBookmarkReorder(bookmark, order);

  return (
    <div
      ref={ref}
      role="group"
      aria-label={bookmark.tag}
      data-bookmark={bookmark._id}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
      onDragStart={() => setMenuOpen(false)}
      /* Heard before the grip, whose menu opens with the arrow keys. The menu shows these keys, so
         they work while it is open; a dialog opened from the row is left alone. */
      onKeyDownCapture={(event) => {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
          return;
        }
        const target = event.target as HTMLElement;
        const inRow = event.currentTarget.contains(target);
        if ((event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || (!inRow && !menuOpen)) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        const place = event.key === 'ArrowUp' ? places.earlier : places.later;
        if (place != null) {
          step(place, inRow ? target.dataset.action : 'move');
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
      {order.rows.length > 1 ? (
        <BookmarkMoveMenu
          name={bookmark.tag}
          places={places}
          open={menuOpen}
          setOpen={setMenuOpen}
          onMove={(toIndex) => step(toIndex, 'move')}
        />
      ) : (
        <GripVertical className="text-text-tertiary size-4 shrink-0" aria-hidden="true" />
      )}

      {/* Tag name */}
      <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
        {bookmark.tag}
      </span>

      {/* Actions */}
      <BookmarkCardActions bookmark={bookmark} />
    </div>
  );
}
