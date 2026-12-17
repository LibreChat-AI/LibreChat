import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { CloudOff } from 'lucide-react';
import { Button, Skeleton } from '@librechat/client';
import { TStartupConfig } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import AuthStatus, { AuthHeadContext, AuthTitle } from './Status';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import { hasPublishedPolicies } from '~/utils/policies';
import { TranslationKeys, useLocalize } from '~/hooks';
import SocialLoginRender from './SocialLoginRender';
import { withBasePath } from '~/utils/redirect';
import Logo from '~/components/Brand/Logo';
import LegalConsent from './LegalConsent';
import { Banner } from '../Banners';
import AuthShell from './Shell';
import Footer from './Footer';

/** Rem height each screen settles at with the default theme and no providers, passkeys or policy
 *  links, logo and heading included. The card is placed from a settled height and the viewport,
 *  never from its live one: `justify-center` moves it whenever that height changes (the form
 *  mounting once `/api/config` resolves, an error mounting below it), which shifted the heading by
 *  up to 260px. This table places it until the config has loaded. Screens match in order, and
 *  sign-in, which the two-factor code screen matches, is the default. */
const SETTLED: ReadonlyArray<readonly [string, number]> = [
  ['2fa/setup', 29.5],
  ['register', 42],
  ['forgot-password', 21],
  ['reset-password', 23.25],
];
const DEFAULT_REM = 27;
/** Screens that render without the startup config, so a config that fails to load leaves them up
 *  instead of replacing them with the retry screen. */
const STANDALONE = ['2fa', 'reset-password'];
/** What the table cannot know (provider and passkey buttons, a consent sentence, a deployment
 *  without the email form) is in the card the loaded config renders, so that card is measured once,
 *  as it mounts, and placed from its own height. A card within this many rem of its table keeps the
 *  table: that is how far a screen drifts with the viewport width, and moving the heading for it
 *  would only make it twitch when the config lands. */
const NOISE_REM = 2.5;

function AuthLayout({
  children,
  header,
  description,
  isFetching,
  startupConfig,
  startupConfigError,
  pathname,
  error,
  onRetry,
}: {
  children: ReactNode;
  header: ReactNode;
  description?: ReactNode;
  isFetching: boolean;
  startupConfig: TStartupConfig | null | undefined;
  startupConfigError: unknown | null | undefined;
  pathname: string;
  error: TranslationKeys | null;
  /** Asks for the config again after it failed to load. */
  onRetry?: () => void;
}) {
  const localize = useLocalize();
  const cardRef = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState<number | null>(null);
  /** How many mounted screens draw a head of their own; the layout's returns when none does. */
  const [ownHeads, setOwnHeads] = useState(0);
  const hideHead = useCallback(
    (hidden: boolean) => setOwnHeads((count) => Math.max(0, count + (hidden ? 1 : -1))),
    [],
  );
  const headHidden = ownHeads > 0;
  const hasStartupConfigError = startupConfigError !== null && startupConfigError !== undefined;
  const blocked =
    hasStartupConfigError &&
    startupConfig == null &&
    !STANDALONE.some((screen) => pathname.includes(screen));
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
  const statesConsentBelowProviders = isLogin && hasPolicies && !hasStartupConfigError;
  /** The bar is dropped exactly when the sentence is on the screen, so a
   *  reader never meets both and never meets neither. */
  const statesConsent = registrationStatesConsent || statesConsentBelowProviders;
  const table = SETTLED.find(([screen]) => pathname.includes(screen))?.[1] ?? DEFAULT_REM;
  const settled = measured != null && Math.abs(measured - table) > NOISE_REM ? measured : table;
  const top = `max(2rem, calc((100svh - ${settled}rem) / 2))`;
  /** Loaded, or settled on the screen that says it could not load. */
  const isSettled = startupConfig != null || hasStartupConfigError;
  /** Before paint, so the first frame with the loaded card is already centered. It is read when the
   *  screen changes, the config first settles, or a status screen takes the place of the heading, and
   *  not followed afterwards: a refetch, or an error
   *  mounting below the form, must not move the heading. */
  useLayoutEffect(() => {
    const height = cardRef.current?.getBoundingClientRect().height ?? 0;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    setMeasured(isSettled && height > 0 ? height / rem : null);
  }, [pathname, isSettled, headHidden]);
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

  const renderCard = () => {
    /** Only a screen that needs a config it does not have is replaced: a background refetch that
     *  fails keeps the form, and whatever the user typed, on screen. */
    if (blocked) {
      return (
        <AuthStatus
          icon={CloudOff}
          title={localize('com_auth_error_server_unreachable')}
          description={localize('com_auth_try_again_moment')}
        >
          {onRetry && (
            <Button
              type="button"
              variant="submit"
              shape="soft"
              size="auth"
              className="w-full"
              disabled={isFetching}
              onClick={onRetry}
            >
              {localize('com_auth_try_again')}
            </Button>
          )}
        </AuthStatus>
      );
    }
    return (
      <>
        {!headHidden && (
          <div className="flex w-full flex-col items-center gap-5">
            <div className="flex h-10 w-full items-center justify-center">
              <Logo className="h-full w-full" titleFallback />
            </div>
            {header != null && header !== '' ? (
              <AuthTitle title={header} description={description} />
            ) : (
              isInitialLoading && <Skeleton className="h-7 w-55 rounded-xl" aria-hidden="true" />
            )}
          </div>
        )}
        <div className="flex w-full flex-col">
          {children}
          {renderRouteError()}
          {showsSocialLogin && (
            <SocialLoginRender startupConfig={startupConfig} showPasskey={isLogin} />
          )}
          {statesConsentBelowProviders && <LegalConsent startupConfig={startupConfig} />}
        </div>
      </>
    );
  };

  return (
    <AuthHeadContext.Provider value={hideHead}>
      <AuthShell
        ref={cardRef}
        top={top}
        banner={<Banner />}
        footer={!statesConsent && <Footer startupConfig={startupConfig} />}
      >
        {renderCard()}
      </AuthShell>
    </AuthHeadContext.Provider>
  );
}

export default AuthLayout;
