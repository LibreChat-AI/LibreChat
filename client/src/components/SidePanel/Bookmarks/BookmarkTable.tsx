import React, { useId, useState } from 'react';
import { FilterInput, OGDialogTrigger } from '@librechat/client';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import { BookmarkContext, useBookmarkContext } from '~/Providers/BookmarkContext';
import { useWorkspace } from '~/components/Workspace/presentation';
import CreateButton from '~/components/Workspace/CreateButton';
import { PanelContent, PanelHeader } from '~/components/ui';
import { BookmarkEditDialog } from '~/components/Bookmarks';
import BookmarkCardSkeleton from './BookmarkCardSkeleton';
import LoadError from '~/components/ui/LoadError';
import useBookmarkMoves from './useBookmarkMoves';
import BookmarkList from './BookmarkList';
import { useLocalize } from '~/hooks';

const BookmarkTable = ({
  isLoading = false,
  failure = null,
  stale = null,
}: {
  isLoading?: boolean;
  failure?: LoadFailure | null;
  /** A refresh that failed over the bookmarks still listed. */
  stale?: LoadFailure | null;
}) => {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const headingId = useId();
  const [searchQuery, setSearchQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);

  const { bookmarks = [] } = useBookmarkContext();
  const moves = useBookmarkMoves(bookmarks);

  const filteredRows = moves.rows.filter(
    (row) => row.tag && row.tag.toLowerCase().includes(searchQuery.toLowerCase()),
  );

  return (
    <BookmarkContext.Provider value={{ bookmarks }}>
      <div role="region" aria-labelledby={headingId} className="flex min-h-0 flex-1 flex-col">
        {/* Sticky header: title, create, filter */}
        <PanelHeader
          title={localize('com_ui_bookmarks')}
          titleId={headingId}
          action={
            <BookmarkEditDialog context="BookmarkTable" open={createOpen} setOpen={setCreateOpen}>
              <OGDialogTrigger asChild>
                <CreateButton
                  label={localize('com_ui_bookmarks_new')}
                  onClick={() => setCreateOpen(true)}
                />
              </OGDialogTrigger>
            </BookmarkEditDialog>
          }
          search={
            <FilterInput
              inputId="bookmarks-filter"
              label={localize('com_ui_bookmarks_filter')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          }
        />

        {/* Only the list scrolls */}
        <PanelContent
          isLoading={isLoading && !failure}
          skeleton={<BookmarkCardSkeleton />}
          className={workspace ? 'pb-3' : 'px-3 pb-3'}
        >
          {failure ? (
            <LoadError title={localize('com_ui_bookmarks_load_error')} failure={failure} />
          ) : (
            <>
              {stale && (
                <LoadError beside title={localize('com_ui_bookmarks_load_error')} failure={stale} />
              )}
              <BookmarkList
                bookmarks={filteredRows}
                moves={moves}
                isFiltered={searchQuery.length > 0}
              />
            </>
          )}
        </PanelContent>
      </div>
    </BookmarkContext.Provider>
  );
};

export default BookmarkTable;
