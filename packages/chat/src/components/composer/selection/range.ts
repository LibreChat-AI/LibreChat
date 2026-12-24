import type { Anchor } from '../../../react/replies';

/** Only selections inside one rendered chat message are read. */
const MESSAGE_SELECTOR = '.message-render';
/** Max characters captured per excerpt (backend re-caps as defense-in-depth). */
const MAX_QUOTE_LENGTH = 1500;

/** A run of selected text clipped by the same ancestors. */
type Fragment = {
  range: Range;
  /** Everything that clips the run while the page scrolls, innermost first. */
  clippers: HTMLElement[];
};

/** Where a selection sits in its message's text, to find it again in a new render of it. */
type Place = {
  offset: number;
  text: string;
  /** The boundary nodes and their text: a range is moved off them once either changes. */
  start: Node;
  end: Node;
  startText: string | null;
  endText: string | null;
};

export type Reading = {
  text: string;
  message: HTMLElement;
  /** The selection as it was read, to tell whether it still is that one. A copy: a drag of a
   *  native handle can change the selection's own range in place. */
  range: Range;
  /** Kept so scrolling re-measures without walking the text or reading styles again. */
  fragments: Fragment[];
  place: Place;
};

const CLIPPING_OVERFLOWS = new Set(['auto', 'scroll', 'hidden']);

const resolveMessageElement = (node: Node): HTMLElement | null => {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>(MESSAGE_SELECTOR) ?? null;
};

export const sameRange = (a: Range, b: Range): boolean => {
  try {
    return (
      a.compareBoundaryPoints(Range.START_TO_START, b) === 0 &&
      a.compareBoundaryPoints(Range.END_TO_END, b) === 0
    );
  } catch {
    /** Detached or cross-document ranges cannot be compared; treat as changed. */
    return false;
  }
};

/** The selection's range, or null while nothing is selected. */
export const liveRange = (): Range | null => {
  const selection = window.getSelection();
  return selection && selection.rangeCount > 0 && !selection.isCollapsed
    ? selection.getRangeAt(0)
    : null;
};

/** `user-select: none` holds for everything under it, but only some engines report it there. */
const isSelectable = (node: Text): boolean => {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    const value =
      style.getPropertyValue('user-select') || style.getPropertyValue('-webkit-user-select');
    if (value === 'none') {
      return false;
    }
  }
  return true;
};

/** Whether the range holds text the reader can select, stopping at the first piece found. */
const holdsText = (range: Range): boolean => {
  if (range.collapsed) {
    return false;
  }
  const { startContainer, startOffset, endContainer, endOffset } = range;
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  walker.currentNode = startContainer.childNodes[startOffset] ?? startContainer;
  let node: Node | null =
    walker.currentNode.nodeType === Node.TEXT_NODE ? walker.currentNode : walker.nextNode();
  for (; node; node = walker.nextNode()) {
    if (range.comparePoint(node, 0) > 0) {
      return false;
    }
    if (!(node instanceof Text) || !range.intersectsNode(node)) {
      continue;
    }
    const from = node === startContainer ? startOffset : 0;
    const to = node === endContainer ? endOffset : node.length;
    if (node.data.slice(from, to).trim() !== '' && isSelectable(node)) {
      return true;
    }
  }
  return false;
};

/**
 * Block-granularity gestures (triple-click, double-click then drag) park the selection's far
 * boundary at the start of the *next* block. For the last block of a message that boundary sits
 * in the message after it, past that message's author line, or on the composer wrapper, though
 * no text out there is selected.
 *
 * Clamping the range to the message keeps those gestures eligible. What lies past it is judged
 * by what the reader can select, not by its raw text: the author line and the labels for screen
 * readers are text too, and counting them refused every triple-click on a message's last
 * paragraph. A selection that truly spans messages is still refused.
 */
const clampToMessage = (range: Range, message: HTMLElement): Range | null => {
  const bounds = document.createRange();
  bounds.selectNodeContents(message);
  const clamped = range.cloneRange();
  const outside = range.cloneRange();
  if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) {
    outside.setEnd(bounds.startContainer, bounds.startOffset);
    if (holdsText(outside)) {
      return null;
    }
    clamped.setStart(bounds.startContainer, bounds.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) {
    outside.setEnd(range.endContainer, range.endOffset);
    outside.setStart(bounds.endContainer, bounds.endOffset);
    if (holdsText(outside)) {
      return null;
    }
    clamped.setEnd(bounds.endContainer, bounds.endOffset);
  }
  return clamped;
};

/**
 * Splits the range into runs that share the ancestors clipping them. Walking from the *text*
 * rather than from the message matters: a wide table or a long code line scrolls inside its own
 * container (and `overflow-x: auto` makes the computed `overflow-y` auto too, so it clips on
 * both axes), and selected text can cross from a clipped code block into unclipped prose.
 */
