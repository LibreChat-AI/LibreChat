import { useWorkspace } from '~/components/Workspace/presentation';
import { BookmarkContext } from '~/Providers/BookmarkContext';
import { useConversationTagsQuery } from '~/data-provider';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import BookmarkTable from './BookmarkTable';
import { cn } from '~/utils';

const BookmarkPanel = () => {
  const query = useConversationTagsQuery();
  const loadError = useLoadFailure(query);
  const staleError = useStaleFailure(query);
  const { data, isLoading } = query;
  const workspace = useWorkspace();

  return (
    <div className={cn('flex h-full w-full flex-col overflow-hidden', !workspace && 'pt-2')}>
      <BookmarkContext.Provider value={{ bookmarks: data || [] }}>
        <BookmarkTable isLoading={isLoading} failure={loadError} stale={staleError} />
      </BookmarkContext.Provider>
    </div>
  );
};
export default BookmarkPanel;
