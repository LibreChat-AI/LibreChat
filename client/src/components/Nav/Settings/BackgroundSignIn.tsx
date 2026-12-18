import { KeyRound } from 'lucide-react';
import { Alert, Button, Spinner } from '@librechat/client';
import { BACKGROUND_SIGN_IN_PATH } from 'librechat-data-provider';
import {
  useBackgroundSignInQuery,
  useRemoveBackgroundSignIn,
  useStartBackgroundSignIn,
} from '~/data-provider/BackgroundSignIn';
import { useLocalize } from '~/hooks';

/**
 * The sign-in stored for runs that act for the user while they are away: whether there is one,
 * until when, and the one button that stores or removes it.
 */
export default function BackgroundSignIn() {
  const localize = useLocalize();
  const status = useBackgroundSignInQuery();
  const start = useStartBackgroundSignIn();
  const remove = useRemoveBackgroundSignIn();
  const { connected, expiresAt } = status.data ?? {};
  const pending = start.isLoading || remove.isLoading;

  return (
    <div className="flex flex-col gap-2" data-testid="background-sign-in">
      <div className="flex items-center gap-3">
        <span
          className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
          aria-hidden="true"
        >
          <KeyRound className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-text-primary text-sm font-medium">
            {localize('com_ui_background_sign_in')}
          </p>
          <p className="text-text-secondary mt-0.5 text-xs" role="status">
            {connected && expiresAt != null
              ? localize('com_ui_background_sign_in_active', {
                  0: new Date(expiresAt).toLocaleDateString(),
                })
              : localize('com_ui_background_sign_in_description')}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          aria-busy={pending}
          disabled={pending || status.data == null}
          onClick={() => (connected ? remove.mutate() : start.mutate(BACKGROUND_SIGN_IN_PATH))}
        >
          {pending && <Spinner className="size-4" aria-hidden="true" />}
          {localize(
            connected ? 'com_ui_background_sign_in_remove' : 'com_ui_background_sign_in_connect',
          )}
        </Button>
      </div>
      {(start.isError || remove.isError) && (
        <Alert variant="error">{localize('com_ui_background_sign_in_error')}</Alert>
      )}
    </div>
  );
}
