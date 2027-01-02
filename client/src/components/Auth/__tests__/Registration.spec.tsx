import * as reactRouter from 'react-router-dom';
import { I18nextProvider } from 'react-i18next';
import userEvent from '@testing-library/user-event';
import * as mockDataProvider from 'librechat-data-provider/react-query';
import type { TStartupConfig } from 'librechat-data-provider';
import { render, fireEvent, waitFor, screen } from 'test/layout-test-utils';
import * as endpointQueries from '~/data-provider/Endpoints/queries';
import * as miscDataProvider from '~/data-provider/Misc/queries';
import * as authMutations from '~/data-provider/Auth/mutations';
import * as authQueries from '~/data-provider/Auth/queries';
import Registration from '~/components/Auth/Registration';
import AuthLayout from '~/components/Auth/AuthLayout';
import { AUTH_EMAIL_MAX_LENGTH } from '~/utils';
import i18n from '~/locales/i18n';

jest.mock('librechat-data-provider/react-query');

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
    registrationEnabled: true,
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
  useRegisterUserMutationReturnValue = {
    isLoading: false,
    isError: false,
    mutate: jest.fn(),
    data: {},
    isSuccess: false,
    error: null as Error | null,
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
  useGetBannerQueryReturnValue = {
    isLoading: false,
    isError: false,
    data: {},
  },
  useGetStartupConfigReturnValue = mockStartupConfig,
} = {}) => {
  const mockUseRegisterUserMutation = jest
    .spyOn(mockDataProvider, 'useRegisterUserMutation')
    //@ts-ignore - we don't need all parameters of the QueryObserverSuccessResult
    .mockReturnValue(useRegisterUserMutationReturnValue);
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
  const mockUseOutletContext = jest.spyOn(reactRouter, 'useOutletContext').mockReturnValue({
    startupConfig: useGetStartupConfigReturnValue.data,
  });
  jest
    .spyOn(miscDataProvider, 'useGetBannerQuery')
    //@ts-ignore - we don't need all parameters of the QueryObserverSuccessResult
    .mockReturnValue(useGetBannerQueryReturnValue);
  /* `test/setupTests.js` stubs `initReactI18next`, so nothing binds the app's
     i18next instance to react-i18next the way `locales/i18n` does at runtime.
     `Trans` reads it from this provider instead, and renders the sentence it
     renders in the app. */
  const renderResult = render(
    <I18nextProvider i18n={i18n}>
      <AuthLayout
        startupConfig={useGetStartupConfigReturnValue.data as TStartupConfig}
        isFetching={useGetStartupConfigReturnValue.isFetching}
        error={null}
        startupConfigError={null}
        header={'Create your account'}
        pathname="register"
      >
        <Registration />
      </AuthLayout>
    </I18nextProvider>,
  );

  return {
    ...renderResult,
    mockUseGetUserQuery,
    mockUseOutletContext,
    mockUseGetStartupConfig,
    mockUseRegisterUserMutation,
    mockUseRefreshTokenMutation,
  };
};

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  __esModule: true,
  useOutletContext: () => ({
    startupConfig: mockStartupConfig,
  }),
}));

