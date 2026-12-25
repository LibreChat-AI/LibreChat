import { useEffect } from 'react';
import { useRecoilValue } from 'recoil';
import { useLocation } from 'react-router-dom';
import { Button, Sidebar, Spinner, TooltipAnchor } from '@librechat/client';
import type { PromptGroupListResponse } from 'librechat-data-provider';
import { INSIGHTS_PATH, isPagePath } from '~/components/Workspace/paths';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import { useLocalize, useNavScrolling, activateCatalog } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import PromptGroupSkeleton from '../lists/PromptGroupSkeleton';
import { PanelContent, LoadError } from '~/components/ui';
import { usePromptGroupsContext } from '~/Providers';
import List from '../lists/List';
import { cn } from '~/utils';
import store from '~/store';

export default function GroupSidePanel({
  children,
  footer,
  className = '',
  closePanelRef,
  onClose,
  isChatRoute: isChatRouteProp,
}: {
  children?: React.ReactNode;
  /** Rendered below the list, outside the scroll area, so it stays visible */
  footer?: React.ReactNode;
  className?: string;
  closePanelRef?: React.RefObject<HTMLButtonElement>;
  onClose?: () => void;
  isChatRoute?: boolean;
}) {
  const location = useLocation();
  const localize = useLocalize();
  const isChatRoute = isChatRouteProp ?? location.pathname?.startsWith('/c/') ?? false;

  const context = usePromptGroupsContext();

  /** A collapsed sidebar keeps this panel mounted, so stop draining pages into it */
  const sidebarExpanded = useRecoilValue(store.sidebarExpanded);
  const workspace = useWorkspace();
  /** Mirrors UnifiedSidebar's panelExpanded: the insights route collapses the
   * panel while the atom stays true, so visibility is atom AND route */
  const panelVisible =
    workspace || (sidebarExpanded && !isPagePath(location.pathname, INSIGHTS_PATH));

  /** The panel stays mounted while hidden, so only a visible panel releases
   * its catalog ahead of the background warmup schedule */
  useEffect(() => {
    if (panelVisible) {
      activateCatalog('prompts');
    }
  }, [panelVisible]);

  const { containerRef } = useNavScrolling<PromptGroupListResponse>({
    nextCursor: context?.nextCursor,
    isFetchingNext: context?.isFetchingNextPage ?? false,
    fetchNextPage: context?.fetchNextPage,
    enabled: panelVisible,
  });

  const loadError = useLoadFailure(context?.groupsQuery ?? {});
  const staleError = useStaleFailure(context?.groupsQuery ?? {});

  if (!context) {
    return null;
  }
  const { promptGroups, groupsQuery, isFetchingNextPage } = context;

  return (
    <div id="prompts-panel" className={cn('flex h-full w-full flex-col', className)}>
      {onClose && (
        <div className="flex items-center justify-end px-2 py-0.5 md:py-2">
          <TooltipAnchor
            description={localize('com_nav_close_sidebar')}
            render={
              <Button
                ref={closePanelRef}
                size="icon"
                variant="outline"
                data-testid="close-prompts-panel-button"
                aria-label={localize('com_nav_close_sidebar')}
                aria-expanded={true}
                className="rounded-full border-none p-2 md:rounded-xl"
                onClick={onClose}
              >
                <Sidebar />
              </Button>
            }
          />
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* Sticky header: it brings its own padding via PanelHeader */}
        <div className="text-text-primary shrink-0">{children}</div>
        <PanelContent
          ref={containerRef}
          isLoading={groupsQuery.isLoading && loadError == null}
          skeleton={<PromptGroupSkeleton />}
          className={cn(
            'text-text-primary flex flex-col gap-2 overflow-x-hidden ps-3 pe-1 pb-3',
            /* The page keeps no room for a scrollbar, so its cards end where the header does. */
            !workspace && 'scrollbar-gutter-stable',
          )}
        >
          {loadError != null ? (
            <LoadError title={localize('com_ui_prompts_load_error')} failure={loadError} />
          ) : (
            <List groups={promptGroups} isChatRoute={isChatRoute} />
          )}
          {/* Appending the next page, so the loaded rows stay put */}
          {isFetchingNextPage && (
            <div className="flex shrink-0 justify-center py-2">
              <Spinner className="size-4" aria-label={localize('com_ui_loading')} />
            </div>
          )}
          {staleError != null && (
            <LoadError beside title={localize('com_ui_prompts_load_error')} failure={staleError} />
          )}
        </PanelContent>
      </div>
      {footer}
    </div>
  );
}
