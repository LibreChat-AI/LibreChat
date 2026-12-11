import { memo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Chip, Button, OGDialog, TableRow, TableCell, OGDialogTemplate } from '@librechat/client';
import type { TReviewQueueItem } from 'librechat-data-provider';
import { ContentBody, Section } from './Content';
import { cn, formatTimeAgo } from '~/utils';
import { MUTED, Title } from '../Listings';
import Capabilities from '../Capabilities';
import ModerationActions from './Actions';
import { useLocalize } from '~/hooks';
import Decision from './Decision';
import { KINDS } from '../meta';

/** What sets a version apart at a glance: a self review, open reports or scan findings. */
function Flags({ item, pending = true }: { item: TReviewQueueItem; pending?: boolean }) {
  const localize = useLocalize();
  const flags = [
    item.scanWarnings.length > 0 && (
      <Chip key="scan" tone="warning">
        {localize('com_marketplace_scan_warnings')}
      </Chip>
    ),
    item.listing.reports > 0 && (
      <Chip key="reports" tone="warning">
        {localize('com_marketplace_reports', { count: item.listing.reports })}
      </Chip>
    ),
    item.selfReview && (
      <Chip key="self" tone="info">
        {localize('com_marketplace_self_review')}
      </Chip>
    ),
  ].filter(Boolean);
  if (flags.length === 0) {
    /** The list says where a quiet row stands; the panel, already about it, shows nothing. */
    return pending ? <Chip tone="surface">{localize('com_marketplace_state_pending')}</Chip> : null;
  }
  return <div className="flex flex-wrap gap-1">{flags}</div>;
}

/** Everything a reviewer reads before deciding, with the decisions together at the bottom. */
function Panel({
  item,
  meta,
  onDecide,
  approveRef,
  rejectRef,
}: {
  item: TReviewQueueItem;
  meta: string;
  onDecide: (decision: 'approve' | 'reject') => void;
  approveRef: React.RefObject<HTMLButtonElement>;
  rejectRef: React.RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  const { card, listing } = item;
  return (
    <OGDialogTemplate
      title={card.name}
      description={meta}
      className="max-w-2xl"
      showCloseButton
      showCancelButton={false}
      main={
        <div className="flex flex-col gap-4">
          {card.summary && <p className="text-text-primary text-sm break-words">{card.summary}</p>}
          <Flags item={item} pending={false} />
          <Section title={localize('com_marketplace_capabilities')}>
            <Capabilities capabilities={item.capabilities} added={item.added} />
          </Section>
          <ContentBody versionId={item.versionId} contained={false} />
        </div>
      }
      leftButtons={
        <ModerationActions
          id={listing.id}
          name={card.name}
          slug={listing.slug}
          state={listing.state}
        />
      }
      buttons={
        <Button ref={rejectRef} type="button" variant="outline" onClick={() => onDecide('reject')}>
          {localize('com_ui_reject')}
        </Button>
      }
      selection={
        <Button ref={approveRef} type="button" variant="submit" onClick={() => onDecide('approve')}>
          {localize('com_ui_approve')}
        </Button>
      }
    />
  );
}

/** One pending version as a list row; Review opens what it asks to do and the verdict. */
export default memo(function Item({ item, now }: { item: TReviewQueueItem; now: number }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [decision, setDecision] = useState<'approve' | 'reject'>();
  const openRef = useRef<HTMLButtonElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const { card, listing } = item;
  const kind = localize(KINDS[listing.kind].one);
  const version = localize('com_marketplace_version_label', { 0: item.version });
  const submitted = item.createdAt
    ? formatTimeAgo(new Date(item.createdAt), now, i18n.language)
    : undefined;
  const meta = [kind, version, item.author?.name, submitted].filter(Boolean).join(' · ');

  return (
    <>
      <TableRow>
        <TableCell size="compact">
          <Title kind={listing.kind} summary={card.summary}>
            <span className="text-text-primary truncate text-sm font-medium">{card.name}</span>
          </Title>
        </TableCell>
        <TableCell size="compact" className="hidden md:table-cell">
          <Chip tone="surface">{kind}</Chip>
        </TableCell>
        <TableCell size="compact" className="hidden lg:table-cell">
          <span className={MUTED}>{item.author?.name}</span>
        </TableCell>
        <TableCell size="compact" className="hidden sm:table-cell">
          <span className={cn(MUTED, 'tabular-nums')}>
            {localize('com_marketplace_version_n', { 0: String(item.version) })}
          </span>
        </TableCell>
        <TableCell size="compact" className="hidden md:table-cell">
          <span className={cn(MUTED, 'whitespace-nowrap')}>{submitted}</span>
        </TableCell>
        <TableCell size="compact" className="hidden lg:table-cell">
          <Flags item={item} />
        </TableCell>
        <TableCell size="compact" className="text-end">
          <Button
            ref={openRef}
            type="button"
            variant="outline"
            size="sm"
            aria-label={localize('com_marketplace_review_item', { 0: card.name })}
            onClick={() => setOpen(true)}
          >
            {localize('com_marketplace_review_open')}
          </Button>
        </TableCell>
      </TableRow>
      <OGDialog open={open} onOpenChange={setOpen} triggerRef={openRef}>
        <Panel
          item={item}
          meta={meta}
          onDecide={setDecision}
          approveRef={approveRef}
          rejectRef={rejectRef}
        />
      </OGDialog>
      <Decision
        versionId={item.versionId}
        name={card.name}
        decision={decision ?? 'approve'}
        open={decision != null}
        onOpenChange={(next) => !next && setDecision(undefined)}
        triggerRef={decision === 'reject' ? rejectRef : approveRef}
      />
    </>
  );
});
