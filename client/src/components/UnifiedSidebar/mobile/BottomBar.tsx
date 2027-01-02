import { memo } from 'react';
import { useRecoilValue } from 'recoil';
import type { NavLink } from '~/common';
import { useActivePanel, resolveActivePanel, DEFAULT_PANEL } from '~/Providers';
import SearchBar from '~/components/Nav/SearchBar';
import { cn } from '~/utils';
import store from '~/store';

/**
 * Search, in reach of a thumb. A flex footer rather than an overlay, so the
 * virtualized list shrinks around it and can never be occluded.
 *
 * New chat used to sit here too and is now in the header strip: repeated under
 * every panel it was a second, larger copy of a destination that has nothing to
 * do with prompts, memories or MCP settings.
 */
function BottomBar({
  links,
  pages = false,
}: {
  links: NavLink[];
  /** In the page layout the Chats page has the search, over the same titles and messages. */
  pages?: boolean;
}) {
  const search = useRecoilValue(store.search);
  const { active } = useActivePanel();

  /** Searching messages only means anything from the conversation list. */
  const showSearch =
    !pages && search.enabled === true && resolveActivePanel(active, links) === DEFAULT_PANEL;

  /** Without search the footer shrinks to the bottom safe-area inset alone, so
   *  the panel content still stops above the home indicator. */
  return (
    <div
      className={cn('flex shrink-0 items-center', showSearch && 'px-3 pt-2')}
      style={{
        paddingBottom: showSearch
          ? 'calc(0.75rem + env(safe-area-inset-bottom, 0px))'
          : 'env(safe-area-inset-bottom, 0px)',
      }}
    >
      {showSearch && (
        <div className="min-w-0 flex-1">
          <SearchBar isSmallScreen={true} />
        </div>
      )}
    </div>
  );
}

export default memo(BottomBar);
