import { memo, useRef, useEffect, useCallback, useLayoutEffect } from 'react';
import { useStore } from 'jotai';
import { createPortal } from 'react-dom';
import { Mic, TextQuote, MessagesSquare } from 'lucide-react';
import { cn, Spinner, useLocalize, useToastContext, usePortalContainer } from '@librechat/client';
import type { MouseEvent, PointerEvent, KeyboardEvent, NamedExoticComponent } from 'react';
import type { Anchor, Reading } from './range';
import { bindingFromEvent, bindingHash, parseBinding } from '../../../core/shortcuts';
import { measure, liveRange, sameRange, reselect, readSelection } from './range';
import { pendingQuotesByConvoId } from '../../../react/composer';
import { MAX_QUOTE_COUNT } from '../../../core/steer/steer';
import { SIDE_CHAT_PANE } from '../../../react/side/state';
import { mainTextareaId } from '../../../core/composer';
import { getChatPane } from '../../../core/pane';

/** Vertical gap (px) between the selection and the menu. */
const GAP = 8;
/** The same gap under a selection made by touch, whose handle hangs below its last line. */
const HANDLE_GAP = 28;
/** Keep the menu this far (px) from the viewport edges. */
const EDGE_MARGIN = 16;
/** Quiet period before a mouse-less selection (touch long-press, native handle drag, keyboard
 *  extend) is treated as final. Every change restarts it, so the menu lands once the selection
 *  stops moving instead of chasing a handle. */
const SETTLE_MS = 300;

/** The passage a menu action is about. */
export type Excerpt = { text: string; messageId: string };

export type SelectionMenuProps = {
  /** The conversation whose next message the quotes go out with. */
  conversationId: string;
  /** The pane of the composer this menu serves. The one beside the main chat serves the text
   *  selected in it, and the main one all the rest. */
  index?: number;
  /** Puts the caret in the composer the quotes land in. */
  onFocusComposer?: () => void;
  /** The chord that moves the keyboard focus into the menu, as `aria-keyshortcuts` writes it.
   *  Empty for none. */
  shortcut?: string;
  /** Opens a side chat about the passage and resolves to whether it did. Without it the menu
   *  does not offer one. */
  onAskBeside?: (excerpt: Excerpt) => Promise<boolean>;
  /** Starts the composer's own dictation. Without it the menu has no microphone. */
  onDictate?: () => void;
};

const focusMainComposer = (): void => document.getElementById(mainTextareaId)?.focus();

/** A text field takes the page's selection along with the focus. */
const isField = (element: Element | null): boolean =>
  element?.matches('input, textarea, [contenteditable="true"]') === true;

const actionButton = (target: EventTarget): HTMLElement | null =>
  target instanceof Element ? target.closest<HTMLElement>('[data-action]') : null;

const actionButtons = (menu: HTMLElement): HTMLElement[] => [
  ...menu.querySelectorAll<HTMLElement>('[data-action]:not([hidden])'),
];

/** Place the menu on the preferred side, falling back to the other side and finally clamping
 *  into the viewport. */
const resolveTop = (anchor: Anchor, height: number, touch: boolean): number => {
  const above = anchor.top - GAP - height;
  const below = anchor.bottom + (touch ? HANDLE_GAP : GAP);
  const maxTop = Math.max(EDGE_MARGIN, window.innerHeight - height - EDGE_MARGIN);
  const fits = (value: number) => value >= EDGE_MARGIN && value <= maxTop;

  /** Touch selections carry an OS callout above them, so the menu goes below. */
  const [preferred, fallback] = touch ? [below, above] : [above, below];
  if (fits(preferred)) {
    return preferred;
  }
  if (fits(fallback)) {
    return fallback;
  }
  return Math.min(Math.max(preferred, EDGE_MARGIN), maxTop);
};

