import { Bookmark } from 'lucide-react';
import { EmptyState } from '@librechat/client';
import { NoMatches, ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';

interface BookmarkEmptyStateProps {
  isError?: boolean;
  onRetry?: () => void;
  isFiltered?: boolean;
  onClearFilter?: () => void;
}

export default function BookmarkEmptyState({
  isError = false,
  onRetry,
  isFiltered = false,
  onClearFilter,
}: BookmarkEmptyStateProps) {
  const localize = useLocalize();

  if (isError) {
    /* A failed load is a full-width card, not an empty state: nothing is missing,
       something went wrong. */
    return (
      <ErrorCard
        message={localize('com_ui_bookmarks_load_error')}
        action={{ label: localize('com_ui_retry'), onClick: onRetry }}
      />
    );
  }

  if (isFiltered) {
    return (
      <NoMatches
        icon={Bookmark}
        message={localize('com_ui_no_bookmarks_match')}
        onClear={onClearFilter}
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
