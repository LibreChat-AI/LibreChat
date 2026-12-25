/**
 * First script of every artifact page. It gives the page the theme of LibreChat, turns links to
 * other sites into requests to open them, and tells LibreChat whether the page works. It shares the
 * page with code we do not control, so nothing here is a protection: those are the response policy,
 * the sandbox and `view.js`. The page can also send findings of its own making.
 */
(() => {
  const VARIABLE = /^--[a-z0-9-]{1,64}$/;
  const root = document.documentElement;
  const { parent } = window;
  const { live, embeds, mark } = document.currentScript.dataset;
  let port;
  /** Calls by a number of their own, with who waits for the answer. */
  const calls = new Map();
  /** Those from before there is a channel. */
  const early = [];
  let lastCall = 0;

  const ask = (name, params = {}, isFresh = false) =>
    new Promise((resolve) => {
      const id = ++lastCall;
      const call = { id, method: 'tools/call', params: { name, arguments: params, isFresh } };
      try {
        if (port) {
          port.postMessage(call);
        } else {
          early.push(structuredClone(call));
        }
        calls.set(id, resolve);
      } catch {
        /** Something that cannot be sent, such as a function. */
        resolve({ answer: { ok: false, code: 'invalid_params' } });
      }
    });

  /** The data of a tool. Many tools send it as text only, which then is JSON more often than not. */
  const readResult = ({ content, structuredContent }) => {
    if (structuredContent !== undefined) {
      return structuredContent;
    }
    const text = content.map((part) => part.text).join('\n');
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const toPage = ({ ok, code, result }) =>
    ok ? { ok, data: readResult(result) } : { ok: false, code };

  /** The page of a live version can make the calls that are declared with it. */
  if (live !== undefined) {
    window.librechat = {
      /** `fresh`: not a result from a moment ago, for a refresh button of the page. */
      call: async (name, params, { fresh = false } = {}) =>
        toPage((await ask(name, params, fresh === true)).answer),
      /**
       * Makes the call now, and again each time its declared `refresh` is over. The next one is
       * counted from the answer, so nothing piles up while the page is out of sight. Answers with
       * the function that ends it.
       */
      watch: (name, params, listener) => {
        let timer;
        let isOver = false;
        const next = async () => {
          const { answer, refresh } = await ask(name, params);
          if (isOver) {
            return;
          }
          if (refresh > 0) {
            /** Not all people who look at a page at the same moment. */
            timer = setTimeout(next, refresh * 1000 * (1 + Math.random() / 10));
          }
          listener(toPage(answer));
        };
        void next();
        return () => {
          isOver = true;
          clearTimeout(timer);
        };
      },
    };
  }

  /** The places for other artifacts, and what LibreChat has to say in them, once it is known. */
  const places = new Set();
  const names = new Set(embeds?.split(' '));
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    ':host{display:block;height:320px}:host([hidden]){display:none}' +
      'iframe{display:block;width:100%;height:100%;border:0}',
  );
  let words;

  /** Also tells LibreChat's theme, for as long as nothing else can. */
  const openPlace = (name) => {
    const { failed, again } = words;
    const place = document.createElement('iframe');
    place.title = name;
    place.loading = 'lazy';
    place.src = `${base}embed/${name}#${new URLSearchParams({ failed, again, theme: root.dataset.theme ?? '' })}`;
    return place;
  };
  /** An artifact inside another shows none of its own. */
  const pointTo = ({ text, url }) => {
    const line = document.createElement(url ? 'a' : 'span');
    line.textContent = text;
    if (url) {
      line.href = url;
    }
    return line;
  };

  class Place extends HTMLElement {
    static observedAttributes = ['name'];
    #shadow = this.attachShadow({ mode: 'open' });
    #shown;

    constructor() {
      super();
      this.#shadow.adoptedStyleSheets = [sheet];
    }
    connectedCallback() {
      places.add(this);
      this.show();
    }
    disconnectedCallback() {
      places.delete(this);
    }
    attributeChangedCallback() {
      this.show();
    }
    /** Not before LibreChat has greeted the page: it would not hear a place that asks earlier. */
    show() {
      const name = this.getAttribute('name');
      if (!words || !this.isConnected || name === this.#shown) {
        return;
      }
      this.#shown = name;
      if (words.nested) {
        this.#shadow.replaceChildren(pointTo(words.nested));
        return;
      }
      if (!names.has(name)) {
        this.#shadow.replaceChildren();
        noteError(`librechat-artifact: "${name}" is not declared in embeds`);
        return;
      }
      this.#shadow.replaceChildren(openPlace(name));
    }
  }
  customElements.define('librechat-artifact', Place);

  const applyContext = ({ theme, styles, places: told } = {}) => {
    if (theme === 'light' || theme === 'dark') {
      root.dataset.theme = theme;
    }
    for (const [name, value] of Object.entries(styles?.variables ?? {})) {
      if (VARIABLE.test(name) && typeof value === 'string') {
        root.style.setProperty(name, value);
      }
    }
    if (told) {
      words = told;
      places.forEach((place) => place.show());
    }
  };

  /** Somebody draws on the page. What answers is loaded with the first question. */
  let marker;
  const passMark = async ({ id, params }) => {
    marker ??= new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = mark;
      script.onload = resolve;
      document.head.append(script);
    });
    await marker;
    const reply = (answer) => port.postMessage({ ...answer, method: 'exhibit/marked' });
    dispatchEvent(new CustomEvent('exhibit-mark', { detail: { id, params, reply } }));
  };

  addEventListener('message', ({ source, data, ports }) => {
    if (source !== parent || data?.method !== 'exhibit/connect' || !ports[0] || port) {
      return;
    }
    [port] = ports;
    port.onmessage = (event) => {
      if (event.data?.method === 'ui/notifications/host-context-changed') {
        applyContext(event.data.params);
        return;
      }
      if (event.data?.method === 'exhibit/mark') {
        void passMark(event.data);
        return;
      }
      calls.get(event.data?.id)?.(event.data);
      calls.delete(event.data?.id);
    };
    early.splice(0).forEach((call) => port.postMessage(call));
  });

  /** What was found out, in the shape and within the limits of `readArtifactFindings`. */
  const MAX_ENTRIES = 20;
  const MAX_TEXT = 500;
  const QUIET_MS = 500;
  const LATEST_MS = 2_200;
  const AGAIN_MS = 10_000;
  const MEDIA = 'img,svg,video,audio,canvas,input,textarea,select,button,progress,meter,math,hr';
  /** Up to the signed part of the address, which is nobody's business. */
  const base = /^.*?\/exhibit\/[^/]+\//.exec(location.href)?.[0] ?? location.href;
  const files = `${base}files/`;
  const found = { errors: [], failedRequests: [], violations: [] };
  const seen = new Set();
  /** Canvases that something was asked to draw on, with the kind of drawing. */
  const canvases = new WeakMap();
  let isSettling = false;
  let quiet;
  let sent;

  const shorten = (value) => value.replaceAll(files, '').replaceAll(base, '').slice(0, MAX_TEXT);

  const describe = (value) => {
    try {
      if (typeof value?.message === 'string') {
        return value.name ? `${value.name}: ${value.message}` : value.message;
      }
      return String(typeof value === 'object' ? JSON.stringify(value) : value);
    } catch {
      return 'Unknown error';
    }
  };

  /** A page that fails in each frame of an animation says the same thing over and over. */
  const note = (list, entry) => {
    const key = list + JSON.stringify(entry);
    if (found[list].length < MAX_ENTRIES && !seen.has(key)) {
      seen.add(key);
      found[list].push(entry);
      settle();
    }
  };

  const noteError = (message, file = '', line = 0) => {
    const path = file.startsWith(files) ? { path: nameOf(file) } : {};
    note('errors', { message: shorten(message), ...path, ...(path.path && line && { line }) });
  };

  const nameOf = (url) => {
    const path = new URL(url).href.slice(files.length).replace(/[?#].*$/s, '');
    try {
      return decodeURIComponent(path);
    } catch {
      return path;
    }
  };

  /** Only files of the artifact. Every other address is refused by the policy, which says so. */
  const noteRequest = (target, reason) => {
    const url = URL.canParse(target, document.baseURI)
      ? new URL(target, document.baseURI).href
      : '';
    if (url.startsWith(files)) {
      note('failedRequests', { url: nameOf(url), reason });
    }
  };

  addEventListener(
    'error',
    (event) => {
      const { target } = event;
      if (!(target instanceof Element)) {
        /** Harmless, and no fault of the page: browsers report it as an error all the same. */
        if (!event.message?.startsWith('ResizeObserver loop')) {
          noteError(event.message || describe(event.error), event.filename, event.lineno);
        }
        return;
      }
      /** The script of our reader page did not arrive, so it cannot say so itself. */
      if (target.matches('#reader ~ script')) {
        parent.postMessage({ method: 'exhibit/failed' }, '*');
        return;
      }
      const { currentSrc, src, href, data } = target;
      noteRequest(currentSrc || src || href?.baseVal || href || data || '', 'not_loaded');
    },
    true,
  );
  addEventListener('unhandledrejection', ({ reason }) => noteError(describe(reason)));
  addEventListener('securitypolicyviolation', ({ effectiveDirective, blockedURI }) =>
    note('violations', { directive: effectiveDirective, url: shorten(blockedURI) }),
  );

  const { error: logError } = console;
  console.error = (...values) => {
    logError.apply(console, values);
    noteError(values.map(describe).join(' '));
  };

  const { fetch: load } = window;
  window.fetch = async (...request) => {
    const target = String(request[0]?.url ?? request[0]);
    try {
      const response = await load(...request);
      if (!response.ok) {
        noteRequest(target, String(response.status));
      }
      return response;
    } catch (error) {
      const signal = request[1]?.signal ?? request[0]?.signal;
      if (!signal?.aborted) {
        noteRequest(target, 'not_loaded');
      }
      throw error;
    }
  };

  const { open } = XMLHttpRequest.prototype;
  XMLHttpRequest.prototype.open = function (...request) {
    this.addEventListener('error', () => noteRequest(String(request[1]), 'not_loaded'));
    this.addEventListener('load', () => {
      if (this.status >= 400) {
        noteRequest(String(request[1]), String(this.status));
      }
    });
    return open.apply(this, request);
  };

  const { getContext, transferControlToOffscreen } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (kind, ...options) {
    canvases.set(this, kind);
    return getContext.call(this, kind, ...options);
  };
  HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
    canvases.set(this, 'offscreen');
    return transferControlToOffscreen.call(this);
  };

  /** Only flat drawings can be read back. Others count as drawn once they have been started. */
  const isEmpty = (canvas) => {
    const kind = canvases.get(canvas);
    if (kind !== '2d') {
      return kind === undefined;
    }
    try {
      const { data } = getContext
        .call(canvas, '2d')
        .getImageData(0, 0, canvas.width, canvas.height);
      return !new Uint32Array(data.buffer).some(Boolean);
    } catch {
      /** It holds a picture that may not be read, so there is one. */
      return false;
    }
  };

  const isPicture = (node) => {
    if (node instanceof HTMLCanvasElement) {
      return !isEmpty(node);
    }
    if (node instanceof HTMLImageElement) {
      return !node.complete || node.naturalWidth > 0;
    }
    return node.matches('svg') ? node.childElementCount > 0 : node.matches(MEDIA);
  };

  /** Part of a drawing made of boxes. What fills the whole page is only its background. */
  const isPainted = (node, { width, height }) => {
    if (width * height > innerWidth * innerHeight * 0.9) {
      return false;
    }
    const { backgroundColor, backgroundImage } = getComputedStyle(node);
    return (
      backgroundImage !== 'none' || !/^transparent$|^rgba\(.*, 0\)$|\/ 0\)$/.test(backgroundColor)
    );
  };

  const look = () => {
    const { body, documentElement } = document;
    const text = body?.innerText.trim() ?? '';
    const nodes = [...(body?.querySelectorAll('*') ?? [])];
    const isSeen = (node) => {
      const box = node.getBoundingClientRect();
      const isOwn = node.shadowRoot !== null || node.localName.includes('-');
      return box.width * box.height > 0 && (isOwn || isPicture(node) || isPainted(node, box));
    };
    const hasProblems = Object.values(found).some(({ length }) => length > 0);
    const hasContent = text !== '' || nodes.some(isSeen);
    const paint = performance.getEntriesByName('first-contentful-paint')[0];
    return {
      ...found,
      status: hasProblems ? 'errors' : hasContent ? 'ok' : 'blank',
      signals: {
        textLength: text.length,
        elements: nodes.length,
        emptyCanvases: nodes.filter(
          (node) =>
            node instanceof HTMLCanvasElement && node.getClientRects().length > 0 && isEmpty(node),
        ).length,
        overflows: documentElement.scrollWidth > documentElement.clientWidth + 1,
        ...(paint && { firstContent: Math.round(paint.startTime) }),
      },
    };
  };

  const send = (findings) => {
    const { signals, ...told } = findings;
    const key = JSON.stringify([told, signals.emptyCanvases]);
    if (port && key !== sent) {
      sent = key;
      clearTimeout(quiet);
      port.postMessage({ method: 'exhibit/report', params: findings });
    }
  };

  /** Waits until nothing has gone wrong for a moment. Empty so far can mean that data is loading. */
  function settle() {
    if (!isSettling || sent !== undefined) {
      return;
    }
    clearTimeout(quiet);
    quiet = setTimeout(() => {
      const findings = look();
      if (findings.status !== 'blank') {
        send(findings);
      }
    }, QUIET_MS);
  }
  const startSettling = () => {
    isSettling = true;
    settle();
    setTimeout(
      () => sent === undefined && send(look()),
      Math.max(QUIET_MS, LATEST_MS - performance.now()),
    );
  };
  setTimeout(() => isSettling && send(look()), AGAIN_MS);

  /**
   * The browser hides what goes wrong in a script from another origin, and the files of an
   * artifact are one to its page. They may be read, so each tag asks for that before it loads.
   */
  new MutationObserver((changes) => {
    for (const node of changes.flatMap(({ addedNodes }) => [...addedNodes])) {
      if (node instanceof HTMLScriptElement && node.src.startsWith(files)) {
        node.crossOrigin ??= 'anonymous';
      }
    }
  }).observe(root, { childList: true, subtree: true });

  /**
   * LibreChat covers the page until there is something to see, so that no white area flashes in a
   * dark window. A slow image must not keep it covered. Our reader page says this by itself.
   */
  const isReader = () => Boolean(document.getElementById('reader')?.dataset.kind);
  const reportReady = () => {
    if (!isReader()) {
      parent.postMessage({ method: 'exhibit/ready' }, '*');
    }
  };
  addEventListener('load', reportReady);
  addEventListener('DOMContentLoaded', () => setTimeout(reportReady, 1000));
  addEventListener('load', () => !isReader() && startSettling());
  setTimeout(() => !isReader() && !isSettling && startSettling(), LATEST_MS - QUIET_MS);
  /** From our reader page, once it has drawn. */
  addEventListener('exhibit-drawn', startSettling, { once: true });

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
