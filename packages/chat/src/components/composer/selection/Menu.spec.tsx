/**
 * @jest-environment jsdom
 */
import React, { Profiler, useState } from 'react';
import { ToastContext, useToastContext } from '@librechat/client';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { Provider as JotaiProvider, createStore, useAtomValue } from 'jotai';
import type { ReplyField, UseReplyDictation } from './Reply';
import type { SelectionMenuProps } from './Menu';
import { pendingQuotesByConvoId, pendingRepliesByConvoId } from '../../../react/composer';
import { SIDE_CHAT_PANE } from '../../../react/side/state';
import { initEnglish } from '../../../__fixtures__/i18n';
import { mainTextareaId } from '../../../core/composer';
import SelectionMenu from './Menu';

beforeAll(initEnglish);

const CONVO_ID = 'convo-1';
const SELECTED_TEXT = 'Selected assistant text';

const rect = ({
  top,
  bottom,
  left,
  right,
}: {
  top: number;
  bottom: number;
  left: number;
  right: number;
}): DOMRect =>
  ({
    top,
    bottom,
    left,
    right,
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({}),
  }) as DOMRect;

function Quotes() {
  const quotes = useAtomValue(pendingQuotesByConvoId(CONVO_ID));
  const replies = useAtomValue(pendingRepliesByConvoId(CONVO_ID));
  return (
    <>
      <output data-testid="quotes">{JSON.stringify(quotes)}</output>
      <output data-testid="replies">{JSON.stringify(replies)}</output>
    </>
  );
}

/** A fresh Jotai store per mount, so a quote committed by one test never reaches the next. */
function JotaiRoot({ children }: { children: React.ReactNode }) {
  const [jotaiStore] = useState(createStore);
  return <JotaiProvider store={jotaiStore}>{children}</JotaiProvider>;
}

function pointer(target: Document | HTMLElement, type: string) {
  const event = new MouseEvent(type, { bubbles: true, clientX: 50, clientY: 15 });
  Object.defineProperty(event, 'pointerType', { value: 'touch' });
  fireEvent(target, event);
}

function mouse(type: string) {
  const event = new MouseEvent(type, { bubbles: true });
  Object.defineProperty(event, 'pointerType', { value: 'mouse' });
  return event;
}

const action = (name: string) => screen.getByRole('button', { name, hidden: true });
const field = () => screen.getByRole('textbox', { name: 'Write a reply' });
const composer = () => document.getElementById(mainTextareaId);

/** Quotes what is selected, with a reply or without. */
function quote(reply = '') {
  fireEvent.click(action('Quote'));
  fireEvent.change(field(), { target: { value: reply } });
  fireEvent.keyDown(field(), { key: 'Enter' });
}

