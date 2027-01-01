/**
 * Runs in the page around a visual that a model wrote into a chat, on the artifact origin. The
 * visual arrives here as text and is stored nowhere. It is shown in a frame without an origin, which
 * loads nothing, and only the scripts that stand in its text run there.
 *
 * LibreChat learns three things from here: how tall the visual is, that it still answers, and that
 * it did not start. What went wrong stays in the console.
 */
(() => {
  const { hosts, guard } = document.currentScript.dataset;
  const allowed = hosts.split(' ');
  /** Not a script but data, which a page may keep in the same element. */
  const DATA = /json|text\/(?:plain|template|html)/i;
  let port;
  let frame;
  let latest;

  /** What a visual looks like before it has said anything about it itself. */
  const BASE = `*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;background:transparent}html{overflow:auto hidden}
body{padding:2px;font:400 14px/1.55 Chat,system-ui,sans-serif;color:var(--text)}
h1,h2,h3{margin:0 0 8px;font-size:15px;font-weight:500}p{margin:0 0 8px}
svg{display:block;max-width:100%;height:auto}svg text{font-family:inherit}svg text:not([fill]){fill:var(--text)}
button{padding:5px 12px;font:inherit;color:var(--text);background:transparent;border:1px solid var(--line);border-radius:8px;cursor:pointer}
button:hover{background:var(--soft)}input,select,textarea{font:inherit;color:var(--text)}
input[type=range],input[type=checkbox],input[type=radio]{accent-color:var(--accent)}
table{width:100%;border-collapse:collapse}th,td{padding:7px 10px;font-weight:400;text-align:start;border-top:1px solid var(--line)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}`;

  /**
   * Runs inside the visual, before anything of its own. Its text is what runs there, so it uses
   * nothing from around it.
   */
  const own = () => {
    /** Smaller text than this is widened with its drawing, which then scrolls. */
    const LEAST_TEXT = 12;
    /** Changes within a second after which a page that grows with its frame stays as it is. */
    const MAX_CHANGES = 12;
    const SEEN =
      'input,button,select,textarea,meter,progress,img,svg :is(path,rect,circle,ellipse,line,polyline,polygon,use,image)';
    const host = window.parent;
    const { getComputedStyle, performance } = window;
    const root = document.documentElement;
    let maxHeight = Infinity;
    let height = 0;
    let changes = 0;
    let changedAt = 0;
    let isDrawn = false;
    let hasFont = false;
    let hasMistake = false;

    const isBlank = (canvas) => {
      const other = document.createElement('canvas');
      other.width = canvas.width;
      other.height = canvas.height;
      try {
        return canvas.toDataURL() === other.toDataURL();
      } catch {
        /** Only one that a picture was drawn on refuses to be read. */
        return false;
      }
    };
    const isColored = (element) => {
      const { backgroundColor, backgroundImage } = getComputedStyle(element);
      return backgroundColor !== 'rgba(0, 0, 0, 0)' || backgroundImage !== 'none';
    };
    /** No words, control, shape, picture or colored box: a place for a drawing that never came. */
    const isEmpty = () =>
      !document.body.innerText.trim() &&
      !document.querySelector(SEEN) &&
      [...document.querySelectorAll('canvas')].every(isBlank) &&
      ![...document.querySelectorAll('body *:not(canvas, svg, svg *, :has(*))')].some(isColored);

    /** Nothing here takes the focus until the person has come here themselves. */
    const wait = (type, name) => {
      const native = type.prototype[name];
      Object.defineProperty(type.prototype, name, {
        value(...values) {
          return navigator.userActivation?.hasBeenActive ? native.apply(this, values) : undefined;
        },
      });
    };
    wait(HTMLElement, 'focus');
    wait(SVGElement, 'focus');
    wait(HTMLDialogElement, 'show');
    wait(HTMLDialogElement, 'showModal');

    /** A drawing that is squeezed takes its text with it. */
    const widen = (drawing) => {
      const { width } = drawing.viewBox.baseVal ?? {};
      drawing.style.minWidth = '';
      drawing.style.maxWidth = '';
      const scale = drawing.getBoundingClientRect().width / width;
      if (!(scale < 1)) {
        return;
      }
      const sizes = [...drawing.querySelectorAll('text')].map((text) =>
        parseFloat(getComputedStyle(text).fontSize),
      );
      const least = Math.min(...sizes);
      if (least * scale < LEAST_TEXT) {
        drawing.style.minWidth = `${Math.ceil(width * Math.min(1, LEAST_TEXT / least))}px`;
        drawing.style.maxWidth = 'none';
      }
    };

    const measure = () => {
      document.querySelectorAll('svg[viewBox]').forEach(widen);
      const bar = window.innerHeight - root.clientHeight;
      const next = Math.ceil(document.body.getBoundingClientRect().height + bar);
      root.style.overflowY = next > maxHeight ? 'auto' : 'hidden';
      const now = performance.now();
      changes = now - changedAt < 1_000 ? changes : 0;
      if (next === height || changes > MAX_CHANGES) {
        return;
      }
      changes++;
      changedAt = now;
      height = next;
      isDrawn = true;
      host.postMessage({ height }, '*');
    };

    window.addEventListener('message', ({ source, data }) => {
      if (source !== host) {
        return;
      }
      if (data.ping) {
        const isLost = hasMistake && !navigator.userActivation?.hasBeenActive && isEmpty();
        hasMistake = false;
        host.postMessage(isLost ? { failed: true } : { pong: true }, '*');
        return;
      }
      maxHeight = data.maxHeight;
      root.style.colorScheme = data.theme;
      for (const [name, value] of Object.entries(data.colors)) {
        root.style.setProperty(name, value);
      }
      if (data.font && !hasFont) {
        hasFont = true;
        new FontFace('Chat', data.font).load().then((font) => {
          document.fonts.add(font);
          measure();
        });
      }
      if (isDrawn) {
        measure();
      }
    });
    /**
     * Its own script, while that runs, has failed. Any other mistake may be of an extension of the
     * browser, or come from a click: it counts only where there is nothing to see.
     */
    window.addEventListener('error', () => {
      if (!isDrawn && document.currentScript) {
        host.postMessage({ failed: true }, '*');
      }
      hasMistake = true;
    });
    window.addEventListener('unhandledrejection', () => {
      hasMistake = true;
    });
    window.addEventListener('DOMContentLoaded', () => {
      new ResizeObserver(measure).observe(document.body);
      window.addEventListener('resize', measure);
      measure();
    });
    host.postMessage({ ready: true }, '*');
  };

  /** The first 32 bits after the point of the roots of the first primes, which SHA-256 starts from. */
  const PRIMES = [];
  for (let number = 2; PRIMES.length < 64; number++) {
    if (PRIMES.every((prime) => number % prime)) {
      PRIMES.push(number);
    }
  }
  const fractionOf = (root) => ((root % 1) * 2 ** 32) | 0;
  const START = PRIMES.slice(0, 8).map((prime) => fractionOf(prime ** (1 / 2)));
  const ROUNDS = PRIMES.map((prime) => fractionOf(prime ** (1 / 3)));
  const turn = (word, by) => (word >>> by) | (word << (32 - by));

  /**
   * SHA-256, as the policy of a page names its scripts. Browsers have their own on https only, and
   * LibreChat also runs on plain http. A wrong one would show at once: the script would not run.
   */
  const digest = (text) => {
    const bytes = new TextEncoder().encode(text);
    const blocks = new DataView(new ArrayBuffer(((bytes.length + 72) >> 6) << 6));
    new Uint8Array(blocks.buffer).set(bytes);
    blocks.setUint8(bytes.length, 0x80);
    blocks.setUint32(blocks.byteLength - 4, bytes.length * 8);
    const state = [...START];
    for (let at = 0; at < blocks.byteLength; at += 64) {
      const words = ROUNDS.map((_, i) => (i < 16 ? blocks.getInt32(at + i * 4) : 0));
      let [a, b, c, d, e, f, g, h] = state;
      for (let i = 0; i < 64; i++) {
        if (i > 15) {
          const [near, far] = [words[i - 15], words[i - 2]];
          words[i] =
            (words[i - 16] +
              words[i - 7] +
              (turn(near, 7) ^ turn(near, 18) ^ (near >>> 3)) +
              (turn(far, 17) ^ turn(far, 19) ^ (far >>> 10))) |
            0;
        }
        const first =
          h +
          (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) +
          ((e & f) ^ (~e & g)) +
          ROUNDS[i] +
          words[i];
        const second = (turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
        [a, b, c, d, e, f, g, h] = [(first + second) | 0, a, b, c, (d + first) | 0, e, f, g];
      }
      [a, b, c, d, e, f, g, h].forEach((word, i) => {
        state[i] = (state[i] + word) | 0;
      });
    }
    return state.flatMap((word) => [24, 16, 8, 0].map((by) => (word >>> by) & 255));
  };
  const hashOf = (text) => `'sha256-${btoa(String.fromCharCode(...digest(text)))}'`;

  /** Moves what stands in `onclick` and the like into code: an attribute has no hash. */
  const takeHandlers = (page) => {
    const handlers = [];
    let marked = 0;
    for (const element of page.querySelectorAll('*')) {
      for (const { name, value } of [...element.attributes]) {
        if (!/^on/i.test(name)) {
          continue;
        }
        element.removeAttribute(name);
        element.dataset.visualAt ??= String(marked++);
        handlers.push(
          `document.querySelector('[data-visual-at="${element.dataset.visualAt}"]')[${JSON.stringify(name.toLowerCase())}]=function(event){${value}\n};`,
        );
      }
    }
    return handlers;
  };

  /**
   * Makes a page of what the model wrote. Its scripts become one, at the end and in a block, so that
   * each sees what the others declare, and none stumbles over a name that browsers keep, like `top`.
   */
  const build = (html, { theme, colors }) => {
    const page = new DOMParser().parseFromString(html, 'text/html');
    page.querySelectorAll('meta,base,link').forEach((element) => element.remove());
    page.querySelectorAll('[autofocus]').forEach((element) => element.removeAttribute('autofocus'));
    const handlers = takeHandlers(page);
    const scripts = [...page.querySelectorAll('script')].filter(({ type }) => !DATA.test(type));
    const code = [...handlers, ...scripts.map(({ textContent }) => textContent)].join('\n;');
    scripts.forEach((script) => script.remove());

    const add = (parent, text) => {
      const script = page.createElement('script');
      /** Line ends as the browser reads them: this file has others where Git writes those of Windows. */
      const lines = text.replace(/\r\n?/g, '\n');
      script.textContent = guard + lines.replace(/<(?=\/script|!--)/gi, '\\x3c');
      parent.append(script);
      return hashOf(script.textContent);
    };
    const head = page.createElement('head');
    const style = page.createElement('style');
    const values = Object.entries(colors).map(([name, value]) => `${name}:${value}`);
    style.textContent = `:root{color-scheme:${theme};${values.join(';')}}${BASE}`;
    const hashes = [
      add(head, `(${own})()`),
      ...(code.trim() ? [add(page.body, `{${code}\n}`)] : []),
    ];
    const policy = page.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = `script-src ${hashes.join(' ')}`;
    const lookups = page.createElement('meta');
    lookups.httpEquiv = 'x-dns-prefetch-control';
    lookups.content = 'off';
    page.head.prepend(policy, lookups, style, ...head.childNodes);
    return `<!doctype html>${page.documentElement.outerHTML}`;
  };

  const paint = (context) => {
    latest = { ...latest, ...context };
    document.documentElement.style.colorScheme = latest.theme;
    if (frame) {
      frame.style.colorScheme = latest.theme;
      frame.contentWindow?.postMessage(latest, '*');
    }
  };

  const draw = ({ html, title, ...context }) => {
    paint(context);
    const source = build(String(html), context);
    frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.title = String(title ?? '');
    frame.style.colorScheme = latest.theme;
    frame.srcdoc = source;
    document.body.append(frame);
  };

  const hear = (said) => {
    if (said?.ready) {
      frame.contentWindow.postMessage(latest, '*');
    } else if (said?.failed) {
      port.postMessage({ method: 'visual/failed' });
    } else if (said?.pong) {
      port.postMessage({ method: 'visual/alive' });
    } else if (Number.isFinite(said?.height)) {
      const height = Math.min(latest.maxHeight, Math.max(0, Math.ceil(said.height)));
      port.postMessage({ method: 'visual/height', params: height });
    }
  };

  addEventListener('message', ({ source, origin, data, ports }) => {
    if (frame && source === frame.contentWindow) {
      hear(data);
      return;
    }
    const isAsked = source === parent && allowed.includes(origin) && data?.method === 'visual/draw';
    if (port || !isAsked || !ports[0]) {
      return;
    }
    [port] = ports;
    port.onmessage = ({ data: { method, params } }) => {
      if (method === 'visual/ping') {
        frame?.contentWindow?.postMessage({ ping: true }, '*');
      } else if (method === 'visual/context') {
        paint(params);
      }
    };
    try {
      draw(data.params);
    } catch (error) {
      console.error(error);
      port.postMessage({ method: 'visual/failed' });
    }
  });
  parent.postMessage({ method: 'visual/hello' }, '*');
})();
