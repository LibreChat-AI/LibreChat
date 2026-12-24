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
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  Skeleton,
  EmptyState,
  FilterInput,
  TooltipAnchor,
  labelVariants,
} from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ProjectSort } from './ProjectsSortMenu';
import type { TranslationKeys } from '~/hooks';
import {
  formatProjectRelativeDate,
  formatSharedBy,
  getProjectErrorStatus,
  groupProjectsByDate,
  resolveProjectSortTimestamp,
} from './format';
import {
  ErrorCard,
  GridHeading,
  PanelContent,
  PanelHeader,
  Refresh,
  VirtualGrid,
  useRefresh,
} from '~/components/ui';
import { isSharedProject, listedProjects } from '~/data-provider/Projects/lists';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useProjectsInfiniteQuery } from '~/data-provider';
import ProjectRow, { ProjectListRow } from './ProjectRow';
import { useLocalize, useProjectsAccess } from '~/hooks';
import { projectIdFromPath, projectPath } from './links';
import WorkspaceTabs from '~/components/Workspace/Tabs';
import ProjectCreateDialog from './ProjectCreateDialog';
import useRevealChat from '~/hooks/Nav/useRevealChat';
import ProjectWorkspace from './ProjectWorkspace';
import ProjectsSortMenu from './ProjectsSortMenu';
import { useRelativeClock } from './clock';
import { ProjectIcon } from './icon';
import { cn } from '~/utils';

type ProjectsTab = 'all' | 'mine' | 'shared';

type ProjectItemProps = {
  project: TChatProject;
  locale?: string;
  sortBy: ProjectSort;
  active: boolean;
  now: Date;
  onSelect: (id: string) => void;
};

/** A flat row on `/workspace/projects`, or a compact row in the side panel. */
const ProjectItem = memo(function ProjectItem({
  project,
  locale,
  sortBy,
  active,
  now,
  onSelect,
}: ProjectItemProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const shared = isSharedProject(project);
  const activity = shared
    ? null
    : formatProjectRelativeDate(resolveProjectSortTimestamp(project, sortBy), {
        locale,
        now,
        justNowLabel: localize('com_ui_just_now'),
        yesterdayLabel: localize('com_ui_date_yesterday'),
      });
  if (workspace) return <ProjectListRow project={project} activity={activity} />;
  return (
    <ProjectRow
      project={project}
      activity={activity}
      sharedBy={shared ? formatSharedBy(localize, project.owner) : undefined}
      active={active}
      onSelect={onSelect}
    />
  );
});

const SKELETON_ROWS_PAGE = 9;
const SKELETON_GROUPS_PANEL = [4, 3];

/** Mirrors the list: one-line rows with a trailing date on the page, or date-grouped compact rows
 *  with trailing dates in the side panel. */
