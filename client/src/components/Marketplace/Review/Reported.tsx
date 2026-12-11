import { useRef, useState } from 'react';
import {
  Chip,
  Alert,
  Table,
  Button,
  Spinner,
  OGDialog,
  Skeleton,
  TableRow,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  InfoHoverCard,
  OGDialogTemplate,
} from '@librechat/client';
import type { TReportedListing } from 'librechat-data-provider';
import {
  useListingReportsQuery,
  useReportedListingsQuery,
} from '~/data-provider/Marketplace/review';
import { KINDS, REASON_LABELS } from '../meta';
import { MUTED, Title } from '../Listings';
import ModerationActions from './Actions';
import { useLocalize } from '~/hooks';
import PageError from '../PageError';
import Content from './Content';

/** The version a report was filed against, in the same read-only view the review queue uses. */
function ReportedVersion({ versionId, name }: { versionId: string; name: string }) {
  const localize = useLocalize();
  const [viewing, setViewing] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={ref}
        type="button"
        variant="outline"
        size="sm"
        className="mt-2"
        onClick={() => setViewing(true)}
      >
        {localize('com_marketplace_content_view')}
      </Button>
      <Content
        versionId={versionId}
        name={name}
        open={viewing}
        onOpenChange={setViewing}
        triggerRef={ref}
      />
    </>
  );
}

function Reports({ id, name }: { id: string; name: string }) {
  const localize = useLocalize();
  const query = useListingReportsQuery(id, true);
  if (query.isLoading) {
    return (
      <div aria-busy="true">
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  if (query.isError && !query.data) {
    return (
      <Alert variant="error">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span>{localize('com_marketplace_reports_error')}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Alert>
    );
  }
  if (!query.data?.length) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_marketplace_reports_none')}</p>
    );
  }
  return (
    <ul className="divide-border-light flex flex-col divide-y">
      {query.data.map((report, index) => (
        <li key={`${report.reportedAt ?? ''}:${index}`} className="py-3 text-sm first:pt-0">
          <p className="text-text-primary font-medium">
            {localize(REASON_LABELS[report.reason] ?? REASON_LABELS.other)}
            {report.reportedAt && (
              <span className="text-text-secondary ms-2 text-xs font-normal">
                {new Date(report.reportedAt).toLocaleDateString()}
              </span>
            )}
          </p>
          {report.note && (
            <p className="text-text-secondary mt-1 break-words whitespace-pre-wrap">
              {report.note}
            </p>
          )}
          {report.versionId && <ReportedVersion versionId={report.versionId} name={name} />}
        </li>
      ))}
    </ul>
  );
}

/** One reported listing as a list row; Review opens its reports and what can be done about them. */
function Row({ item }: { item: TReportedListing }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const kind = localize(KINDS[item.kind].one);
  const count = localize('com_marketplace_reports', { count: item.reports });
  return (
    <TableRow>
      <TableCell size="compact">
        <Title kind={item.kind} summary={item.card.summary}>
          <span className="text-text-primary truncate text-sm font-medium">{item.card.name}</span>
        </Title>
      </TableCell>
      <TableCell size="compact" className="hidden md:table-cell">
        <Chip tone="surface">{kind}</Chip>
      </TableCell>
      <TableCell size="compact" className="hidden sm:table-cell">
        <span className={MUTED}>{count}</span>
      </TableCell>
      <TableCell size="compact" className="text-end">
        <Button
          ref={ref}
          type="button"
          variant="outline"
          size="sm"
          aria-label={localize('com_marketplace_review_item', { 0: item.card.name })}
          onClick={() => setOpen(true)}
        >
          {localize('com_marketplace_review_open')}
        </Button>
        <OGDialog open={open} onOpenChange={setOpen} triggerRef={ref}>
          <OGDialogTemplate
            title={item.card.name}
            description={`${kind} · ${count}`}
            className="max-w-2xl"
            showCloseButton
            showCancelButton={false}
            main={<Reports id={item.id} name={item.card.name} />}
            leftButtons={
              <ModerationActions
                id={item.id}
                name={item.card.name}
                slug={item.slug}
                state={item.state}
                inline
              />
            }
          />
        </OGDialog>
      </TableCell>
    </TableRow>
  );
}

/** Live listings users have reported, most reported first. */
export default function Reported() {
  const localize = useLocalize();
  const query = useReportedListingsQuery(true);
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];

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
          <span>{localize('com_marketplace_reported_error')}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Alert>
    );
  }
  if (items.length === 0) {
    return (
      <p role="status" className="text-text-secondary py-8 text-center text-sm">
        {localize('com_marketplace_reported_empty')}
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
            <TableHead size="compact" className="hidden w-40 sm:table-cell">
              <span className="inline-flex items-center gap-1">
                {localize('com_marketplace_reports_label')}
                <InfoHoverCard text={localize('com_marketplace_reported_hint')} />
              </span>
            </TableHead>
            <TableHead size="compact" className="w-28">
              <span className="sr-only">{localize('com_marketplace_actions')}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((item) => (
            <Row key={item.id} item={item} />
          ))}
        </TableBody>
      </Table>
      {query.isError && (
        <PageError
          message="com_marketplace_reported_error"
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
