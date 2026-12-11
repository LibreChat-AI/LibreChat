import { useState } from 'react';
import { ArrowLeft, Flag } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import { ListingErrorCodes } from 'librechat-data-provider';
import { Alert, Button, Chip, Skeleton } from '@librechat/client';
import { ResourceType, PermissionBits } from 'librechat-data-provider';
import type { TListingDetail, TListingReview, ListingState } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { Intent } from './InstallDialog';
import {
  useGetStartupConfig,
  useListingQuery,
  useListingInstallQuery,
  useListingReviewsQuery,
} from '~/data-provider';
import { useAuthContext, useLocalize, useResourcePermissions } from '~/hooks';
import { MARKETPLACE_V2_PATH } from '~/components/Workspace/paths';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import ModerationActions, { JobStatus } from './Review/Actions';
import { KINDS, errorCode, formatCount } from './meta';
import { usePublishAccess } from './Publish';
import InstallDialog from './InstallDialog';
import Dependencies from './Dependencies';
import ReportDialog from './ReportDialog';
import Capabilities from './Capabilities';
import Connect from './Connect';

const STATES: Partial<Record<ListingState, TranslationKeys>> = {
  pending: 'com_marketplace_state_pending',
  rejected: 'com_marketplace_state_rejected',
  unlisted: 'com_marketplace_state_unlisted',
  removed: 'com_marketplace_state_removed',
  draft: 'com_marketplace_state_draft',
};

