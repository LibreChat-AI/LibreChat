/** From this near on, in pixels, buttons begin to step back from a card that passes them. */
const NEAR = 6;

const GROUPS = ['request-part="slot"', 'request-part="corner"', 'requests-part="head"']
  .map((part) => `[data-${part}]`)
  .join();

const groupsIn = (node: ParentNode): HTMLElement[] =>
  Array.from(node.querySelectorAll<HTMLElement>(GROUPS));

/**
 * A row that leaves the card it shares passes the rows beside it. Their buttons step back before it
 * reaches them and return as soon as it is past, so no button is ever seen through another. That
 * follows from the distance and not from the time, so it holds for every way a move turns.
 */
export default function aside(passing: readonly HTMLElement[]): {
  draw: () => void;
  end: () => void;
} {
  const resting = Array.from(document.querySelectorAll('[data-requests]')).flatMap(groupsIn);
  /** Of two cards on their way the later one lies over the other. */
  const groups = [
    ...resting.map((group) => ({ group, over: passing })),
    ...passing.flatMap((card, index) =>
      groupsIn(card).map((group) => ({ group, over: passing.slice(index + 1) })),
    ),
  ].filter(({ over }) => over.length > 0);
  const draw = () => {
    const boxes = new Map(passing.map((card) => [card, card.getBoundingClientRect()]));
    const seen = groups.map(({ group, over }) => {
      const { top, bottom, height } = group.getBoundingClientRect();
      if (height === 0) return 1;
      const gaps = over.map((card) => {
        const box = boxes.get(card);
        return box == null ? NEAR : Math.max(box.top - bottom, top - box.bottom);
      });
      return Math.max(0, Math.min(NEAR, ...gaps)) / NEAR;
    });
    groups.forEach(({ group }, index) => {
      group.style.opacity = seen[index] < 1 ? `${seen[index]}` : '';
    });
  };
  return { draw, end: () => groups.forEach(({ group }) => (group.style.opacity = '')) };
}
