/**
 * @jest-environment jsdom
 */
import userEvent from '@testing-library/user-event';
import { ContentTypes } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ChatPanelProps } from '../Panel';
import { Stream } from '../../../__fixtures__/stream';
import { ChatPanel } from '../Panel';

const id = 'scroll-chat';
const prompt: TMessage = {
  messageId: 'prompt',
  conversationId: id,
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  isCreatedByUser: true,
  text: 'Tell me everything',
};
const answer = (text: string): TMessage => ({
  messageId: 'reply',
  conversationId: id,
  parentMessageId: prompt.messageId,
  isCreatedByUser: false,
  endpoint: 'agents',
  model: 'fixture-agent',
  text: '',
  content: [{ type: ContentTypes.TEXT, text }],
  finish_reason: 'stop',
});

/**
 * The message column's geometry, which jsdom has none of: content of one height in a pane of
 * another. `settle` then reports a change the way a browser's frame does: a scroll event for a move
 * since the last one, then the resize observers, and then the intersection observers, from wherever
 * those left the column.
 */
const PANE = 400;
/** What the column pads below its end marker. */
const PADDING = 36;
const column = { content: 2000, pane: PANE, top: 0 };
/** Whether the column moved since the last frame, which the next one tells the page of. */
let moved = false;
const bottom = () => Math.max(0, column.content - column.pane);

class Resize implements ResizeObserver {
  static live = new Set<Resize>();
  private targets = new Set<Element>();
  constructor(private callback: ResizeObserverCallback) {
    Resize.live.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    Resize.live.delete(this);
  }
  report() {
    if (this.targets.size > 0) this.callback([], this);
  }
}

class Intersection implements IntersectionObserver {
  static live = new Set<Intersection>();
  readonly root: Element | Document | null;
  readonly rootMargin = '0px';
  readonly scrollMargin = '0px';
  readonly thresholds: number[] = [];
  private seen = new Map<Element, boolean>();
  constructor(
    private callback: IntersectionObserverCallback,
    options: IntersectionObserverInit = {},
  ) {
    this.root = options.root ?? null;
    Intersection.live.add(this);
  }
  observe(target: Element) {
    this.seen.set(target, false);
    this.report(true);
  }
  unobserve(target: Element) {
    this.seen.delete(target);
  }
  disconnect() {
    Intersection.live.delete(this);
  }
  takeRecords() {
    return [];
  }
  report(first = false) {
    const isIntersecting = column.content - PADDING <= column.top + column.pane;
    for (const [target, was] of this.seen) {
      if (!first && was === isIntersecting) continue;
      this.seen.set(target, isIntersecting);
      const rect = target.getBoundingClientRect();
      const entry: IntersectionObserverEntry = {
        target,
        isIntersecting,
        intersectionRatio: isIntersecting ? 1 : 0,
        boundingClientRect: rect,
        intersectionRect: rect,
        rootBounds: null,
        time: 0,
      };
      this.callback([entry], this);
    }
  }
}

const isColumn = (node: Element) => node.classList.contains('scrollbar-gutter-stable');
const scroller = (): HTMLElement => {
  const node = document.querySelector<HTMLElement>('[data-chat-panel] .scrollbar-gutter-stable');
  if (!node) throw new Error('No message column');
  return node;
};

const settle = () =>
  act(() => {
    if (moved) scroller().dispatchEvent(new Event('scroll'));
    moved = false;
    for (const observer of [...Resize.live]) observer.report();
    for (const observer of [...Intersection.live]) observer.report();
  });

/** The reader scrolls the column with the wheel. */
const scrollTo = (top: number) => {
  const node = scroller();
  fireEvent.wheel(node, { deltaY: top - column.top });
  act(() => {
    node.scrollTop = top;
  });
  settle();
};

const grow = (pixels: number) => {
  column.content += pixels;
  settle();
};

/** Past the control's visibility delay and its fade, so its absence means it is not coming. */
const pause = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

const control = () => screen.queryByRole('button', { name: 'com_ui_scroll_to_bottom' });
const shown = async () => {
  await waitFor(() => expect(control()).toBeEnabled());
  const button = control();
  if (!button) throw new Error('No scroll control');
  return button;
};

const glides: ScrollToOptions[] = [];
const ancestors = jest.fn();

const geometry: PropertyDescriptorMap = {
  scrollHeight: {
    configurable: true,
    get(this: Element) {
      return isColumn(this) ? Math.max(column.content, column.pane) : 0;
    },
  },
  clientHeight: {
    configurable: true,
    get(this: Element) {
      return isColumn(this) ? column.pane : 0;
    },
  },
  scrollTop: {
    configurable: true,
    get(this: Element) {
      return isColumn(this) ? column.top : 0;
    },
    set(this: Element, value: number) {
      if (!isColumn(this)) return;
      const next = Math.min(Math.max(0, value), bottom());
      if (next === column.top) return;
      column.top = next;
      moved = true;
    },
  },
  scrollTo: {
    configurable: true,
    value(this: Element, options: ScrollToOptions) {
      glides.push(options);
      this.scrollTop = options.top ?? 0;
      this.dispatchEvent(new Event('scrollend'));
    },
  },
  scrollIntoView: { configurable: true, value: ancestors },
};

