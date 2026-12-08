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
import * as Ariakit from '@ariakit/react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowUpDown, Ellipsis, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  Button,
  Dropdown,
  Skeleton,
  EmptyState,
  FilterInput,
  DropdownPopup,
  TooltipAnchor,
  buttonVariants,
} from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { MenuItemProps } from '~/common';
import { formatProjectActivity, formatProjectCount, getProjectErrorStatus } from './format';
import { ErrorCard, NoMatches, PanelContent, PanelHeader } from '~/components/ui';
import { useGetStartupConfig, useProjectsInfiniteQuery } from '~/data-provider';
import { TileGrid, Tile } from '~/components/Workspace/Tile';
import { useLocalize, useProjectsAccess } from '~/hooks';
import ProjectCreateDialog from './ProjectCreateDialog';
import ProjectDeleteDialog from './ProjectDeleteDialog';
import ProjectEditDialog from './ProjectEditDialog';
import { projectPath } from './links';
import { ProjectIcon } from './icon';
import { cn } from '~/utils';

export type ProjectSort = 'name' | 'createdAt' | 'lastConversationAt';

type ProjectDialogRequest = {
  kind: 'edit' | 'delete';
  project: TChatProject;
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement>;
  closeMenu: () => void;
};

type ProjectDialogOpener = (
  project: TChatProject,
  triggerRef: RefObject<HTMLButtonElement>,
  closeMenu: () => void,
) => void;

/** Edit and delete for one project. The dialogs live with the list, so a menu only asks. */
function ProjectActions({
  project,
  onEdit,
  onDelete,
}: {
  project: TChatProject;
  onEdit: ProjectDialogOpener;
  onDelete: ProjectDialogOpener;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const editRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const closeMenu = useCallback(() => setOpen(false), []);
  const items = useMemo<MenuItemProps[]>(
    () => [
      {
        id: `${menuId}-edit`,
        label: localize('com_ui_edit_project'),
        icon: <Pencil className="text-text-secondary size-4" aria-hidden="true" />,
        onClick: () => onEdit(project, editRef, closeMenu),
        hideOnClick: false,
        ref: editRef,
        render: (props) => <button {...props} />,
      },
      {
        id: `${menuId}-delete`,
        label: localize('com_ui_delete'),
        icon: <Trash2 className="text-text-secondary size-4" aria-hidden="true" />,
        onClick: () => onDelete(project, deleteRef, closeMenu),
        hideOnClick: false,
        ref: deleteRef,
        render: (props) => <button {...props} />,
      },
    ],
    [closeMenu, localize, menuId, onDelete, onEdit, project],
  );
  return (
    <DropdownPopup
      portal={true}
      focusLoop={true}
      unmountOnHide={true}
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      className="z-[125]"
      minWidth="11rem"
      trigger={
        <Ariakit.MenuButton
          aria-label={localize('com_ui_more_options')}
          className={cn(
            buttonVariants({ variant: 'row-action', size: 'icon-sm' }),
            open && 'bg-surface-hover-alt text-text-primary',
          )}
        >
          <Ellipsis className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
      items={items}
    />
  );
}

const ProjectTile = memo(function ProjectTile({
  project,
  locale,
  showDescription,
  onEdit,
  onDelete,
}: {
  project: TChatProject;
  locale?: string;
  showDescription: boolean;
  onEdit: ProjectDialogOpener;
  onDelete: ProjectDialogOpener;
}) {
  const localize = useLocalize();
  const activity = formatProjectActivity(project, locale);
  const count =
    project.conversationCount === 1
      ? localize('com_ui_project_chat_count_single')
      : localize('com_ui_project_chat_count', {
          replace: { count: formatProjectCount(project.conversationCount, locale) },
        });
  return (
    <Tile
      icon={ProjectIcon}
      title={project.name}
      description={showDescription ? project.description || undefined : undefined}
      to={projectPath(project._id)}
      meta={
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 tabular-nums">
          <span className="whitespace-nowrap">{count}</span>
          {activity ? (
            <span className="inline-flex items-center gap-2 whitespace-nowrap">
              <span aria-hidden="true">·</span>
              <time dateTime={activity.raw}>{activity.label}</time>
            </span>
          ) : null}
        </span>
      }
      actionsGutter="pe-10"
      actions={<ProjectActions project={project} onEdit={onEdit} onDelete={onDelete} />}
    />
  );
});

/** Mirrors the grid: the tile's mark, name, description and meta line. */
function ProjectsSkeleton() {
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

/** The projects section: search, sort and create in the page bar, the projects as tiles. */
export default function ProjectsView() {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const titleId = useId();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<ProjectSort>('lastConversationAt');
  const [isCreating, setIsCreating] = useState(searchParams.get('new') === '1');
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
    if (searchParams.get('new') === '1') {
      setIsCreating(true);
    }
  }, [searchParams]);

  const handleCreateDialogChange = (open: boolean) => {
    setIsCreating(open);
    if (!open && searchParams.get('new') === '1') {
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

  const sortOptions = useMemo(
    () => [
      { value: 'lastConversationAt', label: localize('com_ui_latest_activity') },
      { value: 'createdAt', label: localize('com_ui_sort_created') },
      { value: 'name', label: localize('com_ui_name') },
    ],
    [localize],
  );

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

  return (
    <section aria-labelledby={titleId} className="flex h-full min-h-0 flex-col">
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
          <div role="search" className="flex items-center gap-2">
            <Dropdown
              value={sortBy}
              onChange={(value) => setSortBy(value as ProjectSort)}
              options={sortOptions}
              className="shrink-0 [&>button]:size-9"
              shape="default"
              icon={<ArrowUpDown className="h-4 w-4" />}
              ariaLabel={localize('com_ui_sort_projects_by')}
              iconOnly
            />
            <FilterInput
              inputId="projects-search"
              label={localize('com_ui_search_projects')}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              containerClassName="flex-1"
            />
          </div>
        }
      />

      <ProjectCreateDialog
        open={isCreating && canCreate}
        onOpenChange={handleCreateDialogChange}
        onCreated={(project) => navigate(projectPath(project._id))}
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

      <PanelContent ref={scrollRef} isLoading={showSkeleton} skeleton={<ProjectsSkeleton />}>
        <div
          ref={listHostRef}
          tabIndex={-1}
          className="flex min-h-full min-w-0 flex-col focus-visible:outline-hidden"
        >
          {isError && projects.length === 0 && errorCard}
          {projects.length > 0 && (
            <>
              <TileGrid
                label={localize('com_ui_your_projects')}
                hasMore={hasNextPage === true && !isPreviousData && !isSearchPending}
                loading={isFetchingNextPage}
                disabled={isError || isFetching || nextPageFailed}
                onLoadMore={loadNextPage}
              >
                {projects.map((project) => (
                  <ProjectTile
                    key={project._id}
                    project={project}
                    locale={locale}
                    showDescription={showDescription}
                    onEdit={openEditDialog}
                    onDelete={openDeleteDialog}
                  />
                ))}
              </TileGrid>
              {isError && <div className="mt-4">{errorCard}</div>}
            </>
          )}
          {showEmpty && empty}
        </div>
      </PanelContent>
    </section>
  );
}
