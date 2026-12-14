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
  /** What `socialLogins` lists, and whether the listed provider's own flag is
   *  set: a button needs both, not just the global switch. */
  providers?: string[];
  googleLoginEnabled?: boolean;
  header?: string | null;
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
  providers,
  googleLoginEnabled,
  interfaceConfig,
  header = 'Create your account',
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
          header={header}
          pathname={pathname}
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
  test('holds a title that names the deployment with a placeholder until the config loads', () => {
    const { container } = setup({
      pathname: '/login',
      startupConfig: null,
      isFetching: true,
      header: null,
    });

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(container.querySelector('.animate-pulse')).toBeInTheDocument();
  });

  test('keeps a screen that needs no config mounted, heading included, while the config loads', () => {
    setup({ pathname: '/login/2fa/setup', startupConfig: null, isFetching: true });

    expect(screen.getByRole('heading', { level: 1, name: 'Create your account' })).toBeVisible();
    expect(screen.getByRole('form', { name: 'Registration form' })).toBeInTheDocument();
  });

  test('keeps the heading and the form mounted during a background config refetch', () => {
    const { container } = setup({
      pathname: '/login',
      isFetching: true,
      interfaceConfig: policies,
    });

    expect(container.querySelector('.animate-pulse')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Create your account' })).toBeVisible();
    expect(screen.getByRole('form', { name: 'Registration form' })).toBeInTheDocument();
  });

  test('keeps a screen that needs no config mounted when the config fails to load', () => {
    setup({
      pathname: '/login/2fa/setup',
      startupConfig: null,
      startupConfigError: new Error('x'),
    });

    expect(screen.getByRole('form', { name: 'Registration form' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  test('keeps the form mounted when a background config refetch fails', () => {
    setup({ pathname: '/login', startupConfigError: new Error('offline') });

    expect(screen.getByRole('form', { name: 'Registration form' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  test('replaces the screen with a retry when the config cannot be loaded', () => {
    const onRetry = jest.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <AuthLayout
          startupConfig={null}
          isFetching={false}
          error={null}
          startupConfigError={new Error('offline')}
          header="Create your account"
          pathname="/login"
          onRetry={onRetry}
        >
          <form aria-label="Registration form" />
        </AuthLayout>
      </I18nextProvider>,
    );

    expect(screen.queryByRole('form', { name: 'Registration form' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test('top-anchors main and caps auth card width to the viewport', () => {
    const { container } = setup({ pathname: '/login' });
    const main = container.querySelector('main');
    const card = main?.firstElementChild;

    expect(main).toHaveClass('justify-start');
    expect(card).toHaveClass('w-full', 'max-w-90');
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
      '/reset-password',
      '/login',
      '/login/2fa/setup',
      '/register',
    ];
    const heights = screens.map(settled);

    expect(heights.every(Number.isFinite)).toBe(true);
    expect(new Set(heights).size).toBe(screens.length);
  });

  test('shows the configured logo, then the bundled one, then a branded wordmark as each fails to load', () => {
    const { container } = setup({
      pathname: '/login',
      appTitle: 'Northwind Auth',
      interfaceConfig: { logo: { url: 'https://cdn.example.com/northwind.svg' } },
    });

    const custom = screen.getByRole('img', { name: /Northwind Auth Logo/i });
    expect(custom).toHaveAttribute('src', 'https://cdn.example.com/northwind.svg');
    expect(custom.parentElement).toHaveClass('h-10');

    fireEvent.error(custom);

    const bundled = screen.getByRole('img', { name: /Northwind Auth Logo/i });
    expect(bundled).toHaveAttribute('src', 'assets/logo.svg');

    fireEvent.error(bundled);

    expect(container.querySelector('img')).toBeNull();
    const fallback = screen.getByRole('img', { name: /Northwind Auth Logo/i });
    expect(fallback.tagName).toBe('SPAN');
    expect(fallback).toHaveTextContent('Northwind Auth');
    expect(fallback.parentElement).toHaveClass('h-10');
  });

  test('defaults blank appTitle to LibreChat and never mounts an unsafe configured logo', () => {
    const { container } = setup({
      pathname: '/login',
      appTitle: '   ',
      interfaceConfig: { logo: { url: 'javascript:alert(1)' } },
    });

    const logo = screen.getByRole('img', { name: /LibreChat Logo/i });
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(logo).toHaveAttribute('src', 'assets/logo.svg');
  });

  test('retries the bundled logo as a new image when the configured one is the same file and fails', () => {
    const { container } = setup({
      pathname: '/login',
      interfaceConfig: { logo: { url: 'assets/logo.svg' } },
    });
    const configured = container.querySelector('img') as HTMLImageElement;

    fireEvent.error(configured);

    /* A browser reports an error once per element, so the retry has to be a new element. */
    const bundled = container.querySelector('img') as HTMLImageElement;
    expect(bundled).not.toBe(configured);
    fireEvent.error(bundled);
    expect(container.querySelector('img')).toBeNull();
  });

  test('swaps in the dark logo for dark mode only when one is configured', () => {
    const { container } = setup({
      pathname: '/login',
      interfaceConfig: { logo: { url: '/brand/light.svg', darkUrl: '/brand/dark.svg' } },
    });

    const [light, dark] = Array.from(container.querySelectorAll('img'));
    expect(light).toHaveAttribute('src', '/brand/light.svg');
    expect(light).toHaveClass('dark:hidden');
    expect(dark).toHaveAttribute('src', '/brand/dark.svg');
    expect(dark).toHaveClass('hidden', 'dark:block');
  });

  test('paints the logo the server announced with the page before the config answers', () => {
    window.__LIBRECHAT_CONFIG__ = { logoUrl: '/brand/boot.svg' };
    try {
      const { container } = setup({ pathname: '/login', startupConfig: null, isFetching: true });

      expect(container.querySelector('img')).toHaveAttribute('src', '/brand/boot.svg');
    } finally {
      delete window.__LIBRECHAT_CONFIG__;
    }
  });

  test('keeps the logo img mounted across parent re-renders with the same source', () => {
    const { container, rerender, startupConfig } = setup({ pathname: '/login' });
    const imgBefore = container.querySelector('img');
    expect(imgBefore).not.toBeNull();

    rerender(
      <I18nextProvider i18n={i18n}>
        <AuthLayout
          startupConfig={startupConfig}
          isFetching={false}
          error={null}
          startupConfigError={null}
          header="Create your account"
          pathname="/login"
        >
          <form aria-label="Registration form" />
        </AuthLayout>
      </I18nextProvider>,
    );

    expect(container.querySelector('img')).toBe(imgBefore);
  });
});
