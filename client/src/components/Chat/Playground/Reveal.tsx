import { useRef, useState, useLayoutEffect } from 'react';
import { useMediaQuery } from '@librechat/client';
import type { ReactElement } from 'react';
import { Collapse } from '~/components/ui';

/** Keep the closing editor's height measurable until the grid reaches zero. */
export default function Reveal({ children }: { children: ReactElement | null }) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const previous = useRef<ReactElement | null>(null);
  const [, release] = useState(0);
  useLayoutEffect(() => {
    if (children || reduced) previous.current = children;
  }, [children, reduced]);
  return (
    <div
      onTransitionEnd={(event) => {
        if (!children && previous.current && event.propertyName === 'grid-template-rows') {
          previous.current = null;
          release((version) => version + 1);
        }
      }}
    >
      <Collapse open={children != null}>{children ?? (!reduced && previous.current)}</Collapse>
    </div>
  );
}
