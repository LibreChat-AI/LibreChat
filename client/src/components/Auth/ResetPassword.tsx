import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Check, Clock } from 'lucide-react';
import { useOutletContext } from 'react-router-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useResetPasswordMutation } from 'librechat-data-provider/react-query';
import { FieldMessage, Spinner, Button, SecretInput, Alert } from '@librechat/client';
import {
  CREDENTIAL_RETIREMENT_INCOMPLETE_CODE,
  INVALID_RESET_TOKEN_CODE,
  loginPage,
} from 'librechat-data-provider';
import type { TResetPassword } from 'librechat-data-provider';
import type { TLoginLayoutContext } from '~/common';
import AuthStatus, { AuthLink } from './Status';
import { ErrorMessage } from './ErrorMessage';
import { useLocalize } from '~/hooks';

function ResetPassword() {
  const localize = useLocalize();
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<TResetPassword>();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const password = watch('password');
  const resetPassword = useResetPasswordMutation();
  /** The password changed, but not every earlier session could be signed out. */
  const [retirementIncomplete, setRetirementIncomplete] = useState(false);
  /** The server refused the link: it expired, was used, or never matched this account. */
  const [expired, setExpired] = useState(false);
  /** The request failed on its way (network, rate limit, server): the link may still be good. */
  const [failed, setFailed] = useState(false);
  const { startupConfig } = useOutletContext<TLoginLayoutContext>();

  const onSubmit = (data: TResetPassword) => {
    setFailed(false);
    resetPassword.mutate(data, {
      onError: (error) => {
        const code = (error as { response?: { data?: { code?: string } } })?.response?.data?.code;
        if (code === CREDENTIAL_RETIREMENT_INCOMPLETE_CODE) {
          setRetirementIncomplete(true);
          return;
        }
        /** Only the server's refusal of the link ends the form; anything else can be retried. */
        if (code === INVALID_RESET_TOKEN_CODE) {
          setExpired(true);
          return;
        }
        setFailed(true);
      },
    });
  };

  if (resetPassword.isSuccess || retirementIncomplete) {
    return (
      <AuthStatus
        icon={Check}
        tone="success"
        announce
        title={localize('com_auth_reset_password_success')}
      >
        {retirementIncomplete && (
          <Alert variant="warning" className="w-full">
            {localize('com_auth_reset_password_incomplete')}
          </Alert>
        )}
        <Button
          onClick={() => navigate('/login')}
          variant="submit"
          size="auth"
          shape="soft"
          className="w-full"
        >
          {localize('com_auth_sign_in')}
        </Button>
      </AuthStatus>
    );
  }

  if (expired) {
    return (
      <AuthStatus
        icon={Clock}
        announce
        title={localize('com_auth_link_expired')}
        description={localize('com_auth_link_expired_reset')}
      >
        <Button
          onClick={() => navigate('/forgot-password')}
          variant="submit"
          size="auth"
          shape="soft"
          className="w-full"
        >
          {localize('com_auth_send_new_link')}
        </Button>
        <div className="mt-3">
          <AuthLink href={loginPage()}>{localize('com_auth_back_to_sign_in')}</AuthLink>
        </div>
      </AuthStatus>
    );
  }

  const confirmErrorMessage = [
    errors.confirm_password?.message,
    errors.token?.message,
    errors.userId?.message,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <form
      className="flex w-full flex-col gap-3"
      aria-label="Password reset form"
      method="POST"
      onSubmit={handleSubmit(onSubmit)}
    >
      {failed && <ErrorMessage>{localize('com_auth_error_login_server')}</ErrorMessage>}
      <div>
        <div className="relative">
          <input
            type="hidden"
            id="token"
            value={params.get('token') ?? ''}
            {...register('token', { required: 'Unable to process: No valid reset token' })}
          />
          <input
            type="hidden"
            id="userId"
            value={params.get('userId') ?? ''}
            {...register('userId', { required: 'Unable to process: No valid user id' })}
          />
          <SecretInput
            colorTransition
            id="password"
            autoComplete="current-password"
            aria-label={localize('com_auth_password_new')}
            {...register('password', {
              required: localize('com_auth_password_required'),
              minLength: {
                value: startupConfig?.minPasswordLength || 8,
                message: localize('com_auth_password_min_length'),
              },
              maxLength: {
                value: 128,
                message: localize('com_auth_password_max_length'),
              },
            })}
            aria-invalid={!!errors.password}
            aria-describedby={errors.password ? 'password-error' : undefined}
            variant="floating"
            placeholder=" "
            label={localize('com_auth_password_new')}
          />
        </div>
        <FieldMessage id="password-error" message={errors.password?.message} className="mt-1" />
      </div>
      <div>
        <div className="relative">
          <SecretInput
            colorTransition
            id="confirm_password"
            aria-label={localize('com_auth_password_confirm')}
            {...register('confirm_password', {
              validate: (value) => value === password || localize('com_auth_password_not_match'),
            })}
            aria-invalid={!!errors.confirm_password}
            aria-describedby={confirmErrorMessage ? 'confirm_password-error' : undefined}
            variant="floating"
            placeholder=" "
            label={localize('com_auth_password_confirm')}
          />
        </div>
        <FieldMessage
          id="confirm_password-error"
          message={confirmErrorMessage || undefined}
          className="mt-1"
        />
      </div>
      <Button
        type="submit"
        aria-label={localize('com_auth_submit_registration')}
        disabled={!!errors.password || !!errors.confirm_password || isSubmitting}
        variant="submit"
        shape="soft"
        size="auth"
        className="mt-2 w-full"
      >
        {isSubmitting ? <Spinner /> : localize('com_auth_update_password')}
      </Button>
    </form>
  );
}

export default ResetPassword;
