import { ThemeSelector } from '@librechat/client';
import { TStartupConfig } from 'librechat-data-provider';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import { hasPublishedPolicies } from '~/utils/policies';
import { TranslationKeys, useLocalize } from '~/hooks';
import SocialLoginRender from './SocialLoginRender';
import { BlinkAnimation } from './BlinkAnimation';
import LegalConsent from './LegalConsent';
import { useAuthImage } from './image';
import { Banner } from '../Banners';
import Footer from './Footer';
import { cn } from '~/utils';

function AuthLayout({
  children,
  header,
  isFetching,
  startupConfig,
  startupConfigError,
  pathname,
  error,
  logoSrc = 'assets/logo.svg',
}: {
  children: React.ReactNode;
  header: React.ReactNode;
  isFetching: boolean;
  startupConfig: TStartupConfig | null | undefined;
  startupConfigError: unknown | null | undefined;
  pathname: string;
  error: TranslationKeys | null;
  logoSrc?: string;
}) {
  const localize = useLocalize();
  const brandTitle = startupConfig?.appTitle?.trim() || 'LibreChat';
  const logoAlt = localize('com_ui_logo', { 0: brandTitle });
  const {
    src: resolvedLogoSrc,
    showImage: showLogoImage,
    onError: handleLogoError,
  } = useAuthImage(logoSrc);

  const hasStartupConfigError = startupConfigError !== null && startupConfigError !== undefined;
  const isInitialLoading = isFetching && startupConfig == null;
  const isRegister = pathname.includes('register');
  const isLogin = !pathname.includes('2fa') && pathname.includes('login');
  const showsSocialLogin = isLogin || isRegister;
  /** Both ways in state it, rather than the layout guessing which of them can
   *  create an account. That guess is not available here: account creation
   *  also happens on a first provider sign-in, on a first LDAP sign-in through
   *  the ordinary form, and is gated server-side by ALLOW_SOCIAL_REGISTRATION,
   *  which the startup payload does not carry. The sentence is about
   *  continuing, which is what both screens do, and it names the same policies
   *  the footer bar linked, so a screen states them once. */
  const hasPolicies = hasPublishedPolicies(startupConfig);
  /** Registration states it under its own submit button, where it is read
   *  before the account is created rather than below however many provider
   *  buttons a deployment configured, and it keeps that form mounted once the
   *  config has loaded without error so a background refetch neither clears
   *  fields nor swaps the sentence for the footer bar. The login screen has no
   *  submit button of its own to sit under, so there the layout states it below
   *  the providers for as long as it knows the policies. */
  const registrationStatesConsent =
    isRegister && hasPolicies && !hasStartupConfigError && startupConfig != null;
  const statesConsentBelowProviders = isLogin && hasPolicies;
  /** The bar is dropped exactly when the sentence is on the screen, so a
   *  reader never meets both and never meets neither. */
  const statesConsent = registrationStatesConsent || statesConsentBelowProviders;
  const isTwoFactorSetup = pathname === '/login/2fa/setup';
  const renderRouteError = () => {
    if (error === 'com_auth_error_invalid_reset_token') {
      return (
        <ErrorMessage className="mt-4">
          {localize('com_auth_error_invalid_reset_token')}{' '}
          <a className="text-accent-primary font-semibold hover:underline" href="/forgot-password">
            {localize('com_auth_click_here')}
          </a>{' '}
          {localize('com_auth_to_try_again')}
        </ErrorMessage>
      );
    } else if (error != null && error) {
      return <ErrorMessage className="mt-4">{localize(error)}</ErrorMessage>;
    }
    return null;
  };

  return (
    <div className="bg-surface-primary relative flex min-h-screen flex-col">
      <Banner />
      <BlinkAnimation active={isInitialLoading}>
        <div className="mt-6 flex h-10 w-full items-center justify-center bg-cover px-4">
          {showLogoImage && resolvedLogoSrc != null ? (
            <img
              key={resolvedLogoSrc}
              src={resolvedLogoSrc}
              className="h-full w-full object-contain"
              alt={logoAlt}
              onError={handleLogoError}
            />
          ) : (
            <span
              role="img"
              aria-label={logoAlt}
              className="text-text-primary max-w-full truncate text-lg font-semibold tracking-tight select-none"
            >
              {brandTitle}
            </span>
          )}
        </div>
      </BlinkAnimation>
      <div className="absolute inset-s-0 bottom-0 md:m-4">
        <ThemeSelector />
      </div>

      <main className="flex grow flex-col items-center justify-start pt-8 pb-16 sm:pt-16">
        <div
          className={cn(
            'bg-surface-primary overflow-hidden px-6 py-4 sm:rounded-lg',
            isTwoFactorSetup ? 'w-11/12 max-w-lg' : 'w-authPageWidth max-w-full sm:max-w-md',
          )}
        >
          {hasStartupConfigError ? (
            <ErrorMessage className="mt-0">{localize('com_auth_error_login_server')}</ErrorMessage>
          ) : (
            header && (
              <h1 className="text-text-primary mb-4 text-center text-3xl font-semibold select-none">
                {header}
              </h1>
            )
          )}
          {children}
          {!hasStartupConfigError && renderRouteError()}
          {showsSocialLogin && (
            <SocialLoginRender startupConfig={startupConfig} showPasskey={isLogin} />
          )}
          {statesConsentBelowProviders && <LegalConsent startupConfig={startupConfig} />}
        </div>
      </main>
      {!statesConsent && <Footer startupConfig={startupConfig} />}
    </div>
  );
}

export default AuthLayout;