test('renders registration form', () => {
  const { getByText, getByTestId, getByRole } = setup();
  expect(getByText(/Create your account/i)).toBeInTheDocument();
  expect(getByRole('textbox', { name: /Full name/i })).toHaveClass('h-theme-auth-field');
  expect(getByRole('form', { name: /Registration form/i })).toBeVisible();
  expect(getByRole('textbox', { name: /Username/i })).toBeInTheDocument();
  expect(getByRole('textbox', { name: /Email/i })).toBeInTheDocument();
  expect(getByTestId('password')).toBeInTheDocument();
  expect(getByTestId('confirm_password')).toBeInTheDocument();
  expect(getByRole('button', { name: /Submit registration/i })).toBeInTheDocument();
  expect(getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login?redirect=false');
  const divider = getByText(/^or$/i);
  expect(
    getByRole('button', { name: /Submit registration/i }).compareDocumentPosition(divider),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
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

test('shows validation error messages', async () => {
  const { getByTestId, getAllByRole, getByRole } = setup();
  await userEvent.type(getByRole('textbox', { name: /Full name/i }), 'J');
  await userEvent.type(getByRole('textbox', { name: /Username/i }), 'j');
  await userEvent.type(getByRole('textbox', { name: /Email/i }), 'test');
  await userEvent.type(getByTestId('password'), 'pass');
  await userEvent.type(getByTestId('confirm_password'), 'password1');
  /** The theme toggle's live region is an alert too, empty within this test. */
  const alerts = getAllByRole('alert').filter((alert) => alert.textContent !== '');
  expect(alerts).toHaveLength(5);
  expect(alerts[0]).toHaveTextContent(/Name must be at least 3 characters/i);
  expect(alerts[1]).toHaveTextContent(/Username must be at least 2 characters/i);
  expect(alerts[2]).toHaveTextContent(/You must enter a valid email address/i);
  expect(alerts[3]).toHaveTextContent(/Password must be at least 8 characters/i);
  expect(alerts[4]).toHaveTextContent(/Passwords do not match/i);
});

test.each([
  ['the message of the server', { message: 'Registration failed' }, 'Registration failed'],
  [
    'its own copy for a server that is not ready',
    { message: 'Server text', code: 'REGISTRATION_NOT_READY' },
    'The server is still starting up and needs a moment.',
  ],
])('shows %s when registration fails', async (_case, data, reason) => {
  const mutate = jest.fn();
  const spy = jest.spyOn(mockDataProvider, 'useRegisterUserMutation').mockImplementation(
    (options) =>
      ({
        isLoading: false,
        isError: true,
        mutate: jest.fn((...args: unknown[]) => {
          mutate(...args);
          options?.onError?.({ response: { data } } as never, {} as never, undefined);
        }),
        error: new Error('Registration failed'),
        data: {},
        isSuccess: false,
      }) as never,
  );

  const mockUseGetUserQuery = jest
    .spyOn(authQueries, 'useGetUserQuery')
    .mockReturnValue({ isLoading: false, isError: false, data: {} } as never);
  const mockUseGetStartupConfig = jest
    .spyOn(endpointQueries, 'useGetStartupConfig')
    .mockReturnValue(mockStartupConfig as never);
  const mockUseRefreshTokenMutation = jest
    .spyOn(authMutations, 'useRefreshTokenMutation')
    .mockReturnValue({
      isLoading: false,
      isError: false,
      mutate: jest.fn(),
      data: { token: 'mock-token', user: {} },
    } as never);
  jest
    .spyOn(reactRouter, 'useOutletContext')
    .mockReturnValue({ startupConfig: mockStartupConfig.data });
  jest
    .spyOn(miscDataProvider, 'useGetBannerQuery')
    .mockReturnValue({ isLoading: false, isError: false, data: {} } as never);

  const { getByTestId, getByRole } = render(
    <I18nextProvider i18n={i18n}>
      <AuthLayout
        startupConfig={mockStartupConfig.data as unknown as TStartupConfig}
        isFetching={false}
        error={null}
        startupConfigError={null}
        header={'Create your account'}
        pathname="register"
      >
        <Registration />
      </AuthLayout>
    </I18nextProvider>,
  );

  const form = getByRole('form', { name: /Registration form/i });

  await userEvent.type(getByRole('textbox', { name: /Full name/i }), 'John Doe');
  await userEvent.type(getByRole('textbox', { name: /Username/i }), 'johndoe');
  await userEvent.type(getByRole('textbox', { name: /Email/i }), 'test@test.com');
  await userEvent.type(getByTestId('password'), 'password');
  await userEvent.type(getByTestId('confirm_password'), 'password');
  await userEvent.click(getByRole('button', { name: /Submit registration/i }));

  await waitFor(() => {
    const errorAlert = screen.getByTestId('registration-error');
    expect(errorAlert).toBeInTheDocument();
    expect(errorAlert).toHaveTextContent(
      `There was an error attempting to register your account. Please try again. ${reason}`,
    );
    expect(
      form.compareDocumentPosition(errorAlert) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
  });

  spy.mockRestore();
  mockUseGetUserQuery.mockRestore();
  mockUseGetStartupConfig.mockRestore();
  mockUseRefreshTokenMutation.mockRestore();
});

test('keeps registration form and consent mounted during a background config refetch', () => {
  const { getByRole, getByText } = setup({
    useGetStartupConfigReturnValue: {
      ...mockStartupConfig,
      isFetching: true,
      data: {
        ...mockStartupConfig.data,
        interface: {
          privacyPolicy: { externalUrl: 'https://example.com/privacy' },
          termsOfService: { externalUrl: 'https://example.com/terms' },
        },
      },
    } as typeof mockStartupConfig,
  });

  expect(getByRole('form', { name: /Registration form/i })).toBeVisible();
  expect(getByText(/By continuing, you agree to the/i)).toBeInTheDocument();
});

const withInterface = (interfaceConfig: Partial<NonNullable<TStartupConfig['interface']>>) => ({
  ...mockStartupConfig,
  data: { ...mockStartupConfig.data, interface: interfaceConfig },
});

test('states the consent, with a link to each policy the deployment configured', () => {
  const { getByRole, getByText } = setup({
    useGetStartupConfigReturnValue: withInterface({
      privacyPolicy: { externalUrl: 'https://example.com/privacy' },
      termsOfService: { externalUrl: 'https://example.com/terms' },
    }),
  });

  expect(getByText(/By continuing, you agree to the/i)).toBeInTheDocument();

  const terms = getByRole('link', { name: 'Terms' });
  expect(terms).toHaveAttribute('href', 'https://example.com/terms');
  expect(terms).not.toHaveAttribute('target');

  const privacy = getByRole('link', { name: 'Privacy Policy' });
  expect(privacy).toHaveAttribute('href', 'https://example.com/privacy');
  expect(privacy).not.toHaveAttribute('target');
});

test('claims agreement only to the policy the deployment published', () => {
  const { getByRole, getByText, queryByRole } = setup({
    useGetStartupConfigReturnValue: withInterface({
      privacyPolicy: { externalUrl: 'https://example.com/privacy' },
    }),
  });

  expect(getByText(/By continuing, you acknowledge the/i)).toBeInTheDocument();
  expect(getByRole('link', { name: 'Privacy Policy' })).toBeInTheDocument();
  expect(queryByRole('link', { name: 'Terms' })).not.toBeInTheDocument();
});

test('claims agreement to terms a deployment published without a privacy policy', () => {
  const { getByRole, getByText, queryByRole } = setup({
    useGetStartupConfigReturnValue: withInterface({
      termsOfService: { externalUrl: 'https://example.com/terms' },
    }),
  });

  expect(getByText(/By continuing, you agree to the/i)).toBeInTheDocument();
  expect(getByRole('link', { name: 'Terms' })).toBeInTheDocument();
  expect(queryByRole('link', { name: 'Privacy Policy' })).not.toBeInTheDocument();
});

/** `externalUrl` is an optional string, so an operator can set it to nothing.
 *  A blank one would link back to this page and name a policy that does not
 *  exist, which is worse than saying nothing. */
test('treats a blank policy url as a policy the deployment never published', () => {
  const { getByText, queryByRole } = setup({
    useGetStartupConfigReturnValue: withInterface({
      privacyPolicy: { externalUrl: '  ' },
      termsOfService: { externalUrl: 'https://example.com/terms' },
    }),
  });

  expect(getByText(/By continuing, you agree to the/i)).toBeInTheDocument();
  expect(queryByRole('link', { name: 'Privacy Policy' })).not.toBeInTheDocument();
  expect(document.querySelector('a[href=""]')).toBeNull();
});

test('says nothing about policies a deployment never configured', () => {
  const { queryByText } = setup();

  expect(queryByText(/By continuing/i)).not.toBeInTheDocument();
});

/** A deployment that collects an explicit acceptance after sign-in is not one
 *  where continuing is the agreement, so the form states nothing. */
test('says nothing on a deployment that accepts its terms in a modal', () => {
  const { queryByText } = setup({
    useGetStartupConfigReturnValue: withInterface({
      privacyPolicy: { externalUrl: 'https://example.com/privacy' },
      termsOfService: { externalUrl: 'https://example.com/terms', modalAcceptance: true },
    }),
  });

  expect(queryByText(/By continuing/i)).not.toBeInTheDocument();
});

test('says nothing when every configured policy url is blank', () => {
  const { queryByText } = setup({
    useGetStartupConfigReturnValue: withInterface({
      privacyPolicy: { externalUrl: '' },
      termsOfService: { externalUrl: '' },
    }),
  });

  expect(queryByText(/By continuing/i)).not.toBeInTheDocument();
});

function buildRegistrationEmail(totalLength: number): string {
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
  'accepts and submits registration for valid %i-character emails',
  async (length) => {
    const email = buildRegistrationEmail(length);
    const mutate = jest.fn();
    const { getByRole, getByTestId } = setup({
      useRegisterUserMutationReturnValue: {
        isLoading: false,
        isError: false,
        mutate,
        data: {},
        isSuccess: false,
        error: null,
      },
    });

    fireEvent.change(getByRole('textbox', { name: /Full name/i }), {
      target: { value: 'John Doe' },
    });
    fireEvent.change(getByRole('textbox', { name: /Username/i }), {
      target: { value: 'johndoe' },
    });
    fireEvent.change(getByRole('textbox', { name: /Email/i }), { target: { value: email } });
    fireEvent.change(getByTestId('password'), { target: { value: 'Password123!' } });
    fireEvent.change(getByTestId('confirm_password'), { target: { value: 'Password123!' } });
    await userEvent.click(getByRole('button', { name: /Submit registration/i }));

    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ email }));
    });
  },
);

