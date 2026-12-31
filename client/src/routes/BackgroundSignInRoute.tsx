import { useSearchParams } from 'react-router-dom';
import { Alert, Button, ErrorCard, Spinner } from '@librechat/client';
import useLoadFailure, { joinFailures, retryAction } from '~/hooks/useLoadFailure';
import { useBackgroundSignInQuery } from '~/data-provider/BackgroundSignIn';
import BackgroundSignIn from '~/components/Nav/Settings/BackgroundSignIn';
import { useGetStartupConfig } from '~/data-provider/Endpoints';
import useAuthRedirect from './useAuthRedirect';
import { withBasePath } from '~/utils/redirect';
import { useLocalize } from '~/hooks';

/** Where a channel's "Sign in" button leads, and where the identity provider returns to. */
export default function BackgroundSignInRoute() {
  const localize = useLocalize();
  const { isAuthenticated } = useAuthRedirect();
  const [params] = useSearchParams();
  const startup = useGetStartupConfig();
  const status = useBackgroundSignInQuery();
  const failure = joinFailures(useLoadFailure(startup), useLoadFailure(status));
  const isOff = startup.data != null && startup.data.backgroundSignIn !== true;
  const result = params.get('background_sign_in');
  if (!isAuthenticated) return null;

  let content = <Spinner className="size-6" aria-label={localize('com_ui_loading')} />;
  if (failure != null) {
    content = (
      <ErrorCard
        message={localize('com_ui_background_sign_in_load_error')}
        manualRetryFailed={failure.manualRetryFailed}
        action={retryAction(failure, localize('com_ui_retry'))}
      />
    );
  } else if (isOff || status.data?.enabled === false) {
    content = <Alert variant="error">{localize('com_ui_background_sign_in_unavailable')}</Alert>;
  } else if (status.data) {
    content = <BackgroundSignIn />;
  }

  return (
    <main className="bg-surface-primary text-text-primary flex min-h-screen flex-col items-center justify-center px-4 py-8">
      <section className="w-full max-w-lg space-y-5 p-2 sm:p-5">
        <h1 className="text-2xl font-semibold tracking-tight">
          {localize('com_ui_background_sign_in')}
        </h1>
        {result === 'connected' && status.data?.connected && (
          <Alert variant="success" role="status">
            {localize('com_ui_background_sign_in_done')}
          </Alert>
        )}
        {result === 'failed' && !status.data?.connected && (
          <Alert variant="error">{localize('com_ui_background_sign_in_failed')}</Alert>
        )}
        {content}
        <Button asChild size="lg" variant="outline" className="w-full">
          <a href={withBasePath('/')}>{localize('com_ui_channel_link_go_home')}</a>
        </Button>
      </section>
    </main>
  );
}
