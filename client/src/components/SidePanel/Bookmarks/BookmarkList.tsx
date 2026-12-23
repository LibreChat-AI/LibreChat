import { useId, useRef } from 'react';
import { Bookmark } from 'lucide-react';
import { EmptyState } from '@librechat/client';
import type { TConversationTag } from 'librechat-data-provider';
import type { PendingFocus } from './useBookmarkReorder';
import { useWorkspace } from '~/components/Workspace/presentation';
import { TileGrid } from '~/components/Workspace/Tile';

import { VirtualGrid } from '~/components/ui';
import BookmarkTile from './BookmarkTile';
import BookmarkCard from './BookmarkCard';
import { useLocalize } from '~/hooks';

interface BookmarkListProps {
  bookmarks: TConversationTag[];
  /** Every bookmark in order, whatever the search leaves in `bookmarks`. */
  rows: TConversationTag[];
  moveRow: (dragIndex: number, hoverIndex: number) => void;
  isFiltered?: boolean;
}

export default function BookmarkList({
  bookmarks,
  rows,
  moveRow,
  isFiltered = false,
}: BookmarkListProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const hintId = useId();
  const pending = useRef<PendingFocus | null>(null);

  if (bookmarks.length === 0) {
    if (isFiltered) {
      return (
        <EmptyState
          icon={Bookmark}
          title={localize('com_ui_no_results_found')}
          description={localize('com_ui_no_bookmarks_match')}
        />
      );
    }

    return (
      <EmptyState
        icon={Bookmark}
        title={localize('com_ui_no_bookmarks_title')}
        description={localize('com_ui_add_first_bookmark')}
      />
    );
  }

  if (workspace) {
    return (
      <TileGrid label={localize('com_ui_bookmarks')}>
        {bookmarks.map((bookmark) => (
          <BookmarkTile
            key={bookmark._id}
            bookmark={bookmark}
            rows={rows}
            moveRow={moveRow}
            pending={pending}
          />
        ))}
      </TileGrid>
    );
  }

  return (
    <>
      <span id={hintId} hidden>
        {localize('com_ui_bookmarks_reorder_hint')}
      </span>
      <VirtualGrid label={localize('com_ui_bookmarks')} gap={2} estimateSize={48}>
        {bookmarks.map((bookmark) => (
          <BookmarkCard
            key={bookmark._id}
            bookmark={bookmark}
            rows={rows}
            moveRow={moveRow}
            pending={pending}
            hintId={hintId}
          />
        ))}
      </VirtualGrid>
    </>
  );
}
