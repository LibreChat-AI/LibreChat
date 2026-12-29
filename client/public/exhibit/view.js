/**
 * Runs in the page around an artifact, on the artifact origin. It stands between LibreChat and
 * the artifact: the artifact never gets a channel to LibreChat itself, only to this script,
 * which passes on messages it knows and rebuilds them from checked values.
 *
 * It also runs in a place in which one artifact shows another. That page holds only a ticket, and
 * learns from LibreChat what to show.
 */
(() => {
  const MAX_CHARS = 64 * 1024;
  const MAX_PER_SECOND = 20;
  const MAX_REPORTS = 2;
  const MAX_ENTRIES = 20;
  const MAX_PLACES = 50;
  const MAX_TEXT = 500;
  const MAX_CALLS = 50;
  const MAX_PARAMS = 10;
  const MAX_NAME = 128;
  /** No value that a version can declare is longer. */
  const MAX_VALUE = 2 * 1024;
  /** LibreChat may not have heard of a place that has no answer by then. */
  const SILENCE_MS = 8_000;
  const LINK = /^(?:https?|mailto):/i;
  const { src, hosts, plain, links, ticket, sandbox, lost } = document.currentScript.dataset;
  /** Only a live page has this list. What it has read must not leave in an address of its making. */
  let known = links === undefined ? undefined : new Set(JSON.parse(links));
  const allowed = hosts.split(' ');
  let frame = document.querySelector('iframe');
  let host;
  /** In a place: what to say when it cannot show its artifact. */
  let words;
  /** In a place: the channels that LibreChat may answer on, until it has. */
  let asked = [];
  /** In a place: runs until its artifact has said something. */
  let silence;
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
  const readAll = (entries, names, max = MAX_ENTRIES) =>
    Array.isArray(entries) ? entries.slice(0, max).map((entry) => read(entry, names)) : [];

  /** For a drawing. */
  const passMarked = ({ id, params }) => {
    const { element, inside, places } = params ?? {};
    const about = ['name', 'text'];
    host.postMessage({
      ...read({ id }, ['id']),
      method: 'exhibit/marked',
      params: {
        ...read(params, ['page', 'part', 'x', 'y', 'isInPart', 'isFixed', 'isMoving']),
        ...(element && { element: read(element, about) }),
        inside: readAll(inside, about),
        places: readAll(places, about, MAX_PLACES),
      },
    });
  };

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
    if (data?.method === 'exhibit/marked') {
      passMarked(data);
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
    if (data?.method === 'exhibit/mark') {
      /** A picture or a text cannot answer. */
      if (page) {
        page.postMessage(data);
      } else {
        host.postMessage({ id: data.id, method: 'exhibit/marked', params: { isPlain: true } });
      }
      return;
    }
    const call = calls.get(data?.id);
    if (call) {
      calls.delete(data.id);
      call.sender.postMessage({ id: call.id, answer: data.answer, refresh: data.refresh });
      return;
    }
    /** The artifact is there, but cannot run where it is. */
    if (ticket !== undefined && data?.method === 'exhibit/hidden') {
      cover(data.params.text);
      return;
    }
    if (data?.method !== 'ui/notifications/host-context-changed') {
      return;
    }
    context = data;
    document.documentElement.dataset.theme = data.params?.theme;
    page?.postMessage(data);
  };

  const reportShown = () => host.postMessage({ method: 'ui/notifications/initialized' });

  /** Words in place of an artifact, with a button if it can help to ask once more. */
  const say = (text, again, retry) => {
    document.querySelector('p')?.remove();
    const line = document.createElement('p');
    line.setAttribute('role', 'status');
    line.textContent = text;
    if (again) {
      const button = document.createElement('button');
      button.textContent = again;
      button.addEventListener('click', retry);
      line.append(button);
    }
    document.body.append(line);
  };

  /** Puts words over an artifact that is there but shows nothing. */
  const cover = (text, again) => {
    clearTimeout(silence);
    silence = undefined;
    frame.hidden = true;
    say(text, again, askAgain);
  };
  const uncover = () => {
    if (silence !== undefined) {
      clearTimeout(silence);
      silence = undefined;
      frame.hidden = false;
      document.querySelector('p')?.remove();
    }
  };

  /** The person has asked for it, so LibreChat does not answer with what it found a moment ago. */
  const askAgain = () => {
    (host ? [host] : asked).forEach((port) => port.postMessage({ method: 'exhibit/again' }));
    location.reload();
  };

  /** What to say without LibreChat comes from the page around this one. It is only shown. */
  const readWords = () => {
    const given = new URLSearchParams(location.hash.slice(1));
    document.documentElement.dataset.theme = given.get('theme') ?? '';
    return [given.get('failed') ?? 'This could not be loaded', given.get('again') ?? 'Try again'];
  };

  /**
   * Shows what LibreChat has found for this place, or its words when there is nothing to show. The
   * artifact around this page may lead frames in here elsewhere, so the frame can go nowhere else
   * before there is one. There is one in any case: that artifact can count them.
   */
  const fill = ({ url, scope, title = '', links: own, isPlain, text = '', again }) => {
    document.querySelector('p')?.remove();
    const policy = document.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = `frame-src ${url ? scope : "'none'"}`;
    document.head.append(policy);
    known = own && new Set(own);
    frame = document.createElement('iframe');
    frame.setAttribute('sandbox', sandbox);
    frame.referrerPolicy = 'no-referrer';
    frame.title = title;
    if (url) {
      frame.src = url;
      /** Not `cover`: one that says something after all is shown then. */
      silence = setTimeout(() => {
        frame.hidden = true;
        say(...words, askAgain);
      }, SILENCE_MS);
      if (isPlain) {
        frame.addEventListener('load', () => {
          uncover();
          reportShown();
        });
      }
    } else {
      frame.hidden = true;
      say(text, again, askAgain);
    }
    document.body.append(frame);
  };

  /**
   * The channel is made here and sent to LibreChat by its address. The other way round LibreChat
   * would send it to whatever is in this place by then, which the artifact around it can change.
   *
   * The proof alone does not show that this page is ours: whoever has the address of the artifact
   * can load it elsewhere. So LibreChat answers the first request by leading this frame to the
   * address it is at, with a key after the `#`, and then the one that has the key.
   */
  const askWith = (proof) => {
    words = readWords();
    const timer = setTimeout(() => say(...words, askAgain), SILENCE_MS);
    const name = location.pathname.split('/').pop();
    const ask = () => {
      const key = new URLSearchParams(location.hash.slice(1)).get('key');
      asked = [];
      for (const address of allowed) {
        const channel = new MessageChannel();
        asked.push(channel.port1);
        channel.port1.onmessage = ({ data }) => {
          if (host || data?.method !== 'exhibit/embedded') {
            return;
          }
          clearTimeout(timer);
          host = channel.port1;
          host.onmessage = fromHost;
          fill(data.params);
        };
        window.parent.parent.parent.postMessage(
          { method: 'exhibit/embed', params: { ticket: proof, name, key } },
          address,
          [channel.port2],
        );
      }
    };
    addEventListener('hashchange', () => {
      if (!host) {
        ask();
      }
    });
    ask();
  };

  /** The address of the artifact around this place has ended. Only LibreChat can get a new one. */
  const askForAll = () =>
    allowed.forEach((address) =>
      window.parent.parent.parent.postMessage({ method: 'exhibit/lost' }, address),
    );

  addEventListener('message', ({ source, origin, data, ports }) => {
    if (ticket === undefined && source === window.parent && allowed.includes(origin)) {
      if (data?.method === 'exhibit/connect' && ports[0] && !host) {
        [host] = ports;
        host.onmessage = fromHost;
        if (typeof data.title === 'string') {
          frame.title = data.title;
        }
        frame.src = src;
        if (plain !== undefined) {
          frame.addEventListener('load', reportShown);
        }
      }
      return;
    }
    if (!host || source !== frame.contentWindow) {
      return;
    }
    if (data?.method === 'exhibit/failed') {
      if (words) {
        cover(...words);
      } else if (withinRate()) {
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
    uncover();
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

  if (lost !== undefined) {
    say(...readWords(), askForAll);
    return;
  }
  if (ticket !== undefined) {
    askWith(ticket);
    return;
  }
  /** Says only that the page is there, so it does not matter who hears it. */
  window.parent.postMessage({ method: 'exhibit/hello' }, '*');
})();
