import type { ProxyOptions } from 'vite';

/**
 * Forwards `/live/` to a running LibreChat. A request carries the cookies the browser has for this
 * host, so a page whose reader is signed in there needs nothing else. A token, when the dev
 * server was given one, is added here and never reaches the page, so only the page itself may
 * send a request through: another site open in the same browser is refused.
 */
export function forward(target: string, token?: string): Record<string, ProxyOptions> {
  return {
    '^/live/': {
      target,
      changeOrigin: true,
      rewrite: (path) => path.slice('/live'.length),
      bypass: ({ headers }) => (headers['sec-fetch-site'] === 'same-origin' ? undefined : false),
      configure: (proxy) => {
        proxy.on('proxyReq', (request) => {
          request.setHeader('origin', target);
          if (token) request.setHeader('authorization', `Bearer ${token}`);
        });
      },
    },
  };
}
