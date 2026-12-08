import { injectBrandIcon } from './icon';

const SHELL = `<head>
    <link rel="icon" type="image/png" sizes="32x32" href="assets/favicon-32x32.png" />
    <link rel="icon" type="image/png" sizes="16x16" href="assets/favicon-16x16.png" />
    <link rel="apple-touch-icon" href="assets/apple-touch-icon-180x180.png" />
    <meta name="viewport" content="width=device-width" />
  </head>`;

describe('injectBrandIcon', () => {
  it('replaces every icon link with the configured image', () => {
    const html = injectBrandIcon(SHELL, 'https://cdn.example.com/icon.png');

    expect(html.match(/<link rel="icon"/g)).toHaveLength(1);
    expect(html).toContain('<link rel="icon" href="https://cdn.example.com/icon.png" />');
    expect(html).toContain(
      '<link rel="apple-touch-icon" href="https://cdn.example.com/icon.png" />',
    );
    expect(html).not.toContain('favicon-32x32');
    expect(html).toContain('<meta name="viewport"');
  });

  it('escapes the URL so it cannot leave the attribute', () => {
    const html = injectBrandIcon(SHELL, '/icon.png?a="><script>alert(1)</script>');

    expect(html).not.toContain('<script>');
  });

  it.each([
    undefined,
    null,
    '',
    '   ',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    '//evil.example/i.png',
  ])('leaves the shell as built for %p', (iconUrl) => {
    expect(injectBrandIcon(SHELL, iconUrl)).toBe(SHELL);
  });
});
