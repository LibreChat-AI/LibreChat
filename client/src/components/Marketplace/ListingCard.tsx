import { memo, useId } from 'react';
import { Link } from 'react-router-dom';
import { Chip } from '@librechat/client';
import type { TListingSummary } from 'librechat-data-provider';
import { listingPath } from '~/components/Workspace/paths';
import { KINDS, formatCount } from './meta';
import { useLocalize } from '~/hooks';

function ListingCard({ listing }: { listing: TListingSummary }) {
  const localize = useLocalize();
  const id = useId();
  const { icon: Icon, one } = KINDS[listing.kind];
  const author = listing.author?.name || listing.author?.username;

  return (
    <article className="group rounded-theme-surface border-border-light bg-surface-card hover:border-border-medium hover:bg-surface-card-hover relative flex h-full min-w-0 flex-col gap-3 border p-4 transition-colors duration-150">
      <div className="flex items-start gap-3">
        <span className="bg-surface-tertiary text-text-secondary flex size-10 shrink-0 items-center justify-center rounded-full">
          <Icon className="size-5" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-text-primary line-clamp-2 text-base leading-5 font-semibold break-words">
            <Link
              id={id}
              to={listingPath(listing.slug)}
              className="text-text-primary decoration-text-secondary focus-visible:ring-text-primary rounded-sm underline-offset-2 after:absolute after:inset-0 hover:underline focus-visible:underline focus-visible:ring-2 focus-visible:outline-hidden"
            >
              {listing.card.name}
            </Link>
          </h2>
          {author != null && (
            <p className="text-text-secondary truncate text-xs">
              {localize('com_marketplace_by', { 0: author })}
            </p>
          )}
        </div>
      </div>
      <p className="text-text-secondary line-clamp-3 text-sm break-words">{listing.card.summary}</p>
      <div className="mt-auto flex flex-wrap items-center gap-1.5">
        <Chip tone="surface">{localize(one)}</Chip>
        {listing.installed === true && (
          <Chip tone="success">{localize('com_marketplace_installed')}</Chip>
        )}
        <span className="text-text-tertiary ms-auto text-xs">
          {localize('com_marketplace_installs', { 0: formatCount(listing.installs) })}
          {listing.version != null &&
            ` · ${localize('com_marketplace_version_n', { 0: String(listing.version) })}`}
        </span>
      </div>
    </article>
  );
}

export default memo(ListingCard);
