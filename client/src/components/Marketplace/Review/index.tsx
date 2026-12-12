import { ArrowLeft, ClipboardCheck } from 'lucide-react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import {
  Radio,
  EmptyState,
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
import PageError, { usePageRetry } from '../PageError';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import Reported from './Reported';
import Jobs from './Jobs';
import Item from './Item';

function Queue() {
  const localize = useLocalize();
  const query = useReviewQueueQuery(true);
  const paging = usePageRetry(query);
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  /** A minute bucket, so a row's memo holds between renders. */
  const now = Math.floor(Date.now() / 60000) * 60000;

  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <Skeleton className="h-8 w-full" />
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  if (query.isError && (!query.data || items.length === 0)) {
    return (
      <PageError
        message="com_marketplace_review_error"
        retry="com_marketplace_review_reload"
        busy={query.isFetching}
        onRetry={() => query.refetch()}
      />
    );
  }
  if (items.length === 0 && !query.hasNextPage) {
    return (
      <div role="status" className="flex flex-1 items-center justify-center">
        <EmptyState icon={ClipboardCheck} title={localize('com_marketplace_review_empty')} />
      </div>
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
          retry="com_marketplace_review_reload"
          busy={query.isFetching}
          onRetry={paging.retry}
        />
      )}
      {query.hasNextPage && !query.isError && (
        <Button
          type="button"
          variant="outline"
          className="self-center"
          disabled={query.isFetchingNextPage}
          onClick={paging.next}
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
  /** Kept in the address, so coming back from a listing returns to the same feed. */
  const [params, setParams] = useSearchParams();
  const view = params.get('view') === 'reported' ? 'reported' : 'pending';
  const setView = (next: string) => {
    const search = new URLSearchParams(params);
    if (next === 'reported') {
      search.set('view', next);
    } else {
      search.delete('view');
    }
    setParams(search, { replace: true });
  };

  if (!isLoading && config?.marketplaceModerator !== true) {
    return <Navigate to={MARKETPLACE_PATH} replace />;
  }
  return (
    <main className="bg-surface-primary-alt text-text-primary h-full overflow-y-auto">
      <div className="mx-auto flex min-h-full w-full max-w-6xl flex-col gap-4 px-4 py-4 md:px-6">
        <Link
          to={MARKETPLACE_PATH}
          className="text-text-secondary hover:text-text-primary inline-flex w-fit items-center gap-1 text-sm"
        >
          <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden="true" />
          {localize('com_ui_marketplace')}
        </Link>
        <header className="flex items-center gap-3">
          {mobile && <OpenSidebar className="size-9 shrink-0" />}
          <h1 className="text-xl font-semibold">{localize('com_marketplace_moderation')}</h1>
        </header>
        {isLoading ? (
          <div aria-busy="true">
            <span className="sr-only" role="status">
              {localize('com_ui_loading')}
            </span>
            <Skeleton className="h-9 w-48" />
          </div>
        ) : (
          <>
            <Radio
              className="self-start"
              value={view}
              onChange={setView}
              aria-label={localize('com_marketplace_moderation')}
              options={[
                { value: 'pending', label: localize('com_marketplace_pending') },
                { value: 'reported', label: localize('com_marketplace_reported') },
              ]}
            />
            <Jobs />
            {view === 'pending' ? <Queue /> : <Reported />}
          </>
        )}
      </div>
    </main>
  );
}
