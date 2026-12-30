import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ListingErrorCodes } from 'librechat-data-provider';
import { Link, useParams, useLocation } from 'react-router-dom';
import { History, Flag, SearchX, ArrowLeft } from 'lucide-react';
import { ResourceType, PermissionBits } from 'librechat-data-provider';
import {
  Chip,
  Alert,
  Button,
  Skeleton,
  ErrorCard,
  EmptyState,
  SectionIcons,
  InfoHoverCard,
  TooltipAnchor,
} from '@librechat/client';
import type { InstallState, TListingDetail, TListingReview } from 'librechat-data-provider';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import type { TranslationKeys } from '~/hooks';
import type { Intent } from './InstallDialog';
import type { Origin } from './meta';
import {
  useGetStartupConfig,
  useListingQuery,
  useListingInstallQuery,
  useListingReviewsQuery,
  invalidateListings,
} from '~/data-provider';
import useLoadFailure, {
  retryAction,
  useQueryFailure,
  useStaleFailure,
} from '~/hooks/useLoadFailure';
import { useAuthContext, useLocalize, useResourcePermissions } from '~/hooks';
import { MARKETPLACE_PATH } from '~/components/Workspace/paths';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import ModerationActions, { JobStatus } from './Review/Actions';
import { KINDS, STATES, errorCode, formatCount } from './meta';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import Denied, { lacking, useMayCreate } from './Rights';
import StartChat from '~/components/Agents/StartChat';
import LoadError from '~/components/ui/LoadError';
import { usePublishAccess } from './Publish';
import InstallDialog from './InstallDialog';
import { viewerSummary } from './Listings';
import { Payload } from './Review/Content';
import Dependencies from './Dependencies';
import ReportDialog from './ReportDialog';
import Capabilities from './Capabilities';
import useRetryDelays from './delays';
import Connect from './Connect';
import { cn } from '~/utils';

