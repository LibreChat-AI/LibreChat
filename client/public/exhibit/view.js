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
  const MAX_CALLS = 50;
  const MAX_PARAMS = 10;
  const MAX_NAME = 128;
  /** No value that a version can declare is longer. */
  const MAX_VALUE = 2 * 1024;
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
  /** Calls that LibreChat has not answered, by our number, with the page's own. */
  const calls = new Map();
  let lastCall = 0;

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

  /** A call that is not passed on is answered here, so that the page does not wait for it. */
  const passCall = (sender, { id, params }, isTooMany) => {
    const refuse = (code) => sender.postMessage({ id, answer: { ok: false, code } });
    if (isTooMany || calls.size === MAX_CALLS) {
      refuse('busy');
      return;
    }
    const { name, isFresh } = params ?? {};
    const values = Object.entries(params?.arguments ?? {});
    const isValid = ([key, value]) =>
      key.length <= MAX_NAME &&
      (['number', 'boolean'].includes(typeof value) ||
        (typeof value === 'string' && value.length <= MAX_VALUE));
    if (
      typeof name !== 'string' ||
      name.length > MAX_NAME ||
      values.length > MAX_PARAMS ||
      !values.every(isValid)
    ) {
      refuse('invalid_params');
      return;
    }
    const own = ++lastCall;
    calls.set(own, { sender, id });
    host.postMessage({
      id: own,
      method: 'tools/call',
      params: { name, arguments: Object.fromEntries(values), isFresh: isFresh === true },
    });
  };

  /** The page that waited for them is gone. */
  const cancelCalls = () => {
    for (const requestId of calls.keys()) {
      host.postMessage({ method: 'notifications/cancelled', params: { requestId } });
    }
    calls.clear();
  };

  /** What an artifact may ask for or tell. Everything else is dropped. */
  const fromPage = ({ data, currentTarget }) => {
    const isWithin = withinRate();
    if (known && data?.method === 'tools/call') {
      passCall(currentTarget, data, !isWithin);
      return;
    }
    if (!isWithin) {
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
    const isKnown = !known || (URL.canParse(url) && known.has(new URL(url).href));
    host.postMessage({
      method: isKnown ? 'ui/open-link' : 'exhibit/link-refused',
      params: { url },
    });
  };

  const fromHost = ({ data }) => {
    const call = calls.get(data?.id);
    if (call) {
      calls.delete(data.id);
      call.sender.postMessage({ id: call.id, answer: data.answer, refresh: data.refresh });
      return;
    }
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
    cancelCalls();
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