/** Top-level scalar fields of a payload, so any kind (an agent included) previews generically. */
function Preview({ payload }: { payload: Record<string, unknown> }) {
  const localize = useLocalize();
  const rows = Object.entries(payload).flatMap(([key, value]): Array<[string, string]> => {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return [[key, String(value).slice(0, 400)]];
    }
    return Array.isArray(value)
      ? [[key, localize('com_marketplace_items', { 0: String(value.length) })]]
      : [];
  });
  if (rows.length === 0) {
    return null;
  }
  return (
    <dl className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      {rows.map(([key, value]) => (
        <div key={key} className="contents">
          <dt className="text-text-secondary truncate">{key}</dt>
          <dd className="text-text-primary break-words whitespace-pre-wrap">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="border-border-light border-t pt-4">
      <h2 id={id} className="text-text-primary mb-2 text-base font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

const REVIEW_STATES: Record<TListingReview['state'], TranslationKeys> = {
  pending: 'com_marketplace_review_pending',
  approved: 'com_marketplace_review_approved',
  rejected: 'com_marketplace_review_rejected',
};

/** Each version's review outcome, with the reviewer's notes on rejected ones. Owner only. */
function ReviewHistory({ id }: { id: string }) {
  const localize = useLocalize();
  const reviews = useListingReviewsQuery(id);
  if (reviews.isError) {
    return (
      <Section id="marketplace-reviews" title={localize('com_marketplace_review_history')}>
        <Alert variant="error">
          <span>{localize('com_marketplace_error_reviews')}</span>
          <Button variant="outline" size="sm" className="ms-3" onClick={() => reviews.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      </Section>
    );
  }
  if (reviews.isLoading || !reviews.data || reviews.data.length === 0) {
    return null;
  }
  return (
    <Section id="marketplace-reviews" title={localize('com_marketplace_review_history')}>
      <ul className="flex flex-col gap-2 text-sm">
        {reviews.data.map((review) => (
          <li key={review.versionId} className="text-text-primary break-words">
            <span className="font-medium">
              {localize('com_marketplace_version_n', { 0: String(review.version) })}
            </span>
            <Chip tone={review.state === 'rejected' ? 'warning' : 'surface'} className="ms-2">
              {localize(REVIEW_STATES[review.state])}
            </Chip>
            {review.state === 'rejected' && review.notes && (
              <p className="text-text-secondary mt-1 whitespace-pre-wrap">{review.notes}</p>
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Body({ detail }: { detail: TListingDetail }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { listing, version, versions } = detail;
  const [intent, setIntent] = useState<Intent | null>(null);
  const [reporting, setReporting] = useState(false);
  const { data: config } = useGetStartupConfig();
  const moderator = config?.marketplaceModerator === true;
  const status = useListingInstallQuery(listing.id, undefined, listing.kind);
  const installed = status.data?.installed === true;
  /** Any install record, usable or not (disabled by a takedown, orphaned, pending), can be removed. */
  const recorded = status.data?.state != null;
  const offered = listing.state === 'published';
  const stateKey = STATES[listing.state];
  const { icon: Icon, one } = KINDS[listing.kind];
  const payload = (version?.payload ?? {}) as { title?: string; apiKey?: unknown; oauth?: unknown };
  const connecting =
    installed && listing.kind === 'mcpServer' && status.data?.state === 'needs_auth';
  const author = listing.author?.name || listing.author?.username;
  const isOwner = listing.mine === true || (!!user?.id && listing.author?.id === user.id);
  const { canShareEveryone, scope } = usePublishAccess(listing.kind);
  const { hasPermission } = useResourcePermissions(ResourceType.LISTING, listing.id);

  return (
    <article className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4">
      <Link
        to={MARKETPLACE_V2_PATH}
        className="text-text-secondary hover:text-text-primary inline-flex w-fit items-center gap-1 text-sm"
      >
        <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden="true" />
        {localize('com_ui_back')}
      </Link>
      <header className="flex flex-wrap items-start gap-3">
        <span className="bg-surface-tertiary text-text-secondary flex size-12 shrink-0 items-center justify-center rounded-full">
          <Icon className="size-6" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="text-text-primary text-xl font-semibold break-words">
            {listing.card.name}
            {stateKey != null && (
              <Chip tone="warning" className="ms-2 align-middle">
                {localize(stateKey)}
              </Chip>
            )}
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Chip tone="surface">{localize(one)}</Chip>
            {installed && <Chip tone="success">{localize('com_marketplace_installed')}</Chip>}
            <span className="text-text-tertiary text-xs">
              {author != null && `${localize('com_marketplace_by', { 0: author })} · `}
              {localize('com_marketplace_installs', { 0: formatCount(listing.installs) })}
              {listing.version != null &&
                ` · ${localize('com_marketplace_version_n', { 0: String(listing.version) })}`}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {hasPermission(PermissionBits.SHARE) && (
            <GenericGrantAccessDialog
              disabled={!offered}
              resourceDbId={listing.id}
              resourceId={listing.id}
              resourceName={listing.card.name}
              resourceType={ResourceType.LISTING}
              scopeType={scope}
              canSharePublic={canShareEveryone}
            />
          )}
          {offered && !status.isError && status.data?.updateAvailable === true && (
            <Button variant="submit" onClick={() => setIntent('update')}>
              {localize('com_marketplace_update')}
            </Button>
          )}
          {recorded && (
            <Button variant="outline" onClick={() => setIntent('uninstall')}>
              {localize('com_marketplace_uninstall')}
            </Button>
          )}
          {!installed && !status.isError && offered && (
            <Button
              disabled={version == null || status.isLoading}
              onClick={() => setIntent('install')}
            >
              {localize('com_marketplace_install')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            aria-label={localize('com_marketplace_report')}
            onClick={() => setReporting(true)}
          >
            <Flag className="size-4" aria-hidden="true" />
          </Button>
          {(moderator || isOwner || hasPermission(PermissionBits.EDIT)) && (
            <ModerationActions
              id={listing.id}
              name={listing.card.name}
              slug={listing.slug}
              state={listing.state}
              moderator={moderator}
            />
          )}
        </div>
      </header>
      {moderator && <JobStatus id={listing.id} enabled={listing.state === 'removed'} />}
      {status.isError && (
        <Alert variant="error">
          <span>{localize('com_marketplace_error_install_status')}</span>
          <Button
            variant="outline"
            size="sm"
            className="ms-3"
            disabled={status.isFetching}
            onClick={() => status.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      )}

      <Section id="marketplace-overview" title={localize('com_marketplace_overview')}>
        <p className="text-text-primary mb-3 text-sm break-words">{listing.card.summary}</p>
        {version != null ? (
          <Preview payload={version.payload} />
        ) : (
          <p className="text-text-secondary text-sm">{localize('com_marketplace_no_version')}</p>
        )}
      </Section>
      <Section id="marketplace-capabilities" title={localize('com_marketplace_capabilities')}>
        <Capabilities capabilities={version?.capabilities ?? []} />
      </Section>
      <Section id="marketplace-versions" title={localize('com_marketplace_versions')}>
        <ul className="flex flex-col gap-1.5 text-sm">
          {versions.map((item) => (
            <li key={item.version} className="text-text-primary break-words">
              <span className="font-medium">
                {localize('com_marketplace_version_n', { 0: String(item.version) })}
              </span>
              {item.changelog ? ` · ${item.changelog}` : ''}
            </li>
          ))}
        </ul>
      </Section>
      <Section id="marketplace-requires" title={localize('com_marketplace_requires')}>
        <Dependencies requires={version?.requires ?? []} requirements={status.data?.requirements} />
      </Section>
      {connecting && (
        <Section id="marketplace-connect" title={localize('com_marketplace_needs_auth')}>
          <Connect
            serverName={status.data?.serverName}
            oauth={payload.oauth != null}
            credentials={payload.apiKey != null}
          />
        </Section>
      )}
      {isOwner && <ReviewHistory id={listing.id} />}

      {intent != null && (
        <InstallDialog
          listing={listing}
          detail={detail}
          intent={intent}
          open
          onOpenChange={(open) => !open && setIntent(null)}
        />
      )}
      <ReportDialog id={listing.id} open={reporting} onOpenChange={setReporting} />
    </article>
  );
}

/** One listing, at `/workspace/marketplace/v2/l/:slug`. */
export default function Detail() {
  const localize = useLocalize();
  const { slug } = useParams();
  const query = useListingQuery(slug);

  /** A taken-down or hidden listing refetches as not found while the cached detail is still held. */
  const missing = query.isError && errorCode(query.error) === ListingErrorCodes.NOT_FOUND;
  let content: React.ReactNode;
  if (query.isLoading) {
    content = (
      <div className="mx-auto flex max-w-3xl flex-col gap-3 p-4" aria-hidden="true">
        <Skeleton className="h-12 w-2/3" />
        <Skeleton className="h-40" />
      </div>
    );
  } else if (query.isError && !missing) {
    content = (
      <div className="mx-auto max-w-3xl p-4">
        <Alert variant="error">
          <span>{localize('com_marketplace_error_load')}</span>
          <Button variant="outline" size="sm" className="ms-3" onClick={() => query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      </div>
    );
  } else if (query.data == null || missing) {
    content = (
      <div className="mx-auto max-w-3xl p-4">
        <Alert variant="error">{localize('com_marketplace_error_not_found')}</Alert>
        <Link to={MARKETPLACE_V2_PATH} className="text-text-secondary mt-3 inline-block text-sm">
          {localize('com_ui_back')}
        </Link>
      </div>
    );
  } else {
    content = <Body key={query.data.listing.id} detail={query.data} />;
  }

  return <div className="min-h-0 flex-1 overflow-y-auto">{content}</div>;
}