test('rejects registration emails above the supported upper bound and invalid addresses', async () => {
  const overLimitEmail = buildRegistrationEmail(AUTH_EMAIL_MAX_LENGTH + 1);
  const mutate = jest.fn();
  const { getByRole, getByTestId, findByText } = setup({
    useRegisterUserMutationReturnValue: {
      isLoading: false,
      isError: false,
      mutate,
      data: {},
      isSuccess: false,
      error: null,
    },
  });

  fireEvent.change(getByRole('textbox', { name: /Full name/i }), { target: { value: 'John Doe' } });
  fireEvent.change(getByRole('textbox', { name: /Username/i }), { target: { value: 'johndoe' } });
  fireEvent.change(getByTestId('password'), { target: { value: 'Password123!' } });
  fireEvent.change(getByTestId('confirm_password'), { target: { value: 'Password123!' } });

  const emailInput = getByRole('textbox', { name: /Email/i });
  const submitButton = getByRole('button', { name: /Submit registration/i });

  fireEvent.change(emailInput, { target: { value: overLimitEmail } });
  expect(
    await findByText(`Email should not be longer than ${AUTH_EMAIL_MAX_LENGTH} characters`),
  ).toBeInTheDocument();
  expect(submitButton).toBeDisabled();
  expect(mutate).not.toHaveBeenCalled();

  fireEvent.change(emailInput, { target: { value: 'invalid@domain' } });
  expect(await findByText('You must enter a valid email address')).toBeInTheDocument();
  expect(submitButton).toBeDisabled();
  expect(mutate).not.toHaveBeenCalled();
});
