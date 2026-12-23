import { Bookmark } from 'lucide-react';
import type { TConversationTag } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { PendingFocus } from './useBookmarkReorder';
import BookmarkCardActions from './BookmarkCardActions';
import useBookmarkReorder from './useBookmarkReorder';
import { Tile } from '~/components/Workspace/Tile';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** One bookmark on the page's grid: its name, its description when it has one, and how many
 *  chats carry it. It can be dragged to a new place in the order, or moved from its menu of
 *  buttons; nothing opens from the tile itself. */
export default function BookmarkTile({
  bookmark,
  rows,
  moveRow,
  pending,
}: {
  bookmark: TConversationTag;
  rows: TConversationTag[];
  moveRow: (dragIndex: number, hoverIndex: number) => void;
  pending: MutableRefObject<PendingFocus | null>;
}) {
  const localize = useLocalize();
  const { ref, isOver, isDragging, onMoveEarlier, onMoveLater } = useBookmarkReorder(
    bookmark,
    rows,
    moveRow,
    pending,
  );
  return (
    <div
      ref={ref}
      className={cn(
        'grid cursor-move rounded-2xl',
        isOver && 'ring-border-heavy ring-2',
        isDragging && 'opacity-50',
      )}
    >
      <Tile
        icon={Bookmark}
        title={bookmark.tag}
        description={bookmark.description}
        meta={localize('com_ui_bookmarks_chat_count', { count: bookmark.count })}
        actionsGutter="pe-32"
        actions={
          <BookmarkCardActions
            pinned={true}
            bookmark={bookmark}
            onMoveEarlier={onMoveEarlier}
            onMoveLater={onMoveLater}
          />
        }
      />
    </div>
  );
}
