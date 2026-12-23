import { useId } from 'react';
import type { ReactNode } from 'react';
import {
  WorkspaceActions,
  WorkspaceSearch,
  useWorkspace,
} from '~/components/Workspace/presentation';
import { cn } from '~/utils';

/**
 * The head of a side panel, and the reason every panel reads the same way: a title,
 * the one thing this panel creates, then the field that narrows what is below.
 *
 * The title and the create action share a row so the search keeps the full width, and
 * the whole header stays out of the scroll. A panel with nothing to create passes no
 * `action`; a list short enough to read at a glance passes no `search`.
 *
 * In the full-page workspace the page header already names the section and carries its
 * search and actions, so the title stays only as the region's label.
 *
 * `titleId` is handed back so the panel's landmark can point `aria-labelledby` at this
 * heading instead of repeating the same words in an `aria-label`, which a screen reader
 * would otherwise announce twice on entering the region.
 */
export default function PanelHeader({
  title,
  titleId,
  action,
  admin,
  search,
  children,
  className,
}: {
  title: string;
  /** Pass the id the surrounding region references, so the two cannot drift. */
  titleId?: string;
  action?: ReactNode;
  /** Admin settings trigger. Only the full-page workspace shows it here; the sidebar
   *  keeps it in the panel footer, so pass it unconditionally. */
  admin?: ReactNode;
  search?: ReactNode;
  /** Controls that belong to this panel alone, below the search. */
  children?: ReactNode;
  className?: string;
}) {
  const fallbackId = useId();
  const workspace = useWorkspace();

  if (workspace) {
    return (
      <>
        {/* The page's h1 is the header bar's; this only names the region. Kept outside
          the controls wrapper so a panel without controls adds no gap above its list. */}
        <span id={titleId ?? fallbackId} className="sr-only">
          {title}
        </span>
        <WorkspaceActions>
          {admin}
          {action}
        </WorkspaceActions>
        {search && (
          <WorkspaceSearch>
            <div className="min-w-0 flex-1">{search}</div>
          </WorkspaceSearch>
        )}
        {Boolean(children) && (
          <div className={cn('shrink-0 space-y-4 pb-5', className)}>{children}</div>
        )}
      </>
    );
  }

  const heading = (
    <h2 id={titleId ?? fallbackId} className="text-text-primary truncate text-sm font-medium">
      {title}
    </h2>
  );

  return (
    <div className={cn('shrink-0 space-y-2 px-3 pb-2', className)}>
      <div className="flex h-9 items-center justify-between gap-2">
        {heading}
        {action}
      </div>
      {search && <div>{search}</div>}
      {children}
    </div>
  );
}
