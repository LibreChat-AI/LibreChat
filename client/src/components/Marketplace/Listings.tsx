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
} from '@librechat/client';
import type { ListingKind, TListingSummary } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { listingPath } from '~/components/Workspace/paths';
import { Tile } from '~/components/Workspace/Tile';
import { KINDS, formatCount } from './meta';
import { cn, formatTimeAgo } from '~/utils';
import { useLocalize } from '~/hooks';

/** The promoted listings, as one row of compact tiles above the list. */
export function Featured({ items }: { items: TListingSummary[] }) {
  return (
    /** List roles on divs: the global `li a` rule would underline and recolor each title. */
    <div role="list" className="grid grid-cols-1 gap-3 md:grid-cols-3">
      {items.map((listing) => (
        <div role="listitem" key={listing.id} className="min-w-0">
          <Tile
            icon={KINDS[listing.kind].icon}
            title={listing.card.name}
            description={listing.card.summary}
            singleLine
            to={listingPath(listing.slug)}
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
  children,
}: {
  kind: ListingKind;
  summary?: string;
  children: ReactNode;
}) {
  const { icon: Icon } = KINDS[kind];
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="border-border-light text-text-secondary flex size-9 shrink-0 items-center justify-center rounded-lg border">
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">{children}</div>
        {summary ? <p className="text-text-secondary truncate text-xs">{summary}</p> : null}
      </div>
    </div>
  );
}

const Row = memo(function Row({ listing, now }: { listing: TListingSummary; now: number }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { one } = KINDS[listing.kind];
  const author = listing.author?.name || listing.author?.username;
  const date = listing.updatedAt ?? listing.publishedAt;

  return (
    /** `relative` on the row lets the name's link cover it, so the whole row opens the listing. */
    <TableRow className="relative">
      <TableCell size="compact">
        <Title kind={listing.kind} summary={listing.card.summary}>
          <Link
            to={listingPath(listing.slug)}
            className="text-text-primary focus-visible:ring-text-primary truncate rounded-sm text-sm font-medium after:absolute after:inset-0 focus-visible:ring-2 focus-visible:outline-hidden"
          >
            {listing.card.name}
          </Link>
          {listing.installed === true && (
            <Chip tone="success" className="shrink-0">
              {localize('com_marketplace_installed')}
            </Chip>
          )}
        </Title>
      </TableCell>
      <TableCell size="compact">
        <Chip tone="surface">{localize(one)}</Chip>
      </TableCell>
      <TableCell size="compact" className="hidden lg:table-cell">
        <span className={MUTED}>{listing.card.category}</span>
      </TableCell>
      <TableCell size="compact" className="hidden lg:table-cell">
        <span className={MUTED}>{author}</span>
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
export default function Listings({ items }: { items: TListingSummary[] }) {
  const localize = useLocalize();
  /** A minute bucket, so a row's memo holds between renders. */
  const now = Math.floor(Date.now() / 60000) * 60000;
  return (
    <Table unwrapped className="w-full table-fixed">
      <TableHeader filled={false}>
        <TableRow interactive={false}>
          <TableHead size="compact">{localize('com_ui_name')}</TableHead>
          <TableHead size="compact" className="w-32">
            {localize('com_marketplace_kind_filter')}
          </TableHead>
          <TableHead size="compact" className="hidden w-32 lg:table-cell">
            {localize('com_ui_category')}
          </TableHead>
          <TableHead size="compact" className="hidden w-36 lg:table-cell">
            {localize('com_marketplace_author')}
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
          <Row key={listing.id} listing={listing} now={now} />
        ))}
      </TableBody>
    </Table>
  );
}
