import { useSyncExternalStore } from 'react';

/** `SecretInput` keeps its mark while it shows the value. */
const SECRET = 'input[type="password"], input[data-secret]';
const DIALOG = '[role="dialog"], [role="alertdialog"]';

/** Nobody answers a question sooner. A key released before that was pressed for something else. */
const SEEN_MS = 500;
/** How long a key may be held whose press came before the focus was back. */
const HELD_MS = 1_000;
const LOOK_MS = 20;
/** The click that opened a dialog can still move the focus. After that the artifact is closed. */
const MAX_RETURNS = 2;

/** What keeps artifacts away as long as it is there: a field for a secret, or a dialog. */
let holders: HTMLElement[] = [];
/** What had the focus last in LibreChat itself. */
let last: HTMLElement | undefined;
/** When each dialog got the focus for the first time. */
const seen = new WeakMap<Element, number>();
/** When each dialog last got the focus back from an artifact. */
const returned = new WeakMap<Element, number>();
const listeners = new Set<() => void>();
let isPressed = false;
let timer: ReturnType<typeof setInterval> | undefined;
let removals: MutationObserver | undefined;
/** How often the dialog in front got the focus back. */
let returns = 0;

/** A modal dialog marks everything that it is in front of, see `hideOthers` of `aria-hidden`. */
const isBehind = (element: Element): boolean =>
  element.closest('[data-aria-hidden="true"]') !== null;
const isThere = (holder: HTMLElement): boolean =>
  holder.isConnected && (holder.checkVisibility?.() ?? true);
const isAway = (): boolean => holders.length > 0;

const setHolders = (next: HTMLElement[]): void => {
  const wasAway = isAway();
  holders = next;
  if (isAway() !== wasAway) {
    listeners.forEach((listener) => listener());
  }
};

const release = (): void => {
  if (!holders.every(isThere)) {
    setHolders(holders.filter(isThere));
  }
  if (!isAway()) {
    removals?.disconnect();
    removals = undefined;
  }
};

const hold = (holder: HTMLElement): void => {
  if (holders.includes(holder)) {
    return;
  }
  setHolders([...holders, holder]);
  if (!removals) {
    removals = new MutationObserver(release);
    removals.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributeFilter: ['class', 'style', 'hidden'],
    });
  }
};

const noteFocus = ({ target }: { target: EventTarget | null }): void => {
  if (!(target instanceof HTMLElement) || target instanceof HTMLIFrameElement) {
    return;
  }
  last = target;
  const dialog = target.closest(DIALOG);
  if (dialog) {
    watch();
    if (!seen.has(dialog)) {
      seen.set(dialog, performance.now());
    }
  }
  if (target.matches(SECRET)) {
    hold(target);
  }
};

const giveBack = (): void => {
  const isUsable = last?.isConnected && !isBehind(last);
  const dialogs = document.querySelectorAll<HTMLElement>(DIALOG);
  const target = isUsable ? last : dialogs[dialogs.length - 1];
  target?.focus();
  const dialog = target?.closest<HTMLElement>(DIALOG);
  if (!dialog) {
    return;
  }
  returned.set(dialog, performance.now());
  if (++returns > MAX_RETURNS) {
    hold(dialog);
  }
};

/** Looks as long as a frame is behind a dialog: in Firefox the focus moves later than its event. */
const watch = (): void => {
  timer ??= setInterval(() => {
    if (![...document.querySelectorAll('iframe')].some(isBehind)) {
      clearInterval(timer);
      timer = undefined;
      returns = 0;
      return;
    }
    const { activeElement } = document;
    if (activeElement instanceof HTMLIFrameElement && isBehind(activeElement)) {
      giveBack();
    }
  }, LOOK_MS);
};

const notePress = ({ key }: KeyboardEvent): void => {
  isPressed ||= key === 'Escape';
};

/**
 * An Escape pressed before the focus is back arrives here only with its release. The dialog then
 * gets the whole key, so that one press is enough. Without a return of the focus just before, the
 * press belonged to something else, such as an open list or full screen.
 */
const finishPress = ({ key, target }: KeyboardEvent): void => {
  if (key !== 'Escape') {
    return;
  }
  const dialog = target instanceof Element ? target.closest(DIALOG) : null;
  const now = performance.now();
  const wasSeen = dialog !== null && now - (seen.get(dialog) ?? now) > SEEN_MS;
  const wasReturned = dialog !== null && now - (returned.get(dialog) ?? -HELD_MS) < HELD_MS;
  if (!isPressed && wasSeen && wasReturned) {
    /** As a key, so that only the dialog in front takes it, and only if it may close. */
    target?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }
  isPressed = false;
};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener('focusin', noteFocus, true);
    window.addEventListener('blur', watch, true);
    window.addEventListener('keydown', notePress, true);
    window.addEventListener('keyup', finishPress, true);
    noteFocus({ target: document.activeElement });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) {
      return;
    }
    window.removeEventListener('focusin', noteFocus, true);
    window.removeEventListener('blur', watch, true);
    window.removeEventListener('keydown', notePress, true);
    window.removeEventListener('keyup', finishPress, true);
    clearInterval(timer);
    timer = undefined;
    removals?.disconnect();
    removals = undefined;
    holders = [];
    returns = 0;
    last = undefined;
    isPressed = false;
  };
}

/**
 * Keeps the focus in LibreChat while a person needs it there, and answers whether artifacts are
 * closed for that:
 *
 * - from the moment a field for a secret gets the focus until that field is gone;
 * - while a dialog is in front, once the focus had to be given back to it more than `MAX_RETURNS`
 *   times.
 */
export const useAway = (): boolean => useSyncExternalStore(subscribe, isAway);
