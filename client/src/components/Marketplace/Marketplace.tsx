import { useCallback, useEffect } from 'react';
import { Button } from '@librechat/client';
import { ClipboardCheck } from 'lucide-react';
import { LISTING_KINDS } from 'librechat-data-provider';
import { Link, useSearchParams } from 'react-router-dom';
import type { ListingKind } from 'librechat-data-provider';
import type { Update } from './Listings';
import { useReportedListingsQuery, useReviewQueueQuery } from '~/data-provider/Marketplace/review';
import MarketplaceAdminSettings from '~/components/Agents/MarketplaceAdminSettings';
import { WorkspaceActions } from '~/components/Workspace/presentation';
import { MARKETPLACE_REVIEW_PATH } from '~/components/Workspace/paths';
import WorkspaceTabs from '~/components/Workspace/Tabs';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import Listings from './Listings';
import { ALL } from './Filters';
import { KINDS } from './meta';

function ReviewDot() {
  const localize = useLocalize();
  const pending = useReviewQueueQuery(true);
  const reported = useReportedListingsQuery(true);
  const waiting = [pending, reported].some(
    (query) =>
      query.isSuccess &&
      query.fetchStatus === 'idle' &&
      query.data.pages.some((page) => page.items.length > 0),
  );

  // Clearing already completed approvals can leave an empty page before pending items.
  const { data, fetchNextPage, fetchStatus, isSuccess, hasNextPage } = pending;
  useEffect(() => {
    if (!waiting && isSuccess && fetchStatus === 'idle' && hasNextPage) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [waiting, isSuccess, fetchStatus, hasNextPage, data, fetchNextPage]);

  return waiting ? (
    <>
      <span
        className="bg-text-primary absolute top-0 right-0 size-1.5 translate-x-1/2 -translate-y-1/2 rounded-full"
        aria-hidden="true"
      />
      <span className="sr-only">{localize('com_marketplace_review_waiting')}</span>
    </>
  ) : null;
}

export default function Marketplace() {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const { data: config } = useGetStartupConfig();
  const kindParam = params.get('kind');
  const kind = LISTING_KINDS.find((value) => value === kindParam);
  const moderator = config?.marketplaceModerator === true;

  const update = useCallback<Update>(
    (changes, replace = false) =>
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          Object.entries(changes).forEach(([key, value]) =>
            value ? next.set(key, value) : next.delete(key),
          );
          return next;
        },
        { replace },
      ),
    [setParams],
  );

  return (
    <section
      className="flex h-full min-h-0 flex-col"
      aria-label={localize('com_marketplace_title')}
      data-workspace-full=""
    >
      <WorkspaceActions>
        <MarketplaceAdminSettings />
        {moderator && (
          <Button asChild variant="outline" size="sm">
            <Link to={MARKETPLACE_REVIEW_PATH} className="relative">
              <ClipboardCheck className="size-4 shrink-0" aria-hidden="true" />
              {localize('com_marketplace_review')}
              <ReviewDot />
            </Link>
          </Button>
        )}
      </WorkspaceActions>
      <WorkspaceTabs
        label={localize('com_marketplace_kind_filter')}
        tabs={[ALL, ...LISTING_KINDS].map((value) => ({
          id: value,
          label: localize(
            value === ALL ? 'com_marketplace_kind_all' : KINDS[value as ListingKind].many,
          ),
        }))}
        selected={kind ?? ALL}
        onSelect={(value) => update({ kind: value === ALL ? undefined : value })}
      >
        <Listings key={kind ?? ALL} kind={kind ?? 'all'} params={params} update={update} />
      </WorkspaceTabs>
    </section>
  );
}
