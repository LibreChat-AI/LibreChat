import { ErrorCard, Spinner } from '@librechat/client';
import { buildLoginRedirectUrl } from 'librechat-data-provider';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { canRetryError, joinFailures, retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useOwnerActionPolicy, OwnerTermsModal } from '~/hooks/useOwnerActionPolicy';
import { useResponseReview } from '~/data-provider/Responses';
import { AuthContextProvider } from '~/hooks/AuthContext';
import Controls from '~/components/Responses/Controls';
import { useAuthContext, useLocalize } from '~/hooks';
import Review from '~/components/Responses/Review';
import OAuth from '~/components/Responses/OAuth';

function OwnedReview({
  responseId,
  userId,
  tenantId,
}: {
  responseId: string;
  userId: string;
  tenantId?: string;
}) {
  const localize = useLocalize();
  const policy = useOwnerActionPolicy();
  const { config, terms, requiresTerms, termsReady, policyError } = policy;
  const query = useResponseReview(responseId, userId, tenantId);
  const scope = JSON.stringify([userId, tenantId ?? '', responseId]);
  const configFailure = useQueryFailure(config, scope);
  const termsFailure = useQueryFailure(terms, scope);
  const queryFailure = useQueryFailure(query, scope);
  const loadFailure = joinFailures(
    configFailure,
    requiresTerms ? termsFailure : null,
    queryFailure,
  );
  const review = query.data;
  const emptyRead = !query.isLoading && !query.isFetching && !review && queryFailure == null;
  const readError = queryFailure != null || emptyRead;
  const hasPolicyError =
    policyError || configFailure != null || (requiresTerms && termsFailure != null);
  const enabled = termsReady && !hasPolicyError && !readError;
  const loadingReview = !review && query.isLoading && queryFailure == null;
  const awaitingTerms = !hasPolicyError && requiresTerms && terms.data?.termsAccepted === false;
  const policyPending = !hasPolicyError && !termsReady && !awaitingTerms;
  const showInlineLoading =
    !review && !readError && !hasPolicyError && (loadingReview || policyPending);
  const showHeaderSpinner = !showInlineLoading && policyPending;
  const showHint = !review || (loadFailure != null && !canRetryError(loadFailure.error));
  const running = review?.status === 'queued' || review?.status === 'in_progress';
  let statusLabel: Parameters<typeof localize>[0] = 'com_ui_response_review_stopped';
  if (review?.status === 'completed') statusLabel = 'com_ui_response_review_complete';
  if (running) statusLabel = 'com_ui_response_review_running';
  if (running && review.pendingAction && review.canSubmitDecision && !review.pendingDecision)
    statusLabel = 'com_ui_response_review_waiting';
  if (running && review.oauth.length) statusLabel = 'com_ui_response_review_sign_in';
  if (review?.recovery) statusLabel = 'com_ui_response_review_recovery';
  return (
    <main
      className="text-text-primary mx-auto max-w-lg space-y-4 p-6"
      aria-busy={loadingReview || policyPending || undefined}
    >
      <div className="flex items-start justify-between gap-3">
        <h1 className="min-w-0 text-xl font-semibold break-words">
          {localize('com_ui_response_review_title')}
        </h1>
        <span className="mt-1.5 inline-flex size-4 shrink-0 items-center justify-center">
          {showHeaderSpinner && <Spinner className="size-4" />}
        </span>
      </div>
      {(readError || hasPolicyError) && (
        <div className="space-y-1.5">
          <ErrorCard
            message={localize('com_ui_response_review_unavailable')}
            manualRetryFailed={loadFailure?.manualRetryFailed}
            action={
              loadFailure != null
                ? retryAction(
                    loadFailure,
                    localize('com_ui_retry'),
                    policyPending ? { disabled: true } : undefined,
                  )
                : {
                    label: localize('com_ui_retry'),
                    disabled: policyPending || query.isFetching,
                    onClick: () => void query.refetch({ cancelRefetch: false }),
                  }
            }
          />
          {showHint && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_response_review_unavailable_hint')}
            </p>
          )}
        </div>
      )}
      {awaitingTerms && <p role="status">{localize('com_ui_response_review_terms')}</p>}
      {showInlineLoading && (
        <div className="text-text-secondary flex items-center gap-2 text-sm">
          <Spinner className="size-4" />
          <span>{localize('com_ui_loading')}</span>
        </div>
      )}
      {review && (
        <>
          <p role="status" aria-live="polite">
            {localize(statusLabel)}
          </p>
          {running && (
            <Controls responseId={responseId} userId={userId} tenantId={tenantId} enabled={enabled}>
              {!review.recovery &&
                review.oauth
                  .filter((prompt) => prompt.expiresAt > Date.now())
                  .map((prompt) => (
                    <OAuth
                      key={JSON.stringify([
                        userId,
                        tenantId,
                        responseId,
                        prompt.actionId,
                        prompt.authURL,
                      ])}
                      prompt={prompt}
                    />
                  ))}
              {!review.recovery && (
                <Review
                  review={review}
                  userId={userId}
                  tenantId={tenantId}
                  refresh={query.refetch}
                  pending={policyPending && !readError}
                />
              )}
            </Controls>
          )}
          <p className="text-text-secondary text-sm">{localize('com_ui_response_review_return')}</p>
        </>
      )}
      <OwnerTermsModal
        policy={policy}
        onAccepted={() => {
          void query.refetch();
        }}
      />
    </main>
  );
}

function Loading() {
  const localize = useLocalize();
  return (
    <main className="text-text-secondary mx-auto flex min-h-screen max-w-lg items-center justify-center p-6 text-sm">
      <div role="status" className="flex items-center gap-2">
        <Spinner className="size-4" />
        <span>{localize('com_ui_loading')}</span>
      </div>
    </main>
  );
}

function ResponseReview() {
  const { responseId = '' } = useParams();
  const { user, isAuthenticated, isAuthReady } = useAuthContext();
  const location = useLocation();
  if (!isAuthReady) return <Loading />;
  if (!isAuthenticated)
    return (
      <Navigate
        to={buildLoginRedirectUrl(location.pathname, location.search, location.hash)}
        replace
      />
    );
  if (!user?.id) return <Loading />;
  return (
    <OwnedReview
      key={JSON.stringify([user.id, user.tenantId, responseId])}
      responseId={responseId}
      userId={user.id}
      tenantId={user.tenantId}
    />
  );
}

export default function ResponseReviewRoute() {
  return (
    <AuthContextProvider>
      <ResponseReview />
    </AuthContextProvider>
  );
}
