import type { Fixture } from './versions.mts';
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

const still = (title: string, body: string): Fixture => ({
  title,
  kind: 'html',
  entry: 'index.html',
  files: {
    'index.html': `<!doctype html><title>${title}</title><link rel="stylesheet" href="style.css"><h2>${title}</h2>${body}`,
    'style.css': style,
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
  misspelt: page('Misspelt', [placeOf('note')], { names: ['nota'] }),
  /** Makes the same places over and over, and then some of its own making. */
  greedy: page('Greedy', [placeOf('note'), placeOf('secret')], {
    script: `(async () => {
      const main = document.querySelector('main');
      for (let i = 0; i < 200; i++) {
        const place = document.createElement('librechat-artifact');
        place.setAttribute('name', i % 2 ? 'note' : 'secret');
        main.append(place);
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (i < 198) place.remove();
      }
      const forge = (i) => '<script>const { port2 } = new MessageChannel();' +
        'top.postMessage({ method: "exhibit/embed", params: { ticket: "made-up-' + i + '", name: "note" } }, "*", [port2]);<' + '/script>';
      for (let i = 0; i < 8; i++) {
        const frame = document.createElement('iframe');
        frame.srcdoc = forge(i);
        document.body.append(frame);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      document.title = 'done';
      document.querySelector('h1').textContent = 'done';
    })();`,
  }),
};
