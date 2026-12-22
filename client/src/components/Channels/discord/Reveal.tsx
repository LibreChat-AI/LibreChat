import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

/** Longer than the resize tween, so a closed reveal unmounts after it has finished. */
const SETTLE = 350;

/** Cancels the parent's flex gap and pads the notice by the same amount instead, so the gap
 *  grows with the reveal rather than jumping. */
const GAP = {
  2: ['-mt-2', 'pt-2'],
  3: ['-mt-3', 'pt-3'],
  4: ['-mt-4', 'pt-4'],
  6: ['-mt-6', 'pt-6'],
} as const;

/**
 * Opens and closes a notice by tweening its height, so the rows below it glide instead of jump.
 * The notice stays mounted while it closes and is dropped afterwards; `gap` is the parent's flex
 * gap. Under reduced motion the change is instant.
 */
export default function Reveal({
  open,
  gap,
  children,
}: {
  open: boolean;
  gap: keyof typeof GAP;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      const frame = requestAnimationFrame(() => setExpanded(true));
      return () => cancelAnimationFrame(frame);
    }
    setExpanded(false);
    const timer = setTimeout(() => setMounted(false), SETTLE);
    return () => clearTimeout(timer);
  }, [open]);
  if (!mounted && !open) return null;
  return (
    <div
      aria-hidden={!open || undefined}
      inert={!open ? '' : undefined}
      className={cn(
        'transition-grid-rows grid duration-(--resize-dur) ease-(--resize-ease) motion-reduce:transition-none',
        GAP[gap][0],
        expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
      )}
    >
      <div className="min-h-0 min-w-0 overflow-clip">
        <div className={GAP[gap][1]}>{children}</div>
      </div>
    </div>
  );
}
