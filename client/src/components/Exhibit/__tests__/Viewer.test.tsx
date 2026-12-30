import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as mount, screen } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import type { ArtifactAddress } from '../Viewer';
import type { AnswerCall } from '../live/desk';
import { readLink } from '../bridge';
import Viewer from '../Viewer';

/** The frame asks through React Query whether a page may go on being shown. */
const render = (ui: ReactElement) => {
  const client = new QueryClient();
  return mount(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
};

const ORIGIN = 'https://artifacts.example.com';
const HOUR_MS = 3_600_000;

/** jsdom has no channels. This one delivers at once, which is enough to drive the panel. */
class FakePort {
  other?: FakePort;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  received: unknown[] = [];
  close = jest.fn();
  postMessage(data: unknown) {
    this.other?.received.push(data);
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

const ready = (name: string, lifetime = HOUR_MS): ArtifactAddress => ({
  status: 'ready',
  url: `${ORIGIN}/exhibit/${name}/view`,
  expiresAt: Date.now() + lifetime,
});

const renewed = jest.fn();
const closed = jest.fn();
const found = jest.fn();

const slots = { open: jest.fn() };

function Host({
  first,
  then = [],
  cover,
  onCall,
}: {
  first: ArtifactAddress;
  then?: ArtifactAddress[];
  cover?: ReactNode;
  onCall?: AnswerCall;
}) {
  const [address, setAddress] = useState(first);
  return (
    <Viewer
      slots={slots}
      artifactId="one"
      version={2}
      title="Sales report"
      kind="document"
      address={address}
      cover={cover}
      onCall={onCall}
      onClose={closed}
      onFindings={found}
      onRenew={async () => {
        const next = then[renewed.mock.calls.length];
        renewed();
        if (next) {
          setAddress(next);
        }
        const answer = next ?? address;
        return answer.status === 'ready' ? answer.url : undefined;
      }}
    />
  );
}

const frame = (): HTMLIFrameElement => {
  const element = document.querySelector('iframe');
  if (!element) {
    throw new Error('There is no frame');
  }
  return element;
};

/** The page around the artifact says hello. Returns its end of the channel, if it was given one. */
function greet(origin = ORIGIN, source: Window | null = frame().contentWindow): FakePort | null {
  const post = jest.fn();
  if (source) {
    source.postMessage = post;
  }
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', { source, origin, data: { method: 'exhibit/hello' } }),
    );
  });
  return post.mock.calls[0]?.[2][0] ?? null;
}

const say = (port: FakePort | null, method: string, params?: object): void =>
  act(() => port?.postMessage({ method, params }));

const wait = (ms: number): Promise<void> =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

/** The page is ready, and the browser has painted it. */
const appear = async (port: FakePort | null): Promise<void> => {
  say(port, 'ui/notifications/initialized');
  await wait(40);
};

/** Whether the browser says that a person did something in the window just now. */
const activate = (isActive: boolean) =>
  Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive } });

beforeEach(() => {
  jest.useFakeTimers();
  jest.resetAllMocks();
  Object.defineProperty(window, 'MessageChannel', { configurable: true, value: FakeChannel });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, 'userActivation');
  jest.useRealTimers();
});

