import { forwardRef } from 'react';
import { useAtomValue } from 'jotai';
import { Link, useNavigate } from 'react-router-dom';
import type { LinkProps } from 'react-router-dom';
import { leaveGuardAtom } from './guard';

/**
 * A link out of an editor. One with unsaved edits registers how to ask, and a plain click
 * hands it the move to make once the person has chosen, so following the link never drops
 * the draft. Modified clicks and links that open elsewhere leave the page alone.
 */
const GuardedLink = forwardRef<HTMLAnchorElement, LinkProps>(function GuardedLink(
  { to, target, onClick, ...props },
  ref,
) {
  const guard = useAtomValue(leaveGuardAtom);
  const navigate = useNavigate();
  return (
    <Link
      ref={ref}
      to={to}
      target={target}
      {...props}
      onClick={(event) => {
        onClick?.(event);
        const plain =
          event.button === 0 &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          !event.altKey &&
          (target == null || target === '_self');
        if (event.defaultPrevented || !plain || guard == null) {
          return;
        }
        event.preventDefault();
        guard(() => navigate(to));
      }}
    />
  );
});

export default GuardedLink;
