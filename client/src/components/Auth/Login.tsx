import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorTypes, registerPage } from 'librechat-data-provider';
import { useOutletContext, useSearchParams, useLocation } from 'react-router-dom';
import {
  Alert,
  Button,
  Spinner,
  OGDialog,
  OpenIDIcon,
  InfoHoverCard,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import type { TLoginLayoutContext } from '~/common';
import type { TranslationKeys } from '~/hooks';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import { getLoginError, persistRedirectToSession } from '~/utils';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import { useResendVerificationEmail } from '~/data-provider';
import SocialButton from '~/components/Auth/SocialButton';
import { hasPublishedPolicies } from '~/utils/policies';
import { useAuthContext } from '~/hooks/AuthContext';
import AuthStatus, { AuthSkeleton } from './Status';
import SocialLoginRender from './SocialLoginRender';
import { withBasePath } from '~/utils/redirect';
import { useAuthImage } from './image';
import { useLocalize } from '~/hooks';
import LoginForm from './LoginForm';
import Footer from './Footer';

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
}

/** Error codes the server appends to the login redirect when an OAuth navigation is rejected. */
const oauthErrorKeys: Record<string, TranslationKeys> = {
  [ErrorTypes.AUTH_FAILED]: 'com_auth_error_oauth_failed',
  [ErrorTypes.AUTH_RATE_LIMITED]: 'com_auth_error_login_rl',
  [ErrorTypes.AUTH_BANNED]: 'com_auth_error_login_ban',
};

/** `hasOwn` keeps an attacker-supplied `?error=toString` off the prototype chain. */
const getOauthErrorKey = (code: string | null): TranslationKeys | undefined =>
  code != null && Object.hasOwn(oauthErrorKeys, code) ? oauthErrorKeys[code] : undefined;

function Login() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { error, setError, login } = useAuthContext();
  const { startupConfig, isFetching } = useOutletContext<TLoginLayoutContext>();

  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const disableAutoRedirect = searchParams.get('redirect') === 'false';

  const [isAutoRedirectDisabled, setIsAutoRedirectDisabled] = useState(disableAutoRedirect);
  const handledSearchParamsRef = useRef<URLSearchParams | null>(null);

  useEffect(() => {
    const redirectTo = searchParams.get('redirect_to');
    if (redirectTo) {
      persistRedirectToSession(redirectTo);
    } else {
      const state = location.state as LoginLocationState | null;
      if (state?.redirect_to) {
        persistRedirectToSession(state.redirect_to);
      }
    }

    /** A new `localize` re-runs this effect on the same params; each error is shown once. */
    if (handledSearchParamsRef.current === searchParams) {
      return;
    }
    handledSearchParamsRef.current = searchParams;

    const oauthErrorKey = getOauthErrorKey(searchParams.get('error'));
    if (oauthErrorKey != null) {
      showToast({
        message: localize(oauthErrorKey),
        status: 'error',
      });
      const newParams = new URLSearchParams(searchParams);
      newParams.delete('error');
      newParams.delete('redirect');
      setSearchParams(newParams, { replace: true });
    }
  }, [searchParams, setSearchParams, showToast, localize, location.state]);

  useEffect(() => {
    if (disableAutoRedirect) {
      setIsAutoRedirectDisabled(true);
      /** The error cleanup strips `redirect` itself; writing this snapshot would restore `error`. */
      if (getOauthErrorKey(searchParams.get('error')) != null) {
        return;
      }
      const newParams = new URLSearchParams(searchParams);
      newParams.delete('redirect');
      setSearchParams(newParams, { replace: true });
    }
  }, [disableAutoRedirect, searchParams, setSearchParams]);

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

  const shouldAutoRedirect =
    startupConfig?.openidLoginEnabled &&
    startupConfig?.openidAutoRedirect &&
    startupConfig?.serverDomain &&
    !isAutoRedirectDisabled;

  const terms = startupConfig?.interface?.termsOfService;
  const requiresConsent =
    shouldAutoRedirect && (terms?.modalAcceptance === true || hasPublishedPolicies(startupConfig));

  useEffect(() => {
    if (shouldAutoRedirect && !requiresConsent) {
      console.log('Auto-redirecting to OpenID provider...');
      window.location.href = `${startupConfig.serverDomain}/oauth/openid`;
    }
  }, [shouldAutoRedirect, requiresConsent, startupConfig]);

  /** The address the last attempt signed in with, for resending its verification email. */
  const submitted = useRef<string | undefined>(undefined);

  if (shouldAutoRedirect && !requiresConsent) {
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
          <a href={withBasePath('/login?redirect=false')} className={linkClassName}>
            {localize('com_auth_other_ways')}
          </a>
        </div>
      </AuthStatus>
    );
  }

  if (startupConfig == null && isFetching) {
    return <AuthSkeleton />;
  }

  const content = terms?.modalAcceptance === true ? terms.modalContent : undefined;
  const termsText = Array.isArray(content) ? content.join('\n') : content;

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
      {requiresConsent && (
        <OGDialog open onOpenChange={(open) => !open && setIsAutoRedirectDisabled(true)}>
          <OGDialogTemplate
            size="roomy"
            title={
              termsText
                ? terms?.modalTitle || localize('com_ui_terms_of_service')
                : localize('com_auth_sign_in')
            }
            className="max-w-md"
            showCancelButton={false}
            description={
              termsText
                ? undefined
                : localize('com_auth_openid_review_policy', {
                    0: startupConfig.openidLabel || 'OpenID',
                  })
            }
            main={
              <>
                {termsText && (
                  <section
                    className="text-text-secondary max-h-50 overflow-y-auto mask-b-from-75% pb-4 text-sm leading-5.25"
                    tabIndex={0}
                    aria-label={terms?.modalTitle || localize('com_ui_terms_of_service')}
                  >
                    <MarkdownLite content={termsText} />
                  </section>
                )}
                <Footer startupConfig={startupConfig} />
              </>
            }
            buttons={
              <>
                <Button
                  variant="outline"
                  size="auth"
                  shape="soft"
                  onClick={() => setIsAutoRedirectDisabled(true)}
                >
                  {localize('com_auth_terms_decline')}
                </Button>
                <Button
                  variant="submit"
                  size="auth"
                  shape="soft"
                  onClick={() => {
                    window.location.href = `${startupConfig.serverDomain}/oauth/openid`;
                  }}
                >
                  {localize('com_auth_terms_accept')}
                </Button>
              </>
            }
          />
        </OGDialog>
      )}
    </div>
  );
}

export default Login;
