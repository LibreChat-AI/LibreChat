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
import { Ellipsis, Folder, FolderPlus, Pencil, Trash2 } from 'lucide-react';
import { Button, Skeleton, DropdownPopup, buttonVariants } from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { ProjectSort } from './ProjectsSortMenu';
import type { MenuItemProps } from '~/common';
import { formatProjectActivity, formatProjectCount, getProjectErrorStatus } from './format';
import { useGetStartupConfig, useProjectsInfiniteQuery } from '~/data-provider';
import { useLocalize, useProjectsAccess } from '~/hooks';
import { ErrorCard, VirtualGrid } from '~/components/ui';
import ProjectCreateDialog from './ProjectCreateDialog';
import ProjectDeleteDialog from './ProjectDeleteDialog';
import ProjectEditDialog from './ProjectEditDialog';
import ProjectsSortMenu from './ProjectsSortMenu';
import ProjectsNavBar from './ProjectsNavBar';
import { projectPath } from './links';
import { cn } from '~/utils';

/** Estimated height of a project card row (`min-h-[8.5rem]` + gap) before measurement. */
const PROJECT_CARD_ESTIMATE_HEIGHT = 152;

type ProjectDialogRequest = {
  kind: 'edit' | 'delete';
  project: TChatProject;
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement>;
  closeMenu: () => void;
};

type ProjectCardProps = {
  project: TChatProject;
  locale?: string;
  showDescription: boolean;
  onOpen: (projectId: string) => void;
  onEdit: (
    project: TChatProject,
    triggerRef: RefObject<HTMLButtonElement>,
    closeMenu: () => void,
  ) => void;
  onDelete: (
    project: TChatProject,
    triggerRef: RefObject<HTMLButtonElement>,
    closeMenu: () => void,
  ) => void;
};

const ProjectCard = memo(function ProjectCard({
  project,
  locale,
  showDescription,
  onOpen,
  onEdit,
  onDelete,
}: ProjectCardProps) {
  const localize = useLocalize();
  const menuId = useId();
  const editMenuRef = useRef<HTMLButtonElement>(null);
  const deleteMenuRef = useRef<HTMLButtonElement>(null);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setIsMenuOpen(false), []);
  const activity = formatProjectActivity(project, locale);
  const formattedCount = formatProjectCount(project.conversationCount, locale);
  const menuItems = useMemo<MenuItemProps[]>(
    () => [
      {
        id: `${menuId}-edit`,
        label: localize('com_ui_edit_project'),
        icon: <Pencil className="text-text-secondary size-4" aria-hidden="true" />,
        onClick: () => onEdit(project, editMenuRef, closeMenu),
        hideOnClick: false,
        ref: editMenuRef,
        render: (props) => <button {...props} />,
      },
      {
        id: `${menuId}-delete`,
        label: localize('com_ui_delete'),
        icon: <Trash2 className="text-text-secondary size-4" aria-hidden="true" />,
        onClick: () => onDelete(project, deleteMenuRef, closeMenu),
        hideOnClick: false,
        ref: deleteMenuRef,
        render: (props) => <button {...props} />,
      },
    ],
    [closeMenu, localize, menuId, onDelete, onEdit, project],
  );

  return (
    <article
      className={cn(
        'group/project border-border-light bg-surface-secondary relative flex h-full min-h-[8.5rem] max-w-full min-w-0 flex-col rounded-2xl border',
        'hover:border-border-medium hover:bg-surface-hover transition-colors duration-150 ease-out motion-reduce:transition-none',
        isMenuOpen && 'bg-surface-hover',
      )}
    >
      <Button
        type="button"
        variant="card"
        size="tile"
        className="min-h-[8.5rem] w-full max-w-full min-w-0 flex-1 flex-col items-stretch"
        onClick={() => onOpen(project._id)}
      >
        <span className="bg-surface-tertiary text-text-secondary group-hover/project:text-text-primary flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors">
          <Folder className="size-4" aria-hidden="true" />
        </span>
        <span className="text-text-primary mt-2.5 line-clamp-2 max-w-full min-w-0 text-sm font-semibold tracking-tight wrap-anywhere md:line-clamp-1">
          {project.name}
        </span>
        {showDescription && project.description ? (
          <span className="text-text-secondary mt-1 line-clamp-2 max-w-full min-w-0 text-sm leading-relaxed text-pretty wrap-anywhere">
            {project.description}
          </span>
        ) : null}
        <span className="text-text-secondary mt-auto flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pt-3 text-xs tabular-nums">
          <span className="whitespace-nowrap">
            {project.conversationCount === 1
              ? localize('com_ui_project_chat_count_single')
              : localize('com_ui_project_chat_count', {
                  replace: { count: formattedCount },
                })}
          </span>
          {activity ? (
            <span className="inline-flex items-center gap-2 whitespace-nowrap">
              <span aria-hidden="true">·</span>
              <time dateTime={activity.raw}>{activity.label}</time>
            </span>
          ) : null}
        </span>
      </Button>
      <div className="absolute inset-e-2 top-2">
        <DropdownPopup
          portal={true}
          focusLoop={true}
          unmountOnHide={true}
          menuId={menuId}
          isOpen={isMenuOpen}
          setIsOpen={setIsMenuOpen}
          className="z-[125]"
          minWidth="11rem"
          iconClassName="me-2 text-text-secondary"
          trigger={
            <Ariakit.MenuButton
              aria-label={localize('com_ui_more_options')}
              className={cn(
                buttonVariants({ variant: 'row-action', size: 'icon-sm' }),
                'text-text-secondary rounded-lg',
                isMenuOpen && 'bg-surface-hover-alt text-text-primary',
              )}
            >
              <Ellipsis className="h-4 w-4" aria-hidden="true" />
            </Ariakit.MenuButton>
          }
          items={menuItems}
        />
      </div>
    </article>
  );
});

