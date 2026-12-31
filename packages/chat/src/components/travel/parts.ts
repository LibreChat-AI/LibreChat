/**
 * What a question carries between its card and the message field: the words of its answer and the
 * buttons at both ends. On the field they are those of the field, anywhere else those of the card,
 * so there is only ever one of each. On the way it is the one that stays afterwards, drawn from
 * where the other one stood.
 */
const CARRIED = '[data-carry]';
/** The part that is a text field. The others are buttons. */
const WORDS = 'words';
/** Words that had no place before are shown once there is room for them. */
const OPENS = 0.6;

const SIDES = ['Top', 'Right', 'Bottom', 'Left'] as const;
/** What two text fields can differ in. */
const LOOKS = [
  'fontSize',
  'lineHeight',
  'letterSpacing',
  'borderRadius',
  'backgroundColor',
  ...SIDES.flatMap((side) => [`padding${side}`, `border${side}Width`, `border${side}Color`]),
];

/** A part as it was seen: its box, whether it was a single button, and how it looked. */
export type Held = { rect: DOMRect; single: boolean; looks: Record<string, string> };

/** Told apart by what they are on a holder, `start`, `end` or `words`. */
export type Parts = ReadonlyMap<string, Held>;

const readStyle = (node: Element, name: string): string =>
  getComputedStyle(node)[name as 'color'] ?? '';
const size = (value: string) => parseFloat(value) || 0;

const buttonsIn = (node: HTMLElement): HTMLButtonElement[] =>
  (node instanceof HTMLButtonElement ? [node] : Array.from(node.querySelectorAll('button'))).filter(
    (button) => button.getBoundingClientRect().height > 0,
  );

function read(name: string, node: HTMLElement): Held | null {
  if (name !== WORDS) {
    const buttons = buttonsIn(node);
    const last = buttons[buttons.length - 1];
    if (last == null) return null;
    const rects = buttons.map((button) => button.getBoundingClientRect());
    const left = Math.min(...rects.map((rect) => rect.left));
    const right = Math.max(...rects.map((rect) => rect.right));
    const { top, height } = last.getBoundingClientRect();
    return {
      rect: new DOMRect(left, top, right - left, height),
      single: buttons.length === 1,
      looks: { borderRadius: readStyle(last, 'borderRadius') },
    };
  }
  const rect = node.getBoundingClientRect();
  if (rect.height === 0) return null;
  const looks = Object.fromEntries(LOOKS.map((look) => [look, readStyle(node, look)]));
  /** A line that is not drawn still has a colour, and would show it as soon as it has a width. */
  SIDES.filter((side) => size(looks[`border${side}Width`]) === 0).forEach((side) => {
    looks[`border${side}Color`] = 'transparent';
  });
  return { rect, single: true, looks };
}

const nodesOf = (holder: Element) =>
  Array.from(holder.querySelectorAll<HTMLElement>(CARRIED), (node) => ({
    node,
    name: node.dataset.carry ?? '',
  }));

/** The parts a card or the message field holds, as they are seen now. */
export const pack = (holder: Element): Parts =>
  new Map(
    nodesOf(holder).flatMap(({ node, name }) => {
      const held = read(name, node);
      return held == null ? [] : [[name, held] as const];
    }),
  );

const offset = (x: number, y: number) => ({ '--travel-offset': `${x}px ${y}px` }) as Keyframe;

/** A button gets higher or lower, and what is written on it keeps its size. It takes the room of its
 *  place all the way, so nothing beside it moves for it. */
function morph(button: HTMLButtonElement, from: Held, to: Held): Keyframe[] {
  const { width, height } = button.getBoundingClientRect();
  const isSquare = Math.abs(width - height) < 2;
  const at = (held: Held): Keyframe => {
    const share = held.rect.height / to.rect.height;
    const margin = `${(height * (1 - share)) / 2}px`;
    const wide = from.single && to.single && !isSquare;
    return {
      height: `${height * share}px`,
      minHeight: '0px',
      marginTop: margin,
      marginBottom: margin,
      borderRadius: held.looks.borderRadius,
      ...(isSquare && { width: `${width * share}px`, minWidth: '0px' }),
      ...(wide && { minWidth: `${held.rect.width}px` }),
    };
  };
  return [at(from), at(to)];
}

/** The words go from one field into the other. The card gets wider or narrower on the way, and the
 *  field in it with it. */
function pour(node: HTMLElement, from: Held, to: Held): Keyframe[] {
  const box = node.parentElement;
  const taken = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'];
  const room =
    box == null
      ? to.rect.width
      : taken.reduce(
          (left, name) => left - size(readStyle(box, name)),
          box.getBoundingClientRect().width,
        );
  return [from, to].map(({ rect, looks }) => ({
    ...offset(rect.x - to.rect.x, rect.y - to.rect.y),
    ...looks,
    width: `calc(100% + ${rect.width - room}px)`,
    /** A field that sizes itself sets a height that wins over any that is drawn. */
    minHeight: `${rect.height}px`,
    maxHeight: `${rect.height}px`,
    marginBottom: `${to.rect.height - rect.height}px`,
  }));
}

/**
 * Draws the parts of a holder from where they were seen. The holder is drawn where it was by then,
 * so what is left is the difference inside it, and that shrinks along with the way.
 */
export function carry(
  holder: Element,
  seen: Parts,
  options: KeyframeAnimationOptions,
): Animation[] {
  if (seen.size === 0) return [];
  const isMirrored = readStyle(holder, 'direction') === 'rtl';
  const parts = nodesOf(holder).flatMap(({ node, name }) => {
    const to = read(name, node);
    return to == null ? [] : [{ node, name, to, from: seen.get(name) }];
  });
  const start = parts.find(({ name }) => name === 'start');
  return parts.flatMap(({ node, name, from, to }) => {
    if (from == null) {
      if (name !== WORDS) return [];
      /** They stand above the buttons, so they come along with those. */
      const y = start?.from == null ? 0 : start.from.rect.bottom - start.to.rect.bottom;
      const at = (share: number, opacity: number) => ({
        ...offset(0, y * (1 - share)),
        opacity,
        offset: share,
      });
      return [node.animate([at(0, 0), at(OPENS, 0), at(1, 1)], options)];
    }
    if (name === WORDS) return [node.animate(pour(node, from, to), options)];
    const isLeft = (name === 'start') !== isMirrored;
    const x = isLeft ? from.rect.left - to.rect.left : from.rect.right - to.rect.right;
    const y = from.rect.top + from.rect.height / 2 - (to.rect.top + to.rect.height / 2);
    return [
      node.animate([offset(x, y), offset(0, 0)], options),
      ...buttonsIn(node).map((button) => button.animate(morph(button, from, to), options)),
    ];
  });
}
