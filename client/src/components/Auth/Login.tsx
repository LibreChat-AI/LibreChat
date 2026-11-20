import { useCallback, useEffect, useState } from 'react';
import { useOutletContext, useSearchParams, useLocation } from 'react-router-dom';
import { Button, OGDialog, OGDialogTemplate, OpenIDIcon, useToastContext } from '@librechat/client';
import {
  ErrorTypes,
  registerPage,
  OPENID_LOGIN_EXPIRED,
  OPENID_SESSION_ENDED,
  OPENID_SESSION_ID_MISSING,
  AUTH_SESSION_CHECK_UNAVAILABLE,
} from 'librechat-data-provider';
import type { TLoginLayoutContext } from '~/common';
import type { TranslationKeys } from '~/hooks';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import { getLoginError, persistRedirectToSession } from '~/utils';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import SocialButton from '~/components/Auth/SocialButton';
import { hasPublishedPolicies } from '~/utils/policies';
import { useAuthContext } from '~/hooks/AuthContext';
import { useAuthImage } from './image';
import { useLocalize } from '~/hooks';
import LoginForm from './LoginForm';
import Footer from './Footer';

interface LoginLocationState {
  redirect_to?: string;
}

/** Error codes the server appends to the login redirect when an OAuth navigation is rejected. */
const oauthErrorKeys: Record<string, TranslationKeys> = {
  [ErrorTypes.AUTH_FAILED]: 'com_auth_error_oauth_failed',
  [ErrorTypes.AUTH_RATE_LIMITED]: 'com_auth_error_login_rl',
  [ErrorTypes.AUTH_BANNED]: 'com_auth_error_login_ban',
  [OPENID_LOGIN_EXPIRED]: 'com_auth_openid_login_expired',
  [OPENID_SESSION_ENDED]: 'com_auth_openid_session_ended',
  [OPENID_SESSION_ID_MISSING]: 'com_auth_openid_session_id_missing',
  [AUTH_SESSION_CHECK_UNAVAILABLE]: 'com_auth_session_check_unavailable_login',
};

function Login() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { error, setError, login } = useAuthContext();
  const { startupConfig } = useOutletContext<TLoginLayoutContext>();

  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const disableAutoRedirect = searchParams.get('redirect') === 'false';

  const [isAutoRedirectDisabled, setIsAutoRedirectDisabled] = useState(disableAutoRedirect);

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
      const newParams = new URLSearchParams(searchParams);
      newParams.delete('error');
      setSearchParams(newParams, { replace: true });
    }
  }, [searchParams, setSearchParams, showToast, localize, location.state]);

  useEffect(() => {
    if (disableAutoRedirect) {
      setIsAutoRedirectDisabled(true);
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

  if (requiresConsent) {
    return (
      <OGDialog open onOpenChange={(open) => !open && setIsAutoRedirectDisabled(true)}>
        <OGDialogTemplate
          title={localize('com_auth_sign_in')}
          className="w-11/12 max-w-md"
          showCancelButton={false}
          description={localize('com_auth_openid_review_policy', {
            0: startupConfig.openidLabel || 'OpenID',
          })}
          main={
            <>
              {terms?.modalAcceptance && terms.modalContent && (
                <section
                  className="max-h-[45vh] overflow-auto"
                  tabIndex={0}
                  aria-label={terms.modalTitle || localize('com_ui_terms_of_service')}
                >
                  <MarkdownLite
                    content={
                      Array.isArray(terms.modalContent)
                        ? terms.modalContent.join('\n')
                        : terms.modalContent
                    }
                  />
                </section>
              )}
              <Footer startupConfig={startupConfig} />
            </>
          }
          buttons={
            <>
              <Button variant="outline" onClick={() => setIsAutoRedirectDisabled(true)}>
                {localize('com_ui_decline')}
              </Button>
              <Button
                onClick={() => {
                  window.location.href = `${startupConfig.serverDomain}/oauth/openid`;
                }}
              >
                {localize('com_ui_continue')}
              </Button>
            </>
          }
        />
      </OGDialog>
    );
  }

  if (shouldAutoRedirect) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center p-4">
        <p className="text-lg font-semibold">
          {localize('com_ui_redirecting_to_provider', { 0: startupConfig.openidLabel })}
        </p>
        <div className="mt-4">
          <SocialButton
            key="openid"
            enabled={startupConfig.openidLoginEnabled}
            serverDomain={startupConfig.serverDomain}
            oauthPath="openid"
            Icon={renderOpenIdIcon}
            label={startupConfig.openidLabel}
            id="openid"
          />
        </div>
      </div>
    );
  }

  return (
    <>
      {startupConfig?.emailLoginEnabled === true && (
        <LoginForm
          onSubmit={login}
          startupConfig={startupConfig}
          error={error}
          setError={setError}
        />
      )}
      {error != null && (
        <ErrorMessage className="mt-4">{localize(getLoginError(error))}</ErrorMessage>
      )}
      {startupConfig?.registrationEnabled === true && (
        <p className="text-text-secondary my-4 text-center text-sm font-light">
          {' '}
          {localize('com_auth_no_account')}{' '}
          <a
            href={registerPage()}
            className="text-accent-primary hover:text-accent-primary-hover hover:decoration-accent-primary-hover focus:text-accent-primary-hover focus:decoration-accent-primary-hover inline-flex p-1 text-sm font-medium underline decoration-transparent transition-colors duration-200"
          >
            {localize('com_auth_sign_up')}
          </a>
        </p>
      )}
    </>
  );
}

export default Login;
