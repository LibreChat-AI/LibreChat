import { act, fireEvent, render, screen } from '@testing-library/react';
import type { TCustomVisuals } from 'librechat-data-provider';
import { hasNote, leaveNote, noteKey } from '../note';
import { MessageContext } from '~/Providers';
import Custom from '../Custom';

const URL = 'https://artifacts.example.com/exhibit/visual';
const HTML = '<button>Turn</button>';
const usual: TCustomVisuals = {
  url: URL,
  maxCharacters: 1_000,
  maxPerAnswer: 2,
  maxHeight: 500,
  silentMs: 3_000,
};
let settings: TCustomVisuals | undefined;
let isShared: boolean;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: ({ enabled }: { enabled: boolean }) => ({
    data: enabled ? { customVisuals: settings } : undefined,
  }),
  useSharedViewConfig: (_ids: object, enabled: boolean) => ({
    data: enabled ? { customVisuals: settings } : undefined,
  }),
}));
jest.mock('~/Providers', () => ({
  ...jest.requireActual('@librechat/chat/react'),
  useShareContext: () => ({ isSharedConvo: isShared, shareId: 'share' }),
}));
jest.mock('~/hooks/useLocalize', () => () => (key: string) => key);

/** Everything on the page is in view, and says so at once. */
class Seen {
  constructor(private tell: (entries: object[]) => void) {}
  observe(target: Element) {
    this.tell([{ isIntersecting: true, target }]);
  }

  disconnect() {}
}
/** Delivers at once, which jsdom has no channel for. */
class Channel {
  port1: { onmessage?: (event: object) => void; postMessage: jest.Mock; close: () => void };
  port2: { say: (data: object) => void; heard: jest.Mock };
  constructor() {
    const heard = jest.fn();
    this.port1 = { postMessage: heard, close: () => {} };
    this.port2 = { heard, say: (data) => this.port1.onmessage?.({ data }) };
  }
}

const settle = () => act(async () => {});
const wait = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const frames = () => [...document.querySelectorAll('iframe')];

/** The page in the frame says that it is there, and gets the visual. */
async function open(frame = frames()[0], origin = 'https://artifacts.example.com') {
  const page = frame.contentWindow as Window;
  const post = jest.spyOn(page, 'postMessage').mockImplementation(() => {});
  const data = { method: 'visual/hello' };
  window.dispatchEvent(new MessageEvent('message', { source: page, origin, data }));
  await settle();
  const [message, target, ports] = (post.mock.calls[0] ?? []) as unknown as [
    { method: string; params: { html: string; maxHeight: number } },
    string,
    Channel['port2'][],
  ];
  const port = ports?.[0];
  const say = (method: string, params?: unknown) => act(() => port.say({ method, params }));
  /** Answers every question from now on. */
  const live = () =>
    port.heard.mockImplementation(({ method }) => {
      if (method === 'visual/ping') {
        port.say({ method: 'visual/alive' });
      }
    });
  return { message, target, port, say, live };
}

const onSize = jest.fn();
const page = (count = 1, size = 100, title = 'Gears') => (
  <MessageContext.Provider
    value={{ messageId: 'reply', conversationId: 'chat', isExpanded: false }}
  >
    <div className="message-render">
      {Array.from({ length: count }, (_, index) => (
        <Custom
          key={index}
          html={HTML}
          title={title}
          size={size}
          onSize={onSize}
          describe={(hidden) => <p>{hidden ? 'beside' : 'instead'}</p>}
        />
      ))}
    </div>
  </MessageContext.Provider>
);
const show = (count?: number, size?: number) => render(page(count, size));
const isInWords = () => frames().length === 0 && screen.queryAllByText('instead').length > 0;
const button = () => screen.queryByRole('button', { name: 'com_ui_visual_show' });

beforeEach(() => {
  jest.useFakeTimers();
  settings = usual;
  isShared = false;
  window.sessionStorage.clear();
  Object.assign(window, { IntersectionObserver: Seen, MessageChannel: Channel });
  global.fetch = jest.fn().mockRejectedValue(new Error('no font'));
});
afterEach(() => jest.useRealTimers());

