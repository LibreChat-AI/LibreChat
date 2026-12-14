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
import { useAtomValue } from 'jotai';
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
import type { ProjectSort } from './ProjectsSortMenu';
import {
  formatProjectCount,
  formatProjectRelativeDate,
  getProjectErrorStatus,
  groupProjectsByDate,
  resolveProjectSortTimestamp,
} from './format';
import {
  ErrorCard,
  GridHeading,
  NoMatches,
  PanelContent,
  PanelHeader,
  Refresh,
  VirtualGrid,
  useRefresh,
} from '~/components/ui';
import { localDayStartAtom, useFreshLocalDay } from '~/components/Conversations/facets';
import { useGetStartupConfig, useProjectsInfiniteQuery } from '~/data-provider';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import { useWorkspace } from '~/components/Workspace/presentation';
import ProjectRow, { ProjectListRow } from './ProjectRow';
import { useLocalize, useProjectsAccess } from '~/hooks';
import { projectIdFromPath, projectPath } from './links';
import ProjectCreateDialog from './ProjectCreateDialog';
import useRevealChat from '~/hooks/Nav/useRevealChat';
import ProjectsSortMenu from './ProjectsSortMenu';
import { ProjectIcon } from './icon';
import { cn } from '~/utils';

type ProjectItemProps = {
  project: TChatProject;
  locale?: string;
  sortBy: ProjectSort;
  showDescription: boolean;
  active: boolean;
  now: Date;
};

/** A flat row on `/workspace/projects`, or a compact row in the side panel. */
const ProjectItem = memo(function ProjectItem({
  project,
  locale,
  sortBy,
  showDescription,
  active,
  now,
}: ProjectItemProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const formattedCount = formatProjectCount(project.conversationCount, locale);
  const count =
    project.conversationCount === 1
      ? localize('com_ui_project_chat_count_single')
      : localize('com_ui_project_chat_count', {
          replace: { count: formattedCount },
        });
  if (!workspace) {
    return (
      <ProjectRow project={project} compactCount={formattedCount} count={count} active={active} />
    );
  }
  const activity = formatProjectRelativeDate(resolveProjectSortTimestamp(project, sortBy), {
    locale,
    now,
    justNowLabel: localize('com_ui_just_now'),
    yesterdayLabel: localize('com_ui_date_yesterday'),
  });
  return (
    <ProjectListRow
      project={project}
      count={count}
      description={showDescription ? project.description : undefined}
      activity={activity}
    />
  );
});

const SKELETON_GROUPS_PAGE = [6, 3];
const SKELETON_GROUPS_PANEL = [4, 3];

/** Mirrors the grouped flat list: section headers plus icon, two text bars and a date bar on the
 *  page, or compact rows with trailing count bars in the side panel. */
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
                <Skeleton className="h-3 w-5 shrink-0 rounded" />
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-5" aria-hidden="true">
      {SKELETON_GROUPS_PAGE.map((count, groupIndex) => (
        <div key={groupIndex} className="flex flex-col">
          <div className="px-2 pt-1 pb-2">
            <Skeleton className={cn('h-3 rounded', groupIndex === 0 ? 'w-14' : 'w-24')} />
          </div>
          {Array.from({ length: count }, (_, index) => (
            <div
              key={index}
              className="border-border-light flex items-center gap-3 border-b px-2 py-3"
            >
              <Skeleton className="size-4 shrink-0 rounded" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton className="h-3.5 w-44 max-w-[60%] rounded" />
                <Skeleton className="h-3 w-72 max-w-[85%] rounded" />
              </div>
              <Skeleton className="h-3 w-12 shrink-0 rounded" />
            </div>
          ))}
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
  useFreshLocalDay();
  const dayStart = useAtomValue(localDayStartAtom);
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
    <NoMatches
      icon={ProjectIcon}
      message={localize('com_ui_no_matching_projects')}
      onClear={() => setSearch('')}
    />
  ) : (
    <EmptyState
      icon={ProjectIcon}
      title={localize('com_ui_no_projects')}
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
    disabled: showError || isFetching || nextPageFailed,
    onLoadMore: loadNextPage,
  };

  const listChildren = useMemo(() => {
    const now = new Date(Math.max(dayStart, Date.now()));
    const groupSpacing = workspace ? 'pt-5' : 'pt-4';
    const renderItem = (project: TChatProject) => (
      <ProjectItem
        key={project._id}
        project={project}
        locale={locale}
        sortBy={sortBy}
        showDescription={showDescription}
        active={project._id === activeId}
        now={now}
      />
    );
    if (sortBy === 'name') {
      return projects.map(renderItem);
    }
    const groups = groupProjectsByDate(projects, sortBy, now);
    return groups.flatMap((group, groupIndex) => [
      <GridHeading key={`heading-${group.key}`}>
        <h2
          className={cn(
            labelVariants({ variant: 'section' }),
            workspace ? 'px-2 pb-1.5' : 'px-2.5 pb-1',
            groupIndex === 0 ? 'pt-1' : groupSpacing,
          )}
        >
          {localize(group.key)}
        </h2>
      </GridHeading>,
      ...group.projects.map(renderItem),
    ]);
  }, [activeId, dayStart, locale, localize, projects, showDescription, sortBy, workspace]);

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
          {showError && projects.length === 0 && (
            <div className="mx-auto flex w-full max-w-md flex-1 items-center justify-center">
              {errorCard}
            </div>
          )}
          {projects.length > 0 && (
            <>
              <VirtualGrid {...paging} gap={1} estimateSize={workspace ? 62 : 36}>
                {listChildren}
              </VirtualGrid>
              {showError && <div className="mt-4">{errorCard}</div>}
            </>
          )}
          {showEmpty && empty}
        </div>
      </PanelContent>
    </section>
  );
}
