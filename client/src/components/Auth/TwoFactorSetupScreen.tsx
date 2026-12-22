import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { REGEXP_ONLY_DIGITS } from 'input-otp';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button, InputOTP, InputOTPSlot, InputOTPGroup, useToastContext } from '@librechat/client';
import {
  readTwoFactorSetupToken,
  clearTwoFactorSetupToken,
  subscribeTwoFactorSetupToken,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useAcknowledgeTwoFactorSetupMutation,
  useCancelTwoFactorSetupMutation,
  useConfirmTwoFactorSetupMutation,
  useEnableTwoFactorSetupMutation,
  useFinalizeTwoFactorSetupMutation,
} from '~/data-provider';
import { isCredentialRetirementIncomplete } from '~/components/Nav/SettingsTabs/Account/errors';
import AuthStatus, { AuthTitle, useHideAuthHead } from './Status';
import { isSafeRedirect, waitForLogoutRetry } from '~/utils';
import { useAuthContext, useLocalize } from '~/hooks';
import { ErrorMessage } from './ErrorMessage';
import Secret from './Secret';
import Steps from './Steps';

type SetupPhaseName = 'setup' | 'qr' | 'verify' | 'backup';

const getSecret = (otpauthUrl: string): string => {
  const value = otpauthUrl.match(/[?&]secret=([^&]+)/)?.[1];
  return value ? decodeURIComponent(value) : '';
};

const getResponseStatus = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | undefined)?.response?.status;

/**
 * Every setup route gates on the enforcement policy and on the ban list before it reaches a
 * controller, and both answer 403. Either way the flow is retired rather than merely rejected, so
 * no phase can make progress and a reload would only replay it. Rate limiting answers 429 and a
 * wrong or spent code answers 400, so neither retryable state is caught here.
 */
const isRetiredSetupFlow = (error: unknown): boolean => getResponseStatus(error) === 403;

const isExpiredSetupCredential = (error: unknown): boolean =>
  getResponseStatus(error) === 401 || isRetiredSetupFlow(error);

/**
 * Acknowledgement and finalization nonces are single-use and answer 400 once consumed, so a lost
 * response leaves the screen replaying a credential the server can never accept again. Spent and
 * expired both have to land somewhere the user can act from rather than on an endless retry.
 */
const isSpentTransitionCredential = (error: unknown): boolean => {
  const status = getResponseStatus(error);
  return status === 400 || status === 401 || isRetiredSetupFlow(error);
};

const STEP: Record<SetupPhaseName, number> = { setup: 1, qr: 1, verify: 2, backup: 3 };