let stored: TMessage[];
/** Holds a read of the saved conversation until the test lets it go. */
let reload: Promise<void> | undefined;

function serve() {
  const routes: Partial<Record<string, () => unknown>> = {
    'GET /api/config': () => ({}),
    'GET /api/convos': () => ({
      conversations: [{ conversationId: id, title: 'Long chat' }],
      nextCursor: null,
    }),
    'GET /api/agents': () => ({
      data: [{ id: 'fixture-agent', name: 'Sales analyst' }],
      has_more: false,
    }),
    [`GET /api/messages/${id}`]: async () => {
      await reload;
      return stored;
    },
    [`GET /api/agents/chat/status/${id}`]: () => ({ active: false }),
    'POST /api/agents/chat/agents': () => ({
      streamId: id,
      conversationId: id,
      generationCreatedAt: 3000,
      generationProtocolVersion: 2,
    }),
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const answer = routes[`${init?.method ?? 'GET'} ${new URL(input).pathname}`];
    return {
      ok: answer != null,
      status: answer ? 200 : 404,
      headers: new Headers(),
      json: async () => answer?.() ?? {},
    };
  };
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
}

async function open(props: Partial<ChatPanelProps> = {}) {
  const view = render(
    <ChatPanel
      baseUrl="https://chat.example"
      sessionKey="session"
      headers={() => ({ Authorization: 'Bearer token' })}
      {...props}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Long chat' }));
  await screen.findByText('Tell me everything');
  await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
  settle();
  return view;
}

const second: TMessage = {
  ...prompt,
  messageId: 'prompt-2',
  parentMessageId: 'reply',
  text: 'Go on',
};
const delta = (text: string) => ({
  event: 'on_message_delta',
  data: { id: 'step', delta: { content: [{ type: 'text', text }] } },
});

/** Sends a follow-up and opens its reply's stream. */
async function ask() {
  fireEvent.click(screen.getByTestId('chat-agent-picker'));
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Sales analyst' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: second.text } });
  const send = screen.getByRole('button', { name: 'com_nav_send_message' });
  await waitFor(() => expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(() => expect(Stream.opened).toHaveLength(1));
  act(() =>
    Stream.opened[0].write(
      {
        created: true,
        message: { ...second, responseMessageId: 'reply-2' },
        turn: { responseMessageId: 'reply-2' },
      },
      {
        event: 'on_run_step',
        data: {
          id: 'step',
          runId: 'reply-2',
          index: 0,
          type: 'message_creation',
          stepDetails: { type: 'message_creation', message_creation: { message_id: 'step' } },
          usage: null,
        },
      },
      delta('First words'),
    ),
  );
  await screen.findByText('Go on');
  settle();
}

const saved: Partial<Record<keyof typeof geometry, PropertyDescriptor>> = {};
const real = {
  fetch: globalThis.fetch,
  xhr: globalThis.XMLHttpRequest,
  resize: window.ResizeObserver,
  intersection: window.IntersectionObserver,
};

beforeEach(() => {
  Object.assign(column, { content: 2000, pane: PANE, top: 0 });
  moved = false;
  glides.length = 0;
  ancestors.mockClear();
  Stream.opened = [];
  stored = [prompt, answer('A long answer')];
  reload = undefined;
  localStorage.clear();
  serve();
  for (const name of Object.keys(geometry)) {
    saved[name] = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
  }
  Object.defineProperties(HTMLElement.prototype, geometry);
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    value: Stream,
    configurable: true,
    writable: true,
  });
  window.ResizeObserver = Resize;
  window.IntersectionObserver = Intersection;
});

afterEach(() => {
  for (const name of Object.keys(geometry)) {
    const before = saved[name];
    if (before) Object.defineProperty(HTMLElement.prototype, name, before);
    else Reflect.deleteProperty(HTMLElement.prototype, name);
  }
  Object.defineProperty(globalThis, 'fetch', { value: real.fetch, configurable: true });
  globalThis.XMLHttpRequest = real.xhr;
  window.ResizeObserver = real.resize;
  window.IntersectionObserver = real.intersection;
  Resize.live.clear();
  Intersection.live.clear();
});

