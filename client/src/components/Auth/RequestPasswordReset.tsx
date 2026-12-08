import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useOutletContext } from 'react-router-dom';
import { loginPage } from 'librechat-data-provider';
import { useRequestPasswordResetMutation } from 'librechat-data-provider/react-query';
import { FieldMessage, Spinner, Button, Alert, Input, floatingLabel } from '@librechat/client';
import type { TRequestPasswordReset } from 'librechat-data-provider';
import type { FC, ReactNode } from 'react';
import type { TLoginLayoutContext } from '~/common';
import { AUTH_EMAIL_MAX_LENGTH } from '~/utils/email';
import { useLocalize } from '~/hooks';
import cn from '~/utils/cn';

const BodyTextWrapper: FC<{ children: ReactNode; unavailable?: boolean }> = ({
  children,
  unavailable,
}) => {
  return (
    <Alert
      variant={unavailable ? 'info' : 'success'}
      icon={false}
      elevation="raised"
      size="roomy"
      className="mt-6"
    >
      {children}
    </Alert>
  );
};

const ResetPasswordBodyText = ({ unavailable = false }: { unavailable?: boolean }) => {
  const localize = useLocalize();
  return (
    <div className="flex flex-col space-y-4">
      <p>
        {localize(
          unavailable
            ? 'com_auth_reset_password_unavailable'
            : 'com_auth_reset_password_if_email_exists',
        )}
      </p>
      <a
        className="text-accent-primary hover:text-accent-primary-hover inline-flex text-sm font-medium transition-colors"
        href={loginPage()}
      >
        {localize('com_auth_back_to_login')}
      </a>
    </div>
  );
};

function RequestPasswordReset() {
  const localize = useLocalize();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<TRequestPasswordReset>();
  const [bodyText, setBodyText] = useState<ReactNode | undefined>(undefined);
  const { startupConfig, setHeaderText } = useOutletContext<TLoginLayoutContext>();

  const requestPasswordReset = useRequestPasswordResetMutation();
  const { isLoading } = requestPasswordReset;

  const onSubmit = (data: TRequestPasswordReset) => {
    requestPasswordReset.mutate(data, {
      onSuccess: () => {
        setHeaderText('com_auth_reset_password_link_sent');
        setBodyText(<ResetPasswordBodyText />);
      },
      onError: () => {
        setHeaderText('com_auth_reset_password_link_sent');
        setBodyText(<ResetPasswordBodyText />);
      },
    });
  };

  if (!startupConfig) {
    return null;
  }

  if (!startupConfig.emailEnabled) {
    return (
      <BodyTextWrapper unavailable>
        <ResetPasswordBodyText unavailable />
      </BodyTextWrapper>
    );
  }

  if (bodyText) {
    return <BodyTextWrapper>{bodyText}</BodyTextWrapper>;
  }

  return (
    <form
      className="mt-8 space-y-6"
      aria-label="Password reset form"
      method="POST"
      onSubmit={handleSubmit(onSubmit)}
    >
      <div className="space-y-1">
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
          <label
            htmlFor="email"
            className={cn(
              floatingLabel,
              'text-text-secondary peer-placeholder-shown:text-text-tertiary start-2 scale-90 text-base peer-focus:scale-90',
            )}
          >
            {localize('com_auth_email_address')}
          </label>
        </div>
        <FieldMessage id="email-error" message={errors.email?.message} className="mt-1" />
      </div>
      <div className="space-y-4">
        <Button
          aria-label="Continue with password reset"
          type="submit"
          disabled={!!errors.email || isLoading}
          variant="submit"
          shape="soft"
          size="auth"
          className="w-full"
        >
          {isLoading ? <Spinner /> : localize('com_auth_continue')}
        </Button>
        <a
          href={loginPage()}
          className="text-accent-primary hover:text-accent-primary-hover block text-center text-sm font-medium transition-colors"
        >
          {localize('com_auth_back_to_login')}
        </a>
      </div>
    </form>
  );
}

export default RequestPasswordReset;
