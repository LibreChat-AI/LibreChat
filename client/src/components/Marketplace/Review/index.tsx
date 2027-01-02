import { ClipboardCheck } from 'lucide-react';
import { QueryKeys } from 'librechat-data-provider';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import {
  EmptyState,
  Table,
  Button,
  Spinner,
  Skeleton,
  TableRow,
  TableCell,
  TableBody,
  TableHead,
  TableHeader,
} from '@librechat/client';
import { useReviewQueueQuery } from '~/data-provider/Marketplace/review';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import EdgeFades, { fadeInset } from '~/components/ui/EdgeFades';
import { MARKETPLACE_PATH } from '~/components/Workspace/paths';
import { TitleLines } from '~/components/Workspace/Skeletons';
import WorkspaceShell from '~/components/Workspace/Shell';
import WorkspaceTabs from '~/components/Workspace/Tabs';
import { useGetStartupConfig } from '~/data-provider';
import Back from '~/components/Workspace/Page/Back';
import LoadError from '~/components/ui/LoadError';
import useRetryDelays from '../delays';
import { useLocalize } from '~/hooks';
import Reported from './Reported';
import { cn } from '~/utils';
import Jobs from './Jobs';
import Item from './Item';

const blank = <Skeleton className="h-3 w-14 rounded" />;
const QUEUE_KEY = [QueryKeys.reviewQueue] as const;

function Queue() {
  const localize = useLocalize();
  const query = useReviewQueueQuery(true);
  const loadError = useLoadFailure(query, undefined, QUEUE_KEY);
  const staleError = useStaleFailure(query, undefined, QUEUE_KEY);
  const delays = useRetryDelays();
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  /** A minute bucket, so a row's memo holds between renders. */
  const now = Math.floor(Date.now() / 60000) * 60000;

  const head = (
    <TableHeader filled={false}>
      <TableRow interactive={false}>
        <TableHead size="compact">
          <span className="-ms-2 block">{localize('com_ui_name')}</span>
        </TableHead>
        <TableHead size="compact" className="hidden w-32 @xl:table-cell">
          {localize('com_marketplace_kind_filter')}
        </TableHead>
        <TableHead size="compact" className="hidden w-32 @5xl:table-cell">
          {localize('com_agents_list_creator')}
        </TableHead>
        <TableHead size="compact" className="hidden w-24 @5xl:table-cell">
          {localize('com_marketplace_version')}
        </TableHead>
        <TableHead size="compact" className="hidden w-32 @xl:table-cell">
          {localize('com_marketplace_submitted')}
        </TableHead>
        <TableHead size="compact" className="hidden w-40 @5xl:table-cell">
          {localize('com_marketplace_status')}
        </TableHead>
        <TableHead size="compact" className="w-28">
          <span className="sr-only">{localize('com_marketplace_actions')}</span>
        </TableHead>
      </TableRow>
    </TableHeader>
  );

  if (loadError && items.length === 0) {
    return (
      <LoadError
        title={localize('com_marketplace_review_error')}
        failure={loadError}
        retryDelaysMs={delays}
      />
    );
  }
  if (query.isLoading) {
    return (
      <div aria-busy="true">
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <Table unwrapped className="w-full table-fixed" aria-hidden="true">
          {head}
          <TableBody>
            {Array.from({ length: 3 }, (_, index) => (
              <TableRow key={index} interactive={false}>
                <TableCell size="compact">
                  <div className="flex items-start gap-3 sm:-ms-2 @min-[60rem]:items-center">
                    <Skeleton className="size-9 shrink-0 rounded-md" />
                    <TitleLines last="h-6 @5xl:hidden" />
                  </div>
                </TableCell>
                <TableCell size="compact" className="hidden @xl:table-cell">
                  {blank}
                </TableCell>
                <TableCell size="compact" className="hidden @5xl:table-cell">
                  {blank}
                </TableCell>
                <TableCell size="compact" className="hidden @5xl:table-cell">
                  {blank}
                </TableCell>
                <TableCell size="compact" className="hidden @xl:table-cell">
                  {blank}
                </TableCell>
                <TableCell size="compact" className="hidden @5xl:table-cell">
                  {blank}
                </TableCell>
                <TableCell size="compact">
                  <Skeleton className="ms-auto h-9 w-20 rounded-lg" />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    );
  }
  if (staleError && items.length === 0) {
    return (
      <LoadError beside title={localize('com_marketplace_review_error')} failure={staleError} />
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
        {head}
        <TableBody>
          {items.map((item) => (
            <Item key={item.versionId} item={item} now={now} />
          ))}
        </TableBody>
      </Table>
      {staleError && (
        <LoadError
          beside
          className="mt-3"
          title={localize('com_marketplace_review_error')}
          failure={staleError}
        />
      )}
      {query.hasNextPage && !staleError && (
        <Button
          type="button"
          variant="outline"
          className="self-center"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage({ cancelRefetch: false })}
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
  const navigate = useNavigate();
  const { data: config, isLoading } = useGetStartupConfig();
  /** Kept in the address, so coming back from a listing returns to the same feed. */
  const [params, setParams] = useSearchParams();
  const view: 'pending' | 'reported' = params.get('view') === 'reported' ? 'reported' : 'pending';
  const setView = (next: 'pending' | 'reported') => {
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
  const title = localize('com_marketplace_review');
  return (
    <WorkspaceShell section="marketplace" title={title}>
      <Back
        parent={localize('com_ui_marketplace')}
        backLabel={localize('com_ui_marketplace')}
        name={title}
        unsaved={false}
        onLeave={() => navigate(MARKETPLACE_PATH)}
        onSaveAndLeave={(leave) => leave()}
      />
      {isLoading ? (
        <div aria-busy="true">
          <span className="sr-only" role="status">
            {localize('com_ui_loading')}
          </span>
          <Skeleton className="h-9 w-48" />
        </div>
      ) : (
        <WorkspaceTabs
          label={title}
          tabs={[
            { id: 'pending', label: localize('com_marketplace_pending') },
            { id: 'reported', label: localize('com_marketplace_reported') },
          ]}
          selected={view}
          onSelect={setView}
        >
          <div data-workspace-full="" className="relative -mx-2 flex min-h-0 flex-1 flex-col">
            <div
              className={cn(
                '@container flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2',
                fadeInset,
              )}
            >
              <Jobs />
              <div className="-mx-2 flex flex-1 flex-col gap-4">
                {view === 'pending' ? <Queue /> : <Reported />}
              </div>
            </div>
            <EdgeFades surface="page" />
          </div>
        </WorkspaceTabs>
      )}
    </WorkspaceShell>
  );
}
