import userEvent from '@testing-library/user-event';
import type { TStartupConfig } from 'librechat-data-provider';
import { render, fireEvent, waitFor, getByTestId } from 'test/layout-test-utils';
import * as endpointQueries from '~/data-provider/Endpoints/queries';
import * as miscDataProvider from '~/data-provider/Misc/queries';
import * as authMutations from '~/data-provider/Auth/mutations';
import * as authQueries from '~/data-provider/Auth/queries';
import { AUTH_EMAIL_MAX_LENGTH } from '~/utils';
import Login from '../LoginForm';

jest.mock('librechat-data-provider/react-query');

const mockLogin = jest.fn();

const mockStartupConfig: TStartupConfig = {
  socialLogins: ['google', 'facebook', 'openid', 'github', 'discord', 'saml'],
  discordLoginEnabled: true,
  facebookLoginEnabled: true,
  githubLoginEnabled: true,
  googleLoginEnabled: true,
  openidLoginEnabled: true,
  passkeyLoginEnabled: false,
  appleLoginEnabled: false,
  openidLabel: 'Test OpenID',
  openidImageUrl: 'http://test-server.com',
  openidAutoRedirect: false,
  samlLoginEnabled: true,
  samlLabel: 'Test SAML',
  samlImageUrl: 'http://test-server.com',
  registrationEnabled: true,
  emailLoginEnabled: true,
  socialLoginEnabled: true,
  passwordResetEnabled: true,
  serverDomain: 'mock-server',
  appTitle: '',
  ldap: {
    enabled: false,
  },
  emailEnabled: false,
  showBirthdayIcon: false,
  helpAndFaqURL: '',
  sharedLinksEnabled: true,
  publicSharedLinksEnabled: true,
  allowAccountDeletion: true,
  allowEmailChange: true,
};

const setup = ({
  useGetUserQueryReturnValue = {
    isLoading: false,
    isError: false,
    data: {},
  },
  useLoginUserReturnValue = {
    isLoading: false,
    isError: false,
    mutate: jest.fn(),
    data: {},
    isSuccess: false,
  },
  useRefreshTokenMutationReturnValue = {
    isLoading: false,
    isError: false,
    mutate: jest.fn(),
    data: {
      token: 'mock-token',
      user: {},
    },
  },
  useGetStartupConfigReturnValue = {
    isLoading: false,
    isError: false,
    data: mockStartupConfig,
  },
  useGetBannerQueryReturnValue = {
    isLoading: false,
    isError: false,
    data: {},
  },
} = {}) => {
  const mockUseLoginUser = jest
    .spyOn(authMutations, 'useLoginUserMutation')
    //@ts-ignore - we don't need all parameters of the QueryObserverSuccessResult
    .mockReturnValue(useLoginUserReturnValue);
  const mockUseGetUserQuery = jest
    .spyOn(authQueries, 'useGetUserQuery')
    //@ts-ignore - we don't need all parameters of the QueryObserverSuccessResult
    .mockReturnValue(useGetUserQueryReturnValue);
  const mockUseGetStartupConfig = jest
    .spyOn(endpointQueries, 'useGetStartupConfig')
    //@ts-ignore - we don't need all parameters of the QueryObserverSuccessResult
    .mockReturnValue(useGetStartupConfigReturnValue);
  const mockUseRefreshTokenMutation = jest
    .spyOn(authMutations, 'useRefreshTokenMutation')
    //@ts-ignore - we don't need all parameters of the QueryObserverSuccessResult
    .mockReturnValue(useRefreshTokenMutationReturnValue);
  const mockUseGetBannerQuery = jest
    .spyOn(miscDataProvider, 'useGetBannerQuery')
    //@ts-ignore - we don't need all parameters of the QueryObserverSuccessResult
    .mockReturnValue(useGetBannerQueryReturnValue);
  return {
    mockUseLoginUser,
    mockUseGetUserQuery,
    mockUseGetStartupConfig,
    mockUseRefreshTokenMutation,
    mockUseGetBannerQuery,
  };
};

beforeEach(() => {
  mockLogin.mockReset();
  setup();
});

test('renders login form', () => {
  const { getByLabelText } = render(
    <Login onSubmit={mockLogin} startupConfig={mockStartupConfig} error={undefined} />,
  );
  expect(getByLabelText(/email/i)).toHaveClass('h-theme-auth-field');
  expect(getByLabelText(/password/i)).toBeInTheDocument();
});

/** A plain anchor, so a bare `/forgot-password` leaves a sub-path deployment on every click. */
test('links the password reset page inside the deployment base path', () => {
  const base = document.createElement('base');
  base.setAttribute('href', '/chat/');
  document.head.appendChild(base);
  try {
    const { getByRole } = render(
      <Login onSubmit={mockLogin} startupConfig={mockStartupConfig} error={undefined} />,
    );

    expect(getByRole('link', { name: /forgot/i })).toHaveAttribute('href', '/chat/forgot-password');
  } finally {
    base.remove();
  }
});

