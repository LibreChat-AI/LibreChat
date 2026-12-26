import { useRef, useState } from 'react';
import { Flag } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Chip,
  Alert,
  EmptyState,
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
} from '@librechat/client';
import type { TReportedListing } from 'librechat-data-provider';
import {
  useListingReportsQuery,
  useReportedListingsQuery,
} from '~/data-provider/Marketplace/review';
import { TableSkeletons } from '~/components/Workspace/Skeletons';
import PageError, { usePageRetry } from '../PageError';
import { ContentBody, Disclosure } from './Content';
import useLoadFailure from '~/hooks/useLoadFailure';
import LoadError from '~/components/ui/LoadError';
import { KINDS, REASON_LABELS } from '../meta';
import { CardMeta } from '../Publish/Steps';
import { MUTED, Title } from '../Listings';
import ModerationActions from './Actions';
import useRetryDelays from '../delays';
import { useLocalize } from '~/hooks';
import Dialog from '../Dialog';
import Retry from '../Retry';

function Reports({ id }: { id: string }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const query = useListingReportsQuery(id, true);
  const paging = usePageRetry(query);
  const reports = query.data?.pages.flatMap((page) => page.items) ?? [];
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
  const error = query.isError && (
    <Alert variant="error">
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <span>{localize('com_marketplace_reports_error')}</span>
        <Retry working={query.isFetching} onClick={paging.retry} />
      </div>
    </Alert>
  );
  if (error && reports.length === 0) {
    return error;
  }
  if (reports.length === 0) {
    return (
      <div role="status" className="flex items-center justify-center py-8">
        <EmptyState icon={Flag} title={localize('com_marketplace_reports_none')} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {error}
      <ul className="flex flex-col gap-4">
        {reports.map((report, index) => (
          <li key={`${report.reportedAt ?? ''}:${index}`} className="text-sm">
            <p className="text-text-primary font-medium">
              {localize(REASON_LABELS[report.reason] ?? REASON_LABELS.other)}
              {report.reportedAt && (
                <span className="text-text-secondary ms-2 text-xs font-normal">
                  {new Date(report.reportedAt).toLocaleDateString(i18n.language)}
                </span>
              )}
            </p>
            {report.note && (
              <p className="text-text-secondary mt-1 break-words whitespace-pre-wrap">
                {report.note}
              </p>
            )}
            {report.versionId && (
              <div className="mt-2">
                <Disclosure title={localize('com_marketplace_reported_version')}>
                  <ContentBody versionId={report.versionId} />
                </Disclosure>
              </div>
            )}
          </li>
        ))}
      </ul>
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
    </div>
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
    <TableRow className="relative">
      <TableCell size="compact">
        <Title
          kind={item.kind}
          summary={item.card.summary}
          meta={<span className="sm:hidden">{count}</span>}
        >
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
          /* Covers the whole row, so the row is the target; still one tab stop. */
          className="after:absolute after:inset-0"
          onClick={() => setOpen(true)}
        >
          {localize('com_marketplace_review_open')}
        </Button>
        <OGDialog open={open} onOpenChange={setOpen} triggerRef={ref}>
          <Dialog
            width="reader"
            scroll
            title={item.card.name}
            description={`${kind} · ${count}`}
            showCloseButton
            showCancelButton={false}
            main={
              <div className="flex flex-col gap-4">
                <CardMeta category={item.card.category} tags={item.card.tags} />
                <Reports id={item.id} />
              </div>
            }
            leftButtons={
              <ModerationActions
                id={item.id}
                name={item.card.name}
                slug={item.slug}
                state={item.state}
                kind={item.kind}
                visibility={item.visibility}
                promoted={item.promoted}
                part="removal"
              />
            }
            buttons={
              <ModerationActions
                id={item.id}
                name={item.card.name}
                slug={item.slug}
                state={item.state}
                kind={item.kind}
                visibility={item.visibility}
                promoted={item.promoted}
                dismissible
                part="buttons"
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
  const paging = usePageRetry(query);
  const loadError = useLoadFailure(query);
  const delays = useRetryDelays();
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];

  if (loadError && items.length === 0) {
    return (
      <LoadError
        title={localize('com_marketplace_reported_error')}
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
        <TableSkeletons count={3} />
      </div>
    );
  }
  if (query.isError && (!query.data || items.length === 0)) {
    return (
      <PageError
        message="com_marketplace_reported_error"
        retry="com_marketplace_reported_reload"
        busy={query.isFetching}
        onRetry={() => query.refetch()}
      />
    );
  }
  if (items.length === 0) {
    return (
      <div role="status" className="flex flex-1 items-center justify-center">
        <EmptyState icon={Flag} title={localize('com_marketplace_reported_empty')} />
      </div>
    );
  }
  return (
    <>
      <Table unwrapped className="w-full table-fixed">
        <TableHeader filled={false}>
          <TableRow interactive={false}>
            <TableHead size="compact">
              <span className="inline-flex items-center gap-1">
                {localize('com_ui_name')}
                {/* The reports column, and its hint, fold away on a phone. */}
                <span className="sm:hidden">
                  <InfoHoverCard icon="info" text={localize('com_marketplace_reported_hint')} />
                </span>
              </span>
            </TableHead>
            <TableHead size="compact" className="hidden w-32 md:table-cell">
              {localize('com_marketplace_kind_filter')}
            </TableHead>
            <TableHead size="compact" className="hidden w-40 sm:table-cell">
              <span className="inline-flex items-center gap-1">
                {localize('com_marketplace_reports_label')}
                <InfoHoverCard icon="info" text={localize('com_marketplace_reported_hint')} />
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
          retry="com_marketplace_reported_reload"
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