const TwoFactorSetupScreen: React.FC = React.memo(() => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { completeAuthentication } = useAuthContext();
  const phaseRef = useRef<HTMLDivElement>(null);
  useHideAuthHead();
  /**
   * Read at mount and adopted later only while empty: the credential arrives out of band rather
   * than in the query string, a refresh on this route can hand one off after the screen rendered,
   * and consuming it on completion must not flip the screen to the expired state mid-navigation.
   */
  const [tempToken, setTempToken] = useState(readTwoFactorSetupToken);
  const [phase, setPhase] = useState<SetupPhaseName>('setup');
  const [secret, setSecret] = useState('');
  const [otpauthUrl, setOtpauthUrl] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [verificationToken, setVerificationToken] = useState('');
  const [acknowledgementToken, setAcknowledgementToken] = useState('');
  const [finalizationToken, setFinalizationToken] = useState('');
  const [downloaded, setDownloaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { mutate: enableSetup, isLoading: isGenerating } = useEnableTwoFactorSetupMutation();
  const { mutate: confirmSetup, isLoading: isVerifying } = useConfirmTwoFactorSetupMutation();
  const { mutate: acknowledgeSetup, isLoading: isAcknowledging } =
    useAcknowledgeTwoFactorSetupMutation();
  const { mutate: finalizeSetup, isLoading: isFinalizing } = useFinalizeTwoFactorSetupMutation();
  const { mutate: cancelSetup, isLoading: isCancelling } = useCancelTwoFactorSetupMutation();
  /** True while the finalize request waits for a logout retry in flight. */
  const [isWaiting, setIsWaiting] = useState(false);
  /**
   * A commit racing the sign-out could hand back a session after the cookies were cleared, so each
   * side waits for the other: the control is disabled while a setup request is in flight, and the
   * setup actions do nothing while the sign-out is.
   */
  const isBusy =
    isGenerating || isVerifying || isAcknowledging || isWaiting || isFinalizing || isCancelling;
  const redirectTo = searchParams.get('redirect_to');
  const restartLoginPath =
    redirectTo && isSafeRedirect(redirectTo)
      ? `/login?redirect_to=${encodeURIComponent(redirectTo)}`
      : '/login';

  useEffect(() => {
    phaseRef.current?.focus();
  }, [phase]);

  useEffect(() => {
    const adoptToken = () => setTempToken((current) => current || readTwoFactorSetupToken());
    const unsubscribe = subscribeTwoFactorSetupToken(adoptToken);
    adoptToken();
    return unsubscribe;
  }, []);

  const restartLogin = useCallback(() => {
    clearTwoFactorSetupToken();
    navigate(restartLoginPath, { replace: true });
  }, [navigate, restartLoginPath]);

  const restartLoginWhenExpired = useCallback(
    (mutationError: unknown): boolean => {
      if (!isExpiredSetupCredential(mutationError)) {
        return false;
      }
      restartLogin();
      return true;
    },
    [restartLogin],
  );

  const restartLoginWhenSpent = useCallback(
    (mutationError: unknown): boolean => {
      if (!isSpentTransitionCredential(mutationError)) {
        return false;
      }
      restartLogin();
      return true;
    },
    [restartLogin],
  );

  /**
   * Leaving is a server round trip, not just a navigation: the refresh session this browser still
   * holds would hand the user straight back to setup on the next visit to the login page. The
   * credential that proves who is leaving is the setup token, because a user in setup holds no
   * access token to sign out with. Navigating waits for the server, so a failed sign-out is
   * reported instead of leaving a live session behind a login screen.
   */
  const handleBackToLogin = useCallback(() => {
    setError(null);
    cancelSetup(
      { tempToken },
      {
        onSuccess: restartLogin,
        onError: (mutationError) => {
          if (!restartLoginWhenExpired(mutationError)) {
            setError(localize('com_auth_two_factor_setup_cancel_error'));
          }
        },
      },
    );
  }, [cancelSetup, localize, restartLogin, restartLoginWhenExpired, tempToken]);

  const handleGenerate = useCallback(() => {
    if (isCancelling) {
      return;
    }

    setError(null);
    enableSetup(
      { tempToken },
      {
        onSuccess: (data) => {
          setOtpauthUrl(data.otpauthUrl);
          setSecret(getSecret(data.otpauthUrl));
          setBackupCodes(data.backupCodes);
          setPhase('qr');
        },
        onError: (mutationError) => {
          if (!restartLoginWhenExpired(mutationError)) {
            setError(localize('com_auth_two_factor_setup_expired'));
          }
        },
      },
    );
  }, [enableSetup, isCancelling, localize, restartLoginWhenExpired, tempToken]);

  const handleVerify = useCallback(() => {
    if (isCancelling || verificationToken.length !== 6) {
      return;
    }

    setError(null);
    confirmSetup(
      { tempToken, token: verificationToken },
      {
        onSuccess: (data) => {
          if (!data.acknowledgementToken || !data.backupCodes.length) {
            setError(localize('com_ui_2fa_invalid'));
            return;
          }
          setBackupCodes(data.backupCodes);
          setAcknowledgementToken(data.acknowledgementToken);
          /** Confirming again rotates the codes server-side, retiring any earlier credential. */
          setFinalizationToken('');
          setDownloaded(false);
          setPhase('backup');
        },
        onError: (mutationError) => {
          if (!restartLoginWhenExpired(mutationError)) {
            setError(localize('com_ui_2fa_invalid'));
          }
        },
      },
    );
  }, [confirmSetup, isCancelling, localize, restartLoginWhenExpired, tempToken, verificationToken]);

  const handleDownload = useCallback(() => {
    if (!backupCodes.length) {
      return;
    }

    const blob = new Blob([backupCodes.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'backup-codes.txt';
    anchor.click();
    URL.revokeObjectURL(url);
    setDownloaded(true);
  }, [backupCodes]);

  const runFinalize = useCallback(
    async (token: string) => {
      /** A late logout retry response would clear the session cookies this sign-in sets. */
      const wait = waitForLogoutRetry();
      if (wait) {
        setIsWaiting(true);
        await wait;
        setIsWaiting(false);
      }
      finalizeSetup(
        { finalizationToken: token },
        {
          onSuccess: ({ token: authToken, user }) => completeAuthentication(authToken, user),
          onError: (mutationError) => {
            /** Enrollment committed but handed back no session: sign in with the new factor. */
            if (isCredentialRetirementIncomplete(mutationError)) {
              /** The toast outlives the navigation, so the login screen still says what happened. */
              showToast({
                message: localize('com_auth_two_factor_setup_sessions_incomplete'),
                status: 'warning',
              });
              restartLogin();
              return;
            }
            if (!restartLoginWhenSpent(mutationError)) {
              setError(localize('com_auth_two_factor_setup_finalize_error'));
            }
          },
        },
      );
    },
    [
      completeAuthentication,
      finalizeSetup,
      localize,
      restartLogin,
      restartLoginWhenSpent,
      showToast,
    ],
  );

  const handleComplete = useCallback(() => {
    if (isCancelling) {
      return;
    }

    setError(null);
    /** Acknowledgement nonces are single-use, so a retry reuses the finalization credential. */
    if (finalizationToken) {
      void runFinalize(finalizationToken);
      return;
    }
    if (!acknowledgementToken) {
      return;
    }

    acknowledgeSetup(
      { acknowledgementToken },
      {
        onSuccess: ({ finalizationToken: issuedToken }) => {
          setFinalizationToken(issuedToken);
          void runFinalize(issuedToken);
        },
        onError: (mutationError) => {
          if (!restartLoginWhenSpent(mutationError)) {
            setError(localize('com_auth_two_factor_setup_finalize_error'));
          }
        },
      },
    );
  }, [
    acknowledgementToken,
    acknowledgeSetup,
    finalizationToken,
    isCancelling,
    localize,
    restartLoginWhenSpent,
    runFinalize,
  ]);

  /**
   * The layout hides the sign-in controls on every setup path, so without this action a screen that
   * lost its credential has nowhere to go: the message tells the user to return to sign in and the
   * page offers no way to do it. Reloading only replays the same empty state.
   */
  if (!tempToken) {
    return (
      <AuthStatus
        icon={Clock}
        title={localize('com_auth_link_expired')}
        description={localize('com_auth_two_factor_setup_expired')}
      >
        <Button
          type="button"
          variant="submit"
          shape="soft"
          size="auth"
          className="w-full"
          onClick={restartLogin}
        >
          {localize('com_auth_back_to_sign_in')}
        </Button>
      </AuthStatus>
    );
  }

  const step = STEP[phase];
  const heading: Record<SetupPhaseName, [TranslationKeys, TranslationKeys]> = {
    setup: ['com_auth_two_factor_setup_title', 'com_auth_two_factor_setup_description'],
    qr: ['com_auth_two_factor_setup_title', 'com_auth_two_factor_setup_description'],
    verify: ['com_auth_two_factor_setup_code_title', 'com_auth_two_factor_description'],
    backup: [
      'com_auth_two_factor_setup_codes_title',
      'com_auth_two_factor_setup_codes_description',
    ],
  };
  const [title, description] = heading[phase];

  const action = (label: TranslationKeys, onClick: () => void, disabled: boolean) => (
    <Button
      type="button"
      variant="submit"
      shape="soft"
      size="auth"
      className="w-full"
      onClick={onClick}
      disabled={disabled}
    >
      {localize(label)}
    </Button>
  );

  return (
    <div className="flex w-full flex-col items-center gap-8">
      <div className="flex w-full flex-col items-center gap-5">
        <Steps current={step} total={3} label={localize('com_auth_step_of', { 0: step, 1: 3 })} />
        <AuthTitle title={localize(title)} description={localize(description)} />
      </div>
      <div
        ref={phaseRef}
        tabIndex={-1}
        aria-live="polite"
        data-testid="two-factor-setup-phase"
        className="flex w-full flex-col items-center gap-5 focus:outline-none"
      >
        {phase === 'setup' &&
          action(
            isGenerating ? 'com_ui_generating' : 'com_ui_generate_qrcode',
            handleGenerate,
            isGenerating,
          )}
        {phase === 'qr' && (
          <>
            <div className="border-border-light bg-surface-fixed rounded-xl border p-3">
              <QRCodeSVG value={otpauthUrl} size={150} title={localize('com_ui_2fa_scan_qr')} />
            </div>
            <Secret value={secret} />
            {action('com_ui_next', () => setPhase('verify'), false)}
          </>
        )}
        {phase === 'verify' && (
          <>
            <InputOTP
              aria-label={localize('com_ui_2fa_verification_required')}
              value={verificationToken}
              onChange={setVerificationToken}
              maxLength={6}
              pattern={REGEXP_ONLY_DIGITS}
              variant="boxed"
            >
              <InputOTPGroup variant="boxed">
                {[0, 1, 2].map((index) => (
                  <InputOTPSlot key={index} index={index} variant="boxed" />
                ))}
              </InputOTPGroup>
              <InputOTPGroup variant="boxed">
                {[3, 4, 5].map((index) => (
                  <InputOTPSlot key={index} index={index} variant="boxed" />
                ))}
              </InputOTPGroup>
            </InputOTP>
            {action('com_ui_verify', handleVerify, isVerifying || verificationToken.length !== 6)}
          </>
        )}
        {phase === 'backup' && (
          <>
            <ul className="border-border-light text-text-primary grid w-full grid-cols-2 gap-x-6 gap-y-2 rounded-xl border px-6 py-4 text-center font-mono text-sm">
              {backupCodes.map((code) => (
                <li key={code} className="min-w-0 break-all">
                  {code}
                </li>
              ))}
            </ul>
            <div className="grid w-full grid-cols-2 gap-2">
              <Button
                type="button"
                variant="outline"
                shape="soft"
                size="auth"
                onClick={handleDownload}
              >
                {localize('com_ui_download')}
              </Button>
              <Button
                type="button"
                variant="submit"
                shape="soft"
                size="auth"
                onClick={handleComplete}
                disabled={!downloaded || isAcknowledging || isWaiting || isFinalizing}
              >
                {localize(
                  isAcknowledging || isWaiting || isFinalizing
                    ? 'com_ui_loading'
                    : 'com_ui_continue',
                )}
              </Button>
            </div>
          </>
        )}
        {error && <ErrorMessage className="w-full">{error}</ErrorMessage>}
      </div>
      <Button
        type="button"
        variant="link-accent"
        size="snug"
        onClick={handleBackToLogin}
        disabled={isBusy}
      >
        {localize('com_auth_back_to_sign_in')}
      </Button>
    </div>
  );
});

export default TwoFactorSetupScreen;