const splitByClippers = (range: Range): Fragment[] => {
  const ancestors = new Map<HTMLElement, HTMLElement[]>();
  const clippersFor = (element: HTMLElement): HTMLElement[] => {
    const cached = ancestors.get(element);
    if (cached) {
      return cached;
    }
    const parent = element.parentElement;
    const outer = parent && parent !== document.body ? clippersFor(parent) : [];
    const { overflowX, overflowY } = getComputedStyle(element);
    const found =
      CLIPPING_OVERFLOWS.has(overflowX) || CLIPPING_OVERFLOWS.has(overflowY)
        ? [element, ...outer]
        : outer;
    ancestors.set(element, found);
    return found;
  };

  const { startContainer, endContainer } = range;
  if (startContainer === endContainer && startContainer instanceof Text) {
    const parent = startContainer.parentElement;
    return [{ range, clippers: parent ? clippersFor(parent) : [] }];
  }

  const fragments: Fragment[] = [];
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  walker.currentNode = startContainer;
  let node: Node | null = startContainer instanceof Text ? startContainer : walker.nextNode();
  for (; node; node = walker.nextNode()) {
    if (range.comparePoint(node, 0) > 0) {
      break;
    }
    if (
      !(node instanceof Text) ||
      node.length === 0 ||
      !range.intersectsNode(node) ||
      !node.parentElement
    ) {
      continue;
    }
    const clippers = clippersFor(node.parentElement);
    const end = node === endContainer ? range.endOffset : node.length;
    const current = fragments[fragments.length - 1];
    if (current?.clippers === clippers) {
      current.range.setEnd(node, end);
      continue;
    }
    const run = document.createRange();
    run.setStart(node, node === startContainer ? range.startOffset : 0);
    run.setEnd(node, end);
    fragments.push({ range: run, clippers });
  }
  return fragments;
};

/** Use only the visible part of a run: a long code line can extend far beyond its scroll
 *  container even while partly selected, and be scrolled out of it sideways. */
const visibleBounds = ({ range, clippers }: Fragment): Anchor | null => {
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return null;
  }
  let top = Math.max(0, rect.top);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  let left = Math.max(0, rect.left);
  let right = Math.min(window.innerWidth, rect.right);
  for (const clipper of clippers) {
    if (top >= bottom || left >= right) {
      return null;
    }
    const bounds = clipper.getBoundingClientRect();
    top = Math.max(top, bounds.top);
    bottom = Math.min(bottom, bounds.bottom);
    left = Math.max(left, bounds.left);
    right = Math.min(right, bounds.right);
  }
  return top < bottom && left < right ? { top, bottom, left, right } : null;
};

/** The bounds of what is on screen of the selected text, or null while none of it is. */
export const measure = (fragments: Fragment[]): Anchor | null => {
  let visible: Anchor | null = null;
  for (const fragment of fragments) {
    const bounds = visibleBounds(fragment);
    if (!bounds) {
      continue;
    }
    visible = visible
      ? {
          top: Math.min(visible.top, bounds.top),
          bottom: Math.max(visible.bottom, bounds.bottom),
          left: Math.min(visible.left, bounds.left),
          right: Math.max(visible.right, bounds.right),
        }
      : bounds;
  }
  return visible;
};

const locate = (range: Range, message: HTMLElement): Pick<Reading, 'fragments' | 'place'> => {
  const before = document.createRange();
  before.setStart(message, 0);
  before.setEnd(range.startContainer, range.startOffset);
  return {
    fragments: splitByClippers(range),
    place: {
      offset: before.toString().length,
      text: range.toString(),
      start: range.startContainer,
      end: range.endContainer,
      startText: range.startContainer.nodeValue,
      endText: range.endContainer.nodeValue,
    },
  };
};

/** The selection as an excerpt of one message, or null when it is not one. */
export const readSelection = (): Reading | null => {
  const live = liveRange();
  if (!live) {
    return null;
  }
  const startMessage = resolveMessageElement(live.startContainer);
  const endMessage = resolveMessageElement(live.endContainer);
  const message = startMessage ?? endMessage;
  if (!message) {
    return null;
  }
  const source = live.cloneRange();
  const range = startMessage === endMessage ? source : clampToMessage(source, message);
  if (!range) {
    return null;
  }
  /** `Selection.toString()` reflects rendered text, so it stays the quote source even when the
   *  measured range was clamped to the message. */
  const text = window
    .getSelection()
    ?.toString()
    .replace(/\u00a0/g, ' ')
    .trim();
  if (!text) {
    return null;
  }

  return {
    text: text.slice(0, MAX_QUOTE_LENGTH),
    message,
    range: source,
    ...locate(range, message),
  };
};

/**
 * The same text again after a render changed the nodes it was in: the end of an answer redraws
 * its blocks. Null while the nodes are the ones that were read, and unless the message still
 * reads the same at the same place.
 */
const relocate = ({ message, place }: Pick<Reading, 'message' | 'place'>): Range | null => {
  const { start, end, startText, endText, offset, text } = place;
  const untouched =
    start.isConnected &&
    end.isConnected &&
    start.nodeValue === startText &&
    end.nodeValue === endText;
  if (untouched || text === '' || !message.isConnected) {
    return null;
  }
  const content = document.createRange();
  content.selectNodeContents(message);
  if (!content.toString().startsWith(text, offset)) {
    return null;
  }
  const range = document.createRange();
  const last = offset + text.length;
  const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  let passed = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (passed <= offset && offset < passed + length) {
      range.setStart(node, offset - passed);
    }
    if (last <= passed + length) {
      range.setEnd(node, last - passed);
      break;
    }
    passed += length;
  }
  return range;
};

/** Selects the text again when a render took the selection away though the reader did nothing. */
export const reselect = (reading: Reading): boolean => {
  const range = relocate(reading);
  if (!range) {
    return false;
  }
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return true;
};

/** Keeps track of the text once it is no longer selected. */
export const follow = ({
  message,
  fragments,
  place,
}: Reading): { measure: () => Anchor | null; ranges: () => Range[] } => {
  let current = { fragments, place };
  let ranges = fragments.map((fragment) => fragment.range);
  return {
    measure: () => {
      const moved = relocate({ message, place: current.place });
      if (moved) {
        current = locate(moved, message);
        ranges = current.fragments.map((fragment) => fragment.range);
      }
      return measure(current.fragments);
    },
    ranges: () => ranges,
  };
};
