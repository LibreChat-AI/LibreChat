import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode, ReactPortal } from 'react';
import { isTravelling, land } from './trip';
import place from './place';

/** Sent from a card as soon as it stands in its other place, before anything is drawn there. */
export const PLACED = 'traveller:placed';

/**
 * One card with more than one place. It is drawn into an element of its own, and that is put from
 * one place to the other as a whole: it is the same card in both, so what is typed, chosen and
 * focused in it goes along.
 */
export default function Traveller({
  home,
  children,
}: {
  /** The place it belongs to now. Without one it stays where it is. */
  home: HTMLElement | null;
  children: ReactNode;
}): ReactPortal {
  const [card] = useState(() => {
    const node = document.createElement('div');
    node.setAttribute('data-traveller', '');
    return node;
  });
  useLayoutEffect(() => {
    if (home == null) return;
    if (isTravelling(card)) land();
    if (card.parentElement === home) return;
    place(card, home);
    card.dispatchEvent(new Event(PLACED, { bubbles: true }));
  }, [card, home]);
  useLayoutEffect(
    () => () => {
      if (isTravelling(card)) land();
      card.remove();
    },
    [card],
  );
  return createPortal(children, card);
}
