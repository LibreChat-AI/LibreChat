/**
 * First script of every artifact page. It gives the page the theme of LibreChat and turns links
 * to other sites into requests to open them. It shares the page with code we do not control, so
 * nothing here is a protection: those are the response policy, the sandbox and `view.js`.
 */
(() => {
  const VARIABLE = /^--[a-z0-9-]{1,64}$/;
  const root = document.documentElement;
  const { parent } = window;
  let port;

  const applyContext = ({ theme, styles } = {}) => {
    if (theme === 'light' || theme === 'dark') {
      root.dataset.theme = theme;
    }
    for (const [name, value] of Object.entries(styles?.variables ?? {})) {
      if (VARIABLE.test(name) && typeof value === 'string') {
        root.style.setProperty(name, value);
      }
    }
  };

  addEventListener('message', ({ source, data, ports }) => {
    if (source !== parent || data?.method !== 'exhibit/connect' || !ports[0] || port) {
      return;
    }
    [port] = ports;
    port.onmessage = (event) => {
      if (event.data?.method === 'ui/notifications/host-context-changed') {
        applyContext(event.data.params);
      }
    };
  });

  /** The script of our reader page did not arrive, so it cannot say so itself. */
  addEventListener(
    'error',
    ({ target }) => {
      if (target instanceof Element && target.matches('#reader ~ script')) {
        parent.postMessage({ method: 'exhibit/failed' }, '*');
      }
    },
    true,
  );

  /**
   * LibreChat covers the page until there is something to see, so that no white area flashes in a
   * dark window. A slow image must not keep it covered. Our reader page says this by itself.
   */
  const reportReady = () => {
    if (!document.getElementById('reader')?.dataset.kind) {
      parent.postMessage({ method: 'exhibit/ready' }, '*');
    }
  };
  addEventListener('load', reportReady);
  addEventListener('DOMContentLoaded', () => setTimeout(reportReady, 1000));

  /** Last in line, so that a page that handles its own links keeps doing so. */
  addEventListener('click', (event) => {
    const link = event
      .composedPath()
      .find((node) => node instanceof Element && node.matches('a[href], area[href]'));
    const target = link?.getAttribute('href') ?? '';
    if (!link || event.defaultPrevented || !URL.canParse(target, document.baseURI)) {
      return;
    }
    const { href, protocol, origin } = new URL(target, document.baseURI);
    if (origin === new URL(document.baseURI).origin) {
      /** A new tab cannot be opened from here, so a link to another file opens in place. */
      if (link.target && link.target !== '_self') {
        event.preventDefault();
        location.assign(href);
      }
      return;
    }
    event.preventDefault();
    if (protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:') {
      port?.postMessage({ method: 'ui/open-link', params: { url: href } });
    }
  });

  parent.postMessage({ method: 'exhibit/hello' }, '*');
})();
