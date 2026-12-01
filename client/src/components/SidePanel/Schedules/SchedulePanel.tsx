import { useState, type ReactNode, useId } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CalendarClock, LayoutList, Plus } from 'lucide-react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { Button, EmptyState, FilterInput, Spinner, TooltipAnchor } from '@librechat/client';
import { PanelContent, PanelHeader, UsageRing, VirtualGrid } from '~/components/ui';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useChatProjectNames } from './useScheduleProjects';
import ScheduleCardSkeleton from './ScheduleCardSkeleton';
import { TileGrid } from '~/components/Workspace/Tile';
import ScheduleEmptyState from './ScheduleEmptyState';
import Back from '~/components/Workspace/Page/Back';
import { useSchedulesQuery } from '~/data-provider';
import { useLocalize, useHasAccess } from '~/hooks';
import ScheduleDialog from './ScheduleDialog';
import SchedulePage from './SchedulePage';
import ScheduleTile from './ScheduleTile';
import ScheduleCard from './ScheduleCard';
import useRunSync from './useRunSync';
import { cn } from '~/utils';

const NEW_SCHEDULE = 'new';

export default function SchedulePanel() {
  const localize = useLocalize();
  const headingId = useId();
  const { data, dataUpdatedAt, isLoading, isError, refetch } = useSchedulesQuery();
  /** The cards refresh themselves from this query; the sidebar cannot, so the
   *  chat a run just produced is read out of the same poll. */
  useRunSync(data?.schedules, dataUpdatedAt);
  const [createOpen, setCreateOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [params, setParams] = useSearchParams();
  const workspace = useWorkspace();

  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });

  const allSchedules = data?.schedules ?? [];
  /** Filtering is client-side because the panel already holds every schedule the
   *  limit allows; a query per keystroke would buy nothing. */
  const query = searchQuery.trim().toLowerCase();
  const schedules =
    query.length > 0
      ? allSchedules.filter((schedule) => schedule.name.toLowerCase().includes(query))
      : allSchedules;
  /** ONE lookup for the whole list. Resolving a name inside each card would re-walk
   *  every loaded project per card, per render. Skipped entirely until some schedule
   *  actually has a scope, so an unscoped panel issues no project request at all. */
  const projectNames = useChatProjectNames(
    schedules.some((schedule) => schedule.chatProjectId != null),
  );
  const maxPerUser = data?.limits.maxPerUser;
  const atLimit = maxPerUser !== undefined && allSchedules.length >= maxPerUser;
  const consentEnabled = data?.limits.mcpConsent === true;
  const canCreate = hasCreateAccess && !atLimit;
  // The raw id is a poor label but an honest one: it only shows for a project outside the
  // loaded pages, and beats claiming no scope.
  const projectNameOf = (chatProjectId?: string | null) =>
    chatProjectId != null ? (projectNames.get(chatProjectId) ?? chatProjectId) : null;

  /** On the page a schedule is a page of its own, named in the address so Back leaves it. */
  const selected = workspace ? params.get('schedule') : null;
  const open = (id: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id == null) {
          next.delete('schedule');
        } else {
          next.set('schedule', id);
        }
        return next;
      },
      { replace: false },
    );
  const create = () => (workspace ? open(NEW_SCHEDULE) : setCreateOpen(true));

  if (workspace && selected != null) {
    const stored =
      selected === NEW_SCHEDULE ? undefined : allSchedules.find((s) => s.id === selected);
    const missing = selected !== NEW_SCHEDULE && !isLoading && stored == null;
    const denied = selected === NEW_SCHEDULE && !hasCreateAccess;
    if (isLoading) {
      return (
        <div role="status" className="flex justify-center py-10">
          <Spinner />
          <span className="sr-only">{localize('com_ui_loading')}</span>
        </div>
      );
    }
    /* Only a failed first load replaces the editor: a background refresh that fails while the
       list is cached must not unmount a draft being typed. */
    const loadFailed = isError && data == null;
    if (loadFailed || missing || denied) {
      return (
        <section data-workspace-wide="" className="flex h-full min-h-0 flex-col">
          <Back
            parent={localize('com_ui_schedules')}
            backLabel={localize('com_ui_schedule_back')}
            name={localize(loadFailed ? 'com_ui_schedules_error' : 'com_ui_schedule_not_found')}
            unsaved={false}
            onLeave={() => open(null)}
            onSaveAndLeave={(leave) => leave()}
          />
          {loadFailed ? (
            <div className="p-4">
              <ScheduleEmptyState isError onRetry={() => refetch()} />
            </div>
          ) : (
            <EmptyState
              icon={CalendarClock}
              title={localize(denied ? 'com_ui_no_read_access' : 'com_ui_schedule_not_found')}
              description={denied ? undefined : localize('com_ui_schedule_not_found_description')}
            />
          )}
        </section>
      );
    }
    return (
      <SchedulePage
        key={selected}
        schedule={stored}
        consentEnabled={consentEnabled}
        onLeave={() => open(null)}
      />
    );
  }

  let filterAnnouncement = '';
  if (query.length > 0 && !isLoading && !isError) {
    filterAnnouncement =
      schedules.length === 1
        ? localize('com_ui_search_result_count', { count: schedules.length })
        : localize('com_ui_search_results_count', { count: schedules.length });
  }
  /** A page has the height to center its empty state; a sidebar keeps it under the search. */
  const emptyClassName = workspace ? 'min-h-full' : undefined;
  let panelContent: ReactNode;

  if (isError) {
    panelContent = <ScheduleEmptyState isError onRetry={() => refetch()} />;
  } else if (schedules.length === 0) {
    panelContent = (
      <ScheduleEmptyState
        canCreate={canCreate}
        isFiltered={query.length > 0}
        onClearFilter={() => setSearchQuery('')}
        className={emptyClassName}
        onCreate={workspace ? create : undefined}
      />
    );
  } else if (workspace) {
    panelContent = (
      <TileGrid label={localize('com_ui_schedules')}>
        {schedules.map((schedule) => (
          <ScheduleTile
            key={schedule.id}
            schedule={schedule}
            projectName={projectNameOf(schedule.chatProjectId)}
            onOpen={() => open(schedule.id)}
          />
        ))}
      </TileGrid>
    );
  } else {
    panelContent = (
      <VirtualGrid label={localize('com_ui_schedules')} gap={2} estimateSize={96}>
        {schedules.map((schedule) => (
          <ScheduleCard
            key={schedule.id}
            schedule={schedule}
            consentEnabled={consentEnabled}
            projectName={projectNameOf(schedule.chatProjectId)}
          />
        ))}
      </VirtualGrid>
    );
  }

  const usage =
    !isLoading && !isError && maxPerUser !== undefined ? (
      <UsageRing
        ratio={maxPerUser > 0 ? allSchedules.length / maxPerUser : 1}
        text={String(allSchedules.length)}
        label={localize('com_ui_schedules_used', { used: allSchedules.length, max: maxPerUser })}
      />
    ) : null;

  return (
    <div
      role="region"
      aria-labelledby={headingId}
      className={cn('flex h-full w-full flex-col overflow-hidden', !workspace && 'pt-2')}
    >
      <PanelHeader
        title={localize('com_ui_schedules')}
        titleId={headingId}
        action={
          /* One group, so a sidebar header keeps the ring beside the button instead of
             spreading them across the row. */
          <div className="flex shrink-0 items-center gap-2">
            {usage}
            <TooltipAnchor
              description={localize('com_ui_automations_open')}
              side="bottom"
              render={
                <Link
                  to="/automations"
                  aria-label={localize('com_ui_automations_open')}
                  className="text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary inline-flex size-8 shrink-0 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-hidden"
                >
                  <LayoutList className="size-4" aria-hidden="true" />
                </Link>
              }
            />
            {hasCreateAccess && (
              <TooltipAnchor
                description={localize('com_ui_schedule_new')}
                side="bottom"
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0"
                    aria-label={localize('com_ui_schedule_new')}
                    disabled={atLimit || isError || isLoading}
                    onClick={create}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                  </Button>
                }
              />
            )}
          </div>
        }
        search={
          <>
            {/* Focus stays in the field while the list changes, so the match count
                is announced rather than left for the user to go and find. */}
            <div aria-live="polite" aria-atomic="true" className="sr-only">
              {filterAnnouncement}
            </div>
            <FilterInput
              inputId="schedules-filter"
              label={localize('com_ui_schedules_filter')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </>
        }
      />

      <PanelContent
        isLoading={isLoading}
        skeleton={<ScheduleCardSkeleton />}
        className={workspace ? 'pb-3' : 'px-3 pb-3'}
      >
        {/* A failed query must not masquerade as an empty list or enable creation
            against limits that could not be loaded. */}
        {panelContent}
      </PanelContent>

      {createOpen && <ScheduleDialog open={createOpen} onOpenChange={setCreateOpen} />}
    </div>
  );
}