/** Where a saved install record stands when it is not a working copy. */
const INSTALL_STATES: Partial<Record<InstallState, TranslationKeys>> = {
  pending: 'com_marketplace_install_state_pending',
  failed: 'com_marketplace_install_state_failed',
  orphaned: 'com_marketplace_install_state_orphaned',
  disabled: 'com_marketplace_install_state_disabled',
};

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
    <section aria-labelledby={id}>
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
  const failure = useQueryFailure(reviews, id);
  const items = reviews.data ?? [];
  if (!failure && (reviews.isLoading || items.length === 0)) {
    return null;
  }
  return (
    <Section id="marketplace-reviews" title={localize('com_marketplace_review_history')}>
      <div className="flex flex-col gap-3">
        {failure && (
          <ErrorCard
            message={localize('com_marketplace_error_reviews')}
            manualRetryFailed={failure.manualRetryFailed}
            action={retryAction(failure, localize('com_ui_retry'))}
          />
        )}
        {items.length > 0 && (
          <ul className="flex flex-col gap-2 text-sm">
            {items.map((review) => (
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
        )}
      </div>
    </Section>
  );
}

/** Tells the owner when the approval could not share the listing with all users as they asked. */
function UnsharedNotice({ id }: { id: string }) {
  const localize = useLocalize();
  const { data } = useListingReviewsQuery(id);
  if (!data?.some((review) => review.unshared === true)) {
    return null;
  }
  return <Alert variant="warning">{localize('com_marketplace_unshared')}</Alert>;
}

function Loading() {
  const localize = useLocalize();
  return (
    <div
      className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-4 md:px-6"
      aria-busy="true"
    >
      <span className="sr-only" role="status">
        {localize('com_ui_loading')}
      </span>
      <Back />
      <div className="flex items-center gap-3">
        <Skeleton className="size-12 rounded-xl" />
        <Skeleton className="h-7 w-1/2" />
      </div>
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-40" />
    </div>
  );
}

function Body({
  detail,
  refreshError,
}: {
  detail: TListingDetail;
  refreshError?: LoadFailure | null;
}) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const { listing, version, versions, agentId } = detail;
  /** The intent outlives the dialog's close, so its last view stays on screen while it leaves. */
  const [intent, setIntent] = useState<Intent>('install');
  const [installing, setInstalling] = useState(false);
  const [reporting, setReporting] = useState(false);
  const { data: config } = useGetStartupConfig();
  const moderator = config?.marketplaceModerator === true;
  const { user } = useAuthContext();
  const status = useListingInstallQuery(listing.id, undefined, listing.kind);
  const statusError = useQueryFailure(status, listing.id);
  const statusFailed = statusError != null && status.data == null;
  const installed = status.data?.installed === true;
  /** Any install record, usable or not (disabled by a takedown, orphaned, pending), can be removed. */
  const recorded = status.data?.state != null;
  const recordState = status.data?.state ? INSTALL_STATES[status.data.state] : null;
  const offered = listing.state === 'published';
  const stateKey = STATES[listing.state];
  const { section, one } = KINDS[listing.kind];
  const Icon = SectionIcons[section];
  const connecting = installed && status.data?.state === 'needs_auth';
  const { may } = useMayCreate();
  const installable = (!agentId || may(listing.kind)) && offered && !installed && !statusFailed;
  const updatable = offered && !statusFailed && status.data?.updateAvailable === true;
  const denied =
    (installable || updatable) && !status.isLoading
      ? lacking(may, listing.kind, status.data?.requirements)
      : [];
  const author = listing.author?.name;
  const isOwner = listing.mine === true;
  /** Only a live listing the caller does not own can be reported. */
  const reportable = !isOwner && (listing.state === 'published' || listing.state === 'unlisted');
  const { canShareEveryone, scope } = usePublishAccess(listing.kind);
  const { hasPermission } = useResourcePermissions(ResourceType.LISTING, listing.id);
  const open = (next: Intent) => {
    setIntent(next);
    setInstalling(true);
  };
  if (listing.kind === 'agent' && status.isLoading && !statusError) {
    return <Loading />;
  }
  const facts = [
    author != null ? localize('com_marketplace_by', { 0: author }) : null,
    localize('com_marketplace_installs', {
      count: listing.installs,
      0: formatCount(listing.installs),
    }),
    listing.version != null
      ? localize('com_marketplace_version_n', { 0: String(listing.version) })
      : null,
  ].filter(Boolean);

  return (
    <article className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-4 md:px-6">
      <header className="flex flex-col gap-4">
        <Back />
        {/* The name keeps a full line: the actions wrap onto their own row when it needs it. */}
        <div className="flex flex-wrap items-start gap-x-3 gap-y-3">
          <div className="flex min-w-[min(100%,18rem)] flex-1 items-start gap-3">
            <span className="border-border-light text-text-secondary flex size-12 shrink-0 items-center justify-center rounded-xl border">
              <Icon className="size-6" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <h1 className="text-text-primary text-xl font-semibold break-words">
                {listing.card.name}
              </h1>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <Chip tone="surface">{localize(one)}</Chip>
                {stateKey != null && <Chip tone="warning">{localize(stateKey)}</Chip>}
                {installed && !connecting && recordState == null && (
                  <Chip tone="success">{localize('com_marketplace_installed')}</Chip>
                )}
                {recordState != null && <Chip tone="warning">{localize(recordState)}</Chip>}
                <span className="text-text-secondary text-xs">{facts.join(', ')}</span>
              </div>
            </div>
          </div>
          <div
            className={cn(
              'ms-auto flex flex-wrap items-center gap-2',
              agentId && updatable && 'max-sm:gap-x-1',
            )}
          >
            {recorded && (
              <Button variant="outline" onClick={() => open('uninstall')}>
                {localize('com_marketplace_uninstall')}
              </Button>
            )}
            {hasPermission(PermissionBits.SHARE) && (
              <GenericGrantAccessDialog
                resourceDbId={listing.id}
                resourceId={listing.id}
                resourceName={listing.card.name}
                resourceType={ResourceType.LISTING}
                scopeType={scope}
                canSharePublic={canShareEveryone}
                onGrantAccess={() => void invalidateListings(queryClient)}
              />
            )}
            {reportable && (
              <TooltipAnchor
                description={localize('com_marketplace_report')}
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={localize('com_marketplace_report')}
                    onClick={() => setReporting(true)}
                  >
                    <Flag className="size-4" aria-hidden="true" />
                  </Button>
                }
              />
            )}
            {(moderator || isOwner || hasPermission(PermissionBits.EDIT)) && (
              <ModerationActions
                id={listing.id}
                name={listing.card.name}
                slug={listing.slug}
                state={listing.state}
                kind={listing.kind}
                unlistedByModerator={detail.unlistedByModerator === true}
                versionId={version?.id}
                promoted={listing.promoted}
                visibility={listing.visibility}
                moderator={moderator}
              />
            )}
            {updatable && (
              <Button
                variant={agentId ? 'outline' : 'submit'}
                disabled={denied.length > 0}
                onClick={() => open('update')}
              >
                {localize('com_marketplace_update')}
              </Button>
            )}
            {installable && (
              <Button
                variant={agentId ? 'outline' : 'default'}
                disabled={version == null || status.isLoading || denied.length > 0}
                onClick={() => open('install')}
              >
                {localize('com_marketplace_install')}
              </Button>
            )}
            {agentId && <StartChat agentId={agentId} />}
          </div>
        </div>
        <Denied kinds={denied} />
      </header>
      {listing.state === 'removed' && detail.removal?.reason && (
        <Alert variant="warning">
          {detail.removal.reason === 'account_erased'
            ? localize('com_marketplace_removed_account')
            : localize('com_marketplace_removed_reason', { 0: detail.removal.reason })}
        </Alert>
      )}
      {isOwner && offered && listing.visibility !== 'tenant' && <UnsharedNotice id={listing.id} />}
      {moderator && <JobStatus id={listing.id} enabled={listing.state === 'removed'} />}
      {refreshError && (
        <LoadError
          beside
          title={localize('com_marketplace_listing_load_error')}
          failure={refreshError}
        />
      )}
      {statusError && (
        <ErrorCard
          message={localize('com_marketplace_error_install_status')}
          manualRetryFailed={statusError.manualRetryFailed}
          action={retryAction(statusError, localize('com_ui_retry'))}
        />
      )}
      {connecting && (
        <Section id="marketplace-connect" title={localize('com_marketplace_setup_required')}>
          <Connect serverName={status.data?.serverName} agentSetup={status.data?.agentSetup} />
        </Section>
      )}
      <Section id="marketplace-overview" title={localize('com_marketplace_overview')}>
        <div className="flex flex-col gap-3">
          <p className="text-text-primary text-sm break-words">
            {viewerSummary(listing, user?.name)}
          </p>
          {version != null && listing.state !== 'removed' && (
            <p className="text-text-secondary flex items-center gap-1 text-xs">
              <span>{localize('com_marketplace_third_party_label')}</span>
              <InfoHoverCard icon="info" text={localize('com_marketplace_third_party')} />
            </p>
          )}
          {version == null && (
            <EmptyState icon={History} title={localize('com_marketplace_no_version')} />
          )}
        </div>
      </Section>
      {/* A pending listing has no approved version: its review comes next, and nothing is shown
          that only a version could say. */}
      {isOwner && version == null && <ReviewHistory id={listing.id} />}
      {version != null && (
        <>
          <Section id="marketplace-capabilities" title={localize('com_marketplace_capabilities')}>
            <Capabilities capabilities={version.capabilities} />
          </Section>
          {version.requires.length > 0 && (
            <Section id="marketplace-requires" title={localize('com_marketplace_requires')}>
              <Dependencies requires={version.requires} requirements={status.data?.requirements} />
            </Section>
          )}
          <Section id="marketplace-content" title={localize('com_marketplace_content')}>
            <div className="flex flex-col gap-4">
              <Payload
                kind={listing.kind}
                payload={version.payload ?? {}}
                tools={version.approvedTools}
                summary={listing.card.summary}
              />
            </div>
          </Section>
        </>
      )}
      {versions.length > 0 && (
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
      )}
      {isOwner && version != null && <ReviewHistory id={listing.id} />}

      <InstallDialog
        listing={listing}
        detail={detail}
        intent={intent}
        open={installing}
        onOpenChange={setInstalling}
      />
      <ReportDialog
        id={listing.id}
        name={listing.card.name}
        versionId={version?.id}
        open={reporting}
        onOpenChange={setReporting}
      />
    </article>
  );
}