function ProjectsSkeleton() {
  const workspace = useWorkspace();
  if (!workspace) {
    return (
      <div className="flex flex-col gap-4" aria-hidden="true">
        {SKELETON_GROUPS_PANEL.map((count, groupIndex) => (
          <div key={groupIndex} className="flex flex-col gap-1">
            <div className="px-2.5 pt-1 pb-1">
              <Skeleton className="h-3 w-16 rounded" />
            </div>
            {Array.from({ length: count }, (_, index) => (
              <div key={index} className="flex items-center gap-2.5 px-2.5 py-1.5">
                <Skeleton className="size-4 shrink-0 rounded" />
                <Skeleton className="h-3.5 flex-1 rounded" />
                <Skeleton className="h-3 w-14 shrink-0 rounded" />
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-px" aria-hidden="true">
      {Array.from({ length: SKELETON_ROWS_PAGE }, (_, index) => (
        <div key={index} className="flex h-11 items-center gap-3 px-3">
          <Skeleton className="h-3.5 w-48 max-w-[60%] rounded" />
          <Skeleton className="ms-auto h-3 w-14 shrink-0 rounded" />
        </div>
      ))}
    </div>
  );
}

/** The projects section. On `/workspace/projects`, search, sort and create sit in the page bar
 *  above date-grouped flat rows; in the side panel the same header heads compact date-grouped rows. */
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
  const openChat = useCallback(
    (start: () => void) => askBeforeLeaving(() => reveal(start)),
    [askBeforeLeaving, reveal],
  );
  const [searchParams, setSearchParams] = useSearchParams();
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<ProjectSort>('lastConversationAt');
  const [tab, setTab] = useState<ProjectsTab>('all');
  /** `?new=1` belongs to the page: the panel beside it must not open a second dialog. */
  const askedToCreate = workspace && searchParams.get('new') === '1';
  const [isCreating, setIsCreating] = useState(askedToCreate);
  const { canCreate } = useProjectsAccess();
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

  /** Shared projects follow the person's own, whose next page comes in between. */
  const shown: ProjectsTab = workspace ? tab : 'all';
  const projects = useMemo(() => {
    const own: TChatProject[] = [];
    const shared: TChatProject[] = [];
    for (const project of listedProjects(data)) {
      (isSharedProject(project) ? shared : own).push(project);
    }
    if (shown === 'shared') {
      return shared;
    }
    return shown === 'mine' ? own : [...own, ...shared];
  }, [data, shown]);
  /** Every shared project came with the first page, or as many as the server lists. */
  const sharedCount = useMemo(() => projects.filter(isSharedProject).length, [projects]);
  const isSharedCut = sharedCount > 0 && data?.pages[0]?.moreShared === true;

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

  const retry = useRefresh(
    {
      isError,
      isFetching,
      refetch: handleRetry,
    },
    scopeKey,
  );
  const showError = retry.failed;

  /** When recovery removes the ErrorCard holding focus, restore focus to the list host
   *  so keyboard users continue at the results instead of jumping back to document.body. */
  const previousErrorRef = useRef(showError);
  useEffect(() => {
    const recovered = previousErrorRef.current && !showError;
    previousErrorRef.current = showError;
    if (recovered && document.activeElement === document.body) {
      listHostRef.current?.focus();
    }
  }, [showError]);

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

  const errorStatus = showError ? getProjectErrorStatus(error) : undefined;
  const errorCard = (
    <ErrorCard
      message={
        errorStatus === 403
          ? localize('com_ui_projects_permission_error')
          : localize('com_ui_projects_load_error')
      }
      action={{
        label: (
          <>
            <Refresh spinning={retry.busy} />
            {localize('com_ui_retry')}
          </>
        ),
        onClick: retry.run,
        disabled: retry.busy,
        'aria-busy': retry.busy,
      }}
    />
  );

  const showSkeleton = !showError && (isLoading || (isPreviousData && projects.length === 0));
  const showEmpty = !showSkeleton && !showError && !isSearchPending && projects.length === 0;
  const showSearch = !(showEmpty && search === '' && deferredSearch === '');

  const empty = deferredSearch ? (
    <EmptyState
      icon={ProjectIcon}
      title={localize('com_ui_no_results_found')}
      description={localize('com_ui_no_matching_projects')}
    />
  ) : (
    <EmptyState
      icon={ProjectIcon}
      title={localize(shown === 'shared' ? 'com_ui_project_none_shared' : 'com_ui_no_projects')}
    />
  );

  const filter = (
    <FilterInput
      inputId={searchId}
      label={localize('com_ui_search_projects')}
      value={search}
      onChange={(event) => setSearch(event.target.value)}
      resultCount={
        isSearchPending || showSkeleton || showError || isPreviousData ? undefined : projects.length
      }
      hasMoreResults={(hasNextPage === true && shown !== 'shared') || isSharedCut}
      containerClassName="min-w-0 flex-1"
      className="min-w-0"
      size={workspace ? 'default' : 'sm'}
    />
  );
  const paging = {
    label: localize('com_ui_your_projects'),
    hasMore: hasNextPage === true && shown !== 'shared' && !isPreviousData && !isSearchPending,
    tailRows: sharedCount,
    loading: isFetchingNextPage,
    disabled: showError || isFetching || nextPageFailed,
    onLoadMore: loadNextPage,
  };

  const projectTimestamps = useMemo(
    () => projects.map((project) => resolveProjectSortTimestamp(project, sortBy)),
    [projects, sortBy],
  );
  const now = useRelativeClock(projectTimestamps);

  const listChildren = useMemo(() => {
    const renderItem = (project: TChatProject) => (
      <ProjectItem
        key={project._id}
        project={project}
        locale={locale}
        sortBy={sortBy}
        active={project._id === activeId}
        now={now}
        onSelect={setSelected}
      />
    );
    /* The page lists flat rows that carry their own date; the panel groups them by date. */
    if (workspace || sortBy === 'name') {
      return projects.map(renderItem);
    }
    const shared = projects.filter(isSharedProject);
    const groups: { key: TranslationKeys; projects: TChatProject[] }[] = groupProjectsByDate(
      projects.filter((project) => !isSharedProject(project)),
      sortBy,
      now,
    );
    if (shared.length > 0) {
      groups.push({ key: 'com_ui_project_shared_with_you', projects: shared });
    }
    return groups.flatMap((group, groupIndex) => [
      <GridHeading key={`heading-${group.key}`}>
        <h2
          className={cn(
            labelVariants({ variant: 'section' }),
            'px-2.5 pb-1',
            groupIndex === 0 ? 'pt-1' : 'pt-4',
          )}
        >
          {localize(group.key)}
        </h2>
      </GridHeading>,
      ...group.projects.map(renderItem),
    ]);
  }, [activeId, locale, localize, now, projects, sortBy, workspace]);

  if (!workspace && selected != null) {
    return (
      <div className="flex h-full min-h-0 flex-col px-3 pt-2">
        <ProjectWorkspace
          key={selected}
          panel={{ projectId: selected, openChat, onBack: () => setSelected(null) }}
        />
      </div>
    );
  }

  let action: ReactNode;
  if (canCreate && workspace) {
    action = (
      <Button onClick={() => setIsCreating(true)}>
        <Plus className="size-4" aria-hidden="true" />
        {localize('com_ui_new_project')}
      </Button>
    );
  } else if (canCreate) {
    action = (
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
    );
  }

  const list = (
    <PanelContent
      ref={scrollRef}
      isLoading={showSkeleton}
      skeleton={<ProjectsSkeleton />}
      /* On the page rows reach past the column by their own inset, so their names line up
       with the page's name and their hover reaches beyond it. */
      className={workspace ? '-mx-3' : 'px-3 pb-3'}
    >
      <div
        ref={listHostRef}
        tabIndex={-1}
        className="flex min-h-full min-w-0 flex-col focus-visible:outline-hidden"
      >
        {showError && projects.length === 0 && (
          <div className="mx-auto flex w-full max-w-md flex-1 items-center justify-center">
            {errorCard}
          </div>
        )}
        {projects.length > 0 && (
          <>
            <VirtualGrid {...paging} gap={1} estimateSize={workspace ? 45 : 36}>
              {listChildren}
            </VirtualGrid>
            {isSharedCut && (
              <p className={cn('text-text-secondary py-3 text-xs', workspace ? 'px-3' : 'px-2.5')}>
                {localize('com_ui_project_shared_cut', { 0: String(sharedCount) })}
              </p>
            )}
            {showError && <div className="mt-4">{errorCard}</div>}
          </>
        )}
        {showEmpty && empty}
      </div>
    </PanelContent>
  );

  return (
    <section
      aria-labelledby={titleId}
      className={cn('flex h-full min-h-0 flex-col', !workspace && 'pt-2')}
    >
      <PanelHeader
        title={localize('com_ui_projects')}
        titleId={titleId}
        action={action}
        search={
          showSearch ? (
            <div
              role="search"
              className="flex min-w-0 items-center gap-2 overflow-clip [overflow-clip-margin:0.25rem]"
            >
              <ProjectsSortMenu sortBy={sortBy} onSortChange={setSortBy} />
              {filter}
            </div>
          ) : undefined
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

      {workspace ? (
        <WorkspaceTabs
          label={localize('com_ui_projects')}
          tabs={[
            { id: 'all', label: localize('com_ui_all_proper') },
            { id: 'mine', label: localize('com_ui_mine') },
            { id: 'shared', label: localize('com_ui_project_shared_with_you') },
          ]}
          selected={tab}
          onSelect={setTab}
        >
          {list}
        </WorkspaceTabs>
      ) : (
        list
      )}
    </section>
  );
}
