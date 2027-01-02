import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorTypes, registerPage } from 'librechat-data-provider';
import { useOutletContext, useSearchParams, useLocation } from 'react-router-dom';
import {
  Alert,
  Button,
  Spinner,
  OpenIDIcon,
  InfoHoverCard,
  useToastContext,
} from '@librechat/client';
import type { TLoginLayoutContext } from '~/common';
import type { TranslationKeys } from '~/hooks';
import {
  getLoginError,
  isLogoutPending,
  persistRedirectToSession,
  requiresManualSignIn,
} from '~/utils';
import { manualLoginHref, peekPostLoginRedirect } from '~/utils/redirect';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import { useResendVerificationEmail } from '~/data-provider';
import SocialButton from '~/components/Auth/SocialButton';
import { useAuthContext } from '~/hooks/AuthContext';
import AuthStatus, { AuthSkeleton } from './Status';
import SocialLoginRender from './SocialLoginRender';
import { useAuthImage } from './image';
import { useLocalize } from '~/hooks';
import LoginForm from './LoginForm';

const linkClassName =
  'text-accent-primary hover:text-accent-primary-hover font-medium underline decoration-transparent underline-offset-2 transition-colors hover:decoration-current focus-visible:decoration-current';

/** Sends the verification email again to the address that was just refused as unverified. */
function Resend({ email, onSend }: { email: string; onSend: () => void }) {
  const localize = useLocalize();
  const resend = useResendVerificationEmail({ onMutate: onSend });
  return (
    <p className="text-text-secondary text-center text-sm">
      {localize('com_auth_email_verification_resend_prompt')}{' '}
      <Button
        type="button"
        variant="link-accent"
        size="bare"
        className="inline"
        disabled={resend.isLoading}
        onClick={() => resend.mutate({ email })}
      >
        {localize('com_auth_email_resend_link')}
      </Button>
    </p>
  );
}

interface LoginLocationState {
  redirect_to?: string;
  manualLogin?: boolean;
}

/** Error codes the server appends to the login redirect when an OAuth navigation is rejected. */
const oauthErrorKeys: Record<string, TranslationKeys> = {
  [ErrorTypes.AUTH_FAILED]: 'com_auth_error_oauth_failed',
  [ErrorTypes.AUTH_RATE_LIMITED]: 'com_auth_error_login_rl',
  [ErrorTypes.AUTH_BANNED]: 'com_auth_error_login_ban',
};

