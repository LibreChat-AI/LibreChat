import * as reactRouter from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import type { TStartupConfig } from 'librechat-data-provider';
import { getByTestId, render, waitFor } from 'test/layout-test-utils';
import * as endpointQueries from '~/data-provider/Endpoints/queries';
import * as miscDataProvider from '~/data-provider/Misc/queries';
import * as authMutations from '~/data-provider/Auth/mutations';
import * as authQueries from '~/data-provider/Auth/queries';
import AuthLayout from '~/components/Auth/AuthLayout';
import * as authContext from '~/hooks/AuthContext';
import Login from '~/components/Auth/Login';
import { retryLogout } from '~/utils';

jest.mock('librechat-data-provider/react-query');

const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

const mockStartupConfig = {
  isFetching: false,
  isLoading: false,
  isError: false,
  data: {
    socialLogins: ['google', 'facebook', 'openid', 'github', 'discord', 'saml'],
    discordLoginEnabled: true,
    facebookLoginEnabled: true,
    githubLoginEnabled: true,
    googleLoginEnabled: true,
    openidLoginEnabled: true,
    openidLabel: 'Test OpenID',
    openidImageUrl: 'http://test-server.com',
    samlLoginEnabled: true,
    samlLabel: 'Test SAML',
    samlImageUrl: 'http://test-server.com',
    ldap: {
      enabled: false,
    },
    registrationEnabled: true,
    emailLoginEnabled: true,
    socialLoginEnabled: true,
    serverDomain: 'mock-server',
  },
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
  useGetStartupConfigReturnValue = mockStartupConfig,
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
  const mockUseOutletContext = jest.spyOn(reactRouter, 'useOutletContext').mockReturnValue({
    startupConfig: useGetStartupConfigReturnValue.data,
  });
  const renderResult = render(
    <AuthLayout
      startupConfig={useGetStartupConfigReturnValue.data as TStartupConfig}
      isFetching={useGetStartupConfigReturnValue.isFetching}
      error={null}
      startupConfigError={null}
      header={'Welcome back'}
      pathname="login"
    >
      <Login />
    </AuthLayout>,
  );
  return {
    ...renderResult,
    mockUseLoginUser,
    mockUseGetUserQuery,
    mockUseOutletContext,
    mockUseGetStartupConfig,
    mockUseRefreshTokenMutation,
    mockUseGetBannerQuery,
  };
};

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  __esModule: true,
  useOutletContext: () => ({
    startupConfig: mockStartupConfig,
  }),
}));