describe('SelectionMenu', () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges();
  });

  it('shows, moves, and dismisses selections without React commits, then quotes from a tap', () => {
    jest.useFakeTimers();
    let rangeRect = rect({ top: 100, bottom: 120, left: 200, right: 260 });
    const buttonRect = rect({ top: 0, bottom: 30, left: 0, right: 100 });
    const originalRangeRect = Range.prototype.getBoundingClientRect;
    const elementRect = jest
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return this.closest('[data-testid="selection-menu"]')
          ? buttonRect
          : rect({ top: 0, bottom: 0, left: 0, right: 0 });
      });
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => rangeRect,
    });

    try {
      const onRender = jest.fn();
      render(
        <JotaiRoot>
          <div className="message-render">{SELECTED_TEXT}</div>
          <textarea id={mainTextareaId} />
          <Quotes />
          <Profiler id="selection-menu" onRender={onRender}>
            <SelectionMenu conversationId={CONVO_ID} />
          </Profiler>
        </JotaiRoot>,
      );

      onRender.mockClear();
      const textNode = screen.getByText(SELECTED_TEXT).firstChild;
      if (!textNode) {
        throw new Error('Selection text node was not rendered');
      }
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, SELECTED_TEXT.length);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);

      fireEvent.mouseUp(document);

      expect(screen.getByTestId('selection-menu')).toHaveStyle({
        top: '62px',
        left: '180px',
      });
      const menu = screen.getByTestId('selection-menu');
      expect(menu).toBeVisible();
      expect(onRender).not.toHaveBeenCalled();

      rangeRect = rect({ top: 200, bottom: 220, left: 200, right: 260 });
      fireEvent.scroll(document);
      act(() => jest.advanceTimersByTime(20));
      expect(menu).toHaveStyle({ top: '162px' });
      expect(onRender).not.toHaveBeenCalled();

      window.getSelection()?.removeAllRanges();
      fireEvent(document, new Event('selectionchange'));
      expect(menu).not.toBeVisible();
      expect(onRender).not.toHaveBeenCalled();

      pointer(document, 'pointerdown');
      window.getSelection()?.addRange(range);
      fireEvent(document, new Event('selectionchange'));
      act(() => jest.advanceTimersByTime(300));
      expect(menu).toBeVisible();
      expect(menu).toHaveAttribute('data-touch', 'true');
      expect(menu).toHaveStyle({ top: '248px' });

      range.setEnd(textNode, 8);
      fireEvent(document, new Event('selectionchange'));
      expect(menu).not.toBeVisible();
      act(() => jest.advanceTimersByTime(300));
      expect(menu).toBeVisible();
      expect(onRender).not.toHaveBeenCalled();

      pointer(action('Quote'), 'pointerdown');
      window.getSelection()?.removeAllRanges();
      fireEvent(document, new Event('selectionchange'));
      expect(menu).toBeVisible();
      pointer(action('Quote'), 'pointerup');
      expect(menu).not.toBeVisible();
      /** Typing is the point, so the keyboard opens: the field has the focus within the tap. */
      expect(field()).toHaveFocus();
      expect(screen.getByTestId('quotes')).toHaveTextContent('[]');
      fireEvent.click(action('Add to message'));
      expect(screen.getByTestId('quotes')).toHaveTextContent('["Selected"]');
      expect(composer()).toHaveFocus();
    } finally {
      jest.useRealTimers();
      elementRect.mockRestore();
      if (originalRangeRect) {
        Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeRect,
        });
      } else {
        delete (Range.prototype as Partial<Range>).getBoundingClientRect;
      }
    }
  });

  it.each([true, false])(
    'anchors a selection crossing code and prose when code comes first: %s',
    (codeFirst) => {
      jest.useFakeTimers();
      const codeText = 'wide code '.repeat(30);
      const proseText = 'Selected prose remains visible';
      let codeLeft = 140;
      const originalRangeRect = Range.prototype.getBoundingClientRect;
      const elementRect = jest
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          if (this.closest('[data-testid="selection-menu"]')) {
            return rect({ top: 0, bottom: 30, left: 0, right: 100 });
          }
          if (this.tagName === 'PRE') {
            return rect({ top: codeFirst ? 95 : 195, bottom: 260, left: 100, right: 400 });
          }
          return rect({ top: 80, bottom: 500, left: 90, right: 650 });
        });

      try {
        render(
          <JotaiRoot>
            <div className="message-render" style={{ overflow: 'auto' }}>
              {codeFirst ? (
                <>
                  <pre style={{ overflowX: 'auto' }}>
                    <code>{codeText}</code>
                  </pre>
                  <p>{proseText}</p>
                </>
              ) : (
                <>
                  <p>{proseText}</p>
                  <pre style={{ overflowX: 'auto' }}>
                    <code>{codeText}</code>
                  </pre>
                </>
              )}
            </div>
            <textarea id={mainTextareaId} />
            <Quotes />
            <SelectionMenu conversationId={CONVO_ID} />
          </JotaiRoot>,
        );
        const code = document.querySelector('.message-render code')?.firstChild;
        const prose = screen.getByText(proseText).firstChild;
        if (!code || !prose) {
          throw new Error('Selection text nodes were not rendered');
        }
        const range = document.createRange();
        const first = codeFirst ? code : prose;
        const last = codeFirst ? prose : code;
        range.setStart(first, 0);
        range.setEnd(last, last.textContent?.length ?? 0);
        Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
          configurable: true,
          value: function (this: Range) {
            if (this.startContainer === code && this.endContainer === code) {
              return rect({
                top: codeFirst ? 100 : 200,
                bottom: codeFirst ? 120 : 220,
                left: codeLeft,
                right: codeLeft + 100,
              });
            }
            if (this.startContainer === prose && this.endContainer === prose) {
              return rect({
                top: codeFirst ? 200 : 100,
                bottom: codeFirst ? 220 : 120,
                left: 460,
                right: 480,
              });
            }
            return rect({ top: 100, bottom: 220, left: codeLeft, right: 480 });
          },
        });
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        const text = window.getSelection()?.toString().trim();
        expect(text).toContain(codeText.trim());
        expect(text).toContain(proseText);

        fireEvent.mouseUp(document);
        const menu = screen.getByTestId('selection-menu');
        expect(menu).toHaveStyle({ left: '260px', top: '62px' });

        codeLeft = -400;
        const scroller = code.parentElement?.closest('pre');
        if (!scroller) {
          throw new Error('Code scroller was not rendered');
        }
        fireEvent.scroll(scroller);
        act(() => jest.advanceTimersByTime(20));
        expect(menu).toHaveStyle({ left: '420px', top: codeFirst ? '162px' : '62px' });
        quote();
        expect(JSON.parse(screen.getByTestId('quotes').textContent ?? '[]')).toEqual([text]);
      } finally {
        jest.useRealTimers();
        elementRect.mockRestore();
        if (originalRangeRect) {
          Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
            configurable: true,
            value: originalRangeRect,
          });
        } else {
          delete (Range.prototype as Partial<Range>).getBoundingClientRect;
        }
      }
    },
  );

  it('anchors a long code selection to its visible portion inside nested scrollers', () => {
    jest.useFakeTimers();
    const codeLine = 'set -e; git fetch '.repeat(40);
    let rangeRect = rect({ top: 100, bottom: 120, left: 140, right: 2200 });
    const originalRangeRect = Range.prototype.getBoundingClientRect;
    const elementRect = jest
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.closest('[data-testid="selection-menu"]')) {
          return rect({ top: 0, bottom: 30, left: 0, right: 100 });
        }
        if (this.tagName === 'PRE') {
          return rect({ top: 95, bottom: 180, left: 100, right: 400 });
        }
        return rect({ top: 80, bottom: 500, left: 90, right: 500 });
      });
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => rangeRect,
    });

    try {
      render(
        <JotaiRoot>
          <div className="message-render" style={{ overflow: 'auto' }}>
            <pre style={{ overflowX: 'auto' }}>
              <code>{codeLine}</code>
            </pre>
          </div>
          <textarea id={mainTextareaId} />
          <Quotes />
          <SelectionMenu conversationId={CONVO_ID} />
        </JotaiRoot>,
      );
      const code = document.querySelector('.message-render code');
      if (!code) {
        throw new Error('Code selection target was not rendered');
      }
      const range = document.createRange();
      range.selectNodeContents(code);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);

      fireEvent.mouseUp(document);
      const menu = screen.getByTestId('selection-menu');
      expect(menu).toHaveStyle({ top: '62px', left: '220px' });

      rangeRect = rect({ top: 100, bottom: 120, left: -200, right: 1860 });
      fireEvent.scroll(code.closest('pre')!);
      act(() => jest.advanceTimersByTime(20));
      expect(menu).toHaveStyle({ left: '200px' });

      rangeRect = rect({ top: 100, bottom: 120, left: -2200, right: -140 });
      fireEvent.scroll(code.closest('pre')!);
      act(() => jest.advanceTimersByTime(20));
      expect(menu).not.toBeVisible();

      rangeRect = rect({ top: 140, bottom: 240, left: 310, right: 2200 });
      fireEvent.mouseUp(document);
      expect(menu).toHaveStyle({ top: '102px', left: '305px' });
      quote();
      expect(JSON.parse(screen.getByTestId('quotes').textContent ?? '[]')).toEqual([
        codeLine.trim(),
      ]);
    } finally {
      jest.useRealTimers();
      elementRect.mockRestore();
      if (originalRangeRect) {
        Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeRect,
        });
      } else {
        delete (Range.prototype as Partial<Range>).getBoundingClientRect;
      }
    }
  });
});

