import { useLayoutEffect, useRef, useState } from 'react';
import { ThemeSelector } from '@librechat/client';
import { TStartupConfig } from 'librechat-data-provider';
import type { CSSProperties } from 'react';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import { hasPublishedPolicies } from '~/utils/policies';
import { TranslationKeys, useLocalize } from '~/hooks';
import SocialLoginRender from './SocialLoginRender';
import { BlinkAnimation } from './BlinkAnimation';
import { withBasePath } from '~/utils/redirect';
import Logo from '~/components/Brand/Logo';
import LegalConsent from './LegalConsent';
import { Banner } from '../Banners';
import Footer from './Footer';
import { cn } from '~/utils';

/** Rem height each screen settles at with the default theme and no providers, passkeys or policy
 *  links. The card is placed from a settled height and the viewport, never from its live one:
 *  `justify-center` moves it whenever that height changes (the form mounting once `/api/config`
 *  resolves, an error mounting below it), which shifted the heading by up to 260px. This table
 *  places it until the config has loaded. Screens match in order, and sign-in is the default. */
const SETTLED: ReadonlyArray<readonly [string, number]> = [
  ['2fa/setup', 27.5],
  ['login/2fa', 18.5],
  ['register', 36],
  ['forgot-password', 17],
  ['reset-password', 18.75],
];
const DEFAULT_REM = 22.5;
/** The logo slot (`mt-6` and `h-10`) and the footer margins (`m-4`) around the card. */
const CHROME_REM = 6;
/** What the table cannot know (provider and passkey buttons, a consent sentence, a deployment
 *  without the email form) is in the card the loaded config renders, so that card is measured once,
 *  as it mounts, and placed from its own height. A card within this many rem of its table keeps the
 *  table: that is how far a screen drifts with the viewport width, and moving the heading for it
 *  would only make it twitch when the config lands. */
const NOISE_REM = 2.5;

function AuthLayout({
  children,
  header,
  isFetching,
  startupConfig,
  startupConfigError,
  pathname,
  error,
}: {
  children: React.ReactNode;
  header: React.ReactNode;
  isFetching: boolean;
  startupConfig: TStartupConfig | null | undefined;
  startupConfigError: unknown | null | undefined;
  pathname: string;
  error: TranslationKeys | null;
}) {
  const localize = useLocalize();
  const cardRef = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState<number | null>(null);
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
  const table = SETTLED.find(([screen]) => pathname.includes(screen))?.[1] ?? DEFAULT_REM;
  const settled = measured != null && Math.abs(measured - table) > NOISE_REM ? measured : table;
  const offset = `max(2rem, calc((100svh - ${CHROME_REM + settled}rem) / 2))`;
  const isLoaded = startupConfig != null;
  /** Before paint, so the first frame with the loaded card is already centered. It is read when the
   *  screen changes or the config first loads and not followed afterwards: a refetch, or an error
   *  mounting below the form, must not move the heading. */
  useLayoutEffect(() => {
    const height = cardRef.current?.getBoundingClientRect().height ?? 0;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    setMeasured(isLoaded && height > 0 ? height / rem : null);
  }, [pathname, isLoaded]);
  const renderRouteError = () => {
    if (error === 'com_auth_error_invalid_reset_token') {
      return (
        <ErrorMessage className="mt-4">
          {localize('com_auth_error_invalid_reset_token')}{' '}
          <a
            className="text-accent-primary font-semibold hover:underline"
            href={withBasePath('/forgot-password')}
          >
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
          <Logo className="h-full w-full" titleFallback />
        </div>
      </BlinkAnimation>
      <div className="absolute inset-s-0 bottom-0 md:m-4">
        <ThemeSelector />
      </div>

      <main
        className="flex grow flex-col items-center justify-start pt-(--auth-top) pb-16"
        style={{ '--auth-top': offset } as CSSProperties}
      >
        <div
          ref={cardRef}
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
