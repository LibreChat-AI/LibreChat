/** Sent to the document once a card that moved, and everything that moved with it, stands where it
 *  belongs. */
export const LANDED = 'travel:landed';

const MARK = 'data-traveling';

/** Whether a request is moving between the message field and the chat (`components/travel`). */
export const isMoving = (): boolean => document.documentElement.hasAttribute(MARK);

/** Sets the mark that the styles read too: nothing around a move takes its own time. */
export const setMoving = (moving: boolean): void =>
  void document.documentElement.toggleAttribute(MARK, moving);

let arriving: { scroller: HTMLElement; height: number } | null = null;

/** Says how tall a chat will be after the move that runs: during it, more is laid out. */
export function setArriving(scroller: HTMLElement | null, height = 0): void {
  arriving = scroller == null ? null : { scroller, height };
}

/** How tall the chat is once everything stands where it belongs. Whoever followed its height during
 *  a move would run after a false end. */
export function chatHeight(scroller: HTMLElement): number {
  if (arriving?.scroller !== scroller) return scroller.scrollHeight;
  return Math.max(scroller.clientHeight, arriving.height);
}