function Login() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { error, setError, login } = useAuthContext();
  const { startupConfig, isFetching } = useOutletContext<TLoginLayoutContext>();

  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const state = location.state as LoginLocationState | null;
  const disableAutoRedirect = searchParams.get('redirect') === 'false';

  /** A successful sign-in clears the browser preference before this page unmounts. */
  const [manual, setManual] = useState(
    () => disableAutoRedirect || state?.manualLogin || isLogoutPending() || requiresManualSignIn(),
  );

  useEffect(() => {
    const redirectTo = searchParams.get('redirect_to');
    if (redirectTo) {
      persistRedirectToSession(redirectTo);
    } else if (state?.redirect_to) {
      persistRedirectToSession(state.redirect_to);
    }

    const oauthError = searchParams?.get('error');
    /** `hasOwn` keeps an attacker-supplied `?error=toString` off the prototype chain. */
    const oauthErrorKey =
      oauthError != null && Object.hasOwn(oauthErrorKeys, oauthError)
        ? oauthErrorKeys[oauthError]
        : undefined;
    if (oauthErrorKey != null) {
      showToast({
        message: localize(oauthErrorKey),
        status: 'error',
      });
    }
    if (disableAutoRedirect || oauthErrorKey != null) {
      const newParams = new URLSearchParams(searchParams);
      if (oauthErrorKey != null) {
        newParams.delete('error');
      }
      if (disableAutoRedirect) {
        setManual(true);
        newParams.delete('redirect');
      }
      /** Config retry remounts Login on the same history entry. */
      setSearchParams(newParams, {
        replace: true,
        state: disableAutoRedirect ? { ...state, manualLogin: true } : state,
      });
    }
  }, [disableAutoRedirect, searchParams, setSearchParams, showToast, localize, state]);

  const {
    src: openidImageSrc,
    showImage: showOpenIdImage,
    onError: handleOpenIdImageError,
  } = useAuthImage(startupConfig?.openidImageUrl);

  const renderOpenIdIcon = useCallback(
    () =>
      showOpenIdImage && openidImageSrc != null ? (
        <img
          key={openidImageSrc}
          src={openidImageSrc}
          alt=""
          aria-hidden="true"
          className="h-5 w-5 shrink-0 object-contain"
          onError={handleOpenIdImageError}
        />
      ) : (
        <OpenIDIcon />
      ),
    [openidImageSrc, showOpenIdImage, handleOpenIdImageError],
  );

  const autoOpenId =
    startupConfig?.openidLoginEnabled &&
    startupConfig?.openidAutoRedirect &&
    startupConfig?.serverDomain;
  const shouldAutoRedirect =
    autoOpenId &&
    !disableAutoRedirect &&
    !manual &&
    !state?.manualLogin &&
    !isLogoutPending() &&
    !requiresManualSignIn();

  useEffect(() => {
    if (shouldAutoRedirect) {
      if (isLogoutPending() || requiresManualSignIn()) {
        setManual(true);
        return;
      }
      console.log('Auto-redirecting to OpenID provider...');
      window.location.href = `${startupConfig.serverDomain}/oauth/openid`;
    } else if (startupConfig != null) {
      /** A config refresh must not interrupt a sign-in already offered on this page. */
      setManual(true);
    }
  }, [shouldAutoRedirect, startupConfig]);

  /** The address the last attempt signed in with, for resending its verification email. */
  const submitted = useRef<string | undefined>(undefined);

  if (shouldAutoRedirect) {
    return (
      <AuthStatus
        brand
        title={localize('com_ui_redirecting_to_provider', { 0: startupConfig.openidLabel })}
      >
        <Spinner className="size-5" aria-label={localize('com_ui_loading')} />
        <div className="mt-6 flex w-full flex-col items-center gap-6">
          <SocialButton
            key="openid"
            enabled={startupConfig.openidLoginEnabled}
            serverDomain={startupConfig.serverDomain}
            oauthPath="openid"
            Icon={renderOpenIdIcon}
            label={startupConfig.openidLabel}
            id="openid"
          />
          <a href={manualLoginHref(peekPostLoginRedirect(searchParams))} className={linkClassName}>
            {localize('com_auth_other_ways')}
          </a>
        </div>
      </AuthStatus>
    );
  }

  if (startupConfig == null && isFetching) {
    return <AuthSkeleton />;
  }

  const notice = () => {
    if (error == null) {
      return null;
    }
    const key = getLoginError(error);
    if (key === 'com_auth_error_login_unverified') {
      return (
        <div className="flex flex-col gap-3">
          <Alert variant="warning">{localize(key)}</Alert>
          {submitted.current != null && submitted.current !== '' && (
            <Resend email={submitted.current} onSend={() => setError(undefined)} />
          )}
        </div>
      );
    }
    if (key === 'com_auth_error_login_ban') {
      return (
        <ErrorMessage>
          <span className="flex items-center justify-between gap-2">
            {localize(key)}
            <InfoHoverCard icon="info" text={localize('com_auth_error_login_ban_detail')} />
          </span>
        </ErrorMessage>
      );
    }
    const credentials =
      key === 'com_auth_error_login' && startupConfig?.ldap?.username === true
        ? 'com_auth_error_login_username'
        : key;
    return <ErrorMessage>{localize(credentials)}</ErrorMessage>;
  };

  return (
    <div className="flex w-full flex-col gap-5">
      {notice()}
      {startupConfig?.emailLoginEnabled === true && (
        <LoginForm
          onSubmit={(data) => {
            submitted.current = data.email;
            return login(data);
          }}
          startupConfig={startupConfig}
          error={error}
        />
      )}
      <SocialLoginRender
        startupConfig={startupConfig}
        includeOpenId={!!autoOpenId}
        hasForm={startupConfig?.emailLoginEnabled}
        showPasskey
      />
      {startupConfig?.registrationEnabled === true && (
        <p className="text-text-secondary mt-3 text-center text-sm">
          {localize('com_auth_no_account')}{' '}
          <a href={registerPage()} className={linkClassName}>
            {localize('com_auth_sign_up')}
          </a>
        </p>
      )}
    </div>
  );
}

export default Login;
