import { useWorkspace } from '~/components/Workspace/presentation';
import { BookmarkContext } from '~/Providers/BookmarkContext';
import { useConversationTagsQuery } from '~/data-provider';
import BookmarkTable from './BookmarkTable';
import { cn } from '~/utils';

const BookmarkPanel = () => {
  const { data, isLoading, isError, refetch } = useConversationTagsQuery();
  const workspace = useWorkspace();

  return (
    <div className={cn('flex h-full w-full flex-col overflow-hidden', !workspace && 'pt-2')}>
      <BookmarkContext.Provider value={{ bookmarks: data || [] }}>
        <BookmarkTable isLoading={isLoading} isError={isError} onRetry={() => refetch()} />
      </BookmarkContext.Provider>
    </div>
  );
};
export default BookmarkPanel;