describe('SelectionMenu lifecycle', () => {
  const originalRangeRect = Range.prototype.getBoundingClientRect;

  beforeEach(() => {
    jest.useFakeTimers();
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => rect({ top: 100, bottom: 120, left: 200, right: 260 }),
    });
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    jest.useRealTimers();
    if (originalRangeRect) {
      Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
        configurable: true,
        value: originalRangeRect,
      });
    } else {
      delete (Range.prototype as Partial<Range>).getBoundingClientRect;
    }
  });

  function setup() {
    const content = (conversationId: string) => (
      <JotaiRoot>
        <div className="message-render">{SELECTED_TEXT}</div>
        <textarea id={mainTextareaId} />
        <Quotes />
        <SelectionMenu conversationId={conversationId} />
      </JotaiRoot>
    );
    const view = render(content(CONVO_ID));
    const range = document.createRange();
    range.selectNodeContents(screen.getByText(SELECTED_TEXT));
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    return {
      ...view,
      menu: screen.getByTestId('selection-menu'),
      navigate: () => view.rerender(content('convo-2')),
    };
  }

  it('supports keyboard selection and activation', () => {
    const { menu } = setup();
    fireEvent.keyDown(document, { key: 'Shift' });
    fireEvent(document, new Event('selectionchange'));
    act(() => jest.advanceTimersByTime(300));
    expect(menu).toBeVisible();
    expect(menu).toHaveAccessibleName('Selected text');
    expect(menu).toHaveAttribute('data-touch', 'false');
    fireEvent.click(action('Quote'), { detail: 0 });
    expect(field()).toHaveFocus();
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(screen.getByTestId('quotes')).toHaveTextContent(JSON.stringify([SELECTED_TEXT]));
    expect(composer()).toHaveFocus();
    expect(menu).not.toBeVisible();
  });

  it('dismisses a canceled touch press without adding a quote', () => {
    const { menu } = setup();
    fireEvent.mouseUp(document);
    pointer(action('Quote'), 'pointerdown');
    window.getSelection()?.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));
    pointer(action('Quote'), 'pointercancel');
    expect(menu).not.toBeVisible();
    expect(screen.getByTestId('quotes')).toHaveTextContent('[]');
  });

  it('clears visible and pending selections when the conversation changes', () => {
    const { menu, navigate } = setup();
    fireEvent.mouseUp(document);
    expect(menu).toBeVisible();
    fireEvent(document, new Event('selectionchange'));
    navigate();
    expect(menu).not.toBeVisible();
    act(() => jest.advanceTimersByTime(500));
    expect(menu).not.toBeVisible();
    expect(screen.getByTestId('quotes')).toHaveTextContent('[]');
  });

  it('cancels pending selection work and removes the portal on unmount', () => {
    const { unmount } = setup();
    fireEvent(document, new Event('selectionchange'));
    const readSelection = jest.spyOn(window, 'getSelection');
    unmount();
    readSelection.mockClear();
    act(() => jest.advanceTimersByTime(500));
    expect(readSelection).not.toHaveBeenCalled();
    expect(screen.queryByTestId('selection-menu')).not.toBeInTheDocument();
  });
});

