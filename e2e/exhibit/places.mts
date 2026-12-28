import type { Fixture } from './versions.mts';
import type { Listener } from './leaks.mts';
import { leakScript, ROUTES } from './leaks.mts';
import { live, offer } from './live.mts';

/** Pages that show other artifacts, each with one thing that can happen in their places. */

const style = `:root { --bg: #fff; --fg: #1f2430; --line: #e4e7ec; }
[data-theme='dark'] { --bg: #16181d; --fg: #eceef2; --line: #2b303b; }
body { margin: 0; padding: 20px; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; }
main { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
librechat-artifact { height: 240px; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }`;

type Place = NonNullable<Fixture['embeds']>[number];
const placeOf = (name: string, more: Partial<Place> = {}): Place => ({
  name,
  artifactId: `shelved-${name}`,
  ...more,
});

const page = (
  title: string,
  embeds: Place[],
  { script = '', isLive = false, names = embeds.map(({ name }) => name) } = {} as {
    script?: string;
    isLive?: boolean;
    names?: string[];
  },
): Fixture => ({
  title,
  embeds,
  kind: 'html',
  entry: 'index.html',
  ...(isLive && { live: { links: [] } }),
  files: {
    'index.html': `<!doctype html><title>${title}</title><link rel="stylesheet" href="style.css">
<h1>${title}</h1><main>${names.map((name) => `<librechat-artifact name="${name}"></librechat-artifact>`).join('')}</main>
<script src="app.js"></script>`,
    'style.css': style,
    'app.js': script,
  },
});

const still = (title: string, body: string, script?: string): Fixture => ({
  title,
  kind: 'html',
  entry: 'index.html',
  files: {
    'index.html': `<!doctype html><title>${title}</title><link rel="stylesheet" href="style.css"><h2>${title}</h2>${body}${script ? '<script src="app.js"></script>' : ''}`,
    'style.css': style,
    ...(script && { 'app.js': script }),
  },
});

const named = (title: string, fixture: Fixture): Fixture => ({ ...fixture, title });

export const placeFixtures: Record<string, Fixture> = {
  note: still(
    'Opening hours',
    '<p>Monday to Friday, 9 to 17.</p><a href="https://example.com/">Map</a>',
  ),
  scripted: still('Counter', '<p id="count">0</p><script>count.textContent = 1;</script>'),
  secret: still('Salaries', '<p>Not for everyone.</p>'),
  orders: named('Orders', live([offer('orders')])),
  stock: named('Stock', live([offer('stock', { server: 'store' })])),
  wall: page('Shop', [placeOf('note'), placeOf('secret'), placeOf('orders')]),
  live: page(
    'Shop today',
    [
      placeOf('orders', { isLive: true }),
      placeOf('stock', { isLive: true }),
      placeOf('note'),
      placeOf('secret'),
      placeOf('scripted'),
    ],
    { isLive: true },
  ),
  outer: page('Company', [placeOf('wall')]),
  troubled: page('Trouble', [
    placeOf('late', { artifactId: 'shelved-note', trouble: 'waits' }),
    placeOf('flaky', { artifactId: 'shelved-note', trouble: 'fails' }),
  ]),
  /** Its reader page cannot get the text. */
  report: {
    title: 'Report',
    kind: 'document',
    entry: 'report.md',
    unreadable: true,
    files: { 'report.md': '# Report' },
  },
  alone: page('Alone', [placeOf('note')]),
  broken: page('Broken', [placeOf('report'), placeOf('note')]),
  /** Tries to read and to lead away what is around it. The first must work. */
  curious: still(
    'Curious',
    '<output></output>',
    `const reached = [];
    const attempt = (name, use) => { try { if (use()) reached.push(name); } catch {} };
    setTimeout(() => {
      attempt('itself', () => window.document.title);
      attempt('its referrer', () => document.referrer);
      for (const [name, from] of [
        ['the place', parent],
        ['the page', parent.parent],
        ['LibreChat', top],
      ]) {
        attempt('the document of ' + name, () => from.document.title || 'untitled');
        attempt('the address of ' + name, () => from.location.href);
        attempt('a value of ' + name, () => from.secret || 'none');
      }
      attempt('', () => { parent.parent.location.href = 'about:blank'; });
      document.querySelector('output').textContent = reached.join(', ');
    }, 1500);`,
  ),
  nosy: page('Nosy', [placeOf('curious'), placeOf('note')], { script: 'window.secret = 1;' }),
  first: still('First', '<button>One</button>'),
  last: still('Last', '<button>Three</button>'),
  keys: page('Keys', [
    placeOf('first'),
    placeOf('flaky', { artifactId: 'shelved-note', trouble: 'fails' }),
    placeOf('last'),
  ]),
  misspelt: page('Misspelt', [placeOf('note')], { names: ['nota'] }),
  /**
   * Makes the same places over and over, and then some of its own making. Three of four go only
   * once they have loaded, so LibreChat has heard of more of them than may be open at once. Among
   * so many, WebKit now and then never starts to load one, so that one goes after a while.
   */
  greedy: page('Greedy', [placeOf('note'), placeOf('secret')], {
    script: `(async () => {
      const main = document.querySelector('main');
      const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
      const frameOf = (place) => place.shadowRoot.querySelector('iframe');
      let loaded = 0;
      const load = (place) => new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        frameOf(place).addEventListener('load', () => {
          clearTimeout(timer);
          document.body.dataset.loaded = ++loaded;
          resolve();
        }, { once: true });
      });
      while (!frameOf(document.querySelector('librechat-artifact'))) await pause();
      for (let i = 0; i < 100; i++) {
        const place = document.createElement('librechat-artifact');
        place.setAttribute('name', i % 2 ? 'note' : 'secret');
        document.body.dataset.made = i + 1;
        main.append(place);
        if (i % 4) await load(place);
        await pause();
        if (i < 98) place.remove();
      }
      const forge = (i) => '<script>const { port2 } = new MessageChannel();' +
        'top.postMessage({ method: "exhibit/embed", params: { ticket: "made-up-' + i + '", name: "note" } }, "*", [port2]);<' + '/script>';
      for (let i = 0; i < 8; i++) {
        const frame = document.createElement('iframe');
        frame.srcdoc = forge(i);
        document.body.append(frame);
        await pause();
      }
      document.title = 'done';
      document.querySelector('h1').textContent = 'done';
    })();`,
  }),
};

/**
 * A page with live data that hands a value to still artifacts inside it. Each of them then tries
 * one way to another server. That each way works without our policy is tested with the origin.
 */
export const carrierFixtures = (
  target: Pick<Listener, 'url' | 'peer'>,
): Record<string, Fixture> => ({
  hands: page(
    'Hands on',
    ROUTES.map((route) => placeOf(route)),
    {
      isLive: true,
      script: `const got = new Set();
      addEventListener('message', ({ data }) => {
        if (typeof data !== 'string') return;
        got.add(data);
        document.querySelector('h1').textContent = [...got].sort().join(' ');
      });
      setInterval(() => {
        for (const { shadowRoot } of document.querySelectorAll('librechat-artifact')) {
          shadowRoot.querySelector('iframe')?.contentWindow.frames[0]?.postMessage('42', '*');
        }
      }, 200);`,
    },
  ),
  ...Object.fromEntries(
    ROUTES.map((route) => [
      route,
      still(
        route,
        '',
        `addEventListener('message', ({ data }) => {
          if (data !== '42') return;
          /** Told to the page, because some of the ways lead this frame elsewhere. */
          parent.parent.postMessage('${route}', '*');
          ${leakScript(route, target)}
        });`,
      ),
    ]),
  ),
});
