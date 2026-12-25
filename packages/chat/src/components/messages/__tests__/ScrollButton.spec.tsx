/**
 * @jest-environment jsdom
 */
import { Provider, createStore } from 'jotai';
import { act, render, screen } from '@testing-library/react';
import { composerOverlayCountFamily } from '../../../react/overlay';
import { initEnglish } from '../../../__fixtures__/i18n';
import ScrollButton from '../ScrollButton';

beforeAll(initEnglish);

const CONVO_ID = 'convo-1';
/** `visibilityDebounceRate` in the component, plus the exit transition. */
const VISIBILITY_DEBOUNCE = 150;
const EXIT_TRANSITION = 180;
/** The enter transition, `--resize-dur` in the app's styles. */
const ENTER_TRANSITION = 300;

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  static last(): MockIntersectionObserver {
    const last = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1];
    if (last == null) {
      throw new Error('no IntersectionObserver was created');
    }
    return last;
  }

  callback: IntersectionObserverCallback;
  observe = jest.fn();
  unobserve = jest.fn();
  disconnect = jest.fn();
  takeRecords = jest.fn(() => []);

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }

  trigger(isIntersecting: boolean) {
    this.callback(
      [{ isIntersecting } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

const originalIO = global.IntersectionObserver;
let jotaiStore = createStore();

function renderButton({
  enabled = true,
  isGliding,
  onFocusLost,
}: { enabled?: boolean; isGliding?: () => boolean; onFocusLost?: () => void } = {}) {
  const scrollable = document.createElement('div');
  const messagesEnd = document.createElement('div');
  scrollable.appendChild(messagesEnd);
  return render(
    <Provider store={jotaiStore}>
      <ScrollButton
        conversationId={CONVO_ID}
        enabled={enabled}
        maximizeChatSpace={false}
        scrollableRef={{ current: scrollable }}
        messagesEndRef={{ current: messagesEnd }}
        scrollHandler={jest.fn()}
        onNearBottomChange={jest.fn()}
        isGliding={isGliding}
        onFocusLost={onFocusLost}
        overlayHeight={0}
      />
    </Provider>,
  );
}

/** The thread end leaves the viewport and the visibility debounce settles. */
const scrollAway = () =>
  act(() => {
    MockIntersectionObserver.last().trigger(false);
    jest.advanceTimersByTime(VISIBILITY_DEBOUNCE + 1);
  });

const setOpenPanels = (count: number) =>
  act(() => {
    jotaiStore.set(composerOverlayCountFamily(CONVO_ID), count);
  });

const finishExit = () =>
  act(() => {
    jest.advanceTimersByTime(EXIT_TRANSITION + 1);
  });

const button = () => screen.queryByRole('button', { name: 'Scroll to bottom' });

describe('ScrollButton', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    MockIntersectionObserver.instances = [];
    global.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;
    jotaiStore = createStore();
  });

  afterEach(() => {
    global.IntersectionObserver = originalIO;
    jest.useRealTimers();
  });

  it('appears once the thread end scrolls out of view', () => {
    renderButton();
    expect(button()).toBeNull();

    scrollAway();
    expect(button()).toBeInTheDocument();
  });

  describe('while the reader is taken to the end', () => {
    it('never appears when they arrive', () => {
      let gliding = true;
      renderButton({ isGliding: () => gliding });
      scrollAway();
      act(() => void jest.advanceTimersByTime(VISIBILITY_DEBOUNCE * 2));
      expect(button()).toBeNull();
      gliding = false;
      act(() => {
        MockIntersectionObserver.last().trigger(true);
        jest.advanceTimersByTime(VISIBILITY_DEBOUNCE + 1);
      });
      expect(button()).toBeNull();
    });

    it('appears once they broke off on the way', () => {
      let gliding = true;
      renderButton({ isGliding: () => gliding });
      scrollAway();
      gliding = false;
      act(() => void jest.advanceTimersByTime(VISIBILITY_DEBOUNCE + 1));
      expect(button()).toBeInTheDocument();
    });
  });

  /* A pause panel floats up from the composer over the same corner; rather
     than land on its footer, the control leaves the band to the panel. */
  it('stands down while a composer panel is open and returns when it closes', () => {
    renderButton();
    scrollAway();
    expect(button()).toBeInTheDocument();

    setOpenPanels(1);
    finishExit();
    expect(button()).toBeNull();

    setOpenPanels(0);
    expect(button()).toBeInTheDocument();
  });

  it('waits for the last open panel, not the first to close', () => {
    renderButton();
    scrollAway();

    setOpenPanels(2);
    finishExit();
    expect(button()).toBeNull();

    setOpenPanels(1);
    finishExit();
    expect(button()).toBeNull();

    setOpenPanels(0);
    expect(button()).toBeInTheDocument();
  });

  it('does not show a scrolled-up thread under an already open panel', () => {
    setOpenPanels(1);
    renderButton();
    scrollAway();
    expect(button()).toBeNull();
  });

  it('says when it goes with the focus, and only then', () => {
    const onFocusLost = jest.fn();
    renderButton({ onFocusLost });
    const settle = () => act(() => void jest.advanceTimersByTime(ENTER_TRANSITION + 1));
    const arrive = () =>
      act(() => {
        MockIntersectionObserver.last().trigger(true);
        jest.advanceTimersByTime(VISIBILITY_DEBOUNCE + 1);
      });
    scrollAway();
    settle();
    arrive();
    finishExit();
    expect(onFocusLost).not.toHaveBeenCalled();

    scrollAway();
    settle();
    act(() => button()?.focus());
    expect(button()).toHaveFocus();
    arrive();
    expect(onFocusLost).toHaveBeenCalledTimes(1);
    finishExit();
    expect(onFocusLost).toHaveBeenCalledTimes(1);
  });

  it('stays hidden when the host preference turns it off', () => {
    renderButton({ enabled: false });
    scrollAway();
    expect(button()).toBeNull();
  });
  /* The app styles the fade through these classes (style.css), in the order a CSS
     transition applies them; the control takes clicks only once it has settled. */
  it('steps through the fade classes and takes clicks only once settled', () => {
    renderButton();
    scrollAway();
    const wrapper = () => button()?.closest('.scrollbar-gutter-spacer');

    expect(wrapper()).toHaveClass('scroll-animation-enter', 'scroll-animation-enter-active');
    expect(button()).toBeDisabled();

    act(() => {
      jest.advanceTimersByTime(ENTER_TRANSITION + 1);
    });
    expect(wrapper()).toHaveClass('scroll-animation-enter-done');
    expect(wrapper()).not.toHaveClass('scroll-animation-enter');
    expect(button()).toBeEnabled();

    setOpenPanels(1);
    expect(wrapper()).toHaveClass('scroll-animation-exit', 'scroll-animation-exit-active');
    expect(button()).toBeDisabled();

    finishExit();
    expect(button()).toBeNull();
  });

  it('turns back from a leave that has not finished', () => {
    renderButton();
    scrollAway();
    act(() => {
      jest.advanceTimersByTime(ENTER_TRANSITION + 1);
    });

    setOpenPanels(1);
    act(() => {
      jest.advanceTimersByTime(EXIT_TRANSITION / 2);
    });
    setOpenPanels(0);
    finishExit();

    expect(button()?.closest('.scrollbar-gutter-spacer')).toHaveClass(
      'scroll-animation-enter',
      'scroll-animation-enter-active',
    );
  });
});
