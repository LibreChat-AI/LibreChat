import { applyLogoEnvironment } from './logo';

describe('applyLogoEnvironment', () => {
  it('reads the logo from the environment when the yaml sets none', () => {
    const config = applyLogoEnvironment(
      {},
      { APP_LOGO_URL: ' https://cdn.example.com/logo.svg ', APP_ICON_URL: '/brand/icon.png' },
    );

    expect(config.interface?.logo).toEqual({
      url: 'https://cdn.example.com/logo.svg',
      iconUrl: '/brand/icon.png',
    });
  });

  it('lets the yaml win per field over the environment', () => {
    const yaml = { interface: { logo: { url: '/yaml.svg' } } } as never;
    const config = applyLogoEnvironment(yaml, {
      APP_LOGO_URL: '/env.svg',
      APP_LOGO_DARK_URL: '/env-dark.svg',
    });

    expect(config.interface?.logo).toEqual({ url: '/yaml.svg', darkUrl: '/env-dark.svg' });
  });

  it('ignores an environment value that is not an http(s) URL or a relative path', () => {
    const config = {};

    expect(
      applyLogoEnvironment(config, {
        APP_LOGO_URL: 'javascript:alert(1)',
        APP_LOGO_DARK_URL: '//evil.example/logo.svg',
      }),
    ).toBe(config);
  });
});
