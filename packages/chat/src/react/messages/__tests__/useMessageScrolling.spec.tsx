/**
 * @jest-environment jsdom
 */
import { createContext, useContext } from 'react';
import { Provider, createStore } from 'jotai';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode, SetStateAction } from 'react';
import type { MessageScrollingInput } from '../useMessageScrolling';

type MockScrollToBottom = jest.Mock & {
  cancel: jest.Mock;
  flush: jest.Mock;
};

const mockScrollToBottom = jest.fn() as MockScrollToBottom;
mockScrollToBottom.cancel = jest.fn();
mockScrollToBottom.flush = jest.fn();
const mockHandleSmoothToRef = jest.fn();
let mockScrollCallback: (() => void) | undefined;

jest.mock('../useScrollToRef', () => ({
  __esModule: true,
  default: ({ callback }: { callback: () => void }) => {
    mockScrollCallback = callback;
    return {
      scrollToRef: mockScrollToBottom,
      handleSmoothToRef: mockHandleSmoothToRef,
    };
  },
}));

jest.mock('../messageLayout', () => ({
  reconcileMessageContentLayout: jest.fn(),
}));

import useMessageScrolling from '../useMessageScrolling';
import { announceLate } from '../late';
import { reconcileMessageContentLayout } from '../messageLayout';
import { jumpToAnchor } from '../../../core/markdown/anchor';
import { heldActionsAtom } from '../../seats';
import { setMoving } from '../../travel';

const mockReconcileMessageContentLayout = reconcileMessageContentLayout as jest.Mock;

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];

  static reset() {
    MockResizeObserver.instances = [];
  }

  static last(): MockResizeObserver | undefined {
    return MockResizeObserver.instances[MockResizeObserver.instances.length - 1];
  }

  readonly callback: ResizeObserverCallback;
  observe = jest.fn();
  unobserve = jest.fn();
  disconnect = jest.fn();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }

  /** With a `width`, the observation reports the content at that width, as the browser's does. */
  trigger(width?: number) {
    const entries = width == null ? [] : [{ contentRect: { width } } as ResizeObserverEntry];
    this.callback(entries, this as unknown as ResizeObserver);
  }
}

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];

  static reset() {
    MockIntersectionObserver.instances = [];
  }

  readonly callback: IntersectionObserverCallback;
  observe = jest.fn();
  unobserve = jest.fn();
  disconnect = jest.fn();
  takeRecords = jest.fn(() => []);

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }
}

/** Matches the hook's glide fallback, the window in which a landing is still pending. */
const glideWindow = 700;

const originalResizeObserver = global.ResizeObserver;
const originalIntersectionObserver = global.IntersectionObserver;

function setRect(element: HTMLElement, rect: Partial<DOMRect>): void {
  element.getBoundingClientRect = jest.fn(
    () =>
      ({
        x: rect.x ?? 0,
        y: rect.y ?? 0,
        top: rect.top ?? 0,
        left: rect.left ?? 0,
        right: rect.right ?? 0,
        bottom: rect.bottom ?? 0,
        width: rect.width ?? 0,
        height: rect.height ?? 0,
        toJSON: () => ({}),
      }) as DOMRect,
  );
}

const message = {
  messageId: 'message-1',
  conversationId: 'conversation-1',
  isCreatedByUser: false,
} as TMessage;

type ScrollingInputs = Omit<MessageScrollingInput, 'messagesTree'>;

function createContextValue(overrides: Partial<ScrollingInputs> = {}): ScrollingInputs {
  return {
    conversationId: 'conversation-1',
    isSubmitting: true,
    abortScroll: false,
    setAbortScroll: jest.fn(),
    autoScroll: true,
    ...overrides,
  };
}

/** Stands in for the message list, which feeds the hook from the chat context. */
const ScrollingInputsContext = createContext<ScrollingInputs>(createContextValue());

/** The hook's report of content added above the reader, as the mounting thread makes it. */
let insertAbove: (height: number) => void = () => undefined;
let cancelGlide: () => void = () => undefined;
let isGliding: () => boolean = () => false;
let followBottom: (behavior?: ScrollBehavior) => void = () => undefined;

function ScrollingHarness({
  messagesTree,
  children,
}: {
  messagesTree?: TMessage[] | null;
  children?: ReactNode;
}) {
  const inputs = useContext(ScrollingInputsContext);
  const scrolling = useMessageScrolling({ ...inputs, messagesTree });
  const { contentRef, scrollableRef, messagesEndRef, debouncedHandleScroll } = scrolling;
  insertAbove = scrolling.handleInsertAbove;
  cancelGlide = scrolling.cancelGlide;
  isGliding = scrolling.isGliding;
  followBottom = scrolling.followBottom;

  return (
    <div ref={scrollableRef} onScroll={debouncedHandleScroll} data-testid="scrollable">
      <div ref={contentRef} data-testid="content">
        {children}
        <div ref={messagesEndRef} data-testid="end" />
      </div>
    </div>
  );
}

function renderScrolling({
  contextOverrides,
  messagesTree,
  children,
}: {
  contextOverrides?: Partial<ScrollingInputs>;
  messagesTree?: TMessage[] | null;
  children?: ReactNode;
} = {}) {
  return render(
    <ScrollingInputsContext.Provider value={createContextValue(contextOverrides)}>
      <ScrollingHarness messagesTree={messagesTree}>{children}</ScrollingHarness>
    </ScrollingInputsContext.Provider>,
  );
}

