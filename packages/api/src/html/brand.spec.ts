import { injectBrand } from './brand';

const SHELL = `<head>
    <link rel="icon" type="image/png" sizes="32x32" href="assets/favicon-32x32.png" />
    <link rel="icon" type="image/png" sizes="16x16" href="assets/favicon-16x16.png" />
    <link rel="apple-touch-icon" href="assets/apple-touch-icon-180x180.png" />
    <meta name="viewport" content="width=device-width" />
  </head>`;

describe('injectBrand', () => {
  it('replaces every icon link with the configured image', () => {
    const html = injectBrand(SHELL, { iconUrl: 'https://cdn.example.com/icon.png' });

    expect(html.match(/<link rel="icon"/g)).toHaveLength(1);
    expect(html).toContain('<link rel="icon" href="https://cdn.example.com/icon.png" />');
    expect(html).toContain(
      '<link rel="apple-touch-icon" href="https://cdn.example.com/icon.png" />',
    );
    expect(html).not.toContain('favicon-32x32');
    expect(html).toContain('<meta name="viewport"');
  });

  it('hands the logo to the first render', () => {
    const html = injectBrand(SHELL, {
      url: '/brand/logo.svg',
      darkUrl: 'https://cdn.example.com/d.svg',
    });

    expect(html).toContain('"logoUrl":"/brand/logo.svg"');
    expect(html).toContain('"logoDarkUrl":"https://cdn.example.com/d.svg"');
  });

  it('escapes the URL so it cannot leave the attribute', () => {
    const html = injectBrand(SHELL, { iconUrl: '/icon.png?a="><script>alert(1)</script>' });

    expect(html).not.toContain('<script>');
  });

  it.each([
    undefined,
    null,
    {},
    { iconUrl: '   ', url: '' },
    { iconUrl: 'javascript:alert(1)', url: 'data:image/png;base64,AAAA' },
    { iconUrl: '//evil.example/i.png', darkUrl: '//evil.example/d.png' },
  ])('leaves the shell as built for %p', (logo) => {
    expect(injectBrand(SHELL, logo)).toBe(SHELL);
  });
});
