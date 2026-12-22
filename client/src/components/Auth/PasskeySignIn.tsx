import React from 'react';
import { Button, PasskeyIcon, Spinner } from '@librechat/client';
import { usePasskeySignIn } from '~/hooks/Auth/usePasskey';
import { useLocalize } from '~/hooks';

/**
 * Sign-in affordance for discoverable passkeys, drawn like the provider rows so it reads as one
 * more way in rather than a separate mechanism.
 *
 * Mounting this also arms the browser's conditional (autofill) ceremony, which
 * is why it renders even while the button itself is busy.
 */
function PasskeySignIn({ enabled }: { enabled: boolean }) {
  const localize = useLocalize();
  const { signIn, isSigningIn } = usePasskeySignIn({ enabled });

  if (!enabled) {
    return null;
  }

  return (
    <Button
      type="button"
      variant="provider"
      size="auth"
      shape="soft"
      className="w-full"
      data-testid="passkey"
      onClick={() => void signIn()}
      disabled={isSigningIn}
      aria-busy={isSigningIn}
    >
      <span className="flex size-5 shrink-0 items-center justify-center">
        {isSigningIn ? (
          <Spinner className="size-5" aria-label={localize('com_ui_loading')} />
        ) : (
          <PasskeyIcon />
        )}
      </span>
      <span className="truncate">{localize('com_auth_passkey_login')}</span>
    </Button>
  );
}

export default React.memo(PasskeySignIn);
