import { injectSidebarBootstrap } from './sidebar';
import { applyCspNonce } from '~/security/csp';

const SHELL =
  '<!DOCTYPE html><html><head><title>LibreChat</title></head>' +
  '<body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>';

function evaluateBootstrap(html: string): Record<string, unknown> | undefined {
  const scripts = Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))
    .map((match) => match[1])
    .filter(Boolean);
  if (scripts.length === 0) {
    return undefined;
  }
  return new Function('window', `${scripts.join('\n')}\nreturn window.__LIBRECHAT_CONFIG__;`)(
    {},
  ) as Record<string, unknown> | undefined;
}

describe('injectSidebarBootstrap', () => {
  it('leaves the shell untouched when neither sidebar setting is configured', () => {
    expect(injectSidebarBootstrap(SHELL)).toBe(SHELL);
    expect(injectSidebarBootstrap(SHELL, null)).toBe(SHELL);
    expect(injectSidebarBootstrap(SHELL, {})).toBe(SHELL);
    expect(
      injectSidebarBootstrap(SHELL, { sidebarPresentation: undefined, sidebarLabels: undefined }),
    ).toBe(SHELL);
    expect(injectSidebarBootstrap(SHELL, { sidebarPresentation: null, sidebarLabels: null })).toBe(
      SHELL,
    );
  });

  it('emits configured sidebarPresentation values ahead of app scripts', () => {
    for (const mode of ['panel', 'workspace'] as const) {
      const html = injectSidebarBootstrap(SHELL, { sidebarPresentation: mode });
      expect(evaluateBootstrap(html)).toEqual({ sidebarPresentation: mode });
      expect(html.indexOf('sidebarPresentation')).toBeLessThan(html.indexOf('/assets/index.js'));
    }
  });

  it('emits configured sidebarLabels booleans ahead of app scripts', () => {
    for (const labels of [true, false]) {
      const html = injectSidebarBootstrap(SHELL, { sidebarLabels: labels });
      expect(evaluateBootstrap(html)).toEqual({ sidebarLabels: labels });
      expect(html.indexOf('sidebarLabels')).toBeLessThan(html.indexOf('/assets/index.js'));
    }
  });

  it('emits both settings together and ignores invalid runtime values', () => {
    const both = injectSidebarBootstrap(SHELL, {
      sidebarPresentation: 'workspace',
      sidebarLabels: true,
    });
    expect(evaluateBootstrap(both)).toEqual({
      sidebarPresentation: 'workspace',
      sidebarLabels: true,
    });

    const invalid = injectSidebarBootstrap(SHELL, {
      sidebarPresentation: 'invalid' as 'panel',
      sidebarLabels: 'always' as unknown as boolean,
    });
    expect(invalid).toBe(SHELL);
  });

  it('takes the nonce a strict CSP requires and does not stack a second copy', () => {
    const once = injectSidebarBootstrap(SHELL, { sidebarPresentation: 'workspace' });
    expect(injectSidebarBootstrap(once, { sidebarPresentation: 'panel' })).toBe(once);

    const nonced = applyCspNonce(once, 'nonce-123');
    expect(nonced).toContain('<script nonce="nonce-123" data-librechat-sidebar-config="true">');
  });
});
