/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { interfaceSchema } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TStartupConfig } from 'librechat-data-provider';
import { SESSION_KEY } from '~/utils/redirect';
import SocialButton from '../SocialButton';
import Login from '../Login';

let mockConfig: Partial<TStartupConfig>;
const mockSetError = jest.fn();

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useOutletContext: () => ({ startupConfig: mockConfig }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ error: undefined, setError: mockSetError, login: jest.fn() }),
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
        serverDomain={mockConfig.serverDomain}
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
