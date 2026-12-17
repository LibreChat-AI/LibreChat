import React, { useContext, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Lock, Mail } from 'lucide-react';
import { loginPage } from 'librechat-data-provider';
import { Turnstile } from '@marsidev/react-turnstile';
import { useNavigate, useOutletContext, useLocation } from 'react-router-dom';
import { useRegisterUserMutation } from 'librechat-data-provider/react-query';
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
import type { TRegisterUser, TError } from 'librechat-data-provider';
import type { TLoginLayoutContext } from '~/common';
import { useLocalize, TranslationKeys } from '~/hooks';
import SocialLoginRender from './SocialLoginRender';
import { AUTH_EMAIL_MAX_LENGTH } from '~/utils';
import AuthStatus, { AuthLink } from './Status';
import { ErrorMessage } from './ErrorMessage';
import LegalConsent from './LegalConsent';

const Registration: React.FC = () => {
  const navigate = useNavigate();
  const localize = useLocalize();
  const { theme } = useContext(ThemeContext);
  const { startupConfig, startupConfigError } = useOutletContext<TLoginLayoutContext>();

  const {
    watch,
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<TRegisterUser>({ mode: 'onChange' });
  const password = watch('password');

  const [errorMessage, setErrorMessage] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  const location = useLocation();
  const queryParams = new URLSearchParams(location.search);
  const token = queryParams.get('token');
  const validTheme = isDark(theme) ? 'dark' : 'light';

  // only require captcha if we have a siteKey
  const requireCaptcha = Boolean(startupConfig?.turnstile?.siteKey);

  const registerUser = useRegisterUserMutation({
    onMutate: () => {
      setIsSubmitting(true);
    },
    onSuccess: () => {
      setIsSubmitting(false);
      /** Without email verification the new account is signed in already. */
      if (!startupConfig?.emailEnabled) {
        navigate('/c/new', { replace: true });
      }
    },
    onError: (error: unknown) => {
      setIsSubmitting(false);
      if ((error as TError).response?.data?.message) {
        setErrorMessage((error as TError).response?.data?.message ?? '');
      }
    },
  });

  const renderInput = (
    id: 'name' | 'email' | 'username' | 'password' | 'confirm_password',
    label: TranslationKeys,
    type: string,
    validation: object,
  ) => {
    const fieldLabel = localize(label);
    const field = register(id, validation);
    const errorId = `${id}-error`;
    const fieldError = errors[id]?.message ? String(errors[id]?.message) : undefined;

    return (
      <div>
        <div className="relative">
          {type === 'password' ? (
            <SecretInput
              colorTransition
              id={id}
              autoComplete={id}
              aria-label={fieldLabel}
              {...field}
              aria-invalid={!!errors[id]}
              aria-describedby={fieldError ? errorId : undefined}
              variant="floating"
              placeholder=" "
              data-testid={id}
              label={fieldLabel}
            />
          ) : (
            <>
              <Input
                colorTransition
                id={id}
                type={type}
                autoComplete={id}
                aria-label={fieldLabel}
                {...field}
                aria-invalid={!!errors[id]}
                aria-describedby={fieldError ? errorId : undefined}
                variant="floating"
                placeholder=" "
                data-testid={id}
              />
              <label htmlFor={id} className={floatingLabel}>
                {fieldLabel}
              </label>
            </>
          )}
        </div>
        <FieldMessage id={errorId} message={fieldError} className="mt-1" />
      </div>
    );
  };

  if (startupConfigError || startupConfig == null) {
    return null;
  }

  const back = <AuthLink href={loginPage()}>{localize('com_auth_back_to_sign_in')}</AuthLink>;

  /** An invitation link still creates an account while open sign-up is off. */
  if (startupConfig.registrationEnabled === false && !token) {
    return (
      <AuthStatus
        icon={Lock}
        title={localize('com_auth_registration_closed')}
        description={localize('com_auth_registration_closed_description')}
      >
        <Button
          type="button"
          variant="submit"
          shape="soft"
          size="auth"
          className="w-full"
          onClick={() => navigate('/login')}
        >
          {localize('com_auth_back_to_sign_in')}
        </Button>
      </AuthStatus>
    );
  }

  if (registerUser.isSuccess && startupConfig.emailEnabled) {
    return (
      <AuthStatus
        icon={Mail}
        announce
        title={localize('com_auth_check_email')}
        description={localize('com_auth_registration_link_sent', {
          0: registerUser.variables?.email ?? '',
        })}
      >
        {back}
      </AuthStatus>
    );
  }

  return (
    <div className="flex w-full flex-col gap-5">
      {errorMessage && (
        <ErrorMessage data-testid="registration-error">
          {localize('com_auth_error_create')} {errorMessage}
        </ErrorMessage>
      )}
      <SocialLoginRender startupConfig={startupConfig} />
      <form
        className="flex flex-col gap-3"
        aria-label="Registration form"
        method="POST"
        onSubmit={handleSubmit((data: TRegisterUser) =>
          registerUser.mutate({ ...data, token: token ?? undefined }),
        )}
      >
        {renderInput('name', 'com_auth_full_name', 'text', {
          required: localize('com_auth_name_required'),
          minLength: {
            value: 3,
            message: localize('com_auth_name_min_length'),
          },
          maxLength: {
            value: 80,
            message: localize('com_auth_name_max_length'),
          },
        })}
        {renderInput('username', 'com_auth_username', 'text', {
          minLength: {
            value: 2,
            message: localize('com_auth_username_min_length'),
          },
          maxLength: {
            value: 80,
            message: localize('com_auth_username_max_length'),
          },
        })}
        {renderInput('email', 'com_auth_email', 'email', {
          required: localize('com_auth_email_required'),
          minLength: {
            value: 1,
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
        {renderInput('password', 'com_auth_password', 'password', {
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
        {renderInput('confirm_password', 'com_auth_password_confirm', 'password', {
          validate: (value: string) =>
            value === password || localize('com_auth_password_not_match'),
        })}

        {startupConfig?.turnstile?.siteKey && (
          <div className="flex justify-center">
            <Turnstile
              siteKey={startupConfig.turnstile.siteKey}
              options={{
                ...startupConfig.turnstile.options,
                theme: validTheme,
              }}
              onSuccess={(token) => setTurnstileToken(token)}
              onError={() => setTurnstileToken(null)}
              onExpire={() => setTurnstileToken(null)}
            />
          </div>
        )}

        <Button
          disabled={
            Object.keys(errors).length > 0 || isSubmitting || (requireCaptcha && !turnstileToken)
          }
          type="submit"
          aria-label="Submit registration"
          variant="submit"
          shape="soft"
          size="auth"
          className="mt-2 w-full"
        >
          {isSubmitting ? <Spinner /> : localize('com_auth_create_account_submit')}
        </Button>

        {/* Under the button it is agreed to, and read before the account is
                created; the auth layout drops its footer bar in exchange. */}
        <LegalConsent startupConfig={startupConfig} className="mt-0" />
      </form>

      <p className="text-text-secondary mt-3 text-center text-sm">
        {localize('com_auth_already_have_account')}{' '}
        <AuthLink href={loginPage()}>{localize('com_auth_sign_in')}</AuthLink>
      </p>
    </div>
  );
};

export default Registration;
