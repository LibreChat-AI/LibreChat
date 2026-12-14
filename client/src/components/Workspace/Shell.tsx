import { Suspense, useState } from 'react';
import { Spinner } from '@librechat/client';
import type { ReactNode } from 'react';
import { WorkspaceActionsContext, WorkspaceSearchContext, WorkspaceContext } from './presentation';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import WorkspaceToggle from './Toggle';
import { useLocalize } from '~/hooks';
import WorkspaceHost from './Host';
import { cn } from '~/utils';
import './workspace.css';

/** The chrome every full-page section shares: the bar with the section's search and
 *  actions, and the content column beneath it. A route that is a page in either sidebar
 *  presentation, such as a project, renders inside it directly. */
export default function WorkspaceShell({
  section,
  title,
  bar = true,
  inset = false,
  children,
}: {
  section?: string;
  /** The page's name, for screen readers: the selected rail item already shows it. */
  title: string | null;
  /** `false` for a section with nothing for the bar. */
  bar?: boolean;
  /** `true` for a page that does not open with a list, such as one project: it sits below the
   *  bar by itself, where a list gets that room from its own inset. */
  inset?: boolean;
  children: ReactNode;
}) {
  const mobile = useDrawerViewport();
  const localize = useLocalize();
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const [search, setSearch] = useState<HTMLDivElement | null>(null);
  /** A section with nothing for the bar leaves it out, except on a phone, where the sidebar
   *  toggle is in it. */
  const showBar = mobile || bar;
  return (
    <WorkspaceContext.Provider value={true}>
      <WorkspaceActionsContext.Provider value={actions}>
        <WorkspaceSearchContext.Provider value={search}>
          <WorkspaceHost>
            <main
              className="bg-surface-primary-alt text-text-primary flex h-full min-h-0 flex-col"
              data-workspace={section}
            >
              {/* The selected rail item already shows where you are, so the page leads
                with its own content and the title stays for screen readers. */}
              <h1 className="sr-only">{title}</h1>
              {/* One bar per page, like a native app: search on the left, what you can do
                here on the right, and the content scrolling beneath it. */}
              {showBar && (
                /* No rule under the bar: the content's top fade marks where it scrolls
                  beneath, so at rest the bar and the page read as one surface. */
                <header className="shrink-0">
                  {/* Shares the content column so the search and actions line up with the
                    page beneath them at every width. */}
                  <div
                    data-workspace-bar=""
                    className="mx-auto flex h-(--chrome-bar-h) w-full max-w-6xl items-center gap-2 px-4 sm:gap-3 md:px-6 2xl:max-w-7xl"
                  >
                    {mobile && <WorkspaceToggle />}
                    <div
                      ref={setSearch}
                      className="flex max-w-sm min-w-0 flex-1 items-center gap-2"
                    />
                    <div
                      ref={setActions}
                      data-workspace-actions=""
                      className="ms-auto flex shrink-0 items-center gap-2"
                    />
                  </div>
                </header>
              )}
              {/* A list starts at the bar: its scroller's inset leaves room for the top fade, so the
                column adds nothing above it. */}
              <div
                data-workspace-column=""
                className={cn(
                  'mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-4 pb-4 md:px-6 2xl:max-w-7xl',
                  inset && 'pt-5',
                )}
              >
                <Suspense
                  fallback={
                    <div role="status">
                      <Spinner />
                      <span className="sr-only">{localize('com_ui_loading')}</span>
                    </div>
                  }
                >
                  {children}
                </Suspense>
              </div>
            </main>
          </WorkspaceHost>
        </WorkspaceSearchContext.Provider>
      </WorkspaceActionsContext.Provider>
    </WorkspaceContext.Provider>
  );
}
