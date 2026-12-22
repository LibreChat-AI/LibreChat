import { useLayoutEffect, useRef, useState } from 'react';
import { cn, useMediaQuery } from '@librechat/client';
import type { ReactNode } from 'react';

/**
 * Swaps its content instantly and eases only its own height to the new
 * content's size. The single element that animates: wrap content that does not
 * animate its own height (for that, stack collapses instead), or the two
 * motions stack. Measures the fractional border-box height, so nothing is
 * clipped by rounding, and stays `auto` until the first measurement (and under
 * reduced motion) so mounting and reduced-motion swaps neither measure nor
 * animate. The clip box bleeds 4px past the content on every side, so focus
 * rings on the controls inside are not cut off.
 */
export default function AutoHeight({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}): ReactNode {
  const contentRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');

  useLayoutEffect(() => {
    if (reducedMotion) {
      setHeight(null);
      return;
    }
    const node = contentRef.current;
    if (node == null) {
      return;
    }
    const apply = (next: number) => setHeight((previous) => (previous === next ? previous : next));
    apply(node.getBoundingClientRect().height);
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    /**
     * The observer reports the layout size, which ignores ancestor transforms, and its
     * first callback lands before paint. The rect above, read while an opening dialog is
     * still zoomed in, is scaled down, and no later resize would correct it.
     */
    const observer = new ResizeObserver(([entry]) =>
      apply(entry.borderBoxSize?.[0]?.blockSize ?? node.getBoundingClientRect().height),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [reducedMotion]);

  return (
    <div
      className={cn(
        'transition-height -m-1 overflow-hidden duration-200 ease-out motion-reduce:transition-none',
        className,
      )}
      style={height == null ? undefined : { height }}
    >
      <div ref={contentRef} className="p-1">
        {children}
      </div>
    </div>
  );
}
