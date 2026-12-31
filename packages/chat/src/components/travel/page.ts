/** The chat a request can move into, with the band under it that holds the message field. */
export type Chat = {
  view: HTMLElement;
  scroller: HTMLElement;
  content: HTMLElement;
  band: HTMLElement | null;
};

export function chatOf(): Chat | null {
  const view = document.querySelector<HTMLElement>('[data-chat-view]');
  const scroller = view?.querySelector<HTMLElement>('[data-chat-scroll]');
  const content = scroller?.querySelector<HTMLElement>('[data-chat-content]');
  if (view == null || scroller == null || content == null) return null;
  const band = view.parentElement?.querySelector<HTMLElement>('[data-composer-band]') ?? null;
  return { view, scroller, content, band };
}

export const topOf = (node: Element): number => node.getBoundingClientRect().top;
export const bottomOf = (node: Element): number => node.getBoundingClientRect().bottom;
export const heightOf = (node: Element | null): number => node?.getBoundingClientRect().height ?? 0;

/** The place of a request inside its call, once the call is drawn. A question has one in its message
 *  as well, for as long as its call is not drawn. */
export const seatOf = (content: ParentNode, call: string): HTMLElement | null =>
  content.querySelector<HTMLElement>(`[data-seat="${CSS.escape(call)}"]`) ??
  content.querySelector<HTMLElement>(`[data-ask-spot="${CSS.escape(call)}"]`);

/** Every card that can move, wherever it stands. The likeness of one that leaves is none. */
export const cards = (): HTMLElement[] =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-traveller]')).filter(
    (card) => card.closest('[inert][aria-hidden]') == null,
  );

/** What stands around the message field and moves along when a card there comes or goes. The box
 *  behind the rows of a card is an `edge`: its upper and its lower line each go their own way. */
export const shifting = (kind?: 'edge'): HTMLElement[] =>
  Array.from(
    document.querySelectorAll<HTMLElement>(kind == null ? '[data-shift]' : '[data-shift="edge"]'),
  );

/** Everything that stands below a node and moves when that changes its height. */
export function below(node: Element, content: Element): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (let at: Element | null = node; at != null && at !== content; at = at.parentElement) {
    for (let next = at.nextElementSibling; next != null; next = next.nextElementSibling) {
      if (next instanceof HTMLElement) found.push(next);
    }
  }
  return found;
}

/** The upper edge something has once everything around it has arrived. */
export function restingTop(node: Element): number {
  let top = topOf(node);
  for (let at: Element | null = node; at != null && at !== document.body; at = at.parentElement) {
    top -= parseFloat(getComputedStyle(at).translate?.split(' ')[1] ?? '0') || 0;
  }
  return top;
}
