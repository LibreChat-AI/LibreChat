import { memo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Chip, Alert, Button, Spinner, OGDialog, TableRow, TableCell } from '@librechat/client';
import type { TReviewQueueItem, ListingAudience } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { Verdict } from './Decision';
import { useReviewVersionQuery } from '~/data-provider/Marketplace/review';
import { Section, ContentBody, FindingsList } from './Content';
import { useDecision, DecisionFields } from './Decision';
import { CardMeta } from '../Publish/Steps';
import { cn, formatTimeAgo } from '~/utils';
import { MUTED, Title } from '../Listings';
import Capabilities from '../Capabilities';
import ModerationActions from './Actions';
import { useLocalize } from '~/hooks';
import { KINDS } from '../meta';
import Dialog from '../Dialog';

/** Who approving a version opens its listing to. */
const AUDIENCES: Record<ListingAudience, TranslationKeys> = {
  private: 'com_marketplace_audience_private',
  tenant: 'com_marketplace_audience_tenant',
};

/** What sets a version apart at a glance: open reports or scan findings. */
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
  ].filter(Boolean);
  if (flags.length === 0) {
    /** The list says where a quiet row stands; the panel, already about it, shows nothing. */
    return pending ? <Chip tone="surface">{localize('com_marketplace_state_pending')}</Chip> : null;
  }
  return <div className="flex flex-wrap gap-1">{flags}</div>;
}

/**
 * Everything a reviewer reads before deciding, then the decision itself in the same dialog. The
 * version's content is read once here and Approve waits for it: a version that did not load
 * cannot be approved, here or in the confirming step.
 */
