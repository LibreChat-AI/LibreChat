import { Suspense, useState } from 'react';
import { useAtomValue } from 'jotai';
import { LockKeyhole } from 'lucide-react';
import { Navigate, useParams } from 'react-router-dom';
import { EmptyState, Spinner } from '@librechat/client';
import { WorkspaceActionsContext, WorkspaceSearchContext, WorkspaceContext } from './presentation';
import { sidebarPresentationAtom, resolveSidebarPresentation } from '~/store/sidebarPresentation';
import useUnifiedSidebarLinks from '~/hooks/Nav/useUnifiedSidebarLinks';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useGetStartupConfig } from '~/data-provider';
import WorkspaceToggle from './Toggle';
import { useLocalize } from '~/hooks';
import WorkspaceHost from './Host';
import './workspace.css';

export default function Workspace() {
  const { section } = useParams();
  const preference = useAtomValue(sidebarPresentationAtom);
  const mobile = useDrawerViewport();
  const localize = useLocalize();
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const [search, setSearch] = useState<HTMLDivElement | null>(null);
  const { data: config, isLoading } = useGetStartupConfig();
  const links = useUnifiedSidebarLinks();
  const link = links.find((candidate) => candidate.id === section && candidate.Component);
  if (isLoading) {
    return (
      <div role="status">
        <Spinner />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }
  if (
    resolveSidebarPresentation(preference, config?.interface?.sidebarPresentation) !== 'workspace'
  ) {
    return <Navigate to="/c/new" replace />;
  }
  const Component = link?.Component;
  /** A section with nothing for the bar leaves it out, except on a phone, where the sidebar
   *  toggle is in it. */
  const bar = mobile || link?.bar !== false;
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
              <h1 className="sr-only">{link ? localize(link.title) : null}</h1>
              {/* One bar per page, like a native app: search on the left, what you can do
                here on the right, and the content scrolling beneath it. */}
              {bar && (
                <header className="border-border-light shrink-0 border-b">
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
              <div
                data-workspace-column=""
                className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-4 pt-5 pb-4 md:px-6 2xl:max-w-7xl"
              >
                <Suspense
                  fallback={
                    <div role="status">
                      <Spinner />
                      <span className="sr-only">{localize('com_ui_loading')}</span>
                    </div>
                  }
                >
                  {Component ? (
                    <Component />
                  ) : (
                    <EmptyState
                      icon={LockKeyhole}
                      description={localize('com_ui_no_read_access')}
                    />
                  )}
                </Suspense>
              </div>
            </main>
          </WorkspaceHost>
        </WorkspaceSearchContext.Provider>
      </WorkspaceActionsContext.Provider>
    </WorkspaceContext.Provider>
  );
}
