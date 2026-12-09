import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { Alert, Button, Skeleton, Spinner, Tabs, TabsList, TabsTrigger } from '@librechat/client';
import { useReviewQueueQuery } from '~/data-provider/Marketplace/review';
import { MARKETPLACE_V2_PATH } from '~/components/Workspace/paths';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import Reported from './Reported';
import Item from './Item';

function Queue() {
  const localize = useLocalize();
  const query = useReviewQueueQuery(true);
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];

  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
      </div>
    );
  }
  if (query.isError) {
    return (
      <Alert variant="error">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span>{localize('com_marketplace_review_error')}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Alert>
    );
  }
  if (items.length === 0 && !query.hasNextPage) {
    return (
      <p role="status" className="text-text-secondary py-8 text-center text-sm">
        {localize('com_marketplace_review_empty')}
      </p>
    );
  }
  return (
    <>
      <ul className="flex flex-col gap-3">
        {items.map((item) => (
          <Item key={item.versionId} item={item} />
        ))}
      </ul>
      {query.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          className="self-center"
          disabled={query.isFetchingNextPage}
          onClick={() => query.fetchNextPage()}
        >
          {query.isFetchingNextPage && <Spinner className="size-4" />}
          {localize('com_ui_load_more')}
        </Button>
      )}
    </>
  );
}

/**
 * The moderation queue at `/workspace/marketplace/v2/review`. Only a caller holding
 * `manage:marketplace` reaches it: the startup config says so, and every route the page calls
 * checks again. Anyone else is sent back to the marketplace.
 */
export default function Review() {
  const localize = useLocalize();
  const mobile = useDrawerViewport();
  const { data: config, isLoading } = useGetStartupConfig();
  const [tab, setTab] = useState('queue');

  if (!isLoading && config?.marketplaceModerator !== true) {
    return <Navigate to={MARKETPLACE_V2_PATH} replace />;
  }
  return (
    <main className="bg-surface-primary-alt text-text-primary flex h-full flex-col gap-4 overflow-y-auto p-4 md:p-6">
      <header className="flex items-center gap-3">
        {mobile && <OpenSidebar className="size-9 shrink-0" />}
        <h1 className="text-base font-semibold">{localize('com_marketplace_review')}</h1>
      </header>
      {isLoading ? null : (
        <>
          <div className="self-start">
            <Tabs value={tab} onValueChange={setTab}>
              <TabsList>
                <TabsTrigger value="queue">{localize('com_marketplace_review')}</TabsTrigger>
                <TabsTrigger value="reported">{localize('com_marketplace_reported')}</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          {tab === 'queue' ? <Queue /> : <Reported />}
        </>
      )}
    </main>
  );
}