/** With comfortable tap targets when the selection came from a finger. */
const itemClassName =
  'text-text-primary hover:bg-surface-tertiary focus-visible:ring-border-xheavy inline-flex min-w-0 items-center gap-1.5 px-3 py-1.5 outline-hidden transition-colors group-data-[touch=true]/menu:min-h-11 group-data-[touch=true]/menu:min-w-11 group-data-[touch=true]/menu:justify-center first:rounded-s-full [[hidden]+&]:rounded-s-full last:rounded-e-full focus-visible:ring-2 focus-visible:ring-inset motion-reduce:transition-none';

/**
 * The floating menu for text selected inside chat messages: quote it, ask about it in a side
 * chat, or answer it by voice.
 *
 * Pointer and touch platforms surface selections through different events: a mouse drag ends in
 * `mouseup`, but a long-press or a drag of the native selection handles emits no mouse event at
 * all, only `selectionchange`. Both are handled — mouse paths show immediately, mouse-less ones
 * after the selection settles — so the menu is reachable on phones as well as desktops.
 *
 * Selecting and scrolling never enter React: the portal stays mounted and only its visibility
 * and position are written, straight to the element. The position is computed from the menu's
 * measured size (no CSS transform), so it is clamped accurately to the viewport, and it follows
 * the selection while the page scrolls.
 */