describe('SelectionMenu actions', () => {
  const originalRangeRect = Range.prototype.getBoundingClientRect;
  let visible = true;

  beforeEach(() => {
    visible = true;
    jest.useFakeTimers();
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () =>
        visible
          ? rect({ top: 100, bottom: 120, left: 200, right: 260 })
          : rect({ top: -120, bottom: -100, left: 200, right: 260 }),
    });
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    jest.useRealTimers();
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: originalRangeRect,
    });
  });

  const PASSAGES = Array.from({ length: 11 }, (_, i) => `Passage number ${i}`);

  const dictation = {
    active: false,
    transcribing: false,
    startDisabled: false,
    unavailable: null as string | null,
    start: jest.fn(),
    stopToComposer: jest.fn(),
    stopAndSend: jest.fn(),
  };
  /** What the open field hands the host's dictation, and how the host tells it something. */
  let heard: { field: ReplyField; say: (message: string) => void };
  const useDictation: UseReplyDictation = (replyField) => {
    const { showToast } = useToastContext();
    heard = { field: replyField, say: (message) => showToast({ message }) };
    return dictation;
  };

  function setup(props: Partial<SelectionMenuProps> = {}, answer: React.ReactNode = 'An answer') {
    Object.assign(dictation, { active: false, transcribing: false, unavailable: null });
    jest.clearAllMocks();
    const showToast = jest.fn();
    const content = (body: React.ReactNode) => (
      <JotaiRoot>
        <ToastContext.Provider value={{ showToast }}>
          <div data-chat-pane={0}>
            {PASSAGES.map((text, i) => (
              <div key={text} id={`message-${i}`} className="message-render">
                <h2 style={{ userSelect: 'none' }}>Author</h2>
                <p>{text}</p>
              </div>
            ))}
            <div id="answer" className="message-render">
              {body}
            </div>
          </div>
          <div className="message-render">Thread</div>
          <div data-chat-pane={SIDE_CHAT_PANE}>
            <div className="message-render">Beside</div>
          </div>
          <textarea id={mainTextareaId} />
          <Quotes />
          <SelectionMenu conversationId={CONVO_ID} {...props} />
        </ToastContext.Provider>
      </JotaiRoot>
    );
    const view = render(content(answer));
    return {
      showToast,
      dictation,
      redo: () => view.rerender(content(answer)),
      replies: (): unknown => JSON.parse(screen.getByTestId('replies').textContent ?? '[]'),
      menu: screen.getByTestId('selection-menu'),
      redraw: (body: React.ReactNode) => view.rerender(content(body)),
      quotes: (): string[] => JSON.parse(screen.getByTestId('quotes').textContent ?? '[]'),
    };
  }

  function select(from: Node, to: Node = from, end = to.childNodes.length) {
    const range = document.createRange();
    range.setStart(from, 0);
    range.setEnd(to, end);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    fireEvent.mouseUp(document);
  }

  const passage = (i: number) => screen.getByText(PASSAGES[i]);

  it('stays on a triple-clicked last paragraph, whose selection ends in the next message', () => {
    const { menu, quotes } = setup();
    /** Where Chromium ends it: in the next message's text, past the author line. */
    select(passage(0), passage(1), 0);
    expect(menu).toBeVisible();
    fireEvent(document, new Event('selectionchange'));
    expect(menu).toBeVisible();
    quote();
    expect(quotes()).toHaveLength(1);
  });

  it('is not offered for text of two messages', () => {
    const { menu } = setup();
    select(passage(0), passage(1));
    expect(menu).not.toBeVisible();
  });

  it('keeps the selection when the end of an answer draws its text again', () => {
    const { menu, redraw, quotes } = setup({}, <p key="live">An answer being written</p>);
    const text = screen.getByText('An answer being written').firstChild;
    if (!text) {
      throw new Error('The answer was not rendered');
    }
    const range = document.createRange();
    range.setStart(text, 3);
    range.setEnd(text, 9);
    window.getSelection()?.addRange(range);
    fireEvent.mouseUp(document);
    expect(menu).toBeVisible();

    redraw(<p key="final">An answer being written to its end</p>);
    expect(window.getSelection()?.isCollapsed).toBe(true);
    fireEvent(document, new Event('selectionchange'));
    expect(window.getSelection()?.toString()).toBe('answer');
    expect(menu).toBeVisible();
    quote();
    expect(quotes()).toEqual(['answer']);
  });

  it('leaves the selection alone when the reader ends it', () => {
    const { menu } = setup();
    select(passage(0));
    window.getSelection()?.collapse(passage(0), 0);
    fireEvent(document, new Event('selectionchange'));
    expect(window.getSelection()?.isCollapsed).toBe(true);
    expect(menu).not.toBeVisible();
  });

  it('comes back with a selection that was scrolled out of view', () => {
    const { menu } = setup();
    select(passage(0));
    visible = false;
    fireEvent.scroll(document);
    act(() => jest.advanceTimersByTime(20));
    expect(menu).not.toBeVisible();
    visible = true;
    fireEvent.scroll(document);
    act(() => jest.advanceTimersByTime(20));
    expect(menu).toBeVisible();
  });

  it('collects quotes from several messages, and says when one is repeated or too many', () => {
    const { quotes, showToast } = setup();
    for (const i of [0, 1, 0]) {
      select(passage(i));
      quote();
    }
    expect(quotes()).toEqual([PASSAGES[0], PASSAGES[1]]);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'This passage is already quoted.' }),
    );

    for (let i = 2; i < 10; i++) {
      select(passage(i));
      quote();
    }
    expect(screen.getByText('Quote added, 10 of 10')).toHaveAttribute('role', 'status');
    select(passage(10));
    fireEvent.click(action('Quote'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(quotes()).toHaveLength(10);
    expect(showToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: 'A message can hold 10 quotes. Remove one to add another.',
      }),
    );
  });

  it('offers only what the host can do', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Ask in side chat', hidden: true })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dictate a reply', hidden: true })).toBeNull();
  });

  it('asks only about messages of its own conversation, and quotes any', () => {
    const { menu, quotes } = setup({ onAskBeside: jest.fn() });
    const ask = action('Ask in side chat');
    select(screen.getByText('Thread'));
    expect(menu).toBeVisible();
    expect(ask).not.toBeVisible();
    fireEvent.keyDown(document, { key: 'F10', altKey: true });
    expect(action('Quote')).toHaveFocus();
    quote();
    expect(quotes()).toEqual(['Thread']);

    select(passage(0));
    expect(ask).toBeVisible();
    expect(ask).toHaveAttribute('tabindex', '0');
    expect(action('Quote')).toHaveAttribute('tabindex', '-1');
  });

  it.each([
    ['Control+Shift+Y', { key: 'Y', ctrlKey: true, shiftKey: true }],
    ['', null],
  ])('is entered by the chord the host gives it: "%s"', (shortcut, chord) => {
    const { menu } = setup({ shortcut });
    select(passage(0));
    fireEvent.keyDown(document, { key: 'F10', altKey: true });
    expect(action('Quote')).not.toHaveFocus();
    if (chord) {
      expect(menu).toHaveAttribute('aria-keyshortcuts', shortcut);
      fireEvent.keyDown(document, chord);
      expect(action('Quote')).toHaveFocus();
    } else {
      expect(menu).not.toHaveAttribute('aria-keyshortcuts');
    }
  });

  it('asks beside the chat once per passage, and goes away once that is open', async () => {
    let settle: (opened: boolean) => void = () => undefined;
    const onAskBeside = jest.fn(() => new Promise<boolean>((resolve) => (settle = resolve)));
    const { menu, quotes } = setup({ onAskBeside });
    select(passage(3));
    const ask = action('Ask in side chat');
    fireEvent.click(ask);
    fireEvent.click(ask);
    expect(onAskBeside).toHaveBeenCalledTimes(1);
    expect(onAskBeside).toHaveBeenCalledWith({ text: PASSAGES[3], messageId: 'message-3' });
    expect(ask).toHaveAttribute('aria-busy', 'true');

    await act(async () => settle(false));
    expect(ask).toHaveAttribute('aria-busy', 'false');
    expect(menu).toBeVisible();

    fireEvent.click(ask);
    await act(async () => settle(true));
    expect(menu).not.toBeVisible();
    expect(quotes()).toEqual([]);
  });

  it('acts once on a tap that the browser follows with a click', () => {
    const { dictation } = setup({ useDictation });
    select(passage(0));
    const mic = action('Dictate a reply');
    jest
      .spyOn(mic, 'getBoundingClientRect')
      .mockReturnValue(rect({ top: 0, bottom: 44, left: 0, right: 100 }));
    pointer(mic, 'pointerdown');
    pointer(mic, 'pointerup');
    fireEvent.click(mic, { detail: 1 });
    expect(dictation.start).toHaveBeenCalledTimes(1);
    /** Swallowed: the browser would send the click to whatever is there by then. */
    expect(fireEvent.touchEnd(mic)).toBe(false);
  });

  it('is entered and left by keyboard, and stays away from the text it was closed on', () => {
    const { menu } = setup({ useDictation });
    const scroller = passage(0).parentElement;
    scroller?.setAttribute('tabindex', '0');
    scroller?.focus();
    select(passage(0));
    const selected = document.createRange();
    selected.selectNodeContents(passage(0));
    fireEvent.keyDown(document.activeElement ?? document, { key: 'F10', altKey: true });
    expect(action('Quote')).toHaveFocus();
    fireEvent.keyDown(action('Quote'), { key: 'ArrowRight' });
    expect(action('Dictate a reply')).toHaveFocus();
    fireEvent.keyDown(action('Dictate a reply'), { key: 'Escape' });
    expect(menu).not.toBeVisible();
    expect(scroller).toHaveFocus();
    /** jsdom lets go of the selection when the focus moves; browsers keep it. */
    window.getSelection()?.addRange(selected);
    fireEvent(document, new Event('selectionchange'));
    act(() => jest.advanceTimersByTime(300));
    expect(menu).not.toBeVisible();
  });

  it.each([
    [0, false],
    [SIDE_CHAT_PANE, true],
  ])('serves the pane of its composer: %s', (index, offered) => {
    const { menu } = setup({ index });
    select(screen.getByText('Beside'));
    expect(menu.hidden).toBe(!offered);
    select(passage(0));
    expect(menu.hidden).toBe(offered);
  });

  describe('replying', () => {
    const open = (i: number, name = 'Quote') => {
      select(passage(i));
      fireEvent.click(action(name));
    };
    const type = (value: string) => fireEvent.change(field(), { target: { value } });

    it('writes several replies, each kept with its passage', () => {
      const { menu, quotes, replies } = setup();
      open(0);
      expect(menu).not.toBeVisible();
      expect(screen.getByRole('dialog', { name: 'Reply to the quoted passage' })).toBeVisible();
      expect(screen.getByRole('dialog')).toHaveTextContent(PASSAGES[0]);
      type('first\nreply');
      fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
      expect(replies()).toEqual([]);
      fireEvent.keyDown(field(), { key: 'Enter', isComposing: true });
      expect(replies()).toEqual([]);
      fireEvent.keyDown(field(), { key: 'Enter' });
      expect(composer()).toHaveFocus();

      open(1);
      expect(field()).toHaveValue('');
      type('second reply');
      fireEvent.click(action('Add to message'));
      open(2);
      fireEvent.click(action('Add to message'));

      expect(replies()).toEqual([
        { quote: PASSAGES[0], reply: 'first\nreply' },
        { quote: PASSAGES[1], reply: 'second reply' },
      ]);
      expect(quotes()).toEqual([PASSAGES[2]]);
      expect(screen.getByText('Quote added, 3 of 10')).toHaveAttribute('role', 'status');
    });

    it('changes the reply of a passage quoted again, and drops it when it is emptied', () => {
      const { quotes, replies, showToast } = setup();
      open(0);
      type('draft');
      fireEvent.click(action('Add to message'));
      open(0);
      expect(field()).toHaveValue('draft');
      type('better');
      fireEvent.click(action('Add to message'));
      expect(replies()).toEqual([{ quote: PASSAGES[0], reply: 'better' }]);
      expect(showToast).not.toHaveBeenCalled();
      open(0);
      type('');
      fireEvent.click(action('Add to message'));
      expect(replies()).toEqual([]);
      expect(quotes()).toEqual([PASSAGES[0]]);
    });

    it.each([
      ['Escape', () => fireEvent.keyDown(field(), { key: 'Escape' })],
      ['a press outside', () => fireEvent(document.body, mouse('pointerdown'))],
    ])('keeps what was typed when %s closes it', (_name, close) => {
      const { replies, quotes, showToast } = setup();
      open(0);
      type('half a thought');
      close();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Your reply is kept.') }),
      );
      expect(replies()).toEqual([]);
      expect(quotes()).toEqual([]);

      open(1);
      expect(field()).toHaveValue('');
      close();
      expect(showToast).toHaveBeenCalledTimes(1);
      open(0);
      expect(field()).toHaveValue('half a thought');
      fireEvent.click(action('Add to message'));
      open(0);
      expect(field()).toHaveValue('half a thought');
    });

    it('stays for a touch that scrolls the page, and closes for a tap', () => {
      setup();
      open(0);
      pointer(document.body, 'pointerdown');
      pointer(document.body, 'pointercancel');
      expect(screen.getByRole('dialog')).toBeVisible();
      pointer(document.body, 'pointerdown');
      pointer(document.body, 'pointerup');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('stays where it is while its passage is scrolled out of view', () => {
      setup();
      open(0);
      const bubble = screen.getByRole('dialog');
      const { top } = bubble.style;
      visible = false;
      fireEvent.scroll(document);
      act(() => jest.advanceTimersByTime(20));
      expect(bubble).toBeVisible();
      expect(bubble).toHaveStyle({ top });
    });

    it('stays above an on-screen keyboard that covers the page', () => {
      const visual = Object.assign(new EventTarget(), {
        offsetTop: 40,
        offsetLeft: 0,
        width: 320,
        height: 100,
      });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
      const box = jest
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockReturnValue(rect({ top: 0, bottom: 60, left: 0, right: 288 }));
      try {
        setup();
        open(0);
        /** From 40 to 140 px is on screen, and there is no room at either side of the passage. */
        expect(screen.getByRole('dialog')).toHaveStyle({ top: '56px', left: '16px' });
        visual.offsetTop = 0;
        act(() => {
          visual.dispatchEvent(new Event('scroll'));
          jest.advanceTimersByTime(20);
        });
        expect(screen.getByRole('dialog')).toHaveStyle({ top: '24px' });
      } finally {
        box.mockRestore();
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined });
      }
    });

    it('is typed in without drawing the page around it', () => {
      setup();
      const drawn = jest.fn();
      open(0);
      const list = passage(1).closest('[data-chat-pane]');
      const observer = new MutationObserver(drawn);
      observer.observe(list ?? document.body, { subtree: true, childList: true, attributes: true });
      type('a');
      type('ab');
      expect(observer.takeRecords()).toEqual([]);
      observer.disconnect();
    });

    it('goes away with its conversation', () => {
      const { unmount } = render(
        <JotaiRoot>
          <div className="message-render">Alone</div>
          <textarea id={mainTextareaId} />
          <SelectionMenu conversationId="other" />
        </JotaiRoot>,
      );
      select(screen.getByText('Alone'));
      fireEvent.click(action('Quote'));
      expect(screen.getByRole('dialog')).toBeVisible();
      unmount();
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  describe('dictating a reply', () => {
    const open = (name: string) => {
      select(passage(0));
      fireEvent.click(action(name));
    };

    it('records at once from the menu, and only when asked in the field', () => {
      const { dictation: take } = setup({ useDictation });
      open('Quote');
      expect(take.start).not.toHaveBeenCalled();
      fireEvent.keyDown(field(), { key: 'Escape' });
      open('Dictate a reply');
      expect(take.start).toHaveBeenCalledTimes(1);
      expect(field()).toHaveFocus();
    });

    it('writes the words in the field, and adds them once they are in', () => {
      const { dictation: take, redo, replies } = setup({ useDictation });
      open('Dictate a reply');
      take.active = true;
      act(() => heard.field.write('spoken'));
      redo();
      expect(field()).toHaveValue('spoken');
      expect(composer()).toHaveValue('');
      const stop = action('Stop');
      expect(stop).toHaveAttribute('aria-pressed', 'true');
      stop.focus();
      fireEvent.click(stop);
      expect(take.stopToComposer).toHaveBeenCalledTimes(1);
      expect(field()).toHaveFocus();

      /** A stray press does not cost the recording. */
      fireEvent(document.body, mouse('pointerdown'));
      expect(screen.getByRole('dialog')).toBeVisible();

      fireEvent.keyDown(field(), { key: 'Enter' });
      expect(take.stopAndSend).toHaveBeenCalledTimes(1);
      expect(replies()).toEqual([]);
      act(() => {
        heard.field.submit('spoken words');
      });
      expect(replies()).toEqual([{ quote: PASSAGES[0], reply: 'spoken words' }]);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('says at the field why it cannot record, and can still be typed in', () => {
      const { dictation: take, replies, showToast } = setup({ useDictation });
      take.unavailable = 'No engine here';
      open('Dictate a reply');
      expect(screen.getByRole('alert')).toHaveTextContent('No engine here');
      act(() => heard.say('Microphone is not available'));
      expect(screen.getByRole('alert')).toHaveTextContent('Microphone is not available');
      expect(showToast).not.toHaveBeenCalled();
      fireEvent.change(field(), { target: { value: 'typed' } });
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.keyDown(field(), { key: 'Enter' });
      expect(replies()).toEqual([{ quote: PASSAGES[0], reply: 'typed' }]);
    });

    it('takes the shortcut to dictate from the composer while the caret is in the field', () => {
      const { dictation: take } = setup({ useDictation });
      const page = jest.fn();
      window.addEventListener('keydown', page);
      open('Quote');
      fireEvent.keyDown(field(), { key: 'L', code: 'KeyL', altKey: true, shiftKey: true });
      expect(take.start).toHaveBeenCalledTimes(1);
      expect(page).not.toHaveBeenCalled();
      window.removeEventListener('keydown', page);
    });
  });
});