describe('a visual that the model has drawn itself', () => {
  it('is given to the page of the artifact address, and takes the height it has', async () => {
    show();
    expect(frames()[0]).toHaveAttribute('src', URL);
    const { message, target, say } = await open();
    expect(target).toBe('https://artifacts.example.com');
    expect(message).toMatchObject({
      method: 'visual/draw',
      params: { html: HTML, title: 'Gears', maxHeight: 500 },
    });
    expect(onSize).not.toHaveBeenCalled();
    say('visual/height', 240);
    expect(frames()[0].parentElement).toHaveStyle({ height: '240px' });
    say('visual/height', 9_000);
    expect(frames()[0].parentElement).toHaveStyle({ height: '500px' });
    say('visual/height', 'tall');
    expect(frames()[0].parentElement).toHaveStyle({ height: '500px' });
    expect(onSize).toHaveBeenCalledTimes(1);
    expect(screen.getByText('beside')).toBeInTheDocument();
  });

  it('does not wait for the font, and hands it over once it is there', async () => {
    const font = new ArrayBuffer(8);
    let arrive = (_answer: object) => {};
    global.fetch = jest.fn(
      () => new Promise((resolve) => (arrive = resolve)),
    ) as unknown as typeof fetch;
    await jest.isolateModulesAsync(async () => {
      const { connectVisual } = await import('../bridge');
      const frame = document.body.appendChild(document.createElement('iframe'));
      const onClosed = jest.fn();
      const link = connectVisual(
        frame,
        { url: URL, html: HTML, maxHeight: 500, silentMs: 3_000 },
        { onClosed, onStart() {}, onHeight() {}, onFailed() {} },
      );
      const { message, port, say, live } = await open(frame);
      expect(message.params.html).toBe(HTML);
      say('visual/height', 200);
      live();
      await wait(20_000);
      expect(onClosed).not.toHaveBeenCalled();
      arrive({ ok: true, arrayBuffer: async () => font });
      await settle();
      expect(port.heard).toHaveBeenCalledWith({ method: 'visual/context', params: { font } });
      link.disconnect();
      frame.remove();
    });
  });

  it('is drawn again under another title, and stays while its limits are read anew', async () => {
    const view = show();
    const { say, live } = await open();
    live();
    say('visual/height', 240);
    const first = frames()[0];
    settings = { ...usual, maxHeight: 400, silentMs: 5_000 };
    view.rerender(page());
    await wait(20_000);
    expect(frames()).toEqual([first]);

    view.rerender(page(1, 100, 'Wheels'));
    expect(frames()[0]).not.toBe(first);
    const { message } = await open();
    expect(message.params).toMatchObject({ title: 'Wheels' });
  });

  it('is given to nobody else', async () => {
    show();
    expect((await open(undefined, 'https://evil.example.com')).message).toBeUndefined();
  });

  it.each([false, true])('is read as text where the server allows none (shared: %s)', (shared) => {
    isShared = shared;
    settings = undefined;
    show();
    expect(isInWords()).toBe(true);
    expect(button()).toBeNull();
  });

  it('is shown in a shared chat that allows it', () => {
    isShared = true;
    show();
    expect(frames()).toHaveLength(1);
  });

  it('is read as text when it is too long, or one more than an answer may have', () => {
    show(1, 1_001).unmount();
    expect(isInWords()).toBe(false);
    show(3);
    expect(frames()).toHaveLength(2);
    expect(screen.getAllByText('instead')).toHaveLength(3);
  });

  it('is read as text when it does not start', async () => {
    show();
    const { say } = await open();
    say('visual/failed');
    expect(isInWords()).toBe(true);
    expect(button()).toBeNull();
  });

  it('is read as text when it answers and has drawn nothing', async () => {
    show();
    const { live } = await open();
    live();
    await wait(4_000);
    expect(isInWords()).toBe(true);
    expect(button()).toBeNull();
  });

  it('is closed when it stops answering, and started again by a person only', async () => {
    show();
    const { say, live, port } = await open();
    say('visual/height', 200);
    live();
    await wait(10_000);
    expect(frames()).toHaveLength(1);
    port.heard.mockImplementation(() => {});
    await wait(4_000);
    expect(isInWords()).toBe(true);
    await wait(60_000);
    expect(frames()).toHaveLength(0);
    fireEvent.click(button() as HTMLElement);
    expect(frames()).toHaveLength(1);
    expect(document.activeElement).toContainElement(frames()[0]);
  });

  it('is not closed while nobody can see the tab', async () => {
    show();
    const { say } = await open();
    say('visual/height', 200);
    const seen = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await wait(60_000);
    seen.mockReturnValue('visible');
    await wait(1_000);
    expect(frames()).toHaveLength(1);
  });

  it('waits for a person after the tab was lost while it was starting', async () => {
    const first = show(2);
    await open();
    /** The tab is gone without a word, and another one is loaded in its place. */
    const left = Object.entries({ ...window.sessionStorage });
    expect(left).toHaveLength(1);
    first.unmount();
    expect(window.sessionStorage).toHaveLength(0);
    left.forEach(([key, value]) => window.sessionStorage.setItem(key, value));
    show(2);
    expect(frames()).toHaveLength(1);
    expect(button()).toBeInTheDocument();
  });

  it('waits for a person after a reload when the whole page stood still at its start', async () => {
    const first = show();
    const { say, live } = await open();
    say('visual/height', 200);
    live();
    await wait(500);
    /** The clock goes on, and nothing else does. */
    jest.setSystemTime(Date.now() + 20_000);
    const now = performance.now();
    jest.spyOn(performance, 'now').mockImplementation(() => now + 20_000);
    window.dispatchEvent(new Event('pagehide'));
    first.unmount();
    show();
    expect(frames()).toHaveLength(0);
    expect(button()).toBeInTheDocument();
  });

  it('waits for a person after a reload when the whole page stood still later on', async () => {
    const first = show();
    const { say, live } = await open();
    say('visual/height', 200);
    live();
    await wait(60_000);
    expect(window.sessionStorage).toHaveLength(1);
    const now = performance.now();
    jest.spyOn(performance, 'now').mockImplementation(() => now + 20_000);
    window.dispatchEvent(new Event('pagehide'));
    first.unmount();
    show();
    expect(frames()).toHaveLength(0);
    expect(button()).toBeInTheDocument();
  });

  it('starts by itself after a reload when only the computer slept in between', async () => {
    const first = show();
    const { say, live } = await open();
    say('visual/height', 200);
    live();
    await wait(60_000);
    const real = performance.now.bind(performance);
    jest.spyOn(performance, 'now').mockImplementation(() => real() + 3_600_000);
    await wait(1_000);
    window.dispatchEvent(new Event('pagehide'));
    first.unmount();
    show();
    expect(frames()).toHaveLength(1);
  });
});

