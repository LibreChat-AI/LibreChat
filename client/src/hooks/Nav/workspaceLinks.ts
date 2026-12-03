import type { NavLink } from '~/common';

interface WorkspaceLinkOptions {
  /** Asks before leaving an editor with unsaved edits, or `null` when there is nothing to lose. */
  guard: ((go: () => void) => void) | null;
  pathname: string;
  search: string;
  navigate: (to: string) => void;
  /** Rewrites a section link for the workspace: its page title and component. */
  section: (link: NavLink) => NavLink;
}

/**
 * The sidebar's links as the workspace uses them: a section opens its page, and every link
 * that leaves the current page, a section or an action such as Insights, goes through the
 * leave guard first.
 */
export function toWorkspaceLinks(links: NavLink[], options: WorkspaceLinkOptions): NavLink[] {
  const { guard, pathname, search, navigate, section } = options;
  const guarded = (go: () => void) => {
    if (guard) {
      guard(go);
    } else {
      go();
    }
  };
  return links.map((link) => {
    if (link.Component) {
      return {
        ...section(link),
        onClick: () => {
          const target = `/workspace/${encodeURIComponent(link.id)}`;
          if (pathname === target && !search) {
            return;
          }
          guarded(() => navigate(target));
        },
      };
    }
    const { onClick } = link;
    if (onClick == null) {
      return link;
    }
    return { ...link, onClick: () => guarded(() => onClick()) };
  });
}

/**
 * The sidebar's links beside the chat: a section is a panel and stays in place, but an action
 * that opens a page leaves whatever editor is open on this one, so it asks the leave guard first.
 */
export function toPanelLinks(
  links: NavLink[],
  guard: ((go: () => void) => void) | null,
): NavLink[] {
  if (guard == null) {
    return links;
  }
  return links.map((link) => {
    const { onClick } = link;
    if (!link.navigates || onClick == null) {
      return link;
    }
    return { ...link, onClick: () => guard(() => onClick()) };
  });
}