test('renders login form', () => {
  const { getByLabelText, getByRole, getByText } = setup();
  expect(getByLabelText(/email/i)).toBeInTheDocument();
  expect(getByLabelText(/password/i)).toBeInTheDocument();
  expect(getByTestId(document.body, 'login-button')).toBeInTheDocument();
  expect(getByRole('link', { name: /Sign up/i })).toBeInTheDocument();
  expect(getByRole('link', { name: /Sign up/i })).toHaveAttribute('href', '/register');
  const divider = getByText(/^or$/i);
  expect(getByTestId(document.body, 'login-button').compareDocumentPosition(divider)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(
    divider.compareDocumentPosition(getByRole('link', { name: /Continue with Google/i })),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(getByRole('link', { name: /Continue with Google/i })).toHaveAttribute(
    'href',
    'mock-server/oauth/google',
  );
  expect(getByRole('link', { name: /Continue with Facebook/i })).toBeInTheDocument();
  expect(getByRole('link', { name: /Continue with Facebook/i })).toHaveAttribute(
    'href',
    'mock-server/oauth/facebook',
  );
  expect(getByRole('link', { name: /Continue with Github/i })).toBeInTheDocument();
  expect(getByRole('link', { name: /Continue with Github/i })).toHaveAttribute(
    'href',
    'mock-server/oauth/github',
  );
  expect(getByRole('link', { name: /Continue with Discord/i })).toBeInTheDocument();
  expect(getByRole('link', { name: /Continue with Discord/i })).toHaveAttribute(
    'href',
    'mock-server/oauth/discord',
  );
  expect(getByRole('link', { name: /Test SAML/i })).toBeInTheDocument();
  expect(getByRole('link', { name: /Test SAML/i })).toHaveAttribute(
    'href',
    'mock-server/oauth/saml',
  );
});

test('calls loginUser.mutate on login', async () => {
  const mutate = jest.fn();
  const { getByLabelText } = setup({
    // @ts-ignore - we don't need all parameters of the QueryObserverResult
    useLoginUserReturnValue: {
      isLoading: false,
      mutate: mutate,
      isError: false,
    },
  });

  const emailInput = getByLabelText(/email/i);
  const passwordInput = getByLabelText(/password/i);
  const submitButton = getByTestId(document.body, 'login-button');

  await userEvent.type(emailInput, 'test@test.com');
  await userEvent.type(passwordInput, 'password');
  await userEvent.click(submitButton);

  waitFor(() => expect(mutate).toHaveBeenCalled());
});

test('Navigates to / on successful login', async () => {
  const { getByLabelText } = setup({
    // @ts-ignore - we don't need all parameters of the QueryObserverResult
    useLoginUserReturnValue: {
      isLoading: false,
      mutate: jest.fn(),
      isError: false,
      isSuccess: true,
    },
    useGetStartupConfigReturnValue: {
      ...mockStartupConfig,
      data: {
        ...mockStartupConfig.data,
        emailLoginEnabled: true,
        registrationEnabled: true,
      },
    },
  });

  const emailInput = getByLabelText(/email/i);
  const passwordInput = getByLabelText(/password/i);
  const submitButton = getByTestId(document.body, 'login-button');

  await userEvent.type(emailInput, 'test@test.com');
  await userEvent.type(passwordInput, 'password');
  await userEvent.click(submitButton);

  waitFor(() => expect(window.location.pathname).toBe('/'));
});

test('keeps the form submitting while a logout retry is in flight, and sends one login', async () => {
  let answer: () => void = () => undefined;
  retryLogout(
    () =>
      new Promise((resolve) => {
        answer = () => resolve({});
      }),
  );
  const mutate = jest.fn();
  const { getByLabelText } = setup({
    // @ts-ignore - we don't need all parameters of the QueryObserverResult
    useLoginUserReturnValue: { isLoading: false, mutate, isError: false },
  });

  const passwordInput = getByLabelText(/password/i);
  const submitButton = getByTestId(document.body, 'login-button');
  await userEvent.type(getByLabelText(/email/i), 'test@test.com');
  await userEvent.type(passwordInput, 'password');
  await userEvent.click(submitButton);
  await waitFor(() => expect(submitButton).toBeDisabled());

  await userEvent.click(submitButton);
  await userEvent.type(passwordInput, '{Enter}');
  expect(submitButton).toBeDisabled();
  expect(mutate).not.toHaveBeenCalled();

  answer();
  await waitFor(() => expect(submitButton).toBeEnabled());
  expect(mutate).toHaveBeenCalledTimes(1);
});

describe('OAuth rejection redirects', () => {
  const enterAt = (search: string) => {
    window.history.pushState({}, '', `/login${search}`);
  };

  afterEach(() => {
    mockShowToast.mockClear();
    window.history.pushState({}, '', '/login');
  });

  test.each([
    ['auth_rate_limited', 'Too many attempts. Try again in a few minutes.'],
    ['auth_banned', 'This account is suspended.'],
    ['auth_failed', 'Authentication failed. Please check your login method and try again.'],
  ])('surfaces a localized toast for %s and clears the query', async (code, message) => {
    enterAt(`?redirect=false&error=${code}`);

    setup();

    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith({ message, status: 'error' }));
    await waitFor(() => expect(window.location.search).not.toContain('error='));
    expect(window.location.search).not.toContain('redirect=');
  });

  test.each(['auth_failed', 'auth_rate_limited', 'auth_banned'])(
    'shows the %s toast once when auto-redirect is disabled and ends without either param',
    async (code) => {
      enterAt(`?redirect=false&error=${code}&redirect_to=%2Fc%2Fabc`);

      setup();

      await waitFor(() => expect(window.location.search).toBe('?redirect_to=%2Fc%2Fabc'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockShowToast).toHaveBeenCalledTimes(1);
      expect(window.location.search).toBe('?redirect_to=%2Fc%2Fabc');
    },
  );

  test.each(['toString', 'constructor', 'unmapped_code'])(
    'ignores the unmapped error code %s',
    async (code) => {
      enterAt(`?error=${code}`);

      setup();

      await waitFor(() => expect(getByTestId(document.body, 'login-button')).toBeInTheDocument());
      expect(mockShowToast).not.toHaveBeenCalled();
    },
  );
});

test('states wrong credentials above the sign-in options and marks the password invalid', () => {
  const spy = jest.spyOn(authContext, 'useAuthContext').mockReturnValue({
    error: 'com_auth_error_login',
    setError: jest.fn(),
    login: jest.fn(),
  } as unknown as ReturnType<typeof authContext.useAuthContext>);

  const { getByRole, getByText, getByLabelText } = setup();
  const form = getByRole('form', { name: /Login form/i });
  const alert = getByText('Wrong email or password.').closest('[role="alert"]');

  expect(alert).toBeInTheDocument();
  expect(
    form.compareDocumentPosition(alert as Node) & Node.DOCUMENT_POSITION_PRECEDING,
  ).toBeTruthy();
  expect(getByLabelText(/^password$/i)).toHaveAttribute('aria-invalid', 'true');

  spy.mockRestore();
});
