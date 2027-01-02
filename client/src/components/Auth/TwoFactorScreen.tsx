import React, { useState, useCallback } from 'react';
import { ShieldCheck } from 'lucide-react';
import { REGEXP_ONLY_DIGITS } from 'input-otp';
import { useToastContext } from '@librechat/client';
import { useForm, Controller } from 'react-hook-form';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ErrorTypes, TWO_FACTOR_SIGN_IN_EXPIRED_CODE } from 'librechat-data-provider';
import { Button, InputOTP, InputOTPSlot, FieldMessage, InputOTPGroup } from '@librechat/client';
import { useVerifyTwoFactorTempMutation } from '~/data-provider';
import { manualLoginPath, waitForLogoutRetry } from '~/utils';
import { useAuthContext } from '~/hooks/AuthContext';
import BackupCodeInput from './BackupCodeInput';
import { useLocalize } from '~/hooks';
import AuthStatus from './Status';

/** The server's answer to a code that does not match; any other failure keeps its own message. */
const REJECTED_CODE = 'Invalid 2FA code or backup code';

interface VerifyPayload {
  tempToken: string;
  token?: string;
  backupCode?: string;
}

type TwoFactorFormInputs = {
  token?: string;
  backupCode?: string;
};

interface TwoFactorScreenProps {
  /** Leaves the app for a whole page load. */
  go?: (url: string) => void;
}

const leave = (url: string) => window.location.replace(url);

const TwoFactorScreen: React.FC<TwoFactorScreenProps> = React.memo(({ go = leave }) => {
  const [searchParams] = useSearchParams();
  const tempTokenRaw = searchParams.get('tempToken');
  const tempToken = tempTokenRaw !== null && tempTokenRaw !== '' ? tempTokenRaw : '';

  const {
    control,
    handleSubmit,
    formState: { errors },
  } = useForm<TwoFactorFormInputs>();
  const localize = useLocalize();
  const navigate = useNavigate();
  const { completeAuthentication } = useAuthContext();
  const { showToast } = useToastContext();
  const [useBackup, setUseBackup] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [rejected, setRejected] = useState<boolean>(false);
  const { mutate: verifyTempMutate } = useVerifyTwoFactorTempMutation({
    onSuccess: (result) => {
      /** An outside sign-in goes on with a page load, as it does without a code. */
      if (result.redirectTo) {
        go(result.redirectTo);
        return;
      }
      if (result.token != null && result.token !== '' && result.user != null) {
        completeAuthentication(result.token, result.user);
      }
    },
    onMutate: () => {
      setIsLoading(true);
      setRejected(false);
    },
    onError: (error: unknown) => {
      setIsLoading(false);
      const data = (error as { response?: { data?: { message?: unknown; code?: unknown } } })
        .response?.data;
      if (data?.code === ErrorTypes.AUTH_CROSS_ORIGIN) {
        showToast({ message: localize('com_auth_error_login_cross_origin'), status: 'error' });
        return;
      }
      if (data?.code === TWO_FACTOR_SIGN_IN_EXPIRED_CODE) {
        showToast({ message: localize('com_auth_two_factor_sign_in_expired'), status: 'warning' });
        navigate(manualLoginPath(), { replace: true });
        return;
      }
      if (data?.message === REJECTED_CODE) {
        setRejected(true);
        return;
      }
      const errorMsg = typeof data?.message === 'string' ? data.message : 'Error verifying 2FA';
      showToast({ message: errorMsg, status: 'error' });
    },
  });

  const onSubmit = useCallback(
    async (data: TwoFactorFormInputs) => {
      const payload: VerifyPayload = { tempToken };
      if (useBackup && data.backupCode != null && data.backupCode !== '') {
        payload.backupCode = data.backupCode;
      } else if (data.token != null && data.token !== '') {
        payload.token = data.token;
      }
      /** A late logout retry response would clear the session cookies this sign-in sets. */
      const wait = waitForLogoutRetry();
      if (wait) {
        setIsLoading(true);
        await wait;
      }
      verifyTempMutate(payload);
    },
    [tempToken, useBackup, verifyTempMutate],
  );

  const toggleBackupOn = useCallback(() => {
    setUseBackup(true);
    setRejected(false);
  }, []);

  const toggleBackupOff = useCallback(() => {
    setUseBackup(false);
    setRejected(false);
  }, []);

  const slot = (index: number) => (
    <InputOTPSlot key={index} index={index} variant="boxed" invalid={rejected} />
  );

  return (
    <AuthStatus
      icon={ShieldCheck}
      title={localize(useBackup ? 'com_auth_two_factor_backup_title' : 'com_auth_two_factor_title')}
      description={useBackup ? undefined : localize('com_auth_two_factor_description')}
    >
      <form className="flex w-full flex-col items-center gap-5" onSubmit={handleSubmit(onSubmit)}>
        <div className="flex w-full flex-col items-center">
          {!useBackup ? (
            <Controller
              name="token"
              control={control}
              render={({ field: { onChange, value } }) => (
                <InputOTP
                  maxLength={6}
                  value={value != null ? value : ''}
                  onChange={(next: string) => {
                    setRejected(false);
                    onChange(next);
                  }}
                  pattern={REGEXP_ONLY_DIGITS}
                  aria-label={localize('com_ui_2fa_verification_required')}
                  aria-invalid={rejected}
                  aria-describedby={rejected ? 'two-factor-error' : undefined}
                  variant="boxed"
                >
                  <InputOTPGroup variant="boxed">{[0, 1, 2].map(slot)}</InputOTPGroup>
                  <InputOTPGroup variant="boxed">{[3, 4, 5].map(slot)}</InputOTPGroup>
                </InputOTP>
              )}
            />
          ) : (
            <Controller
              name="backupCode"
              control={control}
              render={({ field: { onChange, value } }) => (
                <BackupCodeInput
                  floating
                  value={value ?? ''}
                  onChange={(next) => {
                    setRejected(false);
                    onChange(next);
                  }}
                  invalid={rejected}
                />
              )}
            />
          )}
          <FieldMessage
            id="two-factor-error"
            message={
              rejected
                ? localize('com_auth_two_factor_rejected')
                : (errors.token?.message ?? errors.backupCode?.message)
            }
            className="mt-2"
          />
        </div>
        <Button
          type="submit"
          variant="submit"
          data-testid="login-button"
          disabled={isLoading}
          shape="soft"
          size="auth"
          className="w-full"
        >
          {isLoading ? localize('com_auth_email_verifying_ellipsis') : localize('com_ui_verify')}
        </Button>
        <Button
          type="button"
          variant="link-accent"
          onClick={useBackup ? toggleBackupOff : toggleBackupOn}
          size="snug"
          className="inline-flex"
        >
          {localize(useBackup ? 'com_auth_two_factor_use_app' : 'com_auth_two_factor_use_backup')}
        </Button>
      </form>
    </AuthStatus>
  );
});

export default TwoFactorScreen;