describe('useMessageScrolling resize reconciliation', () => {
  beforeEach(() => {
    MockResizeObserver.reset();
    MockIntersectionObserver.reset();
    mockScrollToBottom.mockClear();
    mockScrollToBottom.cancel.mockClear();
    mockScrollToBottom.flush.mockClear();
    mockHandleSmoothToRef.mockClear();
    mockReconcileMessageContentLayout.mockClear();
    mockScrollCallback = undefined;
    (global as unknown as { ResizeObserver: typeof MockResizeObserver }).ResizeObserver =
      MockResizeObserver;
    (
      global as unknown as { IntersectionObserver: typeof MockIntersectionObserver }
    ).IntersectionObserver = MockIntersectionObserver;
  });

  afterEach(() => {
    (global as unknown as { ResizeObserver: typeof ResizeObserver | undefined }).ResizeObserver =
      originalResizeObserver;
    (
      global as unknown as { IntersectionObserver: typeof IntersectionObserver | undefined }
    ).IntersectionObserver = originalIntersectionObserver;
  });

  it.each([
    ['stays at the end', { isAnswering: true }, 800, 900],
    [
      'stays where they are with following off',
      { isAnswering: true, followResponse: false },
      800,
      800,
    ],
    ['stays where they are without such an answer', { isAnswering: false }, 800, 800],
  ])(
    'a reader at the end %s while an answer they did not ask for grows',
    (_what, inputs, from, to) => {
      renderScrolling({ contextOverrides: { isSubmitting: false, ...inputs } });
      const observer = MockResizeObserver.last();
      const scrollable = screen.getByTestId('scrollable');
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
      scrollable.scrollTop = from;
      act(() => observer?.trigger());
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1100, configurable: true });
      act(() => observer?.trigger());
      expect(scrollable.scrollTop).toBe(to);
    },
  );

  it('rides the bottom when streaming content resizes and auto-scroll is active', () => {
    renderScrolling();

    const observer = MockResizeObserver.last();
    expect(observer?.observe).toHaveBeenCalledWith(screen.getByTestId('content'));

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 700;

    act(() => {
      observer?.trigger();
    });

    /** Written straight to the element rather than routed through the throttled
     *  scrollIntoView helper, so an answer arriving a few pixels at a time flows
     *  instead of lurching once every throttle window. */
    expect(scrollable.scrollTop).toBe(800);
  });

  describe('with a request above the message field', () => {
    const renderAtEnd = (requests: string[]) => {
      const store = createStore();
      store.set(heldActionsAtom, requests);
      render(
        <Provider store={store}>
          <ScrollingHarness />
        </Provider>,
      );
      const scrollable = screen.getByTestId('scrollable');
      const size = (name: 'scrollHeight' | 'clientHeight', value: number) =>
        Object.defineProperty(scrollable, name, { value, configurable: true });
      size('scrollHeight', 1000);
      size('clientHeight', 400);
      resize('scrollable');
      scrollable.scrollTop = 600;
      return { scrollable, size };
    };
    /** As in the browser: only what changed its size is told. */
    const resize = (part: 'scrollable' | 'content') => {
      const entry = { target: screen.getByTestId(part), contentRect: { width: 500 } };
      act(() => MockResizeObserver.last()?.callback([entry as never], {} as ResizeObserver));
    };

    it('keeps the end of the chat in view when the request takes its room', () => {
      const { scrollable, size } = renderAtEnd(['action-1']);
      size('clientHeight', 250);
      resize('scrollable');
      expect(scrollable.scrollTop).toBe(750);
    });

    it('leaves the chat where a moving request puts it', () => {
      const { scrollable, size } = renderAtEnd(['action-1']);
      setMoving(true);
      scrollable.scrollTop = 420;
      size('scrollHeight', 1100);
      resize('content');
      setMoving(false);
      expect(scrollable.scrollTop).toBe(420);
    });
  });

  it('leaves the view where it is while a response grows with following off', () => {
    renderScrolling({ contextOverrides: { followResponse: false }, messagesTree: [message] });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 700;

    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    expect(scrollable.scrollTop).toBe(700);
  });

  it('brings a sent message into view with following off, once it is drawn', () => {
    const inputs = createContextValue({ followResponse: false });
    const view = (sentMessageId: string | null) => (
      <ScrollingInputsContext.Provider value={{ ...inputs, sentMessageId }}>
        <ScrollingHarness messagesTree={[{ ...message }]} />
      </ScrollingInputsContext.Provider>
    );
    const { rerender } = render(view(null));
    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTo = jest.fn();
    scrollable.scrollTop = 100;

    rerender(view('sent-message'));
    expect(scrollable.scrollTo).not.toHaveBeenCalled();

    const row = document.createElement('div');
    row.id = 'sent-message';
    screen.getByTestId('content').appendChild(row);
    rerender(view('sent-message'));
    rerender(view('sent-message'));

    expect(scrollable.scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollable.scrollTo).toHaveBeenCalledWith({ top: 800, behavior: 'smooth' });
  });

  it('reconciles message layout after an explicit scroll to bottom', () => {
    renderScrolling();

    const scrollable = screen.getByTestId('scrollable');
    act(() => {
      mockScrollCallback?.();
    });

    expect(mockReconcileMessageContentLayout).toHaveBeenCalledWith(scrollable);
  });

  /**
   * `useMessageProcess` raises the abort flag on any wheel at all, downward ones
   * included, through a throttle whose trailing call lands after the gesture has
   * ended. Gating on it meant scrolling down to the newest word could never resume
   * the ride, while the scroll-to-bottom button, which touches no wheel, always
   * could. Position and direction answer that question instead.
   */
  it('rides the bottom for a reader who is on it, even with the abort flag raised', () => {
    renderScrolling({ contextOverrides: { abortScroll: true } });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 700;

    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    expect(scrollable.scrollTop).toBe(800);
  });

  it('does not follow resizes after the user scrolls away from the bottom', () => {
    renderScrolling();

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 100;

    fireEvent.scroll(scrollable);

    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });

  it('judges the first scroll against a real previous position, not against the top', () => {
    const setAbortScroll = jest.fn();
    renderScrolling({ contextOverrides: { setAbortScroll } });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });

    /** A thread opens at its end, so the reader's first gesture carries a large
     *  positive scrollTop. Measured from 0 it read as a jump down onto the end, and
     *  the reader was re-pinned to the stream they were trying to leave. */
    setAbortScroll.mockClear();
    scrollable.scrollTop = 700;
    fireEvent.scroll(scrollable);

    expect(setAbortScroll).not.toHaveBeenCalled();

    /** With a baseline taken, the same gesture is judged on its real delta. */
    scrollable.scrollTop = 500;
    fireEvent.scroll(scrollable);

    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    expect(scrollable.scrollTop).toBe(500);
  });

  it('obeys the first scroll away from a thread that was placed at its end', () => {
    renderScrolling();

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });

    /** The thread opens at its end without the reader touching it, so the position
     *  it was placed at is what their first gesture has to be judged against. */
    scrollable.scrollTop = 800;
    act(() => {
      mockScrollCallback?.();
    });

    /** One PageUp, and it is the first event the handler sees. A key press buys a
     *  single resize of grace and clears no flag of its own, so if the gesture is
     *  spent taking a baseline the reader is ridden straight back to the end. */
    fireEvent.keyDown(screen.getByTestId('content'), { key: 'PageUp' });
    scrollable.scrollTop = 300;
    fireEvent.scroll(scrollable);

    act(() => {
      MockResizeObserver.last()?.trigger();
      MockResizeObserver.last()?.trigger();
    });

    expect(scrollable.scrollTop).toBe(300);
  });

  /**
   * A long thread goes on mounting rows above the reader after it opens. Each step moves the
   * scroll position down by what it added, to hold them in place, and a reader who has just
   * begun to scroll up has moved less than that: read as a move towards the end, it handed
   * them back to the stream they were leaving.
   */
  it('does not take rows mounting above a reader for the reader heading to the end', () => {
    renderScrolling();

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;
    act(() => {
      mockScrollCallback?.();
    });

    /** A step adds 500px above while the reader's wheel has taken them 60px up. */
    fireEvent.wheel(scrollable, { deltaY: -60 });
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1500, configurable: true });
    scrollable.scrollTop = 800 + 500 - 60;
    act(() => insertAbove(500));
    fireEvent.scroll(scrollable);

    /** The reply grows: a reader still riding it would be taken to its new end. */
    act(() => {
      MockResizeObserver.last()?.trigger();
      MockResizeObserver.last()?.trigger();
    });
    expect(scrollable.scrollTop).toBe(1240);
  });

  it('does not follow the next resize after user interaction inside message content', () => {
    renderScrolling();

    fireEvent.pointerDown(screen.getByTestId('content'));

    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });

  /**
   * One interaction rarely settles in a single frame: expanding a tool result renders
   * the container, then its contents arrive and grow it again. Only the first resize
   * was credited to the interaction, so the second read the reader as still riding the
   * stream and put them back on the bottom they had just deliberately left.
   */
  it('keeps an interaction that settles over several resizes from re-pinning the reader', () => {
    renderScrolling();

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;

    fireEvent.pointerDown(screen.getByTestId('content'));

    /** The expansion renders, which is the resize the interaction is credited with. */
    Object.defineProperty(scrollable, 'scrollHeight', { value: 2000, configurable: true });
    act(() => {
      MockResizeObserver.last()?.trigger();
    });
    expect(scrollable.scrollTop).toBe(800);

    /** Its contents then load. This belongs to the same interaction, not to the stream. */
    Object.defineProperty(scrollable, 'scrollHeight', { value: 2600, configurable: true });
    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    expect(scrollable.scrollTop).toBe(800);
  });

  describe('while a panel the reader opened grows to its height', () => {
    /** The press, a line of the reply that lands before it is answered, then the first frame. */
    function openPanel() {
      const view = renderScrolling({ messagesTree: [message] });
      const scrollable = screen.getByTestId('scrollable');
      const content = screen.getByTestId('content');
      Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
      scrollable.scrollTop = 800;
      return { scrollable, content, ...view };
    }

    function press(content: HTMLElement) {
      fireEvent.pointerDown(content);
      act(() => MockResizeObserver.last()?.trigger());
      fireEvent.click(content);
    }

    function fold() {
      const started = new Event('transitionrun', { bubbles: true });
      Object.assign(started, { propertyName: 'grid-template-rows' });
      act(() => void screen.getByTestId('end').dispatchEvent(started));
    }

    function grow(height: number) {
      Object.defineProperty(screen.getByTestId('scrollable'), 'scrollHeight', {
        value: height,
        configurable: true,
      });
      act(() => MockResizeObserver.last()?.trigger());
    }

    it('leaves the reader in place on every frame, and while the reply goes on', () => {
      const { scrollable, content, rerender } = openPanel();
      press(content);
      fold();

      grow(1040);
      grow(1090);
      expect(scrollable.scrollTop).toBe(800);

      rerender(
        <ScrollingInputsContext.Provider value={createContextValue()}>
          <ScrollingHarness messagesTree={[{ ...message, text: 'more' }]} />
        </ScrollingInputsContext.Provider>,
      );
      expect(scrollable.scrollTop).toBe(800);

      grow(1600);
      grow(1640);
      expect(scrollable.scrollTop).toBe(800);
    });

    it('still follows a reply that folds a panel of its own, also after a press', async () => {
      const { scrollable, content } = openPanel();
      fold();
      grow(1040);
      expect(scrollable.scrollTop).toBe(840);

      press(content);
      await act(async () => {
        for (let frame = 0; frame < 5; frame += 1) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      });
      fold();
      grow(1090);
      expect(scrollable.scrollTop).toBe(890);
    });
  });

  describe('with a finger on the thread', () => {
    /** A thread of 1000px in a 200px pane, standing at its end while a reply is written. */
    function standAtEnd(setAbortScroll = jest.fn()) {
      renderScrolling({ contextOverrides: { setAbortScroll } });
      const scrollable = screen.getByTestId('scrollable');
      Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
      grow(1000);
      expect(scrollable.scrollTop).toBe(800);
      return scrollable;
    }

    /** The reply grows the thread to `height`, and the browser reports it. */
    function grow(height: number) {
      Object.defineProperty(screen.getByTestId('scrollable'), 'scrollHeight', {
        value: height,
        configurable: true,
      });
      act(() => MockResizeObserver.last()?.trigger());
    }

    /** The finger goes down and moves `by` pixels each time, taking the thread with it. */
    function drag(...by: number[]) {
      const scrollable = screen.getByTestId('scrollable');
      const content = screen.getByTestId('content');
      let y = 300;
      fireEvent.pointerDown(content, { pointerType: 'touch' });
      fireEvent.touchStart(content, { touches: [{ clientY: y }] });
      for (const move of by) {
        y += move;
        fireEvent.touchMove(content, { touches: [{ clientY: y }] });
        scrollable.scrollTop -= move;
        fireEvent.scroll(scrollable);
      }
      fireEvent.touchEnd(content, { touches: [] });
    }

    it.each([3, 20, 60, 110])('lets go of the reply on a drag of %ipx up', (distance) => {
      const scrollable = standAtEnd();
      drag(distance);
      grow(1028);
      grow(1056);
      grow(1084);
      expect(scrollable.scrollTop).toBe(800 - distance);
    });

    it('stays let go when the reader touches the thread again near its end', () => {
      const scrollable = standAtEnd();
      drag(40);
      grow(1028);
      fireEvent.pointerDown(screen.getByTestId('content'), { pointerType: 'touch' });
      grow(1040);
      grow(1068);
      expect(scrollable.scrollTop).toBe(760);
    });

    it('stays let go when the finger settles back a little', () => {
      const scrollable = standAtEnd();
      drag(60, -10);
      grow(1028);
      grow(1056);
      expect(scrollable.scrollTop).toBe(750);
    });

    it('lets go when the reply grows before the browser reports the drag', () => {
      const scrollable = standAtEnd();
      const content = screen.getByTestId('content');
      fireEvent.touchStart(content, { touches: [{ clientY: 300 }] });
      fireEvent.touchMove(content, { touches: [{ clientY: 312 }] });
      scrollable.scrollTop = 788;
      grow(1028);
      expect(scrollable.scrollTop).toBe(788);
    });

    it('lets a drag up during the trip to a sent message win', () => {
      const scrollable = standAtEnd();
      scrollable.scrollTo = jest.fn();
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1300, configurable: true });
      act(() => followBottom('smooth'));
      scrollable.scrollTop = 1095;
      fireEvent.scroll(scrollable);
      drag(5);
      fireEvent(scrollable, new Event('scrollend'));
      grow(1328);
      expect(scrollable.scrollTop).toBe(1090);
    });

    it('follows again once the finger brings the thread to its end', () => {
      const setAbortScroll = jest.fn();
      const scrollable = standAtEnd(setAbortScroll);
      drag(80);
      grow(1028);
      expect(scrollable.scrollTop).toBe(720);

      setAbortScroll.mockClear();
      drag(-108);
      expect(setAbortScroll).toHaveBeenCalledWith(false);
      /** The touch itself is credited with one resize, as any press in the thread is. */
      grow(1056);
      grow(1084);
      expect(scrollable.scrollTop).toBe(884);
    });

    it('counts reaching the end the reader could see, though the reply has grown since', () => {
      const scrollable = standAtEnd();
      drag(80);
      grow(1028);
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1056, configurable: true });
      drag(-108);
      grow(1084);
      grow(1112);
      expect(scrollable.scrollTop).toBe(912);
    });

    it('keeps following through a tap and a touch that moves nothing', () => {
      const scrollable = standAtEnd();
      drag();
      const content = screen.getByTestId('content');
      fireEvent.touchStart(content, { touches: [{ clientY: 300 }] });
      fireEvent.touchMove(content, { touches: [{ clientY: 304 }] });
      fireEvent.touchEnd(content, { touches: [] });
      grow(1028);
      grow(1056);
      expect(scrollable.scrollTop).toBe(856);
    });

    it('leaves the wheel its wider reach for the end after a touch', () => {
      const scrollable = standAtEnd();
      drag(300);
      grow(1028);
      fireEvent.wheel(scrollable, { deltaY: 200 });
      scrollable.scrollTop = 700;
      fireEvent.scroll(scrollable);
      grow(1056);
      grow(1084);
      expect(scrollable.scrollTop).toBe(884);
    });
  });

  /**
   * A panel opening beside the thread narrows it, every row wraps onto more lines, and the end
   * moves down past a reader who was on it. Nothing they did moved it, and no run is under way
   * to ride, so only the width changing says the end should be followed.
   */
  it('keeps a reader at the end of an idle thread there when its width changes', () => {
    renderScrolling({ contextOverrides: { isSubmitting: false } });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;

    act(() => {
      MockResizeObserver.last()?.trigger(900);
    });
    expect(scrollable.scrollTop).toBe(800);

    Object.defineProperty(scrollable, 'scrollHeight', { value: 1100, configurable: true });
    act(() => {
      MockResizeObserver.last()?.trigger(580);
    });
    expect(scrollable.scrollTop).toBe(900);

    /** And through every frame of a panel that slides, each one a little narrower. */
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1160, configurable: true });
    act(() => {
      MockResizeObserver.last()?.trigger(560);
    });
    expect(scrollable.scrollTop).toBe(960);
  });

  /**
   * The browser sends a scroll event for a re-wrap, and it arrives before the resize observer
   * does. By then the end is already hundreds of pixels away, so a reading of "near the end"
   * taken there says the reader left, when the thread left them.
   */
  it('still counts a reader as on the end when the re-wrap is announced by a scroll first', () => {
    renderScrolling({ contextOverrides: { isSubmitting: false } });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;
    act(() => {
      MockResizeObserver.last()?.trigger(900);
    });

    Object.defineProperty(scrollable, 'scrollHeight', { value: 1300, configurable: true });
    fireEvent.scroll(scrollable);
    act(() => {
      MockResizeObserver.last()?.trigger(580);
    });

    expect(scrollable.scrollTop).toBe(1100);
  });

  it('leaves a reader who scrolled up where they are when the width changes', () => {
    renderScrolling({ contextOverrides: { isSubmitting: false } });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;
    fireEvent.scroll(scrollable);
    scrollable.scrollTop = 100;
    fireEvent.scroll(scrollable);

    act(() => {
      MockResizeObserver.last()?.trigger(900);
    });
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1100, configurable: true });
    act(() => {
      MockResizeObserver.last()?.trigger(580);
    });

    expect(scrollable.scrollTop).toBe(100);
  });

  it('does not take an idle reader to a new end the thread grew to at the same width', () => {
    renderScrolling({ contextOverrides: { isSubmitting: false } });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;

    act(() => {
      MockResizeObserver.last()?.trigger(900);
    });
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1400, configurable: true });
    act(() => {
      MockResizeObserver.last()?.trigger(900);
    });

    expect(scrollable.scrollTop).toBe(800);
  });

  /** Opening a child's thread from its card is a press inside the content that narrows the
   *  thread: the press is not the reader leaving the end. */
  it('keeps the end for a reader whose press inside the thread is what opened the panel', () => {
    renderScrolling({ contextOverrides: { isSubmitting: false } });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;
    act(() => {
      MockResizeObserver.last()?.trigger(900);
    });

    fireEvent.pointerDown(screen.getByTestId('content'));
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1100, configurable: true });
    act(() => {
      MockResizeObserver.last()?.trigger(580);
    });

    expect(scrollable.scrollTop).toBe(900);
  });

  it('clamps the scroll position back to content after a resize shrink', () => {
    renderScrolling({ contextOverrides: { abortScroll: true } });

    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 500, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 450;

    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    expect(scrollable.scrollTop).toBe(300);
    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });

  it('keeps a reader riding the bottom anchored when a terminal notice mounts as submission ends', () => {
    const view = renderScrolling({
      contextOverrides: { isSubmitting: true, abortScroll: false },
      messagesTree: [message],
    });
    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;

    Object.defineProperty(scrollable, 'scrollHeight', { value: 1064, configurable: true });
    view.rerender(
      <ScrollingInputsContext.Provider
        value={createContextValue({ isSubmitting: false, abortScroll: false })}
      >
        <ScrollingHarness messagesTree={[{ ...message, unfinished: true }]} />
      </ScrollingInputsContext.Provider>,
    );

    expect(scrollable.scrollTop).toBe(864);
  });

  describe('when an answer arrives that was asked for elsewhere', () => {
    const answer = { ...message, messageId: 'message-2', parentMessageId: 'message-1' };

    function arrive(scrollTop: number, next: TMessage[], followResponse = true) {
      const contextOverrides = { isSubmitting: false, followResponse };
      const view = renderScrolling({ contextOverrides, messagesTree: [message] });
      const scrollable = screen.getByTestId('scrollable');
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
      scrollable.scrollTop = 800;
      fireEvent.scroll(scrollable);
      if (scrollTop !== 800) {
        fireEvent.wheel(scrollable, { deltaY: -120 });
        scrollable.scrollTop = scrollTop;
        fireEvent.scroll(scrollable);
      }

      Object.defineProperty(scrollable, 'scrollHeight', { value: 1600, configurable: true });
      view.rerender(
        <ScrollingInputsContext.Provider value={createContextValue(contextOverrides)}>
          <ScrollingHarness messagesTree={next} />
        </ScrollingInputsContext.Provider>,
      );
      act(() => {
        MockResizeObserver.last()?.trigger();
      });
      return scrollable.scrollTop;
    }

    it('takes a reader at the end along', () => {
      expect(arrive(800, [{ ...message, children: [answer] } as TMessage])).toBe(1400);
    });

    it('leaves a reader further up where they are', () => {
      expect(arrive(300, [{ ...message, children: [answer] } as TMessage])).toBe(300);
    });

    it('leaves a reader who turned following off where they are', () => {
      expect(arrive(800, [{ ...message, children: [answer] } as TMessage], false)).toBe(800);
    });
  });

  describe('when a drawing takes its height long after the reply', () => {
    function grow({ from = 800, isAnnounced = true, followResponse = true } = {}) {
      renderScrolling({
        contextOverrides: { isSubmitting: false, followResponse },
        messagesTree: [message],
      });
      const scrollable = screen.getByTestId('scrollable');
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
      scrollable.scrollTop = 800;
      fireEvent.scroll(scrollable);
      if (from !== 800) {
        fireEvent.wheel(scrollable, { deltaY: -120 });
        scrollable.scrollTop = from;
        fireEvent.scroll(scrollable);
      }
      if (isAnnounced) {
        announceLate();
      }
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1400, configurable: true });
      act(() => {
        MockResizeObserver.last()?.trigger();
      });
      return scrollable.scrollTop;
    }

    it('keeps a reader at the end there', () => {
      expect(grow()).toBe(1200);
    });

    it.each([
      ['it was not announced', { isAnnounced: false }, 800],
      ['they are further up', { from: 300 }, 300],
      ['they turned following off', { followResponse: false }, 800],
    ])('leaves the reader where they are when %s', (_, options, top) => {
      expect(grow(options)).toBe(top);
    });
  });

  it('follows terminal notice resize that lands right after submission ends', () => {
    const view = renderScrolling({
      contextOverrides: { isSubmitting: true, abortScroll: false },
      messagesTree: [message],
    });
    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 800;
    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    // Commit 1: submission ends before the stopped notice mounts.
    view.rerender(
      <ScrollingInputsContext.Provider
        value={createContextValue({ isSubmitting: false, abortScroll: false })}
      >
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );
    expect(scrollable.scrollTop).toBe(800);

    // Follow-up ResizeObserver tick when UnfinishedMessage mounts.
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1064, configurable: true });
    act(() => {
      MockResizeObserver.last()?.trigger();
    });
    expect(scrollable.scrollTop).toBe(864);
  });

  it('does not pull a scrolled-up reader to the bottom when submission ends', () => {
    const view = renderScrolling({
      contextOverrides: { isSubmitting: true, abortScroll: false },
      messagesTree: [message],
    });
    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 400;
    fireEvent.wheel(scrollable, { deltaY: -120 });

    Object.defineProperty(scrollable, 'scrollHeight', { value: 1064, configurable: true });
    view.rerender(
      <ScrollingInputsContext.Provider
        value={createContextValue({ isSubmitting: false, abortScroll: false })}
      >
        <ScrollingHarness messagesTree={[{ ...message, unfinished: true }]} />
      </ScrollingInputsContext.Provider>,
    );

    expect(scrollable.scrollTop).toBe(400);
  });

  /**
   * Sending arms a smooth glide down to the newest word, and the landing re-pins the
   * thread to the bottom. The landing is scheduled for the whole glide window, so a
   * reader who changes their mind and heads up mid-flight was pinned again anyway and
   * dragged back on the next streaming resize.
   */
  it('lets an upward gesture during the send glide beat the pending landing', () => {
    jest.useFakeTimers();
    try {
      const view = render(
        <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: false })}>
          <ScrollingHarness messagesTree={[message]} />
        </ScrollingInputsContext.Provider>,
      );

      const scrollable = screen.getByTestId('scrollable');
      const scrollTo = jest.fn();
      (scrollable as unknown as { scrollTo: jest.Mock }).scrollTo = scrollTo;
      Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
      scrollable.scrollTop = 0;

      view.rerender(
        <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: true })}>
          <ScrollingHarness messagesTree={[message]} />
        </ScrollingInputsContext.Provider>,
      );

      expect(scrollTo).toHaveBeenCalledWith({ top: 800, behavior: 'smooth' });

      /** The reader heads up while the glide is still in flight. */
      scrollable.scrollTop = 400;
      fireEvent.wheel(scrollable, { deltaY: -120 });

      act(() => {
        jest.advanceTimersByTime(glideWindow);
      });

      Object.defineProperty(scrollable, 'scrollHeight', { value: 1200, configurable: true });
      act(() => {
        MockResizeObserver.last()?.trigger();
      });

      expect(scrollable.scrollTop).toBe(400);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves the reader where they are once the glide is cancelled', () => {
    jest.useFakeTimers();
    try {
      const view = renderScrolling({
        contextOverrides: { isSubmitting: false },
        messagesTree: [message],
      });
      const scrollable = screen.getByTestId('scrollable');
      const scrollTo = jest.fn();
      Object.defineProperties(scrollable, {
        scrollTo: { value: scrollTo },
        scrollHeight: { value: 1000 },
        clientHeight: { value: 200 },
      });
      view.rerender(
        <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: true })}>
          <ScrollingHarness messagesTree={[message]} />
        </ScrollingInputsContext.Provider>,
      );
      expect(scrollTo).toHaveBeenCalledWith({ top: 800, behavior: 'smooth' });

      scrollable.scrollTop = 40;
      act(() => cancelGlide());
      act(() => {
        jest.advanceTimersByTime(glideWindow);
        MockResizeObserver.last()?.trigger();
      });
      expect(scrollable.scrollTop).toBe(40);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a reader on the end there when there is no glide to cancel', () => {
    renderScrolling({ messagesTree: [message] });
    const scrollable = screen.getByTestId('scrollable');
    Object.defineProperties(scrollable, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 200 },
    });
    act(() => cancelGlide());
    act(() => MockResizeObserver.last()?.trigger());
    expect(scrollable.scrollTop).toBe(800);
  });

  /**
   * A reader who scrolls away during one answer leaves the abort flag raised, and
   * nothing lowers it until the next connection opens, which is after the send has
   * already been seen. Spending the start of the turn on that first pass left the
   * answer the reader had just asked for streaming offscreen.
   */
  it('starts the turn once a stale abort flag clears', () => {
    const view = render(
      <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: false })}>
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );

    const scrollable = screen.getByTestId('scrollable');
    const scrollTo = jest.fn();
    (scrollable as unknown as { scrollTo: jest.Mock }).scrollTo = scrollTo;
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 0;

    /** They left the bottom during the previous answer, which is what raised it. */
    fireEvent.wheel(scrollable, { deltaY: -120 });

    view.rerender(
      <ScrollingInputsContext.Provider
        value={createContextValue({ isSubmitting: true, abortScroll: true })}
      >
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );

    expect(scrollTo).not.toHaveBeenCalled();

    /** The connection opens and lowers the flag. */
    view.rerender(
      <ScrollingInputsContext.Provider
        value={createContextValue({ isSubmitting: true, abortScroll: false })}
      >
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );

    expect(scrollTo).toHaveBeenCalledWith({ top: 800, behavior: 'smooth' });
  });

  it('leaves the send glide alone while the answer streams in', () => {
    const view = render(
      <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: false })}>
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );

    const scrollable = screen.getByTestId('scrollable');
    const scrollTo = jest.fn();
    (scrollable as unknown as { scrollTo: jest.Mock }).scrollTo = scrollTo;
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 0;

    view.rerender(
      <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: true })}>
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );

    expect(scrollTo).toHaveBeenCalledWith({ top: 800, behavior: 'smooth' });

    /** The next delta of the answer arrives while the glide is still travelling. */
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1100, configurable: true });
    view.rerender(
      <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: true })}>
        <ScrollingHarness messagesTree={[message, message]} />
      </ScrollingInputsContext.Provider>,
    );

    /** A plain follow would have written scrollTop outright and killed the animation. */
    expect(scrollable.scrollTop).toBe(0);
  });

  /**
   * Following stands down for the length of the glide, so an answer that arrives
   * while it travels moves the bottom past the target the glide aimed at. Landing
   * has to close that gap, or a short response settles short of its own end.
   */
  it('catches up to the new bottom when the glide lands', () => {
    const view = render(
      <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: false })}>
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );

    const scrollable = screen.getByTestId('scrollable');
    (scrollable as unknown as { scrollTo: jest.Mock }).scrollTo = jest.fn();
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 0;

    view.rerender(
      <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: true })}>
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );

    /** The whole answer arrives before the glide reports that it landed. */
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1400, configurable: true });
    scrollable.scrollTop = 800;
    act(() => {
      fireEvent(scrollable, new Event('scrollend'));
    });

    expect(scrollable.scrollTop).toBe(1200);
  });

  /**
   * A chat opens on its end with a jump, and its rows then grow. The glide sets off before the
   * browser has sent the events it owes for the jump: a scroll to where a shrinking thread was
   * clamped, and the end of that scroll. Neither says anything of the glide or of the reader.
   */
  it('keeps gliding, and keeps the reader on the reply, through the events of an earlier jump', () => {
    const view = renderScrolling({
      contextOverrides: { isSubmitting: false },
      messagesTree: [message],
    });
    const scrollable = screen.getByTestId('scrollable');
    (scrollable as unknown as { scrollTo: jest.Mock }).scrollTo = jest.fn();
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    Object.defineProperty(scrollable, 'scrollHeight', { value: 230, configurable: true });
    scrollable.scrollTop = 0;
    fireEvent.scroll(scrollable);
    scrollable.scrollTop = 30;
    fireEvent.scroll(scrollable);

    scrollable.scrollTop = 6;
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    view.rerender(
      <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: true })}>
        <ScrollingHarness messagesTree={[message]} />
      </ScrollingInputsContext.Provider>,
    );
    expect(isGliding()).toBe(true);
    fireEvent.scroll(scrollable);
    fireEvent(scrollable, new Event('scrollend'));
    expect(isGliding()).toBe(true);

    /** The reply outgrew the glide's target by more than arriving forgives. */
    scrollable.scrollTop = 800;
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1400, configurable: true });
    act(() => {
      fireEvent(scrollable, new Event('scrollend'));
    });
    expect(scrollable.scrollTop).toBe(1200);
    expect(isGliding()).toBe(false);
  });

  it('leaves a second glide alone when the first one it replaced reports its end late', () => {
    renderScrolling();
    const scrollable = screen.getByTestId('scrollable');
    (scrollable as unknown as { scrollTo: jest.Mock }).scrollTo = jest.fn();
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });
    scrollable.scrollTop = 0;
    act(() => followBottom('smooth'));
    act(() => cancelGlide());

    scrollable.scrollTop = 100;
    act(() => followBottom('smooth'));
    fireEvent(scrollable, new Event('scrollend'));

    expect(isGliding()).toBe(true);
    expect(scrollable.scrollTop).toBe(100);
  });

  it('does not clamp to rendered content bottom during general resize reconciliation', () => {
    renderScrolling();

    const scrollable = screen.getByTestId('scrollable');
    const content = screen.getByTestId('content');
    Object.defineProperty(scrollable, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scrollable, 'clientHeight', { value: 200, configurable: true });

    /** Move away from the end so the reader is left alone, which is the state this
     *  is about: reconciliation must not drag them to the rendered content bottom. */
    scrollable.scrollTop = 900;
    fireEvent.scroll(scrollable);
    scrollable.scrollTop = 700;
    fireEvent.scroll(scrollable);

    setRect(scrollable, { top: 0, bottom: 200, height: 200 });
    setRect(content, { top: -700, bottom: -200, height: 500 });

    act(() => {
      MockResizeObserver.last()?.trigger();
    });

    expect(scrollable.scrollTop).toBe(700);
    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });

  describe('in-page anchor jumps while streaming', () => {
    function mountScrollable(
      el: HTMLElement,
      {
        scrollHeight,
        clientHeight,
        scrollTop,
        rect,
      }: {
        scrollHeight: number;
        clientHeight: number;
        scrollTop: number;
        rect?: Partial<DOMRect>;
      },
    ) {
      el.style.overflowY = 'auto';
      Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
      Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
      el.scrollTop = scrollTop;
      setRect(el, rect ?? { top: 0, bottom: clientHeight, height: clientHeight });
      el.scrollTo = ((options?: ScrollToOptions | number, y?: number) => {
        const next = typeof options === 'number' ? (y ?? 0) : (options?.top ?? 0);
        el.scrollTop = next;
        fireEvent.scroll(el);
        fireEvent(el, new Event('scrollend'));
      }) as typeof el.scrollTo;
    }

    function grow(scrollable: HTMLElement, height: number) {
      Object.defineProperty(scrollable, 'scrollHeight', { value: height, configurable: true });
      act(() => MockResizeObserver.last()?.trigger());
    }

    it('stays where the reader jumped up when the streaming answer grows', () => {
      renderScrolling({
        children: (
          <div className="markdown">
            <h2 id="top-heading">Top Heading</h2>
            <a href="#top-heading" data-testid="jump-up">
              Top
            </a>
          </div>
        ),
      });
      const scrollable = screen.getByTestId('scrollable');
      mountScrollable(scrollable, { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 });
      setRect(document.getElementById('top-heading') as HTMLElement, {
        top: -800,
        bottom: -776,
        height: 24,
      });

      act(() => {
        jumpToAnchor(screen.getByTestId('jump-up') as HTMLAnchorElement, '#top-heading');
      });
      expect(scrollable.scrollTop).toBe(0);

      grow(scrollable, 1120);
      grow(scrollable, 1300);
      expect(scrollable.scrollTop).toBe(0);
    });

    it('keeps following after jumping down to a footnote at the end while streaming', () => {
      renderScrolling({
        children: (
          <div className="markdown">
            <a href="#user-content-fn-1" data-testid="fn-ref">
              1
            </a>
            <ol>
              <li id="user-content-fn-1">Footnote detail</li>
            </ol>
          </div>
        ),
      });
      const scrollable = screen.getByTestId('scrollable');
      mountScrollable(scrollable, { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 });
      fireEvent.scroll(scrollable);
      fireEvent.wheel(scrollable, { deltaY: -120 });
      scrollable.scrollTop = 100;
      fireEvent.scroll(scrollable);

      setRect(document.getElementById('user-content-fn-1') as HTMLElement, {
        top: 860,
        bottom: 884,
        height: 24,
      });
      let finishJump: (() => void) | undefined;
      scrollable.scrollTo = ((options?: ScrollToOptions | number) => {
        const next = typeof options === 'number' ? 0 : (options?.top ?? 0);
        finishJump = () => {
          scrollable.scrollTop = next;
          fireEvent.scroll(scrollable);
          fireEvent(scrollable, new Event('scrollend'));
        };
      }) as typeof scrollable.scrollTo;

      act(() => {
        jumpToAnchor(screen.getByTestId('fn-ref') as HTMLAnchorElement, '#user-content-fn-1');
      });
      /* Answer grows while the smooth jump is still travelling down to the footnote. */
      grow(scrollable, 1080);
      act(() => finishJump?.());
      expect(scrollable.scrollTop).toBe(880);

      grow(scrollable, 1200);
      expect(scrollable.scrollTop).toBe(1000);
    });

    it('keeps following when the target is already in view or the answer does not overflow yet', () => {
      renderScrolling({
        children: (
          <div className="markdown">
            <a href="#user-content-fn-1" data-testid="fn-ref">
              1
            </a>
            <ol>
              <li id="user-content-fn-1">Footnote detail</li>
            </ol>
          </div>
        ),
      });
      const scrollable = screen.getByTestId('scrollable');
      const link = screen.getByTestId('fn-ref') as HTMLAnchorElement;
      const target = document.getElementById('user-content-fn-1') as HTMLElement;

      /* Short streaming answer with no overflow yet. */
      mountScrollable(scrollable, { scrollHeight: 150, clientHeight: 200, scrollTop: 0 });
      setRect(target, { top: 100, bottom: 124, height: 24 });
      act(() => {
        jumpToAnchor(link, '#user-content-fn-1');
      });
      grow(scrollable, 400);
      expect(scrollable.scrollTop).toBe(200);

      /* Longer answer where the footnote is already visible at the end. */
      grow(scrollable, 1000);
      expect(scrollable.scrollTop).toBe(800);
      setRect(target, { top: 140, bottom: 164, height: 24 });
      act(() => {
        jumpToAnchor(link, '#user-content-fn-1');
      });
      grow(scrollable, 1200);
      expect(scrollable.scrollTop).toBe(1000);
    });

    it('keeps a send glide alive when an anchor jump moves nothing during it', () => {
      const view = renderScrolling({
        contextOverrides: { isSubmitting: false },
        messagesTree: [message],
        children: (
          <div className="markdown">
            <a href="#in-view" data-testid="noop-link">
              Here
            </a>
            <h2 id="in-view">Here</h2>
          </div>
        ),
      });
      const scrollable = screen.getByTestId('scrollable');
      mountScrollable(scrollable, { scrollHeight: 1000, clientHeight: 200, scrollTop: 0 });
      let targetTop = 0;
      scrollable.scrollTo = ((options?: ScrollToOptions | number) => {
        targetTop = typeof options === 'number' ? 0 : (options?.top ?? 0);
      }) as typeof scrollable.scrollTo;

      view.rerender(
        <ScrollingInputsContext.Provider value={createContextValue({ isSubmitting: true })}>
          <ScrollingHarness messagesTree={[message]}>
            <div className="markdown">
              <a href="#in-view" data-testid="noop-link">
                Here
              </a>
              <h2 id="in-view">Here</h2>
            </div>
          </ScrollingHarness>
        </ScrollingInputsContext.Provider>,
      );

      scrollable.scrollTop = 300;
      setRect(document.getElementById('in-view') as HTMLElement, {
        top: 60,
        bottom: 84,
        height: 24,
      });
      act(() => {
        jumpToAnchor(screen.getByTestId('noop-link') as HTMLAnchorElement, '#in-view');
      });

      scrollable.scrollTop = targetTop;
      act(() => {
        fireEvent(scrollable, new Event('scrollend'));
      });
      grow(scrollable, 1200);
      expect(scrollable.scrollTop).toBe(1000);
    });

    it('keeps the main chat following when an anchor jump scrolls an inner card', () => {
      renderScrolling({
        children: (
          <div data-testid="wakeup-panel">
            <div data-testid="card-scroll">
              <div className="markdown">
                <h2 id="card-top">Card Top</h2>
                <a href="#card-top" data-testid="card-link">
                  Top
                </a>
              </div>
            </div>
          </div>
        ),
      });
      const scrollable = screen.getByTestId('scrollable');
      const card = screen.getByTestId('card-scroll');
      mountScrollable(scrollable, { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 });
      mountScrollable(card, {
        scrollHeight: 600,
        clientHeight: 120,
        scrollTop: 480,
        rect: { top: 40, bottom: 160, height: 120 },
      });
      setRect(document.getElementById('card-top') as HTMLElement, {
        top: -400,
        bottom: -376,
        height: 24,
      });

      act(() => {
        jumpToAnchor(screen.getByTestId('card-link') as HTMLAnchorElement, '#card-top');
      });
      expect(card.scrollTop).toBe(0);

      grow(scrollable, 1200);
      expect(scrollable.scrollTop).toBe(1000);
    });

    it('clears a late abort flag on a zero-delta follow scroll so a post-answer footer stays in view', () => {
      let abortScroll = false;
      const setAbortScroll = jest.fn((next: SetStateAction<boolean>) => {
        abortScroll = typeof next === 'function' ? next(abortScroll) : next;
      });
      const renderTree = (isSubmitting: boolean, msg = message) => (
        <ScrollingInputsContext.Provider
          value={createContextValue({ isSubmitting, abortScroll, setAbortScroll })}
        >
          <ScrollingHarness messagesTree={[msg]} />
        </ScrollingInputsContext.Provider>
      );

      const view = render(renderTree(true));
      const scrollable = screen.getByTestId('scrollable');
      mountScrollable(scrollable, { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 });
      grow(scrollable, 1020);
      expect(scrollable.scrollTop).toBe(820);

      /* Reader wheels down at the end, then useMessageProcess's 500ms trailing throttle raises abortScroll. */
      fireEvent.wheel(scrollable, { deltaY: 120 });
      abortScroll = true;
      view.rerender(renderTree(true));

      /* Follow writes scrollTop and lastScrollTopRef; its browser scroll event has zero delta. */
      grow(scrollable, 1060);
      expect(scrollable.scrollTop).toBe(860);
      fireEvent.scroll(scrollable);
      view.rerender(renderTree(true));

      /* Answer ends and a footer/notice grows the thread: end must stay in view. */
      view.rerender(renderTree(false, { ...message, unfinished: true }));
      grow(scrollable, 1124);
      expect(scrollable.scrollTop).toBe(924);
    });

    it('stays detached when a zero-delta scroll event fires after an upward instant jump', () => {
      const originalMatchMedia = window.matchMedia;
      window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as typeof window.matchMedia;
      try {
        renderScrolling({
          children: (
            <div className="markdown">
              <h2 id="nearby-heading">Nearby</h2>
              <a href="#nearby-heading" data-testid="jump-nearby">
                Nearby
              </a>
            </div>
          ),
        });
        const scrollable = screen.getByTestId('scrollable');
        mountScrollable(scrollable, { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 });
        setRect(document.getElementById('nearby-heading') as HTMLElement, {
          top: -12,
          bottom: 12,
          height: 24,
        });

        act(() => {
          jumpToAnchor(screen.getByTestId('jump-nearby') as HTMLAnchorElement, '#nearby-heading');
        });
        expect(scrollable.scrollTop).toBe(700);

        fireEvent.scroll(scrollable);
        grow(scrollable, 1200);
        expect(scrollable.scrollTop).toBe(700);
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it('stops a running smooth anchor jump when a second click targets an element already in view', () => {
      renderScrolling({
        children: (
          <div className="markdown">
            <h2 id="top-heading">Top</h2>
            <h2 id="mid-heading">Mid</h2>
            <a href="#top-heading" data-testid="jump-top">
              Top
            </a>
            <a href="#mid-heading" data-testid="jump-mid">
              Mid
            </a>
          </div>
        ),
      });
      const scrollable = screen.getByTestId('scrollable');
      mountScrollable(scrollable, { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 });
      let smoothCancelled = false;
      let currentTop = 800;
      let runningTarget: number | null = null;
      Object.defineProperty(scrollable, 'scrollTop', {
        configurable: true,
        get: () => currentTop,
        set: (value: number) => {
          currentTop = value;
          if (runningTarget != null) {
            smoothCancelled = true;
            runningTarget = null;
          }
        },
      });
      scrollable.scrollTo = ((options?: ScrollToOptions | number) => {
        runningTarget = typeof options === 'number' ? 0 : (options?.top ?? 0);
      }) as typeof scrollable.scrollTo;

      setRect(document.getElementById('top-heading') as HTMLElement, {
        top: -800,
        bottom: -776,
        height: 24,
      });
      act(() => {
        jumpToAnchor(screen.getByTestId('jump-top') as HTMLAnchorElement, '#top-heading');
      });

      currentTop = 300;
      setRect(document.getElementById('mid-heading') as HTMLElement, {
        top: 60,
        bottom: 84,
        height: 24,
      });
      act(() => {
        jumpToAnchor(screen.getByTestId('jump-mid') as HTMLAnchorElement, '#mid-heading');
      });

      if (!smoothCancelled && runningTarget != null) {
        currentTop = runningTarget;
        fireEvent.scroll(scrollable);
        fireEvent(scrollable, new Event('scrollend'));
      }
      expect(scrollable.scrollTop).toBe(300);

      grow(scrollable, 1200);
      expect(scrollable.scrollTop).toBe(300);
    });
  });
});

describe('useMessageScrolling navigation landing', () => {
  const treeFor = (conversationId: string): TMessage[] => [
    { ...message, conversationId } as TMessage,
  ];

  const harness = (
    autoScroll: boolean,
    conversationId: string,
    messagesTree: TMessage[] | null,
  ) => (
    <ScrollingInputsContext.Provider
      value={createContextValue({ isSubmitting: false, conversationId, autoScroll })}
    >
      <ScrollingHarness messagesTree={messagesTree} />
    </ScrollingInputsContext.Provider>
  );

  function renderLanding(
    conversationId: string,
    messagesTree: TMessage[] | null,
    autoScroll = true,
  ) {
    const view = render(harness(autoScroll, conversationId, messagesTree));
    return {
      ...view,
      rerenderWith: (nextId: string, nextTree: TMessage[] | null) =>
        view.rerender(harness(autoScroll, nextId, nextTree)),
    };
  }

  beforeEach(() => {
    MockResizeObserver.reset();
    MockIntersectionObserver.reset();
    mockScrollToBottom.mockClear();
    mockScrollToBottom.cancel.mockClear();
    (global as unknown as { ResizeObserver: typeof MockResizeObserver }).ResizeObserver =
      MockResizeObserver;
    (
      global as unknown as { IntersectionObserver: typeof MockIntersectionObserver }
    ).IntersectionObserver = MockIntersectionObserver;
  });

  afterEach(() => {
    (global as unknown as { ResizeObserver: typeof ResizeObserver | undefined }).ResizeObserver =
      originalResizeObserver;
    (
      global as unknown as { IntersectionObserver: typeof IntersectionObserver | undefined }
    ).IntersectionObserver = originalIntersectionObserver;
  });

  it('waits for the opened conversation to own the rendered rows', () => {
    /** The id reaches the hook commits before the tree does. Landing on the
     *  outgoing thread spends the one scroll this navigation gets, and leaves
     *  the reader at the top of the thread they actually asked for. */
    renderLanding('conversation-2', treeFor('conversation-1'));

    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });

  it('lands once the rendered tree names the opened conversation', () => {
    const { rerenderWith } = renderLanding('conversation-2', treeFor('conversation-1'));
    expect(mockScrollToBottom).not.toHaveBeenCalled();

    rerenderWith('conversation-2', treeFor('conversation-2'));

    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
  });

  it('does not re-land on the tree identities a stream mints', () => {
    const { rerenderWith } = renderLanding('conversation-2', treeFor('conversation-2'));
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);

    /** Every delta writes a fresh array; re-landing on those would haul back a
     *  reader who deliberately scrolled up. */
    rerenderWith('conversation-2', treeFor('conversation-2'));
    rerenderWith('conversation-2', treeFor('conversation-2'));

    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
  });

  it('lands again for the next conversation opened', () => {
    const { rerenderWith } = renderLanding('conversation-2', treeFor('conversation-2'));
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);

    rerenderWith('conversation-3', treeFor('conversation-2'));
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);

    rerenderWith('conversation-3', treeFor('conversation-3'));
    expect(mockScrollToBottom).toHaveBeenCalledTimes(2);
  });

  it('stays put when the setting is off', () => {
    renderLanding('conversation-2', treeFor('conversation-2'), false);

    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });
});
