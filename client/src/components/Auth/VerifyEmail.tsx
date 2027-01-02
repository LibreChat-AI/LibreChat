import { useRef, useMemo, useState, useEffect, useCallback } from 'react';
import { Button, Spinner } from '@librechat/client';
import { Check, Clock, Mail, MailX } from 'lucide-react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import type { EmailChangeErrorCode } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import {
  useVerifyEmailMutation,
  useResendVerificationEmail,
  useConfirmEmailChangeMutation,
} from '~/data-provider';
import { getResponseErrorCode, manualLoginPath } from '~/utils';
import { useLocalize } from '~/hooks';
import AuthStatus from './Status';
import AuthShell from './Shell';

/** Where a verification landed: the mark, title and optional line its status screen shows. */
type Outcome = {
  icon: LucideIcon;
  tone?: 'success';
  title: TranslationKeys;
  description?: TranslationKeys;
};

function VerifyEmail() {
  const navigate = useNavigate();
  const localize = useLocalize();
  const [params] = useSearchParams();

  const [countdown, setCountdown] = useState<number>(0);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [showResendLink, setShowResendLink] = useState<boolean>(false);
  const [verificationStatus, setVerificationStatus] = useState<boolean>(false);
  const [submitted, setSubmitted] = useState<boolean>(false);
  const [retryable, setRetryable] = useState<boolean>(false);
  const token = useMemo(() => params.get('token') || '', [params]);
  const email = useMemo(() => params.get('email') || '', [params]);
  const userId = useMemo(() => params.get('userId') || '', [params]);
  const isEmailChange = useMemo(() => params.get('type') === 'email-change', [params]);

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
      }
    },
    [],
  );

  const countdownRedirect = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
    }
    let remaining = 3;
    setCountdown(remaining);
    timerRef.current = setInterval(() => {
      remaining -= 1;
      setCountdown(remaining);
      if (remaining <= 0) {
        if (timerRef.current !== null) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
        navigate(manualLoginPath(), { replace: true });
      }
    }, 1000);
  }, [navigate]);

  const verifyEmailMutation = useVerifyEmailMutation({
    onSuccess: () => {
      setOutcome({ icon: Check, tone: 'success', title: 'com_auth_email_verification_success' });
      setVerificationStatus(true);
    },
    onError: (error: unknown) => {
      setVerificationStatus(true);
      /** Only the server's refusal of the token means the link is spent; anything else can be retried. */
      if ((error as { response?: { status?: number } })?.response?.status !== 400) {
        setOutcome({ icon: MailX, title: 'com_auth_error_login_server' });
        setRetryable(true);
        return;
      }
      setOutcome({
        icon: Clock,
        title: 'com_auth_link_expired',
        description: 'com_auth_link_expired_verify',
      });
      setShowResendLink(true);
    },
  });

  const retryVerification = () => {
    setRetryable(false);
    setOutcome(null);
    setVerificationStatus(false);
    verifyEmailMutation.mutate({ email, token });
  };

  const confirmEmailChangeMutation = useConfirmEmailChangeMutation({
    onSuccess: () => {
      setOutcome({ icon: Check, tone: 'success', title: 'com_auth_email_change_success' });
      setVerificationStatus(true);
      countdownRedirect();
    },
    onError: (error) => {
      const code = getResponseErrorCode<EmailChangeErrorCode>(error);
      setOutcome({
        icon: MailX,
        title:
          code === 'email_in_use'
            ? 'com_ui_email_change_error_in_use'
            : 'com_auth_email_change_failed',
      });
      setShowResendLink(false);
      setVerificationStatus(true);
    },
  });

  const resendEmailMutation = useResendVerificationEmail({
    onSuccess: () => {
      setOutcome({ icon: Mail, title: 'com_auth_email_resent_success' });
      countdownRedirect();
    },
    onError: () => {
      setOutcome({ icon: MailX, title: 'com_auth_email_resent_failed' });
    },
    onMutate: () => setShowResendLink(false),
  });

  const handleResendEmail = () => {
    resendEmailMutation.mutate({ email });
  };

  const hasVerificationParams = isEmailChange ? !!(token && email && userId) : !!(token && email);

  const handleConfirm = () => {
    if (submitted || !hasVerificationParams) {
      return;
    }
    setSubmitted(true);
    if (isEmailChange) {
      confirmEmailChangeMutation.mutate({ email, token, userId });
    } else {
      verifyEmailMutation.mutate({ email, token });
    }
  };

  /**
   * A valid link waits for an explicit click so email security scanners that open links
   * (Defender Safe Links, Sophos, Hornetsecurity) do not consume the single-use token first.
   * A link missing its parameters resolves immediately, since there is nothing to submit.
   */
  const invalidLink = !hasVerificationParams;
  const resolved = verificationStatus || invalidLink;
  const awaitingConfirmation = !invalidLink && !submitted && !verificationStatus;
  const canResend = invalidLink ? !isEmailChange && resendEmailMutation.isIdle : showResendLink;

  const actionButton = (label: TranslationKeys, onClick: () => void, disabled = false) => (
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

  const screen = () => {
    if (awaitingConfirmation) {
      return (
        <AuthStatus
          icon={Mail}
          title={localize(
            isEmailChange
              ? 'com_auth_email_change_confirm_title'
              : 'com_auth_email_verification_confirm_title',
          )}
          description={email}
        >
          {actionButton(
            isEmailChange ? 'com_auth_email_change_confirm' : 'com_auth_email_verification_confirm',
            handleConfirm,
          )}
        </AuthStatus>
      );
    }
    if (!resolved) {
      return (
        <AuthStatus
          mark={<Spinner className="size-6" />}
          announce
          title={localize(
            isEmailChange
              ? 'com_auth_email_change_verification_in_progress'
              : 'com_auth_email_verification_in_progress',
          )}
        />
      );
    }
    const shown: Outcome = outcome ?? {
      icon: MailX,
      title: email
        ? 'com_auth_email_verification_failed_token_missing'
        : 'com_auth_email_verification_invalid',
    };
    const redirecting = countdown > 0;
    return (
      <AuthStatus
        icon={shown.icon}
        tone={shown.tone}
        live
        title={localize(shown.title)}
        description={
          redirecting
            ? localize('com_auth_email_verification_redirecting', { 0: countdown.toString() })
            : shown.description && localize(shown.description)
        }
      >
        {retryable && actionButton('com_auth_try_again', retryVerification)}
        {verifyEmailMutation.isSuccess &&
          actionButton('com_auth_continue', () => navigate(manualLoginPath(), { replace: true }))}
        {canResend &&
          !redirecting &&
          actionButton(
            'com_auth_email_resend_link',
            handleResendEmail,
            resendEmailMutation.isLoading,
          )}
      </AuthStatus>
    );
  };

  return <AuthShell>{screen()}</AuthShell>;
}

export default VerifyEmail;
