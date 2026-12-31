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
    const host = window.parent;
    const { getComputedStyle, performance } = window;
    const root = document.documentElement;
    let maxHeight = Infinity;
    let height = 0;
    let changes = 0;
    let changedAt = 0;
    let isDrawn = false;
    let hasFont = false;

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
        host.postMessage({ pong: true }, '*');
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
    /** Later mistakes, as in the answer to a click, leave the drawing there. */
    window.addEventListener('error', () => {
      if (!isDrawn) {
        host.postMessage({ failed: true }, '*');
      }
    });
    window.addEventListener('DOMContentLoaded', () => {
      new ResizeObserver(measure).observe(document.body);
      window.addEventListener('resize', measure);
      measure();
    });
    host.postMessage({ ready: true }, '*');
  };

  const hashOf = async (text) => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(bytes)))}'`;
  };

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
  const build = async (html, { theme, colors }) => {
    const page = new DOMParser().parseFromString(html, 'text/html');
    page.querySelectorAll('meta,base,link').forEach((element) => element.remove());
    page.querySelectorAll('[autofocus]').forEach((element) => element.removeAttribute('autofocus'));
    const handlers = takeHandlers(page);
    const scripts = [...page.querySelectorAll('script')].filter(({ type }) => !DATA.test(type));
    const code = [...scripts.map(({ textContent }) => textContent), ...handlers].join('\n;');
    scripts.forEach((script) => script.remove());

    const add = (parent, text) => {
      const script = page.createElement('script');
      script.textContent = guard + text.replace(/<(?=\/script|!--)/gi, '\\x3c');
      parent.append(script);
      return hashOf(script.textContent);
    };
    const head = page.createElement('head');
    const style = page.createElement('style');
    const values = Object.entries(colors).map(([name, value]) => `${name}:${value}`);
    style.textContent = `:root{color-scheme:${theme};${values.join(';')}}${BASE}`;
    const hashes = await Promise.all([
      add(head, `(${own})()`),
      ...(code.trim() ? [add(page.body, `{${code}\n}`)] : []),
    ]);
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

  const draw = async ({ html, title, ...context }) => {
    paint(context);
    const source = await build(String(html), context);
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
    draw(data.params).catch(() => port.postMessage({ method: 'visual/failed' }));
  });
  parent.postMessage({ method: 'visual/hello' }, '*');
})();
