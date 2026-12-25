import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TStartupConfig } from 'librechat-data-provider';
import SocialLoginRender from '../SocialLoginRender';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../PasskeySignIn', () => () => null);

const makeConfig = (overrides: Partial<TStartupConfig> = {}): TStartupConfig =>
  ({
    serverDomain: 'https://chat.example.com',
    socialLoginEnabled: true,
    socialLogins: ['openid', 'saml'],
    openidLoginEnabled: true,
    openidLabel: 'Continue with Northwind OIDC',
    openidImageUrl: 'https://cdn.example.com/oidc-wide.png',
    samlLoginEnabled: true,
    samlLabel: 'Continue with Northwind SAML',
    samlImageUrl: 'https://cdn.example.com/saml-wide.png',
    ...overrides,
  }) as unknown as TStartupConfig;

describe('SocialLoginRender', () => {
  it('keeps the configured provider order once the providers form a grid', () => {
    render(
      <SocialLoginRender
        startupConfig={makeConfig({
          socialLogins: ['google', 'github', 'openid', 'discord', 'apple'],
          googleLoginEnabled: true,
          githubLoginEnabled: true,
          discordLoginEnabled: true,
          appleLoginEnabled: true,
        })}
      />,
    );

    const order = screen.getAllByRole('link').map((link) => link.getAttribute('data-testid'));
    expect(order).toEqual(['google', 'github', 'openid', 'discord', 'apple']);
  });

  it('renders custom SSO logos with object-contain shrink-0, decorative alt, and RTL-safe gap', () => {
    render(<SocialLoginRender startupConfig={makeConfig()} />);

    const openidLink = screen.getByTestId('openid');
    const samlLink = screen.getByTestId('saml');
    expect(openidLink.className).toMatch(/\bgap-\d/);
    expect(openidLink).not.toHaveClass('space-x-3');

    const openidImg = openidLink.querySelector('img');
    const samlImg = samlLink.querySelector('img');
    expect(openidImg).toHaveAttribute('src', 'https://cdn.example.com/oidc-wide.png');
    expect(openidImg).toHaveAttribute('alt', '');
    expect(openidImg).toHaveAttribute('aria-hidden', 'true');
    expect(openidImg).toHaveClass('h-5', 'w-5', 'shrink-0', 'object-contain');

    expect(samlImg).toHaveAttribute('src', 'https://cdn.example.com/saml-wide.png');
    expect(samlImg).toHaveAttribute('alt', '');
    expect(samlImg).toHaveClass('h-5', 'w-5', 'shrink-0', 'object-contain');
  });

  it('falls back to OpenID and SAML icons on image failure and recovers when URL changes', () => {
    const { rerender } = render(<SocialLoginRender startupConfig={makeConfig()} />);

    const openidLink = screen.getByTestId('openid');
    const samlLink = screen.getByTestId('saml');

    fireEvent.error(openidLink.querySelector('img') as HTMLImageElement);
    fireEvent.error(samlLink.querySelector('img') as HTMLImageElement);

    expect(openidLink.querySelector('img')).toBeNull();
    expect(openidLink.querySelector('svg')).not.toBeNull();
    expect(samlLink.querySelector('img')).toBeNull();
    expect(samlLink.querySelector('svg')).not.toBeNull();

    // Link accessible name and hit area remain intact after fallback
    expect(screen.getByRole('link', { name: 'Continue with Northwind OIDC' })).toHaveAttribute(
      'href',
      'https://chat.example.com/oauth/openid',
    );

    rerender(
      <SocialLoginRender
        startupConfig={makeConfig({ openidImageUrl: 'https://cdn.example.com/oidc-v2.png' })}
      />,
    );
    expect(openidLink.querySelector('img')).toHaveAttribute(
      'src',
      'https://cdn.example.com/oidc-v2.png',
    );
  });

  it('keeps the img element mounted without reloading when parent re-renders with the same URL', () => {
    const { rerender } = render(<SocialLoginRender startupConfig={makeConfig()} />);
    const openidImg = screen.getByTestId('openid').querySelector('img');
    expect(openidImg).not.toBeNull();

    rerender(<SocialLoginRender startupConfig={makeConfig()} />);
    expect(screen.getByTestId('openid').querySelector('img')).toBe(openidImg);
  });
});
