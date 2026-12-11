import {
  Chip,
  Alert,
  Table,
  Button,
  Spinner,
  TableRow,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
} from '@librechat/client';
import { useIncompleteListingJobsQuery } from '~/data-provider/Marketplace/review';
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
  /** A job whose listing no longer resolves has nothing to open or retry against. */
  const items = (query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((job) =>
    job.listing != null ? [{ id: job.id, listing: job.listing }] : [],
  );

  if (query.isError) {
    return (
      <Alert variant="error">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span>{localize('com_marketplace_jobs_error')}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Alert>
    );
  }
  if (items.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="marketplace-jobs" className="flex flex-col gap-2">
      <h2 id="marketplace-jobs" className="text-text-primary text-sm font-semibold">
        {localize('com_marketplace_jobs_title')}
      </h2>
      <Table unwrapped className="w-full table-fixed">
        <TableHeader filled={false}>
          <TableRow interactive={false}>
            <TableHead size="compact" className="w-2/5">
              {localize('com_ui_name')}
            </TableHead>
            <TableHead size="compact" className="hidden w-32 md:table-cell">
              {localize('com_marketplace_kind_filter')}
            </TableHead>
            <TableHead size="compact">{localize('com_marketplace_status')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map(({ id, listing }) => {
            return (
              <TableRow key={id} interactive={false}>
                <TableCell size="compact">
                  <Title kind={listing.kind} summary={listing.card.summary}>
                    <span className="text-text-primary truncate text-sm font-medium">
                      {listing.card.name}
                    </span>
                  </Title>
                </TableCell>
                <TableCell size="compact" className="hidden md:table-cell">
                  <Chip tone="surface">{localize(KINDS[listing.kind].one)}</Chip>
                </TableCell>
                <TableCell size="compact">
                  <JobStatus id={listing.id} enabled />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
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
    </section>
  );
}
