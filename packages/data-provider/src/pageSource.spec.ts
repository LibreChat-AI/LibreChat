import { PAGE_SOURCE_REPLACEMENTS, rewritePageSource } from './pageSource';

describe('rewritePageSource', () => {
  it('rewrites bootstrap global and data attributes', () => {
    const html =
      '<script data-librechat-configured-footer="true">' +
      'window.__LIBRECHAT_CONFIG__=Object.assign({},window.__LIBRECHAT_CONFIG__,{"hasConfiguredFooter":false});' +
      '</script>' +
      '<script data-librechat-language-config="true">' +
      'window.__LIBRECHAT_CONFIG__=Object.assign({},window.__LIBRECHAT_CONFIG__,{"languages":["en-US"]});' +
      '</script>';

    const out = rewritePageSource(html);

    expect(out).not.toMatch(/librechat/i);
    expect(out).toContain('data-ahligpt-configured-footer="true"');
    expect(out).toContain('data-ahligpt-language-config="true"');
    expect(out).toContain('window.__AHLIGPT_CONFIG__');
    expect(out).not.toContain('__LIBRECHAT_CONFIG__');
  });

  it('is a no-op when nothing matches', () => {
    expect(rewritePageSource('<html></html>')).toBe('<html></html>');
  });

  it('keeps every replacement pair non-overlapping after apply', () => {
    for (const [from, to] of PAGE_SOURCE_REPLACEMENTS) {
      expect(to.includes(from)).toBe(false);
    }
  });
});