test('submits login form', async () => {
  const { getByLabelText } = render(
    <Login onSubmit={mockLogin} startupConfig={mockStartupConfig} error={undefined} />,
  );
  const emailInput = getByLabelText(/email/i);
  const passwordInput = getByLabelText(/password/i);
  const submitButton = getByTestId(document.body, 'login-button');

  await userEvent.type(emailInput, 'test@example.com');
  await userEvent.type(passwordInput, 'password');
  await userEvent.click(submitButton);

  expect(mockLogin).toHaveBeenCalledWith({ email: 'test@example.com', password: 'password' });
});

test('retries with a username while the startup config reloads after a rejected login', async () => {
  const config = { ...mockStartupConfig, ldap: { enabled: true, username: true } };
  const query = { isLoading: false, isError: false, data: config };
  setup({ useGetStartupConfigReturnValue: query });
  const { getByLabelText, getByRole, rerender } = render(
    <Login onSubmit={mockLogin} startupConfig={config} error={undefined} />,
  );
  const password = getByLabelText(/password/i);
  const submit = getByRole('button', { name: /continue/i });
  await userEvent.type(getByLabelText(/username/i), 'alex');
  await userEvent.type(password, 'wrong-password');
  await userEvent.click(submit);
  expect(mockLogin).toHaveBeenCalledWith({ email: 'alex', password: 'wrong-password' });

  Object.assign(query, { data: undefined, isLoading: true });
  rerender(<Login onSubmit={mockLogin} startupConfig={config} error="401" />);
  expect(getByLabelText(/username/i)).toHaveValue('alex');
  expect(password).toHaveValue('wrong-password');
  await userEvent.clear(password);
  await userEvent.type(password, 'new-password');
  await userEvent.click(submit);
  expect(mockLogin).toHaveBeenCalledWith({ email: 'alex', password: 'new-password' });
});

test('displays validation error messages', async () => {
  const { getByLabelText, getByText, container } = render(
    <Login onSubmit={mockLogin} startupConfig={mockStartupConfig} error={undefined} />,
  );
  const emailInput = getByLabelText(/email/i);
  const passwordInput = getByLabelText(/password/i);
  const submitButton = getByTestId(document.body, 'login-button');

  expect(container.querySelector('#email-error')).toBeInTheDocument();
  expect(container.querySelector('#password-error')).toBeInTheDocument();
  expect(container.querySelector('#email-error')).not.toHaveAttribute('role', 'alert');

  await userEvent.type(emailInput, 'test');
  await userEvent.type(passwordInput, 'pass');
  await userEvent.click(submitButton);

  expect(getByText(/You must enter a valid email address/i)).toBeInTheDocument();
  expect(getByText(/Password must be at least 8 characters/i)).toBeInTheDocument();
  expect(emailInput).toHaveAttribute('aria-describedby', 'email-error');
  expect(passwordInput).toHaveAttribute('aria-describedby', 'password-error');
});

function buildEmailOfLength(totalLength: number): string {
  const local = 'a'.repeat(Math.min(60, totalLength - 12));
  let remaining = totalLength - local.length - 1 - 4;
  const labels: string[] = [];
  while (remaining > 60) {
    labels.push('b'.repeat(59));
    remaining -= 60;
  }
  labels.push('c'.repeat(remaining));
  return `${local}@${labels.join('.')}.com`;
}

test.each([120, 121, AUTH_EMAIL_MAX_LENGTH])(
  'accepts and submits valid %i-character emails up to the supported upper bound',
  async (length) => {
    const email = buildEmailOfLength(length);
    expect(email).toHaveLength(length);

    const { getByLabelText } = render(
      <Login onSubmit={mockLogin} startupConfig={mockStartupConfig} error={undefined} />,
    );

    fireEvent.change(getByLabelText(/email/i), { target: { value: email } });
    fireEvent.change(getByLabelText(/password/i), { target: { value: 'Password123!' } });
    await userEvent.click(getByTestId(document.body, 'login-button'));

    await waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith({ email, password: 'Password123!' });
    });
  },
);

test('rejects emails above the supported upper bound and invalid email addresses', async () => {
  const overLimitEmail = buildEmailOfLength(AUTH_EMAIL_MAX_LENGTH + 1);
  expect(overLimitEmail).toHaveLength(AUTH_EMAIL_MAX_LENGTH + 1);

  const { getByLabelText, findByText } = render(
    <Login onSubmit={mockLogin} startupConfig={mockStartupConfig} error={undefined} />,
  );
  const emailInput = getByLabelText(/email/i);
  fireEvent.change(getByLabelText(/password/i), { target: { value: 'Password123!' } });

  fireEvent.change(emailInput, { target: { value: overLimitEmail } });
  await userEvent.click(getByTestId(document.body, 'login-button'));
  expect(
    await findByText(`Email should not be longer than ${AUTH_EMAIL_MAX_LENGTH} characters`),
  ).toBeInTheDocument();
  expect(mockLogin).not.toHaveBeenCalled();

  fireEvent.change(emailInput, { target: { value: 'not-an-email' } });
  await userEvent.click(getByTestId(document.body, 'login-button'));
  expect(await findByText('You must enter a valid email address')).toBeInTheDocument();
  expect(mockLogin).not.toHaveBeenCalled();
});
