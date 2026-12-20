import React, { useState, useContext } from 'react';
import { useForm } from 'react-hook-form';
import { Turnstile } from '@marsidev/react-turnstile';
import {
  ThemeContext,
  FieldMessage,
  SecretInput,
  Spinner,
  Button,
  Input,
  isDark,
  floatingLabel,
} from '@librechat/client';
import type { TLoginUser, TStartupConfig } from 'librechat-data-provider';
import type { TAuthContext } from '~/common';
import { AUTH_EMAIL_MAX_LENGTH, getLoginError, validateEmail } from '~/utils';
import { useGetStartupConfig } from '~/data-provider';
import { withBasePath } from '~/utils/redirect';
import { useLocalize } from '~/hooks';

type TLoginFormProps = {
  onSubmit: (data: TLoginUser) => void | Promise<void>;
  startupConfig: TStartupConfig;
  error: Pick<TAuthContext, 'error'>['error'];
};

const LoginForm: React.FC<TLoginFormProps> = ({ onSubmit, startupConfig, error }) => {
  const localize = useLocalize();
  const { theme } = useContext(ThemeContext);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<TLoginUser>();
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  const { data: config } = useGetStartupConfig();
  const useUsernameLogin = config?.ldap?.username;
  const validTheme = isDark(theme) ? 'dark' : 'light';
  const requireCaptcha = Boolean(startupConfig.turnstile?.siteKey);
  /** The `webauthn` token lets the browser offer a passkey inline in this field's autofill. */
  const baseAutoComplete = useUsernameLogin ? 'username' : 'email';
  const emailAutoComplete = startupConfig.passkeyLoginEnabled
    ? `${baseAutoComplete} webauthn`
    : baseAutoComplete;

  /** A rejected email and password: the password field shows it, the alert above says it. */
  const rejected = error != null && getLoginError(error) === 'com_auth_error_login';

  if (!startupConfig) {
    return null;
  }

  const renderError = (fieldName: 'email' | 'password') => {
    const errorMessage = errors[fieldName]?.message;
    return (
      <FieldMessage
        id={`${fieldName}-error`}
        message={errorMessage ? String(errorMessage) : undefined}
        className="mt-1"
      />
    );
  };

  return (
    <form
      className="flex flex-col gap-3"
      aria-label="Login form"
      method="POST"
      onSubmit={handleSubmit((data) => onSubmit(data))}
    >
      <div>
        <div className="relative">
          <Input
            colorTransition
            type="text"
            id="email"
            autoComplete={emailAutoComplete}
            aria-label={localize('com_auth_email')}
            {...register('email', {
              required: localize('com_auth_email_required'),
              maxLength: {
                value: AUTH_EMAIL_MAX_LENGTH,
                message: localize('com_auth_email_max_length_limit', {
                  0: AUTH_EMAIL_MAX_LENGTH,
                }),
              },
              validate: useUsernameLogin
                ? undefined
                : (value) => validateEmail(value, localize('com_auth_email_pattern')),
            })}
            aria-invalid={!!errors.email}
            aria-describedby={errors.email ? 'email-error' : undefined}
            variant="floating"
            placeholder=" "
          />
          <label htmlFor="email" className={floatingLabel}>
            {useUsernameLogin
              ? localize('com_auth_username').replace(/ \(.*$/, '')
              : localize('com_auth_email_address')}
          </label>
        </div>
        {renderError('email')}
      </div>
      <div>
        <div className="relative">
          <SecretInput
            colorTransition
            id="password"
            autoComplete="current-password"
            aria-label={localize('com_auth_password')}
            {...register('password', {
              required: localize('com_auth_password_required'),
              minLength: {
                value: startupConfig?.minPasswordLength || 8,
                message: localize('com_auth_password_min_length'),
              },
              maxLength: { value: 128, message: localize('com_auth_password_max_length') },
            })}
            aria-invalid={!!errors.password || rejected}
            aria-describedby={errors.password ? 'password-error' : undefined}
            variant="floating"
            placeholder=" "
            label={localize('com_auth_password')}
          />
        </div>
        {renderError('password')}
      </div>
      {startupConfig.passwordResetEnabled && (
        <a
          href={withBasePath('/forgot-password')}
          className="text-accent-primary hover:text-accent-primary-hover self-end text-sm font-medium underline decoration-transparent underline-offset-2 transition-colors hover:decoration-current focus-visible:decoration-current"
        >
          {localize('com_auth_password_forgot')}
        </a>
      )}

      {requireCaptcha && (
        <div className="flex justify-center">
          <Turnstile
            siteKey={startupConfig.turnstile!.siteKey}
            options={{
              ...startupConfig.turnstile!.options,
              theme: validTheme,
            }}
            onSuccess={setTurnstileToken}
            onError={() => setTurnstileToken(null)}
            onExpire={() => setTurnstileToken(null)}
          />
        </div>
      )}

      <div className="mt-2">
        <Button
          aria-label={localize('com_auth_continue')}
          data-testid="login-button"
          type="submit"
          disabled={(requireCaptcha && !turnstileToken) || isSubmitting}
          variant="submit"
          shape="soft"
          size="auth"
          className="w-full"
        >
          {isSubmitting ? <Spinner /> : localize('com_auth_continue')}
        </Button>
      </div>
    </form>
  );
};

export default LoginForm;
