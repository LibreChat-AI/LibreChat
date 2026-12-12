import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Plus, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Skeleton, EmptyState, FilterInput, TooltipAnchor } from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { ProjectDialogOpener } from './ProjectActions';
import type { ProjectSort } from './ProjectsSortMenu';
import { ErrorCard, NoMatches, PanelContent, PanelHeader, VirtualGrid } from '~/components/ui';
import { formatProjectActivity, formatProjectCount, getProjectErrorStatus } from './format';
import { useGetStartupConfig, useProjectsInfiniteQuery } from '~/data-provider';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import { useWorkspace } from '~/components/Workspace/presentation';
import { TileGrid, Tile } from '~/components/Workspace/Tile';
import { useLocalize, useProjectPermissions, useProjectsAccess } from '~/hooks';
import { projectIdFromPath, projectPath } from './links';
import ProjectCreateDialog from './ProjectCreateDialog';
import ProjectDeleteDialog from './ProjectDeleteDialog';
import useRevealChat from '~/hooks/Nav/useRevealChat';
import ProjectEditDialog from './ProjectEditDialog';
import ProjectsSortMenu from './ProjectsSortMenu';
import ProjectActions from './ProjectActions';
import ProjectRow from './ProjectRow';
import { ProjectIcon } from './icon';
import { cn } from '~/utils';

type ProjectDialogRequest = {
  kind: 'edit' | 'delete';
  project: TChatProject;
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement>;
  closeMenu: () => void;
};

type ProjectItemProps = {
  project: TChatProject;
  locale?: string;
  showDescription: boolean;
  active: boolean;
  onEdit: ProjectDialogOpener;
  onDelete: ProjectDialogOpener;
};

/** A page tile on the workspace page, a compact row in the side panel. */
const ProjectItem = memo(function ProjectItem({
  project,
  locale,
  showDescription,
  active,
  onEdit,
  onDelete,
}: ProjectItemProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const permissions = useProjectPermissions(project);
  const count =
    project.conversationCount === 1
      ? localize('com_ui_project_chat_count_single')
      : localize('com_ui_project_chat_count', {
          replace: { count: formatProjectCount(project.conversationCount, locale) },
        });
  if (!workspace) {
    return (
      <ProjectRow
        project={project}
        count={count}
        active={active}
        onEdit={onEdit}
        onDelete={onDelete}
      />
    );
  }
  const activity = formatProjectActivity(project, locale);
  return (
    <Tile
      icon={ProjectIcon}
      title={project.name}
      description={showDescription ? project.description || undefined : undefined}
      to={projectPath(project._id)}
      meta={
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 tabular-nums">
          {permissions.isShared ? (
            <span className="inline-flex items-center gap-2">
              <span className="inline-flex items-center gap-1">
                <Users className="size-3.5" aria-hidden="true" />
                {localize('com_ui_project_shared')}
              </span>
              <span aria-hidden="true">·</span>
            </span>
          ) : null}
          <span>{count}</span>
          {activity ? (
            <span className="inline-flex items-center gap-2">
              <span aria-hidden="true">·</span>
              <time dateTime={activity.raw}>{activity.label}</time>
            </span>
          ) : null}
        </span>
      }
      actionsGutter={permissions.canEdit || permissions.canManage ? 'pe-10' : undefined}
      actions={
        permissions.canEdit || permissions.canManage ? (
          <ProjectActions project={project} onEdit={onEdit} onDelete={onDelete} />
        ) : undefined
      }
    />
  );
});

/** Mirrors the list: on the page the tile's mark, name, description and meta line, in the
 *  side panel a row's mark and name. */
