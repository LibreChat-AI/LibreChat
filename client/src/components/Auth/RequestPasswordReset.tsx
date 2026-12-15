import { useState, useCallback } from 'react';
import { Mail } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { useOutletContext } from 'react-router-dom';
import { loginPage } from 'librechat-data-provider';
import { useRequestPasswordResetMutation } from 'librechat-data-provider/react-query';
import { FieldMessage, Spinner, Button, Alert, Input, floatingLabel } from '@librechat/client';
import type { TRequestPasswordReset } from 'librechat-data-provider';
import type { TLoginLayoutContext } from '~/common';
import { AUTH_EMAIL_MAX_LENGTH } from '~/utils/email';
import AuthStatus, { AuthLink } from './Status';
import { useLocalize } from '~/hooks';

function RequestPasswordReset() {
  const localize = useLocalize();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<TRequestPasswordReset>();
  /** The address a link was requested for. The answer is the same whether or not it has an
   *  account, so a failure reads as sent too. */
  const [sent, setSent] = useState<string | null>(null);
  const { startupConfig } = useOutletContext<TLoginLayoutContext>();

  /** The submit button leaves with the form, so the result's heading takes focus and is read out. */
  const focusResult = useCallback((node: HTMLHeadingElement | null) => node?.focus(), []);

  const requestPasswordReset = useRequestPasswordResetMutation();
  const { isLoading } = requestPasswordReset;

  const onSubmit = (data: TRequestPasswordReset) => {
    requestPasswordReset.mutate(data, {
      onSuccess: () => setSent(data.email),
      onError: () => setSent(data.email),
    });
  };

  if (!startupConfig) {
    return null;
  }

  const back = <AuthLink href={loginPage()}>{localize('com_auth_back_to_sign_in')}</AuthLink>;

  if (!startupConfig.emailEnabled) {
    return (
      <div className="flex w-full flex-col items-center gap-5">
        <Alert variant="info" className="w-full">
          {localize('com_auth_reset_password_unavailable')}
        </Alert>
        {back}
      </div>
    );
  }

  if (sent != null) {
    return (
      <AuthStatus
        icon={Mail}
        live
        titleRef={focusResult}
        title={localize('com_auth_check_email')}
        description={localize('com_auth_reset_link_sent', { 0: sent })}
      >
        {back}
      </AuthStatus>
    );
  }

  return (
    <form
      className="flex w-full flex-col items-center gap-5"
      aria-label="Password reset form"
      method="POST"
      onSubmit={handleSubmit(onSubmit)}
    >
      <div className="w-full">
        <div className="relative">
          <Input
            colorTransition
            type="email"
            id="email"
            autoComplete="off"
            aria-label={localize('com_auth_email')}
            {...register('email', {
              required: localize('com_auth_email_required'),
              minLength: {
                value: 3,
                message: localize('com_auth_email_min_length'),
              },
              maxLength: {
                value: AUTH_EMAIL_MAX_LENGTH,
                message: localize('com_auth_email_max_length_limit', { 0: AUTH_EMAIL_MAX_LENGTH }),
              },
              pattern: {
                value: /\S+@\S+\.\S+/,
                message: localize('com_auth_email_pattern'),
              },
            })}
            aria-invalid={!!errors.email}
            aria-describedby={errors.email ? 'email-error' : undefined}
            variant="floating"
            placeholder=" "
          />
          <label htmlFor="email" className={floatingLabel}>
            {localize('com_auth_email_address')}
          </label>
        </div>
        <FieldMessage id="email-error" message={errors.email?.message} className="mt-1" />
      </div>
      <Button
        aria-label="Continue with password reset"
        type="submit"
        disabled={!!errors.email || isLoading}
        variant="submit"
        shape="soft"
        size="auth"
        className="w-full"
      >
        {isLoading ? <Spinner /> : localize('com_auth_send_link')}
      </Button>
      <div className="mt-3">{back}</div>
    </form>
  );
}

export default RequestPasswordReset;
