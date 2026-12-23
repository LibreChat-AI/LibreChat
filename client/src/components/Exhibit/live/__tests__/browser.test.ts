import { checkBrowser } from '../browser';

const ORIGIN = 'https://artifacts.example.com';

/** jsdom has no channels. This one delivers at once. */
class FakePort {
  other?: FakePort;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  close = jest.fn();
  postMessage(data: unknown) {
    this.other?.onmessage?.({ data });
  }
}
class FakeChannel {
  port1 = new FakePort();
  port2 = new FakePort();
  constructor() {
    this.port1.other = this.port2;
    this.port2.other = this.port1;
  }
}

const brand = (version?: string) =>
  Object.defineProperty(navigator, 'userAgentData', {
    configurable: true,
    value: version && { brands: [{ brand: 'Chromium', version }] },
  });
const frames = () => [...document.querySelectorAll('iframe')];

/** Lets the hidden pages say what they could reach. A page that is left out stays silent. */
function report(found: Partial<Record<'open' | 'closed', boolean>>, origin = ORIGIN): void {
  for (const frame of frames()) {
    const isReached = found[frame.src.endsWith('/open') ? 'open' : 'closed'];
    const source = frame.contentWindow;
    if (!source || isReached === undefined) {
      continue;
    }
    const answer = (_data: unknown, _origin: string, [port]: FakePort[]) =>
      port.postMessage({ isReached });
    Object.defineProperty(source, 'postMessage', { configurable: true, value: answer });
    window.dispatchEvent(
      new MessageEvent('message', { source, origin, data: { method: 'exhibit/hello' } }),
    );
  }
}

beforeEach(() => {
  jest.useFakeTimers();
  brand('152');
  Object.defineProperty(window, 'MessageChannel', { configurable: true, value: FakeChannel });
});
afterEach(() => {
  jest.useRealTimers();
  Reflect.deleteProperty(navigator, 'userAgentData');
});

it.each([
  ['the header holds the page back', { open: true, closed: false }, 'able'],
  ['the header does nothing', { open: true, closed: true }, 'unproven'],
  [
    'neither page reaches anything, which proves nothing',
    { open: false, closed: false },
    'unproven',
  ],
])('when %s', async (_name, found, answer) => {
  const checked = checkBrowser(ORIGIN, true);
  expect(frames().map(({ src }) => src)).toEqual([
    `${ORIGIN}/exhibit/check/open`,
    `${ORIGIN}/exhibit/check/closed`,
  ]);
  report(found);
  expect(await checked).toBe(answer);
  expect(frames()).toEqual([]);
});

it('does not take silence for an answer, nor what another origin says', async () => {
  const checked = checkBrowser(ORIGIN, true);
  report({ open: true, closed: false }, 'https://evil.example.com');
  report({ open: true });
  await jest.advanceTimersByTimeAsync(10_000);
  expect(await checked).toBe('unproven');
  expect(frames()).toEqual([]);
});

it.each([undefined, '151'])(
  'does not ask a browser that is not known to work: %s',
  async (version) => {
    brand(version);
    expect(await checkBrowser(ORIGIN, true)).toBe('other');
    expect(frames()).toEqual([]);
  },
);

it('asks once, until it is told to ask again', async () => {
  const first = checkBrowser(ORIGIN, true);
  expect(checkBrowser(ORIGIN)).toBe(first);
  report({ open: false, closed: false });
  expect(await first).toBe('unproven');
  expect(checkBrowser(ORIGIN)).toBe(first);
  const second = checkBrowser(ORIGIN, true);
  report({ open: true, closed: false });
  expect(await second).toBe('able');
});
