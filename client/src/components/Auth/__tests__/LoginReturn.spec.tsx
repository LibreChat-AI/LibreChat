/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import axios from 'axios';
import { interfaceSchema } from 'librechat-data-provider';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TStartupConfig } from 'librechat-data-provider';
import { requireManualSignIn, resumeAutoSignIn } from '~/utils/logout';
import TwoFactorSetupScreen from '../TwoFactorSetupScreen';
import RequestPasswordReset from '../RequestPasswordReset';
import { SESSION_KEY } from '~/utils/redirect';
import ResetPassword from '../ResetPassword';
import Registration from '../Registration';
import SocialButton from '../SocialButton';
import Login from '../Login';

let mockConfig: Partial<TStartupConfig> | undefined;
const mockSetError = jest.fn();

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useOutletContext: () => ({ startupConfig: mockConfig }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({
    error: undefined,
    setError: mockSetError,
    login: jest.fn(),
    completeAuthentication: jest.fn(),
  }),
}));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({
    error: undefined,
    setError: mockSetError,
    login: jest.fn(),
    completeAuthentication: jest.fn(),
  }),
}));
jest.mock('../LoginForm', () => () => null);
jest.mock('~/components/Brand/Logo', () => () => null);

const destination = '/code/setup/setup-attempt';
const policy = interfaceSchema.parse({
  termsOfService: { externalUrl: 'https://example.com/terms' },
});
const entry = `/login?redirect_to=${encodeURIComponent(destination)}`;

beforeEach(() => {
  sessionStorage.clear();
  mockConfig = { serverDomain: 'http://localhost:3080/librechat', emailLoginEnabled: false };
  window.history.replaceState({}, '', `/librechat${entry}`);
});

afterEach(() => {
  sessionStorage.clear();
  window.history.replaceState({}, '', '/');
});

it('persists the setup destination before an OAuth provider navigation', async () => {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
      <SocialButton
        id="google"
        enabled
        serverDomain={mockConfig?.serverDomain}
        oauthPath="google"
        label="Google"
        Icon={() => null}
      />
    </MemoryRouter>,
  );
  const link = screen.getByRole('link', { name: 'Google' });
  // Prevent the external navigation while observing the real provider link and handoff storage.
  link.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(link);
  expect(link).toHaveAttribute('href', 'http://localhost:3080/librechat/oauth/google');
  expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
});

it.each([
  ['no policies', undefined],
  ['terms link @scenario:openid-consent', policy],
  [
    'privacy link',
    interfaceSchema.parse({ privacyPolicy: { externalUrl: 'https://example.com/privacy' } }),
  ],
  [
    'inline terms @scenario:openid-inline-terms',
    interfaceSchema.parse({
      termsOfService: {
        modalAcceptance: true,
        modalContent: ['First paragraph.', 'Second paragraph.'],
      },
    }),
  ],
  [
    'required terms without content',
    interfaceSchema.parse({ termsOfService: { modalAcceptance: true } }),
  ],
] as const)('automatically opens OpenID and keeps the return address with %s', (_, settings) => {
  mockConfig = {
    ...mockConfig,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    openidLabel: 'OpenID',
    interface: settings,
  };
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );
  expect(window.location.href).toBe('http://localhost:3080/librechat/oauth/openid');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
});

