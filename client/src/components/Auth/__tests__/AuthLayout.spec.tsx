import { I18nextProvider } from 'react-i18next';
import type { TStartupConfig } from 'librechat-data-provider';
import * as endpointQueries from '~/data-provider/Endpoints/queries';
import { fireEvent, render, screen } from 'test/layout-test-utils';
import * as miscDataProvider from '~/data-provider/Misc/queries';
import AuthLayout from '~/components/Auth/AuthLayout';
import i18n from '~/locales/i18n';

/**
 * The auth layout decides where the consent is stated, and a screen that states
 * it does not also carry the footer bar linking the same two policies. Both
 * ways in state it: which of them can create an account is not knowable here
 * (a provider sign-in and an LDAP sign-in both create one, and
 * ALLOW_SOCIAL_REGISTRATION is server-side), and the sentence is about
 * continuing, which both screens do.
 *
 * `test/setupTests.js` stubs `initReactI18next`, so nothing binds the app's
 * i18next instance to react-i18next the way `locales/i18n` does at runtime;
 * `Trans` reads it from the provider below instead.
 */

const PRIVACY_URL = 'https://example.com/privacy';
const TERMS_URL = 'https://example.com/terms';

const policies = {
  privacyPolicy: { externalUrl: PRIVACY_URL },
  termsOfService: { externalUrl: TERMS_URL },
};

type Options = {
  pathname?: string;
  isFetching?: boolean;
  startupConfig?: TStartupConfig | null;
  startupConfigError?: unknown;
  socialLoginEnabled?: boolean;
  appTitle?: string;
  logoSrc?: string;
  /** What `socialLogins` lists, and whether the listed provider's own flag is
   *  set: a button needs both, not just the global switch. */
  providers?: string[];
  googleLoginEnabled?: boolean;
  /** Partial on purpose: a fixture sets the policies under test, and the field
   *  names are still checked against the real interface config. */
  interfaceConfig?: Partial<NonNullable<TStartupConfig['interface']>>;
};

function setup({
  pathname = 'register',
  isFetching = false,
  startupConfig: startupConfigOverride,
  startupConfigError = null,
  socialLoginEnabled = false,
  appTitle = 'LibreChat',
  logoSrc,
  providers,
  googleLoginEnabled,
  interfaceConfig,
}: Options) {
  const startupConfig =
    startupConfigOverride === undefined
      ? ({
          appTitle,
          socialLoginEnabled,
          socialLogins: providers ?? (socialLoginEnabled ? ['google'] : []),
          googleLoginEnabled: googleLoginEnabled ?? socialLoginEnabled,
          serverDomain: 'mock-server',
          interface: interfaceConfig,
        } as unknown as TStartupConfig)
      : startupConfigOverride;

  jest
    .spyOn(endpointQueries, 'useGetStartupConfig')
    //@ts-ignore - the layout reads only the resolved data
    .mockReturnValue({ data: startupConfig, isFetching: false, isError: false });
  jest
    .spyOn(miscDataProvider, 'useGetBannerQuery')
    //@ts-ignore - the banner is not under test
    .mockReturnValue({ data: null, isLoading: false, isError: false });

  return {
    startupConfig,
    ...render(
      <I18nextProvider i18n={i18n}>
        <AuthLayout
          startupConfig={startupConfig}
          isFetching={isFetching}
          error={null}
          startupConfigError={startupConfigError}
          header={'Create your account'}
          pathname={pathname}
          logoSrc={logoSrc}
        >
          <form aria-label="Registration form" />
        </AuthLayout>
      </I18nextProvider>,
    ),
  };
}

const consent = () => screen.queryByText(/By continuing/i);
const footerBar = () => document.querySelector('[role="contentinfo"]');

