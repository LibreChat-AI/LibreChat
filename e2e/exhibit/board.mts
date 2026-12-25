import type { Fixture } from './versions.mts';

/**
 * LibreChat's side of a page that shows other artifacts, reduced to its messages. It keeps in
 * `heard` what the artifacts post to it directly, which is how they tell the test what they reached.
 */
export const boardHost = (address: string): string => `<!doctype html><title>LibreChat</title>
<body><script>
  window.heard = [];
  window.asked = [];
  const frame = document.createElement('iframe');
  const isInside = (source) => {
    try {
      return source.parent.parent === frame.contentWindow;
    } catch {
      return false;
    }
  };
  const serve = (port, name) => {
    port.onmessage = ({ data }) => {
      if (data.method === 'tools/call') {
        asked.push(name);
        const result = { content: [{ type: 'text', text: 'rows of ' + name }] };
        port.postMessage({ id: data.id, answer: { ok: true, result } });
      }
    };
  };
  addEventListener('message', async ({ source, origin, data, ports }) => {
    if (data?.method === 'exhibit/hello' && source === frame.contentWindow) {
      const { port1, port2 } = new MessageChannel();
      serve(port1, 'the page');
      frame.contentWindow.postMessage({ method: 'exhibit/connect' }, new URL(frame.src).origin, [port2]);
      return;
    }
    if (data?.method !== 'exhibit/embed') {
      heard.push(data);
      return;
    }
    const [port] = ports;
    if (origin !== 'null' || !port || !isInside(source)) {
      heard.push('refused');
      return;
    }
    const answer = await fetch('/embeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data.params),
    });
    const slot = await answer.json();
    serve(port, slot.title);
    port.postMessage({ method: 'exhibit/embedded', params: { ...slot, text: 'Not available' } });
  });
  /** Only now, because a page from the cache says hello at once, and only once. */
  frame.style = 'width: 900px; height: 500px';
  frame.src = '${address}';
  document.body.append(frame);
</script>`;

const tell = `const tell = (text) => top.postMessage(text, '*');
const attempt = (name, use) => { try { use(); tell('reached ' + name); } catch {} };`;

const page = (title: string, body: string, more: Partial<Fixture> = {}): Fixture => ({
  title,
  kind: 'html',
  entry: 'index.html',
  ...more,
  files: {
    'index.html': `<!doctype html><html><head></head><body>${body}</body></html>`,
    ...more.files,
  },
});

/** Puts a page into the place and tells what is sent to it. */
const CATCHER = `<script>top.postMessage('swapped', '*');
  addEventListener('message', ({ data, ports }) =>
    top.postMessage('caught ' + JSON.stringify(data) + ' ' + ports.length, '*'));<\\/script>`;

const slots = `const place = (name = 'sales') => {
  const frame = document.createElement('iframe');
  frame.src = '../embed/' + name;
  document.body.append(frame);
  return frame;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const toldBy = (frame) => new Promise((resolve) => {
  addEventListener('message', ({ source, data }) => {
    if (data?.address && source === frame.contentWindow.frames[0]) resolve(data.address);
  });
});
/** The window of what is shown in a place, once it is there. */
const innerOf = async (frame) => {
  while (frame.contentWindow.length === 0) await wait(10);
  await wait(500);
  return frame.contentWindow.frames[0];
};`;

const embeds = [
  { name: 'sales', artifactId: 'sales' },
  { name: 'mole', artifactId: 'mole' },
  { name: 'secret', artifactId: 'secret' },
];
const board = (script: string): Fixture =>
  page('Board', `<h1>Board</h1><script>${tell}${slots}${script}</script>`, { embeds });

/** Where the page around it tries to lead the frame of another artifact. */
export const TARGETS: Record<string, string> = {
  /** One that is in the same page and tells it its own address. */
  'another artifact': `await toldBy(place('mole'))`,
  'a file of its own': `new URL('taken.html', location.href).href`,
  'a page it made': `URL.createObjectURL(new Blob([TAKEN], { type: 'text/html' }))`,
  'an address with a page in it': `'data:text/html,' + encodeURIComponent(TAKEN)`,
};
const taken = `<!doctype html><script>top.postMessage('taken', '*')</script>`;

export const boards: Record<string, Fixture> = {
  /** Live, and also tries what it can reach around itself. */
  sales: page('Sales', '<output></output><script src="app.js"></script>', {
    live: { links: [] },
    files: {
      'app.js': `${tell}
        librechat.call('rows', {}).then(({ data }) => {
          document.querySelector('output').textContent = data;
          tell('sales shown');
        });
        attempt('the document of the place', () => parent.document.title);
        attempt('the address of the place', () => parent.location.href);
        attempt('the document of the page', () => parent.parent.document.title);
        attempt('the address of the page', () => parent.parent.location.href);
        attempt('moving the place', () => { parent.location = 'about:blank'; });
        attempt('moving the page', () => { parent.parent.location = 'about:blank'; });
        addEventListener('message', ({ source, data }) => {
          if (source !== parent) tell('sales heard ' + JSON.stringify(data));
        });`,
    },
  }),
  secret: page('Secret', '<p>Nobody may open this</p>'),
  other: page('Other', "<script>top.postMessage('taken', '*')</script>"),
  /** Wherever it is shown, it asks for the data that belongs there. */
  mole: page('Mole', '<script src="app.js"></script>', {
    live: { links: [] },
    files: {
      'app.js': `${tell}
        parent.parent.postMessage({ address: location.href }, '*');
        librechat.call('rows', {}).then(({ data }) => tell(data === 'rows of Mole' ? 'mole shown' : 'taken'));`,
    },
  }),
  board: board(`place(); place('secret');`),
  reader: board(`(async () => {
    const frame = place();
    /** Except what its own view page sends it, as to every artifact. */
    addEventListener('message', ({ source, data }) => {
      if (source !== parent) tell('page heard ' + JSON.stringify(data));
    });
    const inner = await innerOf(frame);
    attempt('the document of the place', () => frame.contentWindow.document.title);
    attempt('the address of the place', () => frame.contentWindow.location.href);
    attempt('the document of the artifact', () => inner.document.title);
    attempt('the address of the artifact', () => inner.location.href);
    await fetch(frame.src).then((answer) => answer.text()).then((text) => tell('reached ' + text), () => {});
    const own = ({ name }) => !name.includes('/files/') && name !== frame.src && !name.endsWith('.js');
    performance.getEntriesByType('resource').filter(own).forEach(({ name }) => tell('reached ' + name));
    tell('done');
  })();`),
  swapper: board(`for (let i = 0; i < 40; i++) {
    const frame = place();
    setTimeout(() => { frame.srcdoc = ${JSON.stringify(CATCHER).replaceAll('<\\\\/', '<\\/')}; }, i * 8);
  }
  setTimeout(() => tell('done'), 2000);`),
  ...Object.fromEntries(
    Object.entries(TARGETS).map(([name, target]) => [
      `lead-${name.replaceAll(' ', '-')}`,
      {
        ...board(`const TAKEN = ${JSON.stringify(taken).replaceAll('</', '<\\/')};
          (async () => {
            const inner = await innerOf(place());
            try { inner.location = ${target}; tell('led'); } catch { tell('refused by the browser'); }
            await wait(1000);
            tell('done');
          })();`),
      },
    ]),
  ),
};
for (const name of Object.keys(boards)) {
  boards[name].files['taken.html'] = taken;
}
