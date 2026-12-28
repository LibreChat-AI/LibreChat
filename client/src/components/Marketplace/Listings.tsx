import { memo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  Chip,
  Table,
  TableRow,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  SectionIcons,
} from '@librechat/client';
import type { ListingKind, TListingSummary } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Origin } from './meta';
import { listingPath } from '~/components/Workspace/paths';
import { useAuthContext, useLocalize } from '~/hooks';
import { KINDS, STATES, formatCount } from './meta';
import { Tile } from '~/components/Workspace/Tile';
import { insertUserName } from '~/utils/name';
import { cn, formatTimeAgo } from '~/utils';

/** An agent listing's summary comes from its description, so it may address the reader. */
export function viewerSummary({ kind, card }: TListingSummary, name?: string): string | undefined {
  return kind === 'agent' && card.summary ? insertUserName(card.summary, name) : card.summary;
}

/** The promoted listings, as one row of compact tiles above the list. */
export function Featured({ items, origin }: { items: TListingSummary[]; origin: Origin }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  return (
    /** List roles on divs: the global `li a` rule would underline and recolor each title. */
    <div role="list" className="grid grid-cols-1 gap-3 md:grid-cols-3">
      {items.map((listing) => (
        <div role="listitem" key={listing.id} className="min-w-0">
          <Tile
            icon={SectionIcons[KINDS[listing.kind].section]}
            title={listing.card.name}
            /* A listing without a summary still says what it is. */
            description={viewerSummary(listing, user?.name) || localize(KINDS[listing.kind].one)}
            badge={
              listing.installed === true ? (
                <Chip tone="success">{localize('com_marketplace_installed')}</Chip>
              ) : undefined
            }
            singleLine
            to={listingPath(listing.slug)}
            state={origin}
          />
        </div>
      ))}
    </div>
  );
}

/** A secondary cell's text, clipped to one line. */
export const MUTED = 'text-text-secondary block truncate text-sm';

/** A list row's first cell: the kind's icon, then the name (and any marks beside it) over a
 *  one-line summary. */
export function Title({
  kind,
  summary,
  meta,
  children,
}: {
  kind: ListingKind;
  summary?: string;
  /** Facts whose columns fold away on a narrow screen, shown under the summary there. */
  meta?: ReactNode;
  children: ReactNode;
}) {
  const Icon = SectionIcons[KINDS[kind].section];
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="border-border-light text-text-secondary flex size-9 shrink-0 items-center justify-center rounded-lg border">
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">{children}</div>
        {summary ? <p className="text-text-secondary truncate text-xs">{summary}</p> : null}
        {meta != null && (
          <div className="text-text-secondary mt-1 flex flex-wrap items-center gap-1.5 text-xs">
            {meta}
          </div>
        )}
      </div>
    </div>
  );
}

const Row = memo(function Row({
  listing,
  now,
  mine,
  origin,
  viewerName,
}: {
  listing: TListingSummary;
  viewerName?: string;
  now: number;
  mine: boolean;
  origin: Origin;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { one } = KINDS[listing.kind];
  const author = listing.author?.name;
  const date = listing.updatedAt ?? listing.publishedAt;
  const state = STATES[listing.state];
  const kind = <Chip tone="surface">{localize(one)}</Chip>;
  const status = state != null ? <Chip tone="warning">{localize(state)}</Chip> : null;
  const installed =
    listing.installed === true ? (
      <Chip tone="success">{localize('com_marketplace_installed')}</Chip>
    ) : null;

  return (
    /** `relative` on the row lets the name's link cover it, so the whole row opens the listing. */
    <TableRow className="relative">
      <TableCell size="compact">
        <Title
          kind={listing.kind}
          summary={viewerSummary(listing, viewerName)}
          meta={
            <span className="flex flex-wrap items-center gap-1.5 sm:hidden">
              {kind}
              {installed}
              {mine && status}
            </span>
          }
        >
          <Link
            to={listingPath(listing.slug)}
            state={origin}
            className="text-text-primary focus-visible:ring-text-primary truncate rounded-sm text-sm font-medium after:absolute after:inset-0 focus-visible:ring-2 focus-visible:outline-hidden"
          >
            {listing.card.name}
          </Link>
          {installed != null && <span className="hidden shrink-0 sm:inline-flex">{installed}</span>}
        </Title>
      </TableCell>
      <TableCell size="compact" className="hidden sm:table-cell">
        {kind}
      </TableCell>
      <TableCell size="compact" className="hidden lg:table-cell">
        <span className={MUTED}>{listing.card.category}</span>
      </TableCell>
      <TableCell size="compact" className="hidden lg:table-cell">
        {/* Mine lists the caller's own listings, so where each stands replaces who wrote it. */}
        {mine ? (
          (status ?? <span className={MUTED}>{localize('com_marketplace_state_published')}</span>)
        ) : (
          <span className={MUTED}>{author}</span>
        )}
      </TableCell>
      <TableCell size="compact" className="hidden md:table-cell">
        <span className={cn(MUTED, 'tabular-nums')}>{formatCount(listing.installs)}</span>
      </TableCell>
      <TableCell size="compact" className="hidden sm:table-cell">
        <span className={cn(MUTED, 'whitespace-nowrap')}>
          {date != null && formatTimeAgo(new Date(date), now, i18n.language)}
        </span>
      </TableCell>
    </TableRow>
  );
});

/** Every listing a page has loaded, one row each on the page background; the theme draws the rules. */
export default function Listings({
  items,
  mine = false,
  origin,
}: {
  items: TListingSummary[];
  /** The caller's own listings: a status column takes the author's place. */
  mine?: boolean;
  origin: Origin;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  /** A minute bucket, so a row's memo holds between renders. */
  const now = Math.floor(Date.now() / 60000) * 60000;
  return (
    <Table unwrapped className="w-full table-fixed">
      <TableHeader filled={false}>
        <TableRow interactive={false}>
          <TableHead size="compact">{localize('com_ui_name')}</TableHead>
          <TableHead size="compact" className="hidden w-32 sm:table-cell">
            {localize('com_marketplace_kind_filter')}
          </TableHead>
          <TableHead size="compact" className="hidden w-32 lg:table-cell">
            {localize('com_ui_category')}
          </TableHead>
          <TableHead size="compact" className="hidden w-36 lg:table-cell">
            {localize(mine ? 'com_marketplace_status' : 'com_marketplace_author')}
          </TableHead>
          <TableHead size="compact" className="hidden w-24 md:table-cell">
            {localize('com_marketplace_installs_label')}
          </TableHead>
          <TableHead size="compact" className="hidden w-32 sm:table-cell">
            {localize('com_ui_sort_updated')}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((listing) => (
          <Row
            key={listing.id}
            listing={listing}
            now={now}
            mine={mine}
            origin={origin}
            viewerName={user?.name}
          />
        ))}
      </TableBody>
    </Table>
  );
}