/** Back to the marketplace search this listing was opened from, or to all listings. */
function Back() {
  const localize = useLocalize();
  const small = useDrawerViewport();
  const { state } = useLocation();
  const from = (state as Origin | null)?.from;
  return (
    <div className="flex items-center gap-3">
      {small && <OpenSidebar className="shrink-0" />}
      <Link
        to={`${MARKETPLACE_PATH}${from ?? ''}`}
        className="text-text-secondary hover:text-text-primary inline-flex w-fit items-center gap-1 text-sm"
      >
        <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden="true" />
        {localize('com_ui_back')}
      </Link>
    </div>
  );
}

/** One listing, at `/workspace/marketplace/l/:slug`. */
export default function Detail() {
  const localize = useLocalize();
  const { slug } = useParams();
  const query = useListingQuery(slug);

  /** A taken-down or hidden listing refetches as not found while the cached detail is still held. */
  const missing = query.isError && errorCode(query.error) === ListingErrorCodes.NOT_FOUND;
  const loadError = useLoadFailure(query, slug);
  const staleError = useStaleFailure(query, slug);
  const delays = useRetryDelays();
  let content: React.ReactNode;
  if (query.isLoading && !loadError) {
    content = <Loading />;
  } else if (loadError && !missing) {
    content = (
      <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-4 px-4 py-4 md:px-6">
        <Back />
        <div className="flex flex-1 flex-col">
          <LoadError
            title={localize('com_marketplace_listing_load_error')}
            failure={loadError}
            retryDelaysMs={delays}
          />
        </div>
      </div>
    );
  } else if (query.data == null || missing) {
    content = (
      <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-4 py-4 md:px-6">
        <Back />
        <div className="flex flex-1 items-center justify-center">
          <EmptyState icon={SearchX} title={localize('com_marketplace_error_not_found')} />
        </div>
      </div>
    );
  } else {
    content = <Body key={query.data.listing.id} detail={query.data} refreshError={staleError} />;
  }

  return <div className="text-text-primary min-h-0 flex-1 overflow-y-auto">{content}</div>;
}