function ProjectsSkeleton() {
  const workspace = useWorkspace();
  if (!workspace) {
    return (
      <div className="flex flex-col gap-1" aria-hidden="true">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="flex items-center gap-2.5 px-3 py-2">
            <Skeleton className="size-4 shrink-0 rounded" />
            <Skeleton className="h-4 w-2/3 rounded" />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div
      className="grid auto-rows-fr grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3"
      aria-hidden="true"
    >
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="border-border-light flex gap-3 rounded-2xl border p-4">
          <Skeleton className="size-10 shrink-0 rounded-xl" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-2/3 rounded" />
            <Skeleton className="h-3 w-full rounded" />
            <Skeleton className="h-3 w-1/2 rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** The projects section. On a page, search, sort and create sit in the page bar and the
 *  projects are tiles; in the side panel the same header heads a compact list of rows. */
export default function ProjectsView() {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { pathname } = useLocation();
  const activeId = projectIdFromPath(pathname);
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const titleId = useId();
  const searchId = useId();
  const navigate = useNavigate();
  const askBeforeLeaving = useAskBeforeLeaving();
  const reveal = useRevealChat();
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<ProjectSort>('lastConversationAt');
  /** `?new=1` belongs to the page: the panel beside it must not open a second dialog. */
  const askedToCreate = workspace && searchParams.get('new') === '1';
  const [isCreating, setIsCreating] = useState(askedToCreate);
  const [dialog, setDialog] = useState<ProjectDialogRequest | null>(null);
  const dialogRef = useRef<ProjectDialogRequest | null>(null);
  dialogRef.current = dialog;
  const { canCreate } = useProjectsAccess();
  const { data: startupConfig } = useGetStartupConfig();
  const showDescription = startupConfig?.projects?.maxDescriptionLength !== 0;
  const deferredSearch = useDeferredValue(search);
  const isSearchPending = search !== deferredSearch;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const listHostRef = useRef<HTMLDivElement | null>(null);

  const {
    data,
    error,
    isError,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    isLoading,
    isPreviousData,
    refetch,
  } = useProjectsInfiniteQuery({
    search: deferredSearch || undefined,
    sortBy,
    sortDirection: sortBy === 'name' ? 'asc' : 'desc',
  });

  const projects = useMemo(() => {
    const pages = data?.pages;
    if (!pages?.length) {
      return [];
    }
    const seen = new Set<string>();
    const list: TChatProject[] = [];
    for (const page of pages) {
      for (const project of page.projects) {
        if (!seen.has(project._id)) {
          seen.add(project._id);
          list.push(project);
        }
      }
    }
    return list;
  }, [data?.pages]);

  /** Tracks which query scope's last failure came from fetching a cursor page so Retry
   *  repeats that page instead of refetching the already-loaded prefix. */
  const scopeKey = `${deferredSearch}\u0000${sortBy}`;
  const [failedPageKeys, setFailedPageKeys] = useState<ReadonlySet<string>>(() => new Set());
  const requestInFlightRef = useRef<string | null>(null);
  const nextPageFailed = failedPageKeys.has(scopeKey);

  useEffect(() => {
    if (
      !isError ||
      (isFetching && requestInFlightRef.current !== scopeKey && !isFetchingNextPage)
    ) {
      setFailedPageKeys((previous) => {
        if (!previous.has(scopeKey)) {
          return previous;
        }
        const next = new Set(previous);
        next.delete(scopeKey);
        return next;
      });
    }
  }, [isError, isFetching, isFetchingNextPage, scopeKey]);

  /** When recovery removes the ErrorCard holding focus, restore focus to the list host
   *  so keyboard users continue at the results instead of jumping back to document.body. */
  const previousErrorRef = useRef(isError);
  useEffect(() => {
    const recovered = previousErrorRef.current && !isError;
    previousErrorRef.current = isError;
    if (recovered && document.activeElement === document.body) {
      listHostRef.current?.focus();
    }
  }, [isError]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [deferredSearch, sortBy]);

  useEffect(() => {
    if (askedToCreate) {
      setIsCreating(true);
    }
  }, [askedToCreate]);

  const handleCreateDialogChange = (open: boolean) => {
    setIsCreating(open);
    if (!open && askedToCreate) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('new');
      setSearchParams(nextParams, { replace: true });
    }
  };

  const openEditDialog = useCallback<ProjectDialogOpener>((project, triggerRef, closeMenu) => {
    setDialog({ kind: 'edit', project, open: true, triggerRef, closeMenu });
  }, []);

  const openDeleteDialog = useCallback<ProjectDialogOpener>((project, triggerRef, closeMenu) => {
    setDialog({ kind: 'delete', project, open: true, triggerRef, closeMenu });
  }, []);

  const handleDialogOpenChange = useCallback((open: boolean) => {
    if (open) {
      return;
    }
    const current = dialogRef.current;
    setDialog((prev) => (prev ? { ...prev, open: false } : null));
    current?.closeMenu();
    if (current?.kind === 'delete') {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          listHostRef.current?.focus();
        }
      });
    }
  }, []);

  const loadNextPage = useCallback(() => {
    if (hasNextPage !== true || isFetching || requestInFlightRef.current === scopeKey) {
      return;
    }
    const requestKey = scopeKey;
    requestInFlightRef.current = requestKey;
    /** `cancelRefetch: false` so a scroll burst coalesces into one request
     *  instead of each boundary hit restarting the page in flight. */
    void fetchNextPage({ cancelRefetch: false })
      .then((result) => {
        setFailedPageKeys((previous) => {
          if (result.isError === previous.has(requestKey)) {
            return previous;
          }
          const next = new Set(previous);
          if (result.isError) {
            next.add(requestKey);
          } else {
            next.delete(requestKey);
          }
          return next;
        });
      })
      .finally(() => {
        if (requestInFlightRef.current === requestKey) {
          requestInFlightRef.current = null;
        }
      });
  }, [fetchNextPage, hasNextPage, isFetching, scopeKey]);

  const handleRetry = useCallback(() => {
    if (projects.length > 0 && nextPageFailed) {
      loadNextPage();
      return;
    }
    void refetch();
  }, [loadNextPage, nextPageFailed, projects.length, refetch]);

  const errorStatus = isError ? getProjectErrorStatus(error) : undefined;
  const errorCard = (
    <ErrorCard
      message={
        errorStatus === 403
          ? localize('com_ui_projects_permission_error')
          : localize('com_ui_projects_load_error')
      }
      action={{
        label: localize('com_ui_retry'),
        onClick: handleRetry,
        disabled: isFetching,
        'aria-busy': isFetching,
      }}
    />
  );

  const showSkeleton = !isError && (isLoading || (isPreviousData && projects.length === 0));
  const showEmpty = !showSkeleton && !isError && !isSearchPending && projects.length === 0;
  const activeDialogProject = useMemo(
    () =>
      dialog ? (projects.find((item) => item._id === dialog.project._id) ?? dialog.project) : null,
    [dialog, projects],
  );

  const empty = deferredSearch ? (
    <NoMatches
      icon={ProjectIcon}
      message={localize('com_ui_no_matching_projects')}
      onClear={() => setSearch('')}
    />
  ) : (
    <EmptyState
      icon={ProjectIcon}
      title={localize('com_ui_no_projects')}
      description={canCreate ? localize('com_ui_add_first_project') : undefined}
      action={
        canCreate ? (
          <Button size="sm" onClick={() => setIsCreating(true)}>
            <Plus className="size-4" aria-hidden="true" />
            {localize('com_ui_new_project')}
          </Button>
        ) : undefined
      }
    />
  );

  const filter = (
    <FilterInput
      inputId={searchId}
      label={localize('com_ui_search_projects')}
      value={search}
      onChange={(event) => setSearch(event.target.value)}
      containerClassName="min-w-0 flex-1"
      className="min-w-0"
    />
  );
  const paging = {
    label: localize('com_ui_your_projects'),
    hasMore: hasNextPage === true && !isPreviousData && !isSearchPending,
    loading: isFetchingNextPage,
    disabled: isError || isFetching || nextPageFailed,
    onLoadMore: loadNextPage,
  };
  const items = projects.map((project) => (
    <ProjectItem
      key={project._id}
      project={project}
      locale={locale}
      showDescription={showDescription}
      active={project._id === activeId}
      onEdit={openEditDialog}
      onDelete={openDeleteDialog}
    />
  ));

  return (
    <section
      aria-labelledby={titleId}
      className={cn('flex h-full min-h-0 flex-col', !workspace && 'pt-2')}
    >
      <PanelHeader
        title={localize('com_ui_projects')}
        titleId={titleId}
        action={
          canCreate ? (
            <TooltipAnchor
              description={localize('com_ui_new_project')}
              side="bottom"
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label={localize('com_ui_new_project')}
                  onClick={() => setIsCreating(true)}
                >
                  <Plus className="size-4" aria-hidden="true" />
                </Button>
              }
            />
          ) : undefined
        }
        search={
          <div
            role="search"
            className="flex min-w-0 items-center gap-2 overflow-clip [overflow-clip-margin:0.25rem]"
          >
            <ProjectsSortMenu sortBy={sortBy} onSortChange={setSortBy} />
            {filter}
          </div>
        }
      />

      <ProjectCreateDialog
        open={isCreating && canCreate}
        onOpenChange={handleCreateDialogChange}
        onCreated={(project) => {
          const open = () => navigate(projectPath(project._id));
          /* Beside the chat an editor may hold unsaved edits, and a phone's drawer covers the
             page the new project opens on, as a row's click knows. */
          askBeforeLeaving(() => (workspace ? open() : reveal(open)));
        }}
      />

      {dialog?.kind === 'edit' && activeDialogProject != null ? (
        <ProjectEditDialog
          open={dialog.open}
          onOpenChange={handleDialogOpenChange}
          project={activeDialogProject}
          triggerRef={dialog.triggerRef}
        />
      ) : null}

      {dialog?.kind === 'delete' && activeDialogProject != null ? (
        <ProjectDeleteDialog
          open={dialog.open}
          onOpenChange={handleDialogOpenChange}
          project={activeDialogProject}
          triggerRef={dialog.triggerRef}
        />
      ) : null}

      <PanelContent
        ref={scrollRef}
        isLoading={showSkeleton}
        skeleton={<ProjectsSkeleton />}
        className={workspace ? undefined : 'px-3 pb-3'}
      >
        <div
          ref={listHostRef}
          tabIndex={-1}
          className="flex min-h-full min-w-0 flex-col focus-visible:outline-hidden"
        >
          {isError && projects.length === 0 && errorCard}
          {projects.length > 0 && (
            <>
              {workspace ? (
                <TileGrid {...paging}>{items}</TileGrid>
              ) : (
                <VirtualGrid {...paging} gap={1} estimateSize={32}>
                  {items}
                </VirtualGrid>
              )}
              {isError && <div className="mt-4">{errorCard}</div>}
            </>
          )}
          {showEmpty && empty}
        </div>
      </PanelContent>
    </section>
  );
}
