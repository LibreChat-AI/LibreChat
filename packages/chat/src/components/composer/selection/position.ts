import type { Anchor } from '../../../react/replies';

/** Vertical gap (px) between the selection and what floats at it. */
const GAP = 8;
/** The same gap under a selection made by touch, whose handle hangs below its last line. */
const HANDLE_GAP = 28;
/** Keep this far (px) from the edges of what is visible. */
const EDGE_MARGIN = 16;

type Size = { width: number; height: number };
export type Side = 'above' | 'below';
export type Spot = { top: number; left: number; side: Side };

/** The part of the page on screen. An on-screen keyboard can cover the page without resizing it,
 *  which only the visual viewport tells. */
const view = () => {
  const { visualViewport: visual, innerWidth, innerHeight } = window;
  return visual
    ? {
        top: visual.offsetTop,
        left: visual.offsetLeft,
        right: visual.offsetLeft + visual.width,
        bottom: visual.offsetTop + visual.height,
      }
    : { top: 0, left: 0, right: innerWidth, bottom: innerHeight };
};

const clamp = (value: number, from: number, size: number, to: number): number =>
  Math.min(
    Math.max(value, from + EDGE_MARGIN),
    Math.max(from + EDGE_MARGIN, to - size - EDGE_MARGIN),
  );

/** The spot, moved as little as it takes to be on screen. */
export const inView = ({ top, left, side }: Spot, { width, height }: Size): Spot => {
  const bounds = view();
  return {
    side,
    top: clamp(top, bounds.top, height, bounds.bottom),
    left: clamp(left, bounds.left, width, bounds.right),
  };
};

/**
 * Centered at the passage on the preferred side, else on the other, else on screen over it.
 * Touch selections carry an OS callout above them, so there it goes below by default.
 */
export const spotAt = (
  anchor: Anchor,
  size: Size,
  touch: boolean,
  prefer: Side = touch ? 'below' : 'above',
): Spot => {
  const left = (anchor.left + anchor.right) / 2 - size.width / 2;
  const above: Spot = { side: 'above', top: anchor.top - GAP - size.height, left };
  const below: Spot = { side: 'below', top: anchor.bottom + (touch ? HANDLE_GAP : GAP), left };
  const order = prefer === 'above' ? [above, below] : [below, above];
  const fits = (spot: Spot) => inView(spot, size).top === spot.top;
  return inView(order.find(fits) ?? order[0], size);
};
