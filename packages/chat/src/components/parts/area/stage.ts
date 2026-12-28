import { useState } from 'react';
import type { SyntheticEvent } from 'react';

/* Viewing, editing and the result lay out the same three rows, so the picture keeps its place and
 * size from one to the next. Only a footer that needs more room than this moves it. */
export const WINDOW = 'absolute inset-0 flex flex-col gap-4 p-4';
export const HEADER = 'relative flex min-h-10 shrink-0 items-center justify-between gap-4 lg:gap-6';
export const STAGE =
  'mx-auto flex min-h-0 w-full max-w-6xl flex-1 items-center justify-center [container-type:size]';
/** Holds the field under the picture; the other states keep the same height free. */
export const FOOTER = 'flex min-h-38 shrink-0 flex-col gap-3 sm:min-h-24';

/** A picture's corners and edge. The edge shows where a see-through picture ends. */
export const PICTURE = 'rounded-lg outline-border-light outline-1 -outline-offset-1';

/** How far a small picture is enlarged, the same in every state; zoom goes further. */
export const MAX_ENLARGE = 2;

/**
 * The width that fits a picture into the stage, as the drawing surface does it. Unknown until the
 * picture's shape is, and until then the picture only stays inside.
 */
export function useStageFit(src?: string): {
  width?: string;
  onLoad: (event: SyntheticEvent<HTMLImageElement>) => void;
} {
  /* Kept by address, so going back and forth between two pictures sizes each at once. */
  const [sizes, setSizes] = useState<Record<string, { width: number; height: number }>>({});
  const size = src ? sizes[src] : undefined;
  return {
    width: size
      ? `max(1px, min(100cqw, ${(size.width / size.height) * 100}cqh, ${size.width * MAX_ENLARGE}px))`
      : undefined,
    onLoad: (event) => {
      const { naturalWidth, naturalHeight } = event.currentTarget;
      if (src && naturalWidth && naturalHeight) {
        setSizes((known) => ({ ...known, [src]: { width: naturalWidth, height: naturalHeight } }));
      }
    },
  };
}