describe('AuthLayout legal placement', () => {
  /** The registration form states the consent itself, under its own submit
   *  button (Registration.spec covers that); the layout's part is dropping the
   *  footer bar so the same two policies are not linked twice. */
  test('registration drops the footer bar the consent replaces', () => {
    setup({ pathname: 'register', interfaceConfig: policies });

    expect(footerBar()).toBeNull();
    expect(consent()).not.toBeInTheDocument();
  });

  test('the login screen states it too', () => {
    setup({ pathname: 'login', socialLoginEnabled: true, interfaceConfig: policies });

    expect(consent()).toBeInTheDocument();
    expect(document.querySelectorAll(`a[href="${PRIVACY_URL}"]`)).toHaveLength(1);
    expect(document.querySelectorAll(`a[href="${TERMS_URL}"]`)).toHaveLength(1);
    expect(footerBar()).toBeNull();
  });

  /** No provider button is needed for the screen to be a way in: a first LDAP
   *  sign-in creates the account through this very form. */
  test('a login screen with no provider button states it as well', () => {
    setup({ pathname: 'login', socialLoginEnabled: false, interfaceConfig: policies });

    expect(consent()).toBeInTheDocument();
    expect(footerBar()).toBeNull();
  });

  /** The second factor is not a way in of its own; the screen that sent the
   *  reader here already stated the consent. */
  test('the second factor states nothing', () => {
    setup({ pathname: 'login/2fa', socialLoginEnabled: true, interfaceConfig: policies });

    expect(consent()).not.toBeInTheDocument();
    expect(footerBar()).not.toBeNull();
  });

  /** The consent and the footer bar read policy urls the same way, so a blank
   *  one is not a policy on one screen and a link to nowhere on the other. */
  test('a blank policy url leaves neither a consent nor a link in the footer bar', () => {
    setup({ pathname: 'login', interfaceConfig: { privacyPolicy: { externalUrl: '  ' } } });

    expect(consent()).not.toBeInTheDocument();
    expect(footerBar()).not.toBeNull();
    expect(document.querySelector('[role="contentinfo"] a')).toBeNull();
  });

  /** A link that would run script is no policy at all: the sign-in page renders
   *  it nowhere, so a stored `javascript:` url cannot run in a visitor's session. */
  test('a script policy url leaves no link on the sign-in screen', () => {
    setup({
      pathname: 'login',
      interfaceConfig: {
        privacyPolicy: { externalUrl: 'javascript:alert(document.domain)' },
        termsOfService: { externalUrl: TERMS_URL },
      },
    });

    expect(consent()).toBeInTheDocument();
    expect(document.querySelectorAll(`a[href="${TERMS_URL}"]`)).toHaveLength(1);
    expect(document.querySelector('a[href^="javascript" i]')).toBeNull();
    expect(screen.queryByRole('link', { name: /privacy policy/i })).toBeNull();
  });

  /** Registration keeps its form and consent mounted across a background refetch
   *  once config has loaded, so the layout keeps the footer bar dropped too. */
  test('registration refetching its config keeps the footer bar dropped', () => {
    setup({ pathname: 'register', isFetching: true, interfaceConfig: policies });

    expect(consent()).not.toBeInTheDocument();
    expect(footerBar()).toBeNull();
  });

  test('registration whose config failed keeps the footer bar', () => {
    setup({
      pathname: 'register',
      startupConfigError: new Error('config unavailable'),
      interfaceConfig: policies,
    });

    expect(consent()).not.toBeInTheDocument();
    expect(footerBar()).not.toBeNull();
  });

  /** The login screen states it itself, so a background refetch of an already
   *  known config must not swap the sentence for the bar and back. */
  test('the login screen keeps the consent across a background refetch', () => {
    setup({ pathname: 'login', isFetching: true, interfaceConfig: policies });

    expect(consent()).toBeInTheDocument();
    expect(footerBar()).toBeNull();
  });

  /** A deployment that asks for explicit acceptance in a modal after sign-in
   *  must not be told it already agreed by continuing. */
  test('a modal-acceptance deployment keeps the bare links instead', () => {
    setup({
      pathname: 'register',
      interfaceConfig: {
        privacyPolicy: { externalUrl: PRIVACY_URL },
        termsOfService: { externalUrl: TERMS_URL, modalAcceptance: true },
      },
    });

    expect(consent()).not.toBeInTheDocument();
    expect(footerBar()).not.toBeNull();
    expect(document.querySelectorAll(`a[href="${TERMS_URL}"]`)).toHaveLength(1);
  });

  test('a deployment with no policies keeps the footer bar it always had', () => {
    setup({ pathname: 'register', interfaceConfig: undefined });

    expect(consent()).not.toBeInTheDocument();
    expect(footerBar()).not.toBeNull();
  });
});

