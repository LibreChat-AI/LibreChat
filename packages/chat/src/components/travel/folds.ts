import { flushSync } from 'react-dom';
import { foldHolds } from '../parts/fold';

/** Deeper than the thread nests a call: a phase, a group, and room to spare. */
const DEEPEST = 6;

/** The headers of the closed folds around a call, outermost first. */
const closedHeaders = (content: ParentNode, call: string): HTMLElement[] =>
  Array.from(content.querySelectorAll<HTMLElement>('[data-fold-root]'))
    .filter((root) => foldHolds(root, call))
    .flatMap((root) => root.querySelector<HTMLElement>('[data-fold-toggle]') ?? [])
    .filter((header) => header.getAttribute('aria-expanded') === 'false');

/** The outermost closed fold a call is in. Until it opens, that is all the page has of the call. */
export const closedFold = (content: ParentNode, call: string): HTMLElement | null =>
  closedHeaders(content, call)[0]?.closest<HTMLElement>('[data-fold-root]') ?? null;

/** Presses a header as its reader would, and has the page drawn before the next line runs. */
export const press = (header: HTMLElement): void => flushSync(() => header.click());

/** Opens every closed fold around a call, and says which headers were pressed for it. */
export function openFolds(content: ParentNode, call: string): HTMLElement[] {
  const pressed: HTMLElement[] = [];
  while (pressed.length < DEEPEST) {
    const [header] = closedHeaders(content, call);
    if (header == null || pressed.includes(header)) break;
    press(header);
    pressed.push(header);
  }
  return pressed;
}

/** What a header opens and closes: the element that has the height. */
export const panelOf = (header: HTMLElement): HTMLElement | null =>
  header.closest('[data-fold-root]')?.querySelector('[data-fold-panel]')?.parentElement ?? null;