describe('ChatPanel scroll control', () => {
  it('opens a tall conversation on its end, with no control', async () => {
    await open();
    expect(column.top).toBe(bottom());
    await pause();
    expect(control()).toBeNull();
  });

  it('shows once the reader scrolls up, and goes when they scroll back', async () => {
    await open();
    scrollTo(600);
    expect(await shown()).toBeVisible();
    scrollTo(bottom());
    await waitFor(() => expect(control()).toBeNull());
  });

  it("returns to the newest message without moving the host page's own scroll", async () => {
    await open();
    scrollTo(600);
    fireEvent.click(await shown());
    settle();
    expect(column.top).toBe(bottom());
    expect(glides).toEqual([{ top: bottom(), behavior: 'smooth' }]);
    expect(ancestors).not.toHaveBeenCalled();
    await waitFor(() => expect(control()).toBeNull());
  });

  it('hands the focus to the composer when it goes with it', async () => {
    await open();
    scrollTo(200);
    const button = await shown();
    act(() => button.focus());
    fireEvent.click(button);
    settle();
    await waitFor(() => expect(control()).toBeNull());
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('is drawn in the message column, above the composer and clear of the history', async () => {
    await open();
    scrollTo(600);
    const button = await shown();
    const band = document.querySelector('[data-composer-band]');
    expect(scroller().parentElement).toContainElement(button);
    expect(scroller()).not.toContainElement(button);
    expect(band).not.toContainElement(button);
    expect(document.querySelector('[data-chat-panel]')).toContainElement(button);
  });

  it('is off when the host turns it off, and follows the prop', async () => {
    const view = await open({ showScrollButton: false });
    scrollTo(600);
    await pause();
    expect(control()).toBeNull();
    view.rerender(
      <ChatPanel
        baseUrl="https://chat.example"
        sessionKey="session"
        headers={() => ({ Authorization: 'Bearer token' })}
      />,
    );
    expect(await shown()).toBeVisible();
  });

  it('mounts in a page without the observers', async () => {
    Reflect.deleteProperty(window, 'IntersectionObserver');
    Reflect.deleteProperty(window, 'ResizeObserver');
    await open();
    expect(column.top).toBe(bottom());
    expect(control()).toBeNull();
  });
});

describe('ChatPanel scroll position', () => {
  it('takes the focus of a click on a message, which the host around it would get', async () => {
    const { container } = await open();
    container.tabIndex = -1;
    await userEvent.click(screen.getByText('Tell me everything'));
    expect(scroller()).toHaveFocus();
  });

  it('keeps a reader on the end through a late layout and a shorter pane', async () => {
    await open();
    grow(300);
    expect(column.top).toBe(bottom());
    column.pane = 250;
    settle();
    expect(column.top).toBe(bottom());
  });

  it('leaves a reader who scrolled up where they are', async () => {
    await open();
    scrollTo(600);
    grow(300);
    column.pane = 250;
    settle();
    expect(column.top).toBe(600);
  });

  it('never shows the control to a reader riding a reply as it streams', async () => {
    await open();
    await ask();
    for (let chunk = 0; chunk < 12; chunk += 1) {
      act(() => Stream.opened[0].write(delta(` word ${chunk}`)));
      grow(40);
      expect(column.top).toBe(bottom());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(control()).toBeNull();
    }
  });

  it('keeps one steady control, and the place, for a reader who left a streaming reply', async () => {
    await open();
    await ask();
    scrollTo(600);
    const button = await shown();
    for (let chunk = 0; chunk < 12; chunk += 1) {
      act(() => Stream.opened[0].write(delta(` word ${chunk}`)));
      grow(40);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(control()).toBe(button);
      expect(button).toBeEnabled();
    }
    expect(column.top).toBe(600);

    fireEvent.click(button);
    settle();
    expect(column.top).toBe(bottom());
    grow(200);
    expect(column.top).toBe(bottom());
  });

  it('holds the place when the reply ends and the saved conversation reloads', async () => {
    await open();
    await ask();
    scrollTo(600);
    await shown();
    const finished: TMessage = {
      ...answer('The saved continuation'),
      messageId: 'reply-2',
      parentMessageId: second.messageId,
    };
    stored = [...stored, second, finished];
    let release = (): void => undefined;
    reload = new Promise((resolve) => {
      release = resolve;
    });
    act(() =>
      Stream.opened[0].write({
        final: true,
        terminalStatus: 'complete',
        requestMessage: second,
        responseMessage: finished,
        conversation: { conversationId: id },
      }),
    );
    expect(await screen.findByText('The saved continuation')).toBeInTheDocument();
    await pause();
    expect(screen.getByRole('button', { name: 'com_nav_stop_generating' })).toBeVisible();
    expect(column.top).toBe(600);
    await act(async () => release());
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'com_nav_stop_generating' })).toBeNull(),
    );
    grow(100);
    expect(column.top).toBe(600);
    expect(await shown()).toBeVisible();
  });

  it('takes a reader who scrolled up to the turn they send', async () => {
    await open();
    scrollTo(600);
    await shown();
    await ask();
    expect(column.top).toBe(bottom());
    await waitFor(() => expect(control()).toBeNull());
  });
});