describe('Viewer', () => {
  it('keeps the cover it was given until the artifact is painted, and not after that', async () => {
    const cover = <p>{'the preview'}</p>;
    const { rerender } = render(<Host first={{ status: 'loading' }} cover={cover} />);
    expect(screen.getByText('the preview')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading artifact');

    rerender(<Host key="ready" first={ready('a')} cover={cover} />);
    expect(screen.getByText('the preview')).toBeInTheDocument();
    const port = greet();
    say(port, 'ui/notifications/initialized');
    expect(screen.getByText('the preview')).toBeInTheDocument();
    await wait(40);
    expect(screen.queryByText('the preview')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('covers the artifact until it answers, and gives it the theme', async () => {
    render(<Host first={ready('a')} />);
    expect(screen.getByRole('heading', { name: 'Sales report' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Loading artifact');
    const port = greet();
    expect(port?.received[0]).toMatchObject({
      method: 'ui/notifications/host-context-changed',
      params: { theme: 'light' },
    });
    await appear(port);
    expect(screen.queryByText('Loading artifact')).not.toBeInTheDocument();
    expect(frame()).not.toHaveAttribute('inert');
  });

  it('tells the page around the artifact what its frame is called', () => {
    render(<Host first={ready('a')} />);
    const post = jest.fn();
    const source = frame().contentWindow;
    if (source) {
      source.postMessage = post;
    }
    const data = { method: 'exhibit/hello' };
    window.dispatchEvent(new MessageEvent('message', { source, origin: ORIGIN, data }));
    expect(post).toHaveBeenCalledWith(
      { method: 'exhibit/connect', title: 'Sales report' },
      ORIGIN,
      expect.anything(),
    );
  });

  it('gives it the theme of the moment it connects', async () => {
    render(<Host first={ready('a')} />);
    document.documentElement.classList.add('dark');
    await wait(0);
    const port = greet();
    document.documentElement.classList.remove('dark');
    await wait(0);
    expect(port?.received).toMatchObject([
      { params: { theme: 'dark' } },
      { params: { theme: 'light' } },
    ]);
  });

  it('answers only the frame it shows, on the origin it loaded', () => {
    render(<Host first={ready('a')} />);
    expect(greet('https://evil.example.com')).toBeNull();
    expect(greet(ORIGIN, window)).toBeNull();
    expect(greet()).not.toBeNull();
    expect(greet()).toBeNull();
  });

  it('leaves a slow artifact alone and shows it when it is ready', async () => {
    render(<Host first={ready('a')} />);
    const port = greet();
    await wait(8_000);
    expect(screen.getByText('The artifact is taking long to start')).toBeInTheDocument();
    expect(renewed).not.toHaveBeenCalled();
    await appear(port);
    expect(screen.queryByText('The artifact is taking long to start')).not.toBeInTheDocument();
  });

  it('renews an address once by itself, and loads the new one once', async () => {
    render(<Host first={ready('old', -1)} then={[ready('new')]} />);
    const old = frame();
    fireEvent.load(old);
    await wait(1_000);
    expect(renewed).toHaveBeenCalledTimes(1);
    const current = frame();
    expect(current).not.toBe(old);
    expect(current.src).toContain('/new/');
    await wait(100);
    expect(frame()).toBe(current);
    say(greet(), 'ui/notifications/initialized');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['cannot be reached', HOUR_MS, 'The artifact cannot be reached'],
    ['stays expired', -1, 'This view has expired'],
  ])('asks the person when the address %s', async (_name, lifetime, message) => {
    render(<Host first={ready('a', lifetime)} />);
    for (let load = 0; load < 2; load++) {
      fireEvent.load(frame());
      await wait(1_000);
    }
    expect(renewed).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await wait(0);
    expect(renewed).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Loading artifact')).toBeInTheDocument();
  });

  describe('calls of a live page', () => {
    let see: (isIntersecting: boolean) => void;
    const call = (port: FakePort | null, id: number, params: object) =>
      act(async () => port?.postMessage({ id, method: 'tools/call', params }));
    const answers = (port: FakePort | null) =>
      port?.received.filter((data) => typeof data === 'object' && data !== null && 'id' in data);

    beforeEach(() => {
      Object.defineProperty(window, 'IntersectionObserver', {
        configurable: true,
        value: class {
          disconnect = jest.fn();

          constructor(tell: (entries: { isIntersecting: boolean }[]) => void) {
            see = (isIntersecting) => tell([{ isIntersecting }]);
          }

          observe() {}
        },
      });
    });
    afterEach(() => {
      Reflect.deleteProperty(window, 'IntersectionObserver');
    });

    it('are answered while the page can be seen', async () => {
      const onCall = jest.fn<ReturnType<AnswerCall>, Parameters<AnswerCall>>(async () => ({
        answer: { ok: false, code: 'busy' },
        refresh: 60,
      }));
      render(<Host first={ready('a')} onCall={onCall} />);
      const port = greet();
      await call(port, 1, { name: 'sales', arguments: { region: 'EU', odd: {} }, isFresh: true });
      await act(async () => see(false));
      expect(onCall).not.toHaveBeenCalled();
      await act(async () => see(true));
      /** Nobody has done anything in the window, so the page gets what is in memory. */
      const asked = { name: 'sales', params: { region: 'EU' }, isFresh: false };
      expect(onCall).toHaveBeenCalledWith(asked, expect.any(AbortSignal));
      expect(answers(port)).toEqual([{ id: 1, answer: { ok: false, code: 'busy' }, refresh: 60 }]);
    });

    it('end when the page takes them back or is gone', async () => {
      const signals: AbortSignal[] = [];
      const onCall: AnswerCall = (_call, signal) => {
        signals.push(signal);
        return new Promise(() => {});
      };
      const { unmount } = render(<Host first={ready('a')} onCall={onCall} />);
      const port = greet();
      for (const id of [1, 2]) {
        await call(port, id, { name: 'sales', arguments: {} });
        await act(async () => see(true));
      }
      say(port, 'notifications/cancelled', { requestId: 1 });
      expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
      unmount();
      expect(signals.map(({ aborted }) => aborted)).toEqual([true, true]);
      expect(answers(port)).toEqual([]);
    });

    it('are told so where nothing is live, or when they make no sense', async () => {
      render(<Host first={ready('a')} />);
      const port = greet();
      await call(port, 1, { name: 'sales', arguments: {} });
      await call(port, 2, { name: 7 });
      const off = { ok: false, code: 'off' };
      expect(answers(port)).toEqual([
        { id: 1, answer: off },
        { id: 2, answer: off },
      ]);
    });

    it('leave a note when a link was not opened, but only after a click', async () => {
      render(<Host first={ready('a')} />);
      const port = greet();
      await appear(port);
      activate(false);
      say(port, 'exhibit/link-refused');
      expect(screen.queryByText(/This link was not opened/)).toBeNull();
      activate(true);
      say(port, 'exhibit/link-refused');
      expect(screen.getByText(/This link was not opened/)).toBeInTheDocument();
      const buttons = screen.getAllByRole('button', { name: 'Close' });
      fireEvent.click(buttons[buttons.length - 1]);
      expect(screen.queryByText(/This link was not opened/)).toBeNull();
    });
  });

  describe('a link of the page', () => {
    const follow = (port: FakePort | null, name: string) =>
      say(port, 'ui/open-link', { url: `https://example.com/${name}` });
    const question = () => screen.queryByRole('dialog', { name: 'Open this link?' });
    const start = () => {
      const view = render(<Host first={ready('a')} />);
      const port = greet();
      say(port, 'ui/notifications/initialized');
      activate(false);
      return { ...view, port };
    };

    it('is asked about, also when the click is known only later', async () => {
      const { port } = start();
      follow(port, 'first');
      follow(port, 'second');
      await wait(400);
      expect(question()).toBeNull();
      activate(true);
      await wait(20);
      expect(question()).toHaveTextContent('https://example.com/second');
    });

    it('is forgotten when no click comes', async () => {
      const { port } = start();
      follow(port, 'first');
      await wait(600);
      activate(true);
      await wait(600);
      expect(question()).toBeNull();
    });

    it('does not wait past an answer or the end of its page', async () => {
      const { port, unmount } = start();
      activate(true);
      follow(port, 'first');
      expect(question()).toHaveTextContent('https://example.com/first');
      activate(false);
      follow(port, 'second');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      activate(true);
      await wait(2_000);
      expect(question()).toBeNull();

      const active = jest.fn(() => false);
      Object.defineProperty(navigator, 'userActivation', {
        configurable: true,
        value: Object.defineProperty({}, 'isActive', { get: active }),
      });
      follow(port, 'third');
      await wait(100);
      const looks = active.mock.calls.length;
      expect(looks).toBeGreaterThan(1);
      unmount();
      await wait(1_000);
      expect(active).toHaveBeenCalledTimes(looks);
    });
  });

  it('says so when a document cannot be drawn', () => {
    render(<Host first={ready('a')} />);
    const port = greet();
    say(port, 'ui/notifications/initialized');
    say(port, 'exhibit/failed');
    expect(screen.getByRole('alert')).toHaveTextContent('This artifact cannot be displayed');
  });

  it('passes on what was found out, under one name for each display', async () => {
    const clean = { status: 'ok', errors: [], failedRequests: [], violations: [] };
    const errors = [{ message: 'a\u0000\nb', html: '<b>' }];
    render(<Host first={ready('a')} />);
    const port = greet();
    say(port, 'exhibit/report', { ...clean, errors });
    say(port, 'exhibit/report', clean);
    say(port, 'exhibit/report', { status: 'ok' });
    expect(found.mock.calls).toEqual([
      [{ ...clean, status: 'errors', errors: [{ message: 'a b' }] }, expect.any(String)],
      [clean, found.mock.calls[0][1]],
    ]);
    say(port, 'exhibit/failed');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await wait(0);
    say(greet(), 'exhibit/report', clean);
    expect(found).toHaveBeenCalledTimes(3);
    expect(found.mock.calls[2][1]).not.toBe(found.mock.calls[0][1]);
  });

  it('tells a page that does not answer from one that was never reached', async () => {
    const { unmount } = render(<Host first={ready('a')} />);
    greet();
    await wait(8_000);
    expect(found).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'timeout' }),
      expect.any(String),
    );
    unmount();
    found.mockClear();
    render(<Host first={ready('b')} />);
    await wait(30_000);
    expect(found).not.toHaveBeenCalled();
  });

  it.each([
    ['gone', 'This artifact is not available', 0],
    ['error', 'The artifact could not be opened', 1],
  ] as const)('explains the answer "%s" of LibreChat', (status, message, buttons) => {
    render(<Host first={{ status }} />);
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(screen.queryAllByRole('button', { name: 'Retry' })).toHaveLength(buttons);
    fireEvent.click(screen.getByRole('button', { name: 'Close artifact' }));
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

describe('readLink', () => {
  it.each([
    ['https://example.com/a?b=c', 'https://example.com/a?b=c'],
    ['mailto:a@example.com', 'mailto:a@example.com'],
    ['https://еxample.com/', 'https://xn--xample-2of.com/'],
    ['javascript:alert(1)', null],
    ['data:text/html,x', null],
    ['/relative', null],
    [`https://example.com/${'a'.repeat(64 * 1024)}`, null],
    [{ toString: () => 'https://example.com' }, null],
  ])('reads %p', (value, expected) => {
    expect(readLink(value)).toBe(expected);
  });
});

describe('the focus', () => {
  const page = (isOpen: boolean, quiet = false) => (
    <>
      <input aria-label="Message" />
      <input aria-label="Elsewhere" />
      {isOpen && (
        <Viewer
          slots={slots}
          artifactId="one"
          onFindings={found}
          version={1}
          title="Sales report"
          kind="document"
          address={{ status: 'loading' }}
          onClose={closed}
          onRenew={async () => undefined}
          quiet={quiet}
        />
      )}
    </>
  );

  it('stays with the person when the panel opens by itself', () => {
    const { rerender } = render(page(false));
    const message = screen.getByLabelText('Message');
    message.focus();
    rerender(page(true, true));
    expect(message).toHaveFocus();
  });

  it('goes back to what opened the panel when a click on Close leaves it around the button', () => {
    const { container, rerender } = render(page(false));
    const message = screen.getByLabelText('Message');
    message.focus();
    rerender(page(true));
    closed.mockImplementationOnce(() => rerender(page(false)));
    container.tabIndex = -1;
    container.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Close artifact' }));
    expect(message).toHaveFocus();
  });

  it('is not taken by a button that is clicked while the person is in another field', () => {
    render(page(true));
    const elsewhere = screen.getByLabelText('Elsewhere');
    elsewhere.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Close artifact' }));
    expect(elsewhere).toHaveFocus();
  });

  it('is not taken back from a person who has gone elsewhere', () => {
    const { rerender } = render(page(false));
    screen.getByLabelText('Message').focus();
    rerender(page(true));
    expect(screen.getByRole('heading', { name: 'Sales report' })).toHaveFocus();
    const elsewhere = screen.getByLabelText('Elsewhere');
    elsewhere.focus();
    rerender(page(false));
    expect(elsewhere).toHaveFocus();
  });
});
