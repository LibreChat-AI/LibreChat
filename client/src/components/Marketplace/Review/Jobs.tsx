import { Button, Spinner } from '@librechat/client';
import { useIncompleteListingJobsQuery } from '~/data-provider/Marketplace/review';
import PageError, { usePageRetry } from '../PageError';
import { JobStatus } from './Actions';
import { useLocalize } from '~/hooks';
import { Title } from '../Listings';
import { KINDS } from '../meta';

/**
 * Takedowns that have not finished, running or failed, each with its status and retry. Removed
 * listings leave both moderation feeds, so without this a stuck takedown is found only by its
 * address. Shown only while there are any.
 */
export default function Jobs() {
  const localize = useLocalize();
  const query = useIncompleteListingJobsQuery(true);
  const paging = usePageRetry(query);
  /** A job whose listing no longer resolves has nothing to open or retry against. */
  const items = (query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((job) =>
    job.listing != null ? [{ id: job.id, listing: job.listing }] : [],
  );

  if (query.isError && (!query.data || items.length === 0)) {
    return (
      <PageError
        message="com_marketplace_jobs_error"
        retry="com_marketplace_jobs_reload"
        busy={query.isFetching}
        onRetry={() => query.refetch()}
      />
    );
  }
  /** Jobs whose listing is gone are left out, so an empty page can still lead to more. */
  if (items.length === 0 && !query.hasNextPage) {
    return null;
  }
  return (
    <section aria-labelledby="marketplace-jobs" className="flex flex-col gap-2">
      <h2 id="marketplace-jobs" className="text-text-primary text-sm font-semibold">
        {localize('com_marketplace_jobs_title', { 0: String(items.length) })}
      </h2>
      {/* The name sits over its status on a phone and beside it once there is room. */}
      <ul className="divide-border-light flex flex-col divide-y">
        {items.map(({ id, listing }) => (
          <li
            key={id}
            className="grid grid-cols-1 items-center gap-2 py-2 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
          >
            <Title kind={listing.kind} summary={localize(KINDS[listing.kind].one)}>
              <span className="text-text-primary text-sm font-medium break-words">
                {listing.card.name}
              </span>
            </Title>
            <JobStatus id={listing.id} enabled />
          </li>
        ))}
      </ul>
      {query.isError && (
        <PageError
          message="com_marketplace_jobs_error"
          retry="com_marketplace_jobs_reload"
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
    </section>
  );
}