ProjectCard.displayName = 'ProjectCard';

function ProjectGridSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" aria-hidden="true">
      {Array.from({ length: 6 }, (_, index) => (
        <div
          key={index}
          className="bg-surface-secondary flex min-h-[8.5rem] min-w-0 flex-col rounded-2xl p-4"
        >
          <Skeleton className="size-9 rounded-xl" />
          <Skeleton className="mt-3 h-5 w-2/3" />
          <Skeleton className="mt-2 h-4 w-full" />
          <Skeleton className="mt-auto h-3 w-24" />
        </div>
      ))}
    </div>
  );
}

export default function ProjectsView() {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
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
  const scrollRef = useRef<HTMLElement | null>(null);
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

  const openProject = useCallback(
    (projectId: string) => {
      navigate(projectPath(projectId));
    },
    [navigate],
  );

  const openEditDialog = useCallback(
    (project: TChatProject, triggerRef: RefObject<HTMLButtonElement>, closeMenu: () => void) => {
      setDialog({ kind: 'edit', project, open: true, triggerRef, closeMenu });
    },
    [],
  );

  const openDeleteDialog = useCallback(
    (project: TChatProject, triggerRef: RefObject<HTMLButtonElement>, closeMenu: () => void) => {
      setDialog({ kind: 'delete', project, open: true, triggerRef, closeMenu });
    },
    [],
  );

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
  const errorMessage =
    errorStatus === 403
      ? localize('com_ui_projects_permission_error')
      : localize('com_ui_projects_load_error');

  const showSkeleton = !isError && (isLoading || (isPreviousData && projects.length === 0));
  const showEmpty = !showSkeleton && !isError && !isSearchPending && projects.length === 0;
  const activeDialogProject = useMemo(
    () =>
      dialog ? (projects.find((item) => item._id === dialog.project._id) ?? dialog.project) : null,
    [dialog, projects],
  );

  return (
    <main
      ref={scrollRef}
      className="bg-surface-primary-alt text-text-primary flex h-full min-h-0 flex-col overflow-auto"
    >
      <ProjectsNavBar
        onCreate={canCreate ? () => setIsCreating(true) : undefined}
        search={search}
        onSearchChange={setSearch}
      />

      <div className="flex w-full min-w-0 flex-1 flex-col px-4 pt-3 pb-10 md:px-6 md:pt-4">
        <div className="flex min-h-8 flex-wrap items-center justify-between gap-3">
          <h2 className="text-text-primary text-sm font-medium">
            {localize('com_ui_your_projects')}
          </h2>
          {!showSkeleton && projects.length > 0 ? (
            <ProjectsSortMenu sortBy={sortBy} onSortChange={setSortBy} />
          ) : null}
        </div>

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

        <div
          ref={listHostRef}
          tabIndex={-1}
          className="mt-4 flex min-w-0 flex-1 flex-col focus-visible:outline-hidden"
        >
          {showSkeleton && <ProjectGridSkeleton />}

          {!showSkeleton && isError && projects.length === 0 && (
            <ErrorCard
              message={errorMessage}
              action={{
                label: localize('com_ui_retry'),
                onClick: handleRetry,
                disabled: isFetching,
                'aria-busy': isFetching,
              }}
            />
          )}

          {!showSkeleton && projects.length > 0 && (
            <>
              <VirtualGrid
                label={localize('com_ui_your_projects')}
                tiles={true}
                gap={3}
                estimateSize={PROJECT_CARD_ESTIMATE_HEIGHT}
                hasMore={hasNextPage === true && !isPreviousData && !isSearchPending}
                loading={isFetchingNextPage}
                disabled={isError || isFetching || nextPageFailed}
                onLoadMore={loadNextPage}
              >
                {projects.map((project) => (
                  <ProjectCard
                    key={project._id}
                    project={project}
                    locale={locale}
                    showDescription={showDescription}
                    onOpen={openProject}
                    onEdit={openEditDialog}
                    onDelete={openDeleteDialog}
                  />
                ))}
              </VirtualGrid>
              {isError && (
                <ErrorCard
                  className="mt-4"
                  message={errorMessage}
                  action={{
                    label: localize('com_ui_retry'),
                    onClick: handleRetry,
                    disabled: isFetching,
                    'aria-busy': isFetching,
                  }}
                />
              )}
            </>
          )}

          {showEmpty && (
            <div className="bg-surface-secondary flex flex-1 flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
              <span className="bg-surface-tertiary text-text-secondary flex h-14 w-14 items-center justify-center rounded-2xl">
                <FolderPlus className="h-7 w-7" aria-hidden="true" />
              </span>
              <h3 className="text-text-primary mt-4 text-base font-semibold text-balance">
                {deferredSearch
                  ? localize('com_ui_no_matching_projects')
                  : localize('com_ui_no_projects')}
              </h3>
              {!deferredSearch && canCreate ? (
                <>
                  <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
                    {localize('com_ui_add_first_project')}
                  </p>
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    className="mt-5"
                    onClick={() => setIsCreating(true)}
                  >
                    <FolderPlus className="size-theme-icon" aria-hidden="true" />
                    {localize('com_ui_new_project')}
                  </Button>
                </>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
