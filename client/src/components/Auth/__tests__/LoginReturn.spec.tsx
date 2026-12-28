/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { interfaceSchema } from 'librechat-data-provider';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

it('persists the same setup destination before automatic OIDC navigation', async () => {
  mockConfig = {
    ...mockConfig,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    openidLabel: 'OpenID',
  };
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );
  await waitFor(() =>
    expect(window.location.href).toBe('http://localhost:3080/librechat/oauth/openid'),
  );
  expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
});

it('keeps an explicit redirect opt-out on the login page with policies configured', () => {
  mockConfig = {
    ...mockConfig,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    registrationEnabled: true,
    interface: policy,
  };
  render(
    <MemoryRouter initialEntries={[`${entry}&redirect=false`]}>
      <Login />
    </MemoryRouter>,
  );
  expect(screen.getByRole('link', { name: 'com_auth_sign_up' })).toBeInTheDocument();
  expect(window.location.pathname).toBe('/librechat/login');
  expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
});

it.each(['continue', 'decline'] as const)(
  'waits for %s before OpenID navigation @scenario:openid-consent',
  (action) => {
    mockConfig = {
      ...mockConfig,
      openidLoginEnabled: true,
      openidAutoRedirect: true,
      interface: policy,
    };
    render(
      <MemoryRouter initialEntries={[entry]}>
        <Login />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'com_ui_terms_of_service' })).toHaveAttribute(
      'href',
      'https://example.com/terms',
    );
    expect(window.location.pathname).toBe('/librechat/login');
    fireEvent.click(
      screen.getByRole('button', {
        name: action === 'continue' ? 'com_auth_terms_accept' : 'com_auth_terms_decline',
      }),
    );
    expect(window.location.pathname).toBe(
      action === 'continue' ? '/librechat/oauth/openid' : '/librechat/login',
    );
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
  },
);

it('shows inline terms before redirecting on modal-acceptance deployments @scenario:openid-inline-terms', () => {
  mockConfig = {
    ...mockConfig,
    openidLoginEnabled: true,
    openidAutoRedirect: true,
    interface: interfaceSchema.parse({
      termsOfService: {
        modalAcceptance: true,
        modalContent: ['First paragraph.', 'Second paragraph.'],
      },
      privacyPolicy: { externalUrl: 'https://example.com/privacy' },
    }),
  };
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );
  expect(screen.getByRole('region')).toHaveTextContent('First paragraph.');
  expect(screen.getByRole('link', { name: 'com_ui_privacy_policy' })).toHaveAttribute(
    'href',
    'https://example.com/privacy',
  );
  expect(window.location.pathname).toBe('/librechat/login');
  fireEvent.click(screen.getByRole('button', { name: 'com_auth_terms_accept' }));
  expect(window.location.pathname).toBe('/librechat/oauth/openid');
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
