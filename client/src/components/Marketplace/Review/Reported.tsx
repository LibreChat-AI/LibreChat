import { useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Alert, Button, Skeleton, Spinner, InfoHoverCard } from '@librechat/client';
import type { TReportedListing } from 'librechat-data-provider';
import {
  useListingReportsQuery,
  useReportedListingsQuery,
} from '~/data-provider/Marketplace/review';
import ModerationActions from './Actions';
import { REASON_LABELS } from '../meta';
import { useLocalize } from '~/hooks';
import Content from './Content';

const KIND_LABELS = {
  prompt: 'com_ui_prompt',
  skill: 'com_ui_skill',
  mcpServer: 'com_ui_mcp_server',
  agent: 'com_ui_agent',
} as const;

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
        <Skeleton className="h-12 w-full rounded-lg" />
      </div>
    );
  }
  if (query.isError) {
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
    <ul className="flex flex-col gap-2">
      {query.data.map((report, index) => (
        <li
          key={`${report.reportedAt ?? ''}:${index}`}
          className="border-border-light bg-surface-secondary rounded-lg border p-3 text-sm"
        >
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

function Row({ item }: { item: TReportedListing }) {
  const localize = useLocalize();
  const panel = useId();
  const [open, setOpen] = useState(false);
  return (
    <li className="border-border-light bg-surface-primary flex flex-col gap-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-text-primary text-sm font-semibold break-words">{item.card.name}</h2>
          <p className="text-text-secondary text-xs">
            {[
              localize(KIND_LABELS[item.kind]),
              localize('com_marketplace_reports_n', { 0: item.reports }),
            ].join(' · ')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={open}
            aria-controls={panel}
            onClick={() => setOpen((value) => !value)}
          >
            {localize('com_marketplace_reports_show')}
            <ChevronDown
              className={`size-4 transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </Button>
          <ModerationActions
            id={item.id}
            name={item.card.name}
            slug={item.slug}
            state={item.state}
          />
        </div>
      </div>
      <div id={panel} hidden={!open}>
        {open && <Reports id={item.id} name={item.card.name} />}
      </div>
    </li>
  );
}

/** Live listings users have reported, most reported first. */
export default function Reported() {
  const localize = useLocalize();
  const query = useReportedListingsQuery(true);
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];

  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </div>
    );
  }
  if (query.isError) {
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
      <div className="flex items-center gap-1">
        <p className="text-text-secondary text-xs">{localize('com_marketplace_reported_sorted')}</p>
        <InfoHoverCard text={localize('com_marketplace_reported_hint')} />
      </div>
      <ul className="flex flex-col gap-3">
        {items.map((item) => (
          <Row key={item.id} item={item} />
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
