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
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_' + action }));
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
    }),
  };
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );
  expect(screen.getByRole('region')).toHaveTextContent('First paragraph.');
  expect(window.location.pathname).toBe('/librechat/login');
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_continue' }));
  expect(window.location.pathname).toBe('/librechat/oauth/openid');
});