it.each([
  { reason: 'explicit opt-out', query: '&redirect=false' },
  { reason: 'provider error', query: '&redirect=false&error=auth_failed' },
  { reason: 'automatic redirect disabled', query: '', config: { openidAutoRedirect: false } },
  { reason: 'OpenID disabled', query: '', config: { openidLoginEnabled: false } },
  { reason: 'missing server domain', query: '', config: { serverDomain: undefined } },
])('stays on login with policies configured and $reason', ({ query, config }) => {
  mockConfig = {
    ...mockConfig,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    registrationEnabled: true,
    interface: policy,
    ...config,
  };
  render(
    <MemoryRouter initialEntries={[`${entry}${query}`]}>
      <Login />
    </MemoryRouter>,
  );
  expect(screen.getByRole('link', { name: 'com_auth_sign_up' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(window.location.pathname).toBe('/librechat/login');
  expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
});

it('falls back to OpenIDIcon on auto-redirect image error, recovers on source change, and keeps the img mounted for the same URL', () => {
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockConfig = {
    ...mockConfig,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    openidLabel: 'Northwind SSO',
    openidImageUrl: 'https://cdn.example.com/oidc-broken.png',
  };

  const { rerender } = render(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );

  expect(window.location.pathname).toBe('/librechat/oauth/openid');
  const openidLink = screen.getByTestId('openid');
  const img = openidLink.querySelector('img');
  expect(img).toHaveAttribute('src', 'https://cdn.example.com/oidc-broken.png');
  expect(img).toHaveAttribute('alt', '');
  expect(img).toHaveAttribute('aria-hidden', 'true');
  expect(img).toHaveClass('h-5', 'w-5', 'shrink-0', 'object-contain');

  // Same URL across parent re-render keeps the img DOM node mounted without reloading
  mockConfig = { ...mockConfig };
  rerender(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );
  expect(openidLink.querySelector('img')).toBe(img);

  // Broken image switches cleanly to OpenIDIcon while preserving link href and accessible name
  fireEvent.error(img as HTMLImageElement);
  expect(openidLink.querySelector('img')).toBeNull();
  expect(openidLink.querySelector('svg#openid')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Northwind SSO' })).toHaveAttribute(
    'href',
    'http://localhost:3080/librechat/oauth/openid',
  );

  // Changing openidImageUrl clears fallback immediately and mounts the new image
  mockConfig = {
    ...mockConfig,
    openidImageUrl: 'https://cdn.example.com/oidc-v2.png',
  };
  rerender(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );
  expect(openidLink.querySelector('img')).toHaveAttribute(
    'src',
    'https://cdn.example.com/oidc-v2.png',
  );
  expect(openidLink.querySelector('svg#openid')).toBeNull();

  // Returning to the earlier URL retries rather than staying stuck on the prior error
  mockConfig = {
    ...mockConfig,
    openidImageUrl: 'https://cdn.example.com/oidc-broken.png',
  };
  rerender(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );
  expect(openidLink.querySelector('img')).toHaveAttribute(
    'src',
    'https://cdn.example.com/oidc-broken.png',
  );

  logSpy.mockRestore();
});

it('falls back directly to OpenIDIcon when auto-redirect openidImageUrl is blank or uses an unsafe scheme', () => {
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockConfig = {
    ...mockConfig,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    openidLabel: 'Northwind SSO',
    openidImageUrl: 'javascript:alert(1)',
  };

  render(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );

  const openidLink = screen.getByTestId('openid');
  expect(openidLink.querySelector('img')).toBeNull();
  expect(openidLink.querySelector('svg#openid')).toBeInTheDocument();
  logSpy.mockRestore();
});

it.each(['', '&error=auth_failed', '&error=auth_banned', '&error=auth_rate_limited'])(
  'keeps the manual login choice when config retry remounts login (redirect=false%s)',
  (error) => {
    const page = (blocked: boolean) => (
      <MemoryRouter initialEntries={[`${entry}&redirect=false${error}`]}>
        {blocked ? null : <Login />}
      </MemoryRouter>
    );
    const { rerender } = render(page(false));
    rerender(page(true));
    mockConfig = { ...mockConfig, openidLoginEnabled: true, openidAutoRedirect: true };
    rerender(page(false));
    expect(window.location.pathname).toBe('/librechat/login');
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
  },
);

it.each(['', '&error=auth_failed'])(
  'offers OpenID on a manual visit without a listed provider%s',
  (error) => {
    mockConfig = {
      ...mockConfig,
      openidLoginEnabled: true,
      openidAutoRedirect: true,
      openidLabel: 'OpenID',
      socialLoginEnabled: true,
      socialLogins: [],
    };
    render(
      <MemoryRouter initialEntries={[`${entry}&redirect=false${error}`]}>
        <Login />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'OpenID' })).toHaveAttribute(
      'href',
      'http://localhost:3080/librechat/oauth/openid',
    );
    expect(window.location.pathname).toBe('/librechat/login');
  },
);

it('stays on login while a provider sign-out is pending', () => {
  mockConfig = {
    ...mockConfig,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    openidLabel: 'OpenID',
  };
  localStorage.setItem('logoutPending', '');
  try {
    render(
      <MemoryRouter initialEntries={[entry]}>
        <Login />
      </MemoryRouter>,
    );
    expect(window.location.pathname).toBe('/librechat/login');
  } finally {
    localStorage.removeItem('logoutPending');
  }
});

it('waits on login when another tab signs out before startup config arrives, and stays manual once cleared', () => {
  mockConfig = undefined;
  try {
    const { rerender } = render(
      <MemoryRouter initialEntries={[entry]}>
        <Login />
      </MemoryRouter>,
    );
    requireManualSignIn();
    mockConfig = {
      serverDomain: 'http://localhost:3080/librechat',
      emailLoginEnabled: true,
      openidLoginEnabled: true,
      openidAutoRedirect: true,
      openidLabel: 'OpenID',
    };
    rerender(
      <MemoryRouter initialEntries={[entry]}>
        <Login />
      </MemoryRouter>,
    );
    expect(window.location.pathname).toBe('/librechat/login');
    expect(screen.getByRole('link', { name: 'OpenID' })).toBeInTheDocument();

    resumeAutoSignIn(true);
    mockConfig = { ...mockConfig };
    rerender(
      <MemoryRouter initialEntries={[entry]}>
        <Login />
      </MemoryRouter>,
    );
    expect(window.location.pathname).toBe('/librechat/login');
  } finally {
    resumeAutoSignIn(true);
  }
});

it('returns to the waiting sign-in page from password reset, registration, and required two-factor setup', async () => {
  const originalAdapter = axios.defaults.adapter;
  axios.defaults.adapter = async (config) => ({
    data: { message: 'ok' },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  });
  const autoConfig: Partial<TStartupConfig> = {
    serverDomain: 'http://localhost:3080/librechat',
    emailLoginEnabled: true,
    emailEnabled: true,
    registrationEnabled: true,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    openidLabel: 'OpenID',
  };
  const openRouter = (initial: string, element: React.ReactElement) => {
    window.history.replaceState({}, '', '/librechat/start');
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[initial]}>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/forgot-password" element={element} />
            <Route path="/register" element={element} />
            <Route path="/reset-password" element={element} />
            <Route path="/login/2fa/setup" element={element} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  const expectWaitingLogin = () => {
    expect(window.location.pathname).not.toBe('/librechat/oauth/openid');
    expect(screen.queryByRole('link', { name: 'com_auth_other_ways' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'OpenID' })).toBeInTheDocument();
  };
  const followLink = (href: string | null) => {
    expect(href).toBeTruthy();
    const url = new URL(href!, 'http://localhost:3080');
    window.history.replaceState({}, '', '/librechat/login');
    const view = render(
      <MemoryRouter initialEntries={[`${url.pathname}${url.search}`]}>
        <Login />
      </MemoryRouter>,
    );
    expectWaitingLogin();
    view.unmount();
  };

  try {
    mockConfig = autoConfig;

    // 1. Forgot password link back to sign in
    const forgot = openRouter('/forgot-password', <RequestPasswordReset />);
    const forgotHref = screen
      .getByRole('link', { name: 'com_auth_back_to_sign_in' })
      .getAttribute('href');
    forgot.unmount();
    followLink(forgotHref);

    // 2. Registration sign-in link
    const reg = openRouter('/register', <Registration />);
    const regHref = screen.getByRole('link', { name: 'com_auth_sign_in' }).getAttribute('href');
    reg.unmount();
    followLink(regHref);

    // 3. Registration closed button back to sign in
    mockConfig = { ...autoConfig, registrationEnabled: false };
    const closed = openRouter('/register', <Registration />);
    fireEvent.click(screen.getByRole('button', { name: 'com_auth_back_to_sign_in' }));
    expectWaitingLogin();
    closed.unmount();

    // 4. After password reset button to sign in
    mockConfig = autoConfig;
    const reset = openRouter('/reset-password?token=t&userId=u', <ResetPassword />);
    fireEvent.change(screen.getByLabelText('com_auth_password_new'), {
      target: { value: 'NewPassword123!' },
    });
    fireEvent.change(screen.getByLabelText('com_auth_password_confirm'), {
      target: { value: 'NewPassword123!' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_auth_submit_registration' }));
    fireEvent.click(await screen.findByRole('button', { name: 'com_auth_sign_in' }));
    expectWaitingLogin();
    reset.unmount();

    // 5. Required 2FA setup (expired / missing token) back to sign in, keeping safe redirect_to
    sessionStorage.clear();
    const setup = openRouter(
      `/login/2fa/setup?redirect_to=${encodeURIComponent(destination)}`,
      <TwoFactorSetupScreen />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'com_auth_back_to_sign_in' }));
    await waitFor(() => expectWaitingLogin());
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
    setup.unmount();
  } finally {
    axios.defaults.adapter = originalAdapter;
  }
});