function Panel({
  item,
  meta,
  open,
  onClose,
}: {
  item: TReviewQueueItem;
  meta: string;
  open: boolean;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { card, listing } = item;
  const query = useReviewVersionQuery(item.versionId, open);
  const ready = query.isSuccess && query.data?.versionId === item.versionId;
  const [verdict, setVerdict] = useState<Verdict>();
  const decision = useDecision(item.versionId, onClose);
  const scroller = useRef<HTMLDivElement>(null);
  const scrolled = useRef(0);
  const approveRef = useRef<HTMLButtonElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const version = String(item.version);

  const decide = (next: Verdict) => {
    scrolled.current = scroller.current?.scrollTop ?? 0;
    setVerdict(next);
    requestAnimationFrame(() => notesRef.current?.focus());
  };
  const back = () => {
    const from = verdict;
    setVerdict(undefined);
    /** The review comes back where it was left, with focus on the button that left it. */
    requestAnimationFrame(() => {
      if (scroller.current) {
        scroller.current.scrollTop = scrolled.current;
      }
      (from === 'reject' ? rejectRef : approveRef).current?.focus();
    });
  };

  const reviewing = verdict == null;
  const label = (next: Verdict) =>
    localize(
      next === 'reject' ? 'com_marketplace_reject_version' : 'com_marketplace_approve_version',
      {
        0: version,
      },
    );
  const missing = verdict === 'reject' && decision.notes(verdict).trim() === '';

  return (
    <Dialog
      width="reader"
      scroll
      scrollRef={scroller}
      title={card.name}
      description={reviewing ? meta : label(verdict)}
      showCloseButton={reviewing}
      showCancelButton={false}
      main={
        <>
          <div hidden={!reviewing} className="flex flex-col gap-5">
            {(card.summary || card.category || card.tags.length > 0) && (
              <div className="flex flex-col gap-1">
                {card.summary && (
                  <p className="text-text-primary text-sm break-words">{card.summary}</p>
                )}
                <CardMeta category={card.category} tags={card.tags} />
              </div>
            )}
            <Flags item={item} pending={false} />
            {item.selfApprovalDisabled && (
              <p className="text-text-secondary text-sm">
                {localize('com_marketplace_error_self_approval')}
              </p>
            )}
            {/* Scan findings come before anything the version asks for or contains. */}
            {item.scanWarnings.length > 0 && (
              <Alert variant="warning">
                <div>
                  <p className="font-medium">{localize('com_marketplace_scan_warnings')}</p>
                  <FindingsList findings={item.scanWarnings} />
                </div>
              </Alert>
            )}
            {item.audience != null && (
              <Section title={localize('com_marketplace_audience')}>
                <p className="text-text-primary text-sm">{localize(AUDIENCES[item.audience])}</p>
              </Section>
            )}
            <Section title={localize('com_marketplace_capabilities')}>
              <Capabilities capabilities={item.capabilities} added={item.added} />
            </Section>
            <ContentBody
              versionId={item.versionId}
              query={query}
              summary={card.summary}
              warnings={false}
            />
          </div>
          {verdict != null && (
            <DecisionFields
              decision={verdict}
              notes={decision.notes(verdict)}
              onChange={(notes) => decision.setNotes(verdict, notes)}
              inputRef={notesRef}
            />
          )}
        </>
      }
      leftButtons={
        reviewing ? (
          <>
            <ModerationActions
              id={listing.id}
              name={card.name}
              slug={listing.slug}
              state={listing.state}
              kind={listing.kind}
              visibility={listing.visibility}
              promoted={listing.promoted}
              part="removal"
            />
            <ModerationActions
              id={listing.id}
              name={card.name}
              slug={listing.slug}
              state={listing.state}
              kind={listing.kind}
              visibility={listing.visibility}
              promoted={listing.promoted}
              part="menu"
            />
          </>
        ) : (
          <Button type="button" variant="outline" disabled={decision.pending} onClick={back}>
            {localize('com_ui_back')}
          </Button>
        )
      }
      buttons={
        reviewing ? (
          <Button ref={rejectRef} type="button" variant="outline" onClick={() => decide('reject')}>
            {localize('com_ui_reject')}
          </Button>
        ) : null
      }
      selection={
        reviewing ? (
          !item.selfApprovalDisabled && (
            <Button
              ref={approveRef}
              type="button"
              variant="submit"
              disabled={!ready}
              onClick={() => decide('approve')}
            >
              {localize('com_ui_approve')}
            </Button>
          )
        ) : (
          <Button
            type="button"
            variant={verdict === 'reject' ? 'default' : 'submit'}
            disabled={missing || decision.pending || (verdict === 'approve' && !ready)}
            onClick={() => decision.submit(verdict)}
          >
            {decision.pending && <Spinner className="size-4" />}
            {label(verdict)}
          </Button>
        )
      }
    />
  );
}

/** One pending version as a list row; Review opens what it asks to do and the verdict. */
export default memo(function Item({ item, now }: { item: TReviewQueueItem; now: number }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  /** Each opening gets a fresh panel, so a dismissed verdict and its notes do not come back. */
  const [opening, setOpening] = useState(0);
  const openRef = useRef<HTMLButtonElement>(null);
  const { card, listing } = item;
  const kind = localize(KINDS[listing.kind].one);
  const version = localize('com_marketplace_version_label', { 0: item.version });
  const submitted = item.createdAt
    ? formatTimeAgo(new Date(item.createdAt), now, i18n.language)
    : undefined;
  const author = item.selfReview ? localize('com_ui_you') : item.author?.name;
  const meta = [kind, version, author, submitted].filter(Boolean).join(', ');

  return (
    <>
      <TableRow interactive={false} className="group/entry relative isolate">
        <TableCell size="compact">
          <Title
            listing
            kind={listing.kind}
            summary={card.summary}
            meta={
              <span className="flex flex-wrap items-center gap-1.5 @5xl:hidden">
                <span>
                  {[localize('com_marketplace_version_n', { 0: String(item.version) }), author]
                    .filter(Boolean)
                    .join(', ')}
                </span>
                <Flags item={item} pending={false} />
              </span>
            }
          >
            <Button
              ref={openRef}
              variant="row-title"
              size="bare"
              aria-label={localize('com_marketplace_review_item', { 0: card.name })}
              onClick={() => {
                setOpening((count) => count + 1);
                setOpen(true);
              }}
            >
              {card.name}
            </Button>
          </Title>
        </TableCell>
        <TableCell size="compact" className="hidden @xl:table-cell">
          <Chip tone="surface">{kind}</Chip>
        </TableCell>
        <TableCell size="compact" className="hidden @5xl:table-cell">
          <span className={MUTED}>{author}</span>
        </TableCell>
        <TableCell size="compact" className="hidden @5xl:table-cell">
          <span className={cn(MUTED, 'tabular-nums')}>
            {localize('com_marketplace_version_n', { 0: String(item.version) })}
          </span>
        </TableCell>
        <TableCell size="compact" className="hidden @xl:table-cell">
          <span className={cn(MUTED, 'whitespace-nowrap')}>{submitted}</span>
        </TableCell>
        <TableCell size="compact" className="hidden @5xl:table-cell">
          <Flags item={item} />
        </TableCell>
        <TableCell size="compact" className="text-end">
          <Button asChild variant="outline" size="sm">
            <span aria-hidden="true">{localize('com_marketplace_review_open')}</span>
          </Button>
        </TableCell>
      </TableRow>
      <OGDialog open={open} onOpenChange={setOpen} triggerRef={openRef}>
        <Panel key={opening} item={item} meta={meta} open={open} onClose={() => setOpen(false)} />
      </OGDialog>
    </>
  );
});
