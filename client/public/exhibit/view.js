/**
 * Runs in the page around an artifact, on the artifact origin. It stands between LibreChat and
 * the artifact: the artifact never gets a channel to LibreChat itself, only to this script,
 * which passes on messages it knows and rebuilds them from checked values.
 */
(() => {
  const MAX_CHARS = 64 * 1024;
  const MAX_PER_SECOND = 20;
  const MAX_REPORTS = 2;
  const MAX_ENTRIES = 20;
  const MAX_TEXT = 500;
  const LINK = /^(?:https?|mailto):/i;
  const { src, hosts, plain, links } = document.currentScript.dataset;
  /** Only a live page has this list. What it has read must not leave in an address of its making. */
  const known = links === undefined ? undefined : new Set(JSON.parse(links));
  const allowed = hosts.split(' ');
  const frame = document.querySelector('iframe');
  let host;
  let page;
  let context;
  let windowStart = 0;
  let received = 0;
  /** The document that told first how it went. One that a link leads to later is left out. */
  let reporter;
  let reports = 0;

  const withinRate = () => {
    const now = performance.now();
    if (now - windowStart > 1000) {
      windowStart = now;
      received = 0;
    }
    received++;
    return received <= MAX_PER_SECOND;
  };

  const read = (entry, names) =>
    Object.fromEntries(
      names
        .map((name) => [name, entry?.[name]])
        .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
        .map(([name, value]) => [
          name,
          typeof value === 'string' ? value.slice(0, MAX_TEXT) : value,
        ]),
    );
  const readAll = (entries, names) =>
    Array.isArray(entries) ? entries.slice(0, MAX_ENTRIES).map((entry) => read(entry, names)) : [];

  /** Only its size and shape. LibreChat checks and cleans what is in it. */
  const passReport = (sender, params) => {
    reporter ??= sender;
    if (reporter !== sender || reports === MAX_REPORTS) {
      return;
    }
    reports++;
    const { status } = read(params, ['status']);
    host.postMessage({
      method: 'exhibit/report',
      params: {
        status,
        errors: readAll(params?.errors, ['message', 'path', 'line']),
        failedRequests: readAll(params?.failedRequests, ['url', 'reason']),
        violations: readAll(params?.violations, ['directive', 'url']),
        signals: read(params?.signals, [
          'textLength',
          'elements',
          'emptyCanvases',
          'overflows',
          'firstContent',
        ]),
      },
    });
  };

  /** What an artifact may ask for or tell. Everything else is dropped. */
  const fromPage = ({ data, currentTarget }) => {
    if (!withinRate()) {
      return;
    }
    if (data?.method === 'exhibit/report') {
      passReport(currentTarget, data.params);
      return;
    }
    if (data?.method !== 'ui/open-link') {
      return;
    }
    const url = data.params?.url;
    if (typeof url !== 'string' || url.length > MAX_CHARS || !LINK.test(url)) {
      return;
    }
    if (!known || (URL.canParse(url) && known.has(new URL(url).href))) {
      host.postMessage({ method: 'ui/open-link', params: { url } });
    }
  };

  const fromHost = ({ data }) => {
    if (data?.method !== 'ui/notifications/host-context-changed') {
      return;
    }
    context = data;
    page?.postMessage(data);
  };

  const reportShown = () => host.postMessage({ method: 'ui/notifications/initialized' });

  addEventListener('message', ({ source, origin, data, ports }) => {
    if (source === window.parent && allowed.includes(origin)) {
      if (data?.method === 'exhibit/connect' && ports[0] && !host) {
        [host] = ports;
        host.onmessage = fromHost;
        frame.src = src;
        if (plain !== undefined) {
          frame.addEventListener('load', reportShown);
        }
      }
      return;
    }
    if (source !== frame.contentWindow || !host) {
      return;
    }
    if (data?.method === 'exhibit/failed') {
      if (withinRate()) {
        host.postMessage({ method: 'exhibit/failed' });
      }
      return;
    }
    if (data?.method === 'exhibit/ready') {
      if (withinRate()) {
        reportShown();
      }
      return;
    }
    /** Every document of the artifact says hello, also after a link to another of its files. */
    if (data?.method !== 'exhibit/hello') {
      return;
    }
    page?.close();
    const channel = new MessageChannel();
    page = channel.port1;
    page.onmessage = fromPage;
    /** A sandboxed page has no origin to address, so the frame itself is what identifies it. */
    frame.contentWindow.postMessage({ method: 'exhibit/connect' }, '*', [channel.port2]);
    if (context) {
      page.postMessage(context);
    }
  });

  /** Says only that the page is there, so it does not matter who hears it. */
  window.parent.postMessage({ method: 'exhibit/hello' }, '*');
})();