describe('AuthLayout stability', () => {
  test('blinks the logo during initial cold load while still rendering the heading immediately', () => {
    const { container } = setup({
      pathname: '/login/2fa/setup',
      startupConfig: null,
      isFetching: true,
    });

    expect(container.querySelector('.animate-logo-blink')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Create your account' })).toBeVisible();
  });

  test('does not re-blink the logo or unmount the heading during a background config refetch', () => {
    const { container } = setup({
      pathname: '/login',
      isFetching: true,
      interfaceConfig: policies,
    });

    expect(container.querySelector('.animate-logo-blink')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Create your account' })).toBeVisible();
  });

  test('top-anchors main and caps auth card width to the viewport', () => {
    const { container } = setup({ pathname: '/login' });
    const main = container.querySelector('main');
    const card = main?.firstElementChild;

    expect(main).toHaveClass('justify-start');
    expect(card).toHaveClass('w-authPageWidth', 'max-w-full');
  });

  /** The card is centered for its screen's settled height and never moves afterwards, so a
   *  short screen sits lower than a tall one. */
  test('places each screen from its own settled height', () => {
    const settled = (pathname: string) => {
      const { container, unmount } = setup({ pathname });
      const top = container.querySelector('main')?.style.getPropertyValue('--auth-top') ?? '';
      unmount();
      return Number(/- ([\d.]+)rem/.exec(top)?.[1]);
    };

    const screens = [
      '/forgot-password',
      '/login/2fa',
      '/reset-password',
      '/login',
      '/login/2fa/setup',
      '/register',
    ];
    const heights = screens.map(settled);

    expect(heights.every(Number.isFinite)).toBe(true);
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
    expect(new Set(heights).size).toBe(screens.length);
  });

  test('falls back to a branded accessible wordmark on logo error while keeping h-10 geometry and recovers on source change', () => {
    const { container, rerender, startupConfig } = setup({
      pathname: '/login',
      appTitle: 'Northwind Auth',
      logoSrc: 'assets/broken-logo.svg',
    });

    const logoImg = screen.getByRole('img', { name: /Northwind Auth Logo/i });
    expect(logoImg.tagName).toBe('IMG');
    expect(logoImg.parentElement).toHaveClass('h-10');

    fireEvent.error(logoImg);

    expect(container.querySelector('img')).toBeNull();
    const fallback = screen.getByRole('img', { name: /Northwind Auth Logo/i });
    expect(fallback.tagName).toBe('SPAN');
    expect(fallback).toHaveTextContent('Northwind Auth');
    expect(fallback.parentElement).toHaveClass('h-10');

    rerender(
      <I18nextProvider i18n={i18n}>
        <AuthLayout
          startupConfig={startupConfig}
          isFetching={false}
          error={null}
          startupConfigError={null}
          header={'Create your account'}
          pathname="/login"
          logoSrc="assets/recovered-logo.svg"
        >
          <form aria-label="Registration form" />
        </AuthLayout>
      </I18nextProvider>,
    );

    const recoveredImg = screen.getByRole('img', { name: /Northwind Auth Logo/i });
    expect(recoveredImg.tagName).toBe('IMG');
    expect(recoveredImg).toHaveAttribute('src', 'assets/recovered-logo.svg');
  });

  test('defaults blank appTitle to LibreChat and rejects unsafe logo sources without mounting an img', () => {
    const { container } = setup({
      pathname: '/login',
      appTitle: '   ',
      logoSrc: 'javascript:alert(1)',
    });

    expect(container.querySelector('img')).toBeNull();
    const fallback = screen.getByRole('img', { name: /LibreChat Logo/i });
    expect(fallback).toHaveTextContent('LibreChat');
  });

  test('keeps the logo img mounted across parent re-renders with the same source', () => {
    const { container, rerender, startupConfig } = setup({
      pathname: '/login',
      logoSrc: 'assets/logo.svg',
    });
    const imgBefore = container.querySelector('img');
    expect(imgBefore).not.toBeNull();

    rerender(
      <I18nextProvider i18n={i18n}>
        <AuthLayout
          startupConfig={startupConfig}
          isFetching={false}
          error={null}
          startupConfigError={null}
          header={'Create your account'}
          pathname="/login"
          logoSrc="assets/logo.svg"
        >
          <form aria-label="Registration form" />
        </AuthLayout>
      </I18nextProvider>,
    );

    expect(container.querySelector('img')).toBe(imgBefore);
  });
});
