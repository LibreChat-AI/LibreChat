/** How hard a card is pulled to its place. The pull is damped just enough that it never goes past. */
const PULL = 21.5;
/** For a way longer than a screen, which the eye has to follow. */
const LONG_PULL = 14.3;
/** What is left of the way when nobody sees it any more: half a pixel in a thousand. */
const REST = 0.0005;
const LONGEST = 2;
const POINTS = 40;
/** For a browser without `linear()`. */
const PLAIN = 'cubic-bezier(0.32, 0.72, 0, 1)';

export interface Course {
  duration: number;
  easing: string;
  /** The share of the way that is done, and how much of it is done per second. */
  at: (ms: number) => { share: number; speed: number };
}

const drawsPoints = (): boolean =>
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('transition-timing-function', 'linear(0, 1)');

/**
 * The course of one move, as a share of its way from 0 to 1. Everything that moves takes the same
 * one, so it stays together. `speed` is what it already has when a press turned it around, against
 * the new way: it slows down first and then comes back, without a jolt.
 */
export default function course(speed = 0, long = false): Course {
  const pull = long ? LONG_PULL : PULL;
  const push = pull - speed;
  const left = (time: number) => (1 + push * time) * Math.exp(-pull * time);
  let end = 1 / pull;
  while (end < LONGEST && Math.abs(left(end)) > REST) end += 0.01;
  const at: Course['at'] = (ms) => {
    const time = Math.max(0, ms) / 1000;
    if (time >= end) return { share: 1, speed: 0 };
    return {
      share: 1 - left(time),
      speed: (pull * (1 + push * time) - push) * Math.exp(-pull * time),
    };
  };
  const duration = Math.round(end * 1000);
  const shares = Array.from({ length: POINTS }, (_, point) =>
    at((duration * point) / POINTS).share.toFixed(4),
  );
  return { duration, easing: drawsPoints() ? `linear(${shares.join(', ')}, 1)` : PLAIN, at };
}