function SelectionMenu({
  conversationId,
  index = 0,
  onFocusComposer = focusMainComposer,
  shortcut = 'Alt+F10',
  onAskBeside,
  onDictate,
}: SelectionMenuProps): React.ReactPortal | null {
  const store = useStore();
  const localize = useLocalize();
  const portals = usePortalContainer();
  const { showToast } = useToastContext();
  const menuRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  /** The selection the menu is about. Kept while it is scrolled out of view, so the menu comes
   *  back with it. */
  const readingRef = useRef<Reading | null>(null);
  /** A touch press in flight: what it began on, and the passage it is about. */
  const pressRef = useRef<{ button: HTMLElement; reading: Reading } | null>(null);
  /** The selection the reader closed the menu on, which stays selected without it. */
  const dismissedRef = useRef<Range | null>(null);
  const sizeRef = useRef<{ width: number; height: number } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout>>();
  /** What had the focus when the keyboard entered the menu. */
  const originRef = useRef<HTMLElement | null>(null);
  const touchRef = useRef(false);
  /** Whether the selected message is one of this conversation's. */
  const ownRef = useRef(true);
  /** Whether the menu itself was last pressed by touch. */
  const tappedRef = useRef(false);

  /** Puts the menu at the visible part of the selection, or hides it while there is none. */
  const place = useCallback(() => {
    const menu = menuRef.current;
    if (!menu) {
      return;
    }
    const anchor = readingRef.current && measure(readingRef.current.fragments);
    if (!anchor) {
      /** Never yank the menu out from under an in-flight touch press — its release still has
       *  to land on a live target to count. */
      menu.hidden = pressRef.current === null;
      return;
    }
    if (menu.hidden) {
      menu.hidden = false;
      sizeRef.current = null;
    }
    sizeRef.current ??= menu.getBoundingClientRect();
    const { width, height } = sizeRef.current;
    const center = (anchor.left + anchor.right) / 2;
    const maxLeft = Math.max(EDGE_MARGIN, window.innerWidth - width - EDGE_MARGIN);
    const left = Math.min(Math.max(center - width / 2, EDGE_MARGIN), maxLeft);
    menu.style.top = `${resolveTop(anchor, height, menu.dataset.touch === 'true')}px`;
    menu.style.left = `${left}px`;
  }, []);

  /** Hide the menu, keeping any pending settle intact. */
  const drop = useCallback(() => {
    const menu = menuRef.current;
    if (!menu || pressRef.current !== null) {
      return;
    }
    readingRef.current = null;
    if (menu.contains(document.activeElement) && !isField(originRef.current)) {
      originRef.current?.focus({ preventScroll: true });
    }
    originRef.current = null;
    menu.hidden = true;
  }, []);

  /**
   * Shows the action about this conversation only for its own messages: another list on the page,
   * such as a subagent's thread, can be quoted from too, but a side chat made from this
   * conversation would not hold what was selected there.
   */
  const offer = useCallback(() => {
    sizeRef.current = null;
    const buttons = menuRef.current?.querySelectorAll<HTMLElement>('[data-action]') ?? [];
    let first = true;
    for (const button of buttons) {
      button.hidden = button.dataset.action === 'beside' && !ownRef.current;
      button.tabIndex = first && !button.hidden ? 0 : -1;
      first = first && button.hidden;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimeout(timerRef.current);
    drop();
  }, [drop]);

  useEffect(() => {
    let frame = 0;
    /** Suppresses showing mid-drag, which would flicker the menu across the growing selection;
     *  the closing `mouseup` shows it. */
    let dragging = false;

    const show = (touch = touchRef.current) => {
      clearTimeout(timerRef.current);
      const live = liveRange();
      if (live && dismissedRef.current && sameRange(dismissedRef.current, live)) {
        return;
      }
      dismissedRef.current = null;
      const known = readingRef.current;
      const reading = live && known && sameRange(known.range, live) ? known : readSelection();
      const pane = reading && getChatPane(reading.message)?.dataset.chatPane;
      const own = pane === String(index);
      if (!reading || (!own && (index === SIDE_CHAT_PANE || pane === String(SIDE_CHAT_PANE)))) {
        hide();
        return;
      }
      readingRef.current = reading;
      const menu = menuRef.current;
      if (menu && menu.dataset.touch !== String(touch)) {
        menu.dataset.touch = String(touch);
        sizeRef.current = null;
      }
      if (ownRef.current !== own) {
        ownRef.current = own;
        offer();
      }
      place();
    };

    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) {
        return;
      }
      touchRef.current = event.pointerType !== 'mouse';
      dragging = !touchRef.current;
      dismissedRef.current = null;
    };

    const endPointer = (event: globalThis.PointerEvent) => {
      if (event.pointerType === 'mouse') {
        dragging = false;
      }
    };

    const handleMouseUp = () => {
      dragging = false;
      show();
    };

    /** Some engines commit a double-click's word on `dblclick`, after `mouseup` has already
     *  read a still-collapsed range. */
    const handleDoubleClick = () => show();

    /** Keyboard selections carry no OS callout, so they never prefer below. Clearing the flag
     *  on the way down also stops a settle pass scheduled by the resulting `selectionchange`
     *  from reviving the touch layout on a hybrid device whose last press was a finger. */
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      touchRef.current = false;
      const menu = menuRef.current;
      if (!menu || menu.hidden) {
        return;
      }
      const chord = parseBinding(shortcut);
      const pressed = bindingFromEvent(event);
      if (!chord || !pressed || bindingHash(chord) !== bindingHash(pressed)) {
        return;
      }
      event.preventDefault();
      if (!menu.contains(document.activeElement)) {
        const origin = document.activeElement;
        originRef.current = origin instanceof HTMLElement ? origin : null;
        actionButtons(menu)[0]?.focus({ preventScroll: true });
      }
    };

    /** The only signal touch platforms give, and the one keyboard selections are read from.
     *  Also hides the menu the instant a selection collapses. */
    const handleSelectionChange = () => {
      const live = liveRange();
      const reading = readingRef.current;
      if (!live) {
        if (
          reading &&
          !dragging &&
          !pressRef.current &&
          !isField(document.activeElement) &&
          reselect(reading)
        ) {
          show(menuRef.current?.dataset.touch === 'true');
          return;
        }
        hide();
        return;
      }
      if (dragging) {
        return;
      }
      clearTimeout(timerRef.current);
      if (reading && sameRange(reading.range, live)) {
        return;
      }
      /** The visible menu still describes the previous selection. Drop it now, or a tap landing
       *  during the settle window — easy to do while dragging a native selection handle — would
       *  queue the stale excerpt. */
      drop();
      const touch = touchRef.current;
      timerRef.current = setTimeout(() => show(touch), SETTLE_MS);
    };

    /** Follow the selection instead of dismissing on the first scroll: chat auto-scrolls while
     *  streaming, and on mobile the URL bar collapsing fires resize. */
    const schedule = () => {
      if (readingRef.current !== null && frame === 0) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          place();
        });
      }
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('pointerup', endPointer, true);
    document.addEventListener('pointercancel', endPointer, true);
    document.addEventListener('mouseup', handleMouseUp);
    document.addEventListener('dblclick', handleDoubleClick);
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('selectionchange', handleSelectionChange);
    document.addEventListener('scroll', schedule, { capture: true, passive: true });
    window.addEventListener('resize', schedule);

    return () => {
      clearTimeout(timerRef.current);
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('pointerup', endPointer, true);
      document.removeEventListener('pointercancel', endPointer, true);
      document.removeEventListener('mouseup', handleMouseUp);
      document.removeEventListener('dblclick', handleDoubleClick);
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
    };
  }, [index, shortcut, place, offer, drop, hide]);

  /** A render of its own (another language, another set of actions) can change the menu's size. */
  useLayoutEffect(() => {
    offer();
    if (readingRef.current) {
      place();
    }
  });

  useLayoutEffect(() => {
    pressRef.current = null;
    hide();
  }, [conversationId, hide]);

  /** The passage has been dealt with: the page goes back to nothing selected. */
  const finish = () => {
    originRef.current = null;
    hide();
    window.getSelection()?.removeAllRanges();
  };

  /** Adds the passage to the ones the next message goes out with. False when there is no room. */
  const stage = (text: string, repeatable: boolean): boolean => {
    const quotes = store.get(pendingQuotesByConvoId(conversationId));
    if (quotes.includes(text)) {
      if (!repeatable) {
        showToast({ message: localize('com_ui_quote_repeated'), status: 'info' });
      }
      return true;
    }
    if (quotes.length >= MAX_QUOTE_COUNT) {
      showToast({
        message: localize('com_ui_quote_limit', { 0: MAX_QUOTE_COUNT }),
        status: 'warning',
      });
      return false;
    }
    store.set(pendingQuotesByConvoId(conversationId), [...quotes, text]);
    if (statusRef.current) {
      statusRef.current.textContent = localize('com_ui_quote_added', {
        0: quotes.length + 1,
        1: MAX_QUOTE_COUNT,
      });
    }
    return true;
  };

  const ask = async (button: HTMLElement, reading: Reading) => {
    if (!onAskBeside || button.getAttribute('aria-busy') === 'true') {
      return;
    }
    button.setAttribute('aria-busy', 'true');
    try {
      const opened = await onAskBeside({ text: reading.text, messageId: reading.message.id });
      /** The reader may have selected something else in the meantime. */
      if (opened && readingRef.current === reading) {
        finish();
      }
    } finally {
      button.setAttribute('aria-busy', 'false');
    }
  };

  const perform = (button: HTMLElement, reading: Reading, touch: boolean) => {
    const { action } = button.dataset;
    if (action === 'beside') {
      void ask(button, reading);
      return;
    }
    if (!stage(reading.text, action === 'dictate')) {
      return;
    }
    finish();
    /** Not after a tap: the caret would raise the keyboard over what is read, after each quote. */
    if (!touch) {
      onFocusComposer();
    }
    if (action === 'dictate') {
      onDictate?.();
    }
  };

  const handleClick = (event: MouseEvent) => {
    const button = actionButton(event.target);
    const reading = readingRef.current;
    /** A tap was already acted on when it was released. Keyboards click without a press. */
    if (button && reading && (event.detail === 0 || !tappedRef.current)) {
      perform(button, reading, false);
    }
  };

  /**
   * End a touch press that did not commit. While a press is in flight a collapsing selection is
   * ignored so the menu survives to judge the release, which means a cancel can leave the menu
   * backed by a range that is no longer selected.
   */
  const abandon = () => {
    pressRef.current = null;
    if (!liveRange()) {
      hide();
    }
  };

  /** A tap is also the gesture that dismisses a selection, so `click` can never be relied on
   *  here: the menu can be hidden by the time it would fire. The passage is captured on the
   *  press and acted on at the release instead, which keeps a button's normal escape hatches —
   *  drag off the button, or have the gesture stolen by a scroll, and nothing happens. Pointer
   *  capture guarantees the release lands here to be judged. */
  const handlePointerDown = (event: PointerEvent) => {
    tappedRef.current = event.pointerType !== 'mouse';
    if (!tappedRef.current) {
      return;
    }
    event.preventDefault();
    const button = actionButton(event.target);
    if (!button || !readingRef.current) {
      return;
    }
    pressRef.current = { button, reading: readingRef.current };
    try {
      button.setPointerCapture(event.pointerId);
    } catch {
      /** Capture is an optimisation — without it the release is simply judged wherever it
       *  lands. */
    }
  };

  const handlePointerUp = (event: PointerEvent) => {
    const press = pressRef.current;
    if (event.pointerType === 'mouse' || !press) {
      return;
    }
    const bounds = press.button.getBoundingClientRect();
    const inside =
      event.clientX >= bounds.left &&
      event.clientX <= bounds.right &&
      event.clientY >= bounds.top &&
      event.clientY <= bounds.bottom;
    if (inside) {
      pressRef.current = null;
      perform(press.button, press.reading, true);
    }
    abandon();
  };

  /** One stop for Tab, and the arrows between its buttons. */
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      dismissedRef.current = readingRef.current?.range ?? null;
      hide();
      return;
    }
    const buttons = actionButtons(event.currentTarget);
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const at = buttons.findIndex((button) => button === document.activeElement);
    const targets: Partial<Record<string, number>> = {
      [rtl ? 'ArrowLeft' : 'ArrowRight']: at + 1,
      [rtl ? 'ArrowRight' : 'ArrowLeft']: at - 1 + buttons.length,
      Home: 0,
      End: buttons.length - 1,
    };
    const next = targets[event.key];
    if (next !== undefined) {
      event.preventDefault();
      buttons[next % buttons.length].focus();
    }
  };

  return createPortal(
    <>
      <div
        role="toolbar"
        ref={menuRef}
        hidden
        aria-label={localize('com_ui_selection_menu')}
        aria-keyshortcuts={shortcut || undefined}
        data-testid="selection-menu"
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={abandon}
        /** Keep the selection alive while a mouse click lands. */
        onMouseDown={(event) => event.preventDefault()}
        style={{ top: 0, left: 0 }}
        className="group/menu border-border-chrome bg-surface-secondary divide-border-medium fixed z-50 inline-flex max-w-[calc(100vw-2rem)] touch-manipulation divide-x rounded-full border text-sm font-medium whitespace-nowrap shadow-lg select-none"
      >
        {onAskBeside && (
          <button type="button" data-action="beside" className={cn(itemClassName, 'group/beside')}>
            <MessagesSquare
              className="size-4 shrink-0 group-aria-busy/beside:hidden"
              aria-hidden="true"
            />
            <Spinner className="hidden size-4 shrink-0 group-aria-busy/beside:block" />
            <span className="truncate">{localize('com_ui_side_chat_ask')}</span>
          </button>
        )}
        <button type="button" data-action="quote" className={itemClassName}>
          <TextQuote className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{localize('com_ui_quote')}</span>
        </button>
        {onDictate && (
          <button
            type="button"
            data-action="dictate"
            className={cn(itemClassName, 'shrink-0')}
            aria-label={localize('com_ui_dictate_reply')}
            title={localize('com_ui_dictate_reply')}
          >
            <Mic className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>
      <div ref={statusRef} role="status" className="sr-only" />
    </>,
    portals ?? document.body,
  );
}

const MemoSelectionMenu: NamedExoticComponent<SelectionMenuProps> = memo(SelectionMenu);

export default MemoSelectionMenu;
