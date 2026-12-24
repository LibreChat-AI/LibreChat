import React, { useId, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button, FilterInput, OGDialogTrigger, TooltipAnchor } from '@librechat/client';
import { BookmarkContext, useBookmarkContext } from '~/Providers/BookmarkContext';
import { ErrorCard, PanelContent, PanelHeader } from '~/components/ui';
import { useWorkspace } from '~/components/Workspace/presentation';
import { BookmarkEditDialog } from '~/components/Bookmarks';
import BookmarkCardSkeleton from './BookmarkCardSkeleton';
import useBookmarkMoves from './useBookmarkMoves';
import BookmarkList from './BookmarkList';
import { useLocalize } from '~/hooks';

const BookmarkTable = ({
  isLoading = false,
  isError = false,
  onRetry,
}: {
  isLoading?: boolean;
  isError?: boolean;
  onRetry?: () => void;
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
                <TooltipAnchor
                  description={localize('com_ui_bookmarks_new')}
                  side="bottom"
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0"
                      aria-label={localize('com_ui_bookmarks_new')}
                      onClick={() => setCreateOpen(true)}
                    >
                      <Plus className="size-4" aria-hidden="true" />
                    </Button>
                  }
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
          isLoading={isLoading}
          skeleton={<BookmarkCardSkeleton />}
          className={workspace ? 'pb-3' : 'px-3 pb-3'}
        >
          {isError ? (
            <ErrorCard
              message={localize('com_ui_bookmarks_load_error')}
              action={{ label: localize('com_ui_retry'), onClick: onRetry }}
            />
          ) : (
            <BookmarkList
              bookmarks={filteredRows}
              moves={moves}
              isFiltered={searchQuery.length > 0}
            />
          )}
        </PanelContent>
      </div>
    </BookmarkContext.Provider>
  );
};

export default BookmarkTable;
