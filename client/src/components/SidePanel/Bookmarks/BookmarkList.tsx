import { useLayoutEffect, useState } from 'react';
import { Bookmark } from 'lucide-react';
import { EmptyState } from '@librechat/client';
import type { TConversationTag } from 'librechat-data-provider';
import type { BookmarkMoves } from './useBookmarkMoves';
import { useWorkspace } from '~/components/Workspace/presentation';
import { TileGrid } from '~/components/Workspace/Tile';

import { VirtualGrid } from '~/components/ui';
import BookmarkTile from './BookmarkTile';
import BookmarkCard from './BookmarkCard';
import { useLocalize } from '~/hooks';

interface BookmarkListProps {
  /** The bookmarks to list, in order: all of `moves.rows`, or what a search leaves of them. */
  bookmarks: TConversationTag[];
  moves: BookmarkMoves;
  isFiltered?: boolean;
}

export default function BookmarkList({ bookmarks, moves, isFiltered = false }: BookmarkListProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { rows, pending } = moves;
  const order = { ...moves, shown: bookmarks };
  const [reveal, setReveal] = useState<{ index: number }>();

  /* A moved bookmark takes its focus as it renders in its new row, before this runs. One still
     waiting is outside the rendered window, so the list scrolls to it, or a search hides it. */
  useLayoutEffect(() => {
    const target = pending.current;
    if (target == null || rows[target.index]?._id !== target.id) {
      return;
    }
    const index = bookmarks.findIndex((bookmark) => bookmark._id === target.id);
    if (index < 0) {
      pending.current = null;
      return;
    }
    setReveal({ index });
  }, [bookmarks, rows, pending]);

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
      <TileGrid label={localize('com_ui_bookmarks')} reveal={reveal}>
        {bookmarks.map((bookmark) => (
          <BookmarkTile key={bookmark._id} bookmark={bookmark} order={order} />
        ))}
      </TileGrid>
    );
  }

  return (
    <VirtualGrid label={localize('com_ui_bookmarks')} gap={2} estimateSize={48} reveal={reveal}>
      {bookmarks.map((bookmark) => (
        <BookmarkCard key={bookmark._id} bookmark={bookmark} order={order} />
      ))}
    </VirtualGrid>
  );
}
