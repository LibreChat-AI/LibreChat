/** Browsers round the width of a frame and of the window inside it differently. */
const isSame = (left: number, right: number): boolean => Math.abs(left - right) <= 1;

/**
 * Tells the width an App asks for from an echo. The library reports the width of an App's own
 * window with every height, sometimes after the frame has already changed again. A frame that is
 * fixed to such an echo stays narrow when there is more room.
 */
export function createWidthReader(initial: number) {
  let current = initial;
  let wish: number | undefined;
  /** What the frame has measured without a wish. */
  const own = new Set([initial]);
  const isEcho = (width: number): boolean =>
    isSame(width, current) ||
    (wish === undefined && [...own].some((measured) => isSame(width, measured)));

  return {
    resized(width: number): void {
      current = width;
      if (wish === undefined) own.add(width);
    },
    /** The width the App asks for, or nothing for an echo. */
    read(width: number | undefined): number | undefined {
      if (width === undefined || isEcho(width)) return undefined;
      wish = width;
      return width;
    },
  };
}
