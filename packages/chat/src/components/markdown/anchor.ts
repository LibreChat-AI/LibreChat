import type { AnchorHTMLAttributes, SyntheticEvent } from 'react';
import { jumpToAnchor, syncFragmentHref, resolveFragmentHref } from '../../core/markdown/anchor';

export { toFragmentHref } from '../../core/markdown/anchor';

type FragmentLinkProps = Pick<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'href' | 'onClick' | 'onPointerEnter' | 'onFocus' | 'onMouseDown' | 'onContextMenu'
>;

/** Event and `href` props for `#fragment` links so plain clicks jump in-page while modified clicks use the current URL. */
export function fragmentLinkProps(fragment: string): FragmentLinkProps {
  const sync = (event: SyntheticEvent<HTMLAnchorElement>) =>
    syncFragmentHref(event.currentTarget, fragment);

  return {
    href: resolveFragmentHref(fragment),
    onClick: (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      event.preventDefault();
      jumpToAnchor(event.currentTarget, fragment);
    },
    onPointerEnter: sync,
    onFocus: sync,
    onMouseDown: sync,
    onContextMenu: sync,
  };
}
