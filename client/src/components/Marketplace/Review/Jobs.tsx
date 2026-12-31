import { QueryKeys } from 'librechat-data-provider';
import { Button, Spinner, ErrorCard } from '@librechat/client';
import { useIncompleteListingJobsQuery } from '~/data-provider/Marketplace/review';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { TakedownStatus } from './Actions';
import { useLocalize } from '~/hooks';
import { Title } from '../Listings';
import { KINDS } from '../meta';

const JOBS_KEY = [QueryKeys.incompleteListingJobs] as const;

/**
 * Takedowns that have not finished, running or failed, each with its status and retry. Removed
 * listings leave both moderation feeds, so without this a stuck takedown is found only by its
 * address. Shown only while there are any.
 */
export default function Jobs() {
  const localize = useLocalize();
  const query = useIncompleteListingJobsQuery(true);
  const failure = useQueryFailure(query, undefined, JOBS_KEY);
  /** A job whose listing no longer resolves has nothing to open or retry against. */
  const items = (query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((job) =>
    job.listing != null ? [{ job, listing: job.listing }] : [],
  );

  if (failure && items.length === 0) {
    return (
      <ErrorCard
        message={localize('com_marketplace_jobs_error')}
        manualRetryFailed={failure.manualRetryFailed}
        action={retryAction(failure, localize('com_ui_retry'))}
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
      <ul className="flex flex-col gap-3">
        {items.map(({ job, listing }) => (
          <li
            key={job.id}
            className="grid grid-cols-1 items-center gap-2 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
          >
            <Title kind={listing.kind} summary={localize(KINDS[listing.kind].one)}>
              <span className="text-text-primary text-sm font-medium break-words">
                {listing.card.name}
              </span>
            </Title>
            <TakedownStatus id={listing.id} job={job} />
          </li>
        ))}
      </ul>
      {failure && (
        <ErrorCard
          message={localize('com_marketplace_jobs_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {query.hasNextPage && !failure && (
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
    </section>
  );
}