describe('the focus', () => {
  const take = async () => {
    render(<input aria-label="message" />);
    screen.getByLabelText('message').focus();
    show();
    const { say, live } = await open();
    say('visual/height', 200);
    live();
  };
  const move = () =>
    act(() => {
      frames()[0].focus();
      window.dispatchEvent(new Event('blur'));
    });

  it('goes back to where somebody writes when the visual takes it, and the visual is closed', async () => {
    await take();
    fireEvent.keyDown(document.body, { key: 'a' });
    move();
    expect(screen.getByLabelText('message')).toHaveFocus();
    expect(isInWords()).toBe(true);
    expect(button()).toBeInTheDocument();
  });

  it.each([
    ['somebody writes', 'a'],
    ['somebody leaves it with the Tab key', 'Tab'],
  ])('is not let in by a pointer that rests on it while %s', async (_, key) => {
    await take();
    fireEvent.pointerEnter(frames()[0]);
    await wait(1_000);
    fireEvent.keyDown(document.body, { key });
    await wait(600);
    fireEvent.keyDown(document.body, { key: 'b' });
    move();
    expect(screen.getByLabelText('message')).toHaveFocus();
    expect(isInWords()).toBe(true);
  });

  it.each([
    ['the Tab key', () => fireEvent.keyDown(document.body, { key: 'Tab' })],
    [
      'the pointer',
      () => {
        jest.advanceTimersByTime(20);
        fireEvent.pointerEnter(frames()[0]);
      },
    ],
  ])('may go into the visual with %s', async (_, come) => {
    await take();
    fireEvent.keyDown(document.body, { key: 'a' });
    come();
    move();
    expect(frames()).toHaveLength(1);
  });
});

describe('the note', () => {
  it('belongs to one visual, and goes when the page is left', () => {
    const key = noteKey('chat', 'reply', 0);
    leaveNote(key);
    expect(hasNote(key)).toBe(true);
    expect(hasNote(noteKey('chat', 'reply', 1))).toBe(false);
    window.dispatchEvent(new Event('pagehide'));
    expect(hasNote(key)).toBe(false);
  });

  it('is not there while the tab is hidden, where a phone may drop the page', () => {
    const state = jest.spyOn(document, 'visibilityState', 'get');
    const turn = (next: DocumentVisibilityState) => {
      state.mockReturnValue(next);
      document.dispatchEvent(new Event('visibilitychange'));
      return hasNote('one');
    };
    const remove = leaveNote('one');
    expect(turn('hidden')).toBe(false);
    expect(turn('visible')).toBe(true);
    remove();
    expect(turn('visible')).toBe(false);
    state.mockRestore();
  });

  it('stands in nobody’s way where the browser keeps nothing', () => {
    jest.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new Error('refused');
    });
    expect(() => leaveNote('one')()).not.toThrow();
    expect(hasNote('one')).toBe(false);
  });
});
