import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import {
  Alert,
  Radio,
  Table,
  Button,
  Spinner,
  Skeleton,
  TableRow,
  TableBody,
  TableHead,
  TableHeader,
} from '@librechat/client';
import { useReviewQueueQuery } from '~/data-provider/Marketplace/review';
import { MARKETPLACE_PATH } from '~/components/Workspace/paths';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import PageError from '../PageError';
import Reported from './Reported';
import Jobs from './Jobs';
import Item from './Item';

function Queue() {
  const localize = useLocalize();
  const query = useReviewQueueQuery(true);
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  /** A minute bucket, so a row's memo holds between renders. */
  const now = Math.floor(Date.now() / 60000) * 60000;

  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  if (query.isError && !query.data) {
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
      <Table unwrapped className="w-full table-fixed">
        <TableHeader filled={false}>
          <TableRow interactive={false}>
            <TableHead size="compact">{localize('com_ui_name')}</TableHead>
            <TableHead size="compact" className="hidden w-32 md:table-cell">
              {localize('com_marketplace_kind_filter')}
            </TableHead>
            <TableHead size="compact" className="hidden w-32 lg:table-cell">
              {localize('com_marketplace_author')}
            </TableHead>
            <TableHead size="compact" className="hidden w-24 sm:table-cell">
              {localize('com_marketplace_version')}
            </TableHead>
            <TableHead size="compact" className="hidden w-32 md:table-cell">
              {localize('com_marketplace_submitted')}
            </TableHead>
            <TableHead size="compact" className="hidden w-40 lg:table-cell">
              {localize('com_marketplace_status')}
            </TableHead>
            <TableHead size="compact" className="w-28">
              <span className="sr-only">{localize('com_marketplace_actions')}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((item) => (
            <Item key={item.versionId} item={item} now={now} />
          ))}
        </TableBody>
      </Table>
      {query.isError && (
        <PageError
          message="com_marketplace_review_error"
          busy={query.isFetching}
          onRetry={() => query.fetchNextPage()}
        />
      )}
      {query.hasNextPage && !query.isError && (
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
 * The moderation queue at `/workspace/marketplace/review`. Only a caller holding
 * `manage:marketplace` reaches it: the startup config says so, and every route the page calls
 * checks again. Anyone else is sent back to the marketplace.
 */
export default function Review() {
  const localize = useLocalize();
  const mobile = useDrawerViewport();
  const { data: config, isLoading } = useGetStartupConfig();
  const [tab, setTab] = useState('queue');

  if (!isLoading && config?.marketplaceModerator !== true) {
    return <Navigate to={MARKETPLACE_PATH} replace />;
  }
  return (
    <main className="bg-surface-primary-alt text-text-primary h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 md:px-6">
        <header className="flex items-center gap-3">
          {mobile && <OpenSidebar className="size-9 shrink-0" />}
          <h1 className="text-xl font-semibold">{localize('com_marketplace_review')}</h1>
        </header>
        {isLoading ? null : (
          <>
            <Jobs />
            <Radio
              className="self-start"
              value={tab}
              onChange={setTab}
              aria-label={localize('com_marketplace_review')}
              options={[
                { value: 'queue', label: localize('com_marketplace_review') },
                { value: 'reported', label: localize('com_marketplace_reported') },
              ]}
            />
            {tab === 'queue' ? <Queue /> : <Reported />}
          </>
        )}
      </div>
    </main>
  );
}
