import { useMemo, useState, useEffect, useId } from 'react';
import { Plus } from 'lucide-react';
import { matchSorter } from 'match-sorter';
import { SystemRoles, PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  Button,
  Dropdown,
  FilterInput,
  useMediaQuery,
  TooltipAnchor,
  OGDialogTrigger,
  useToastContext,
} from '@librechat/client';
import type { TUserMemory } from 'librechat-data-provider';
import {
  useUpdateMemoryPreferencesMutation,
  useMemoriesQuery,
  useGetUserQuery,
} from '~/data-provider';
import { PanelFooter, PanelContent, PanelHeader, ExpandingToggle } from '~/components/ui';
import { useLocalize, useAuthContext, useHasAccess } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import MemoryCardSkeleton from './MemoryCardSkeleton';
import MemoryCreateDialog from './MemoryCreateDialog';
import MemoryEmptyState from './MemoryEmptyState';
import AdminSettings from './AdminSettings';
import MemoryUsage from './MemoryUsage';
import MemoryList from './MemoryList';
import { cn } from '~/utils';

/** Partition filter sentinels; any other value is an agent id */
const PARTITION_ALL = 'all';
const PARTITION_PERSONAL = 'personal';

export default function MemoryPanel() {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const phone = useMediaQuery('(max-width: 639px)');
  /** On a page the header bar holds it, except on a phone where the bar has no room. */
  const inBar = workspace && !phone;
  const headingId = useId();
  const { user } = useAuthContext();
  const { data: userData } = useGetUserQuery();
  const { data: memData, isLoading, isError, refetch } = useMemoriesQuery();
  const { showToast } = useToastContext();
  const [searchQuery, setSearchQuery] = useState('');
  const [partitionFilter, setPartitionFilter] = useState(PARTITION_ALL);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [referenceSavedMemories, setReferenceSavedMemories] = useState(true);

  const updateMemoryPreferencesMutation = useUpdateMemoryPreferencesMutation({
    onSuccess: () => {
      showToast({
        message: localize('com_ui_preferences_updated'),
        status: 'success',
      });
    },
    onError: () => {
      showToast({
        message: localize('com_ui_error_updating_preferences'),
        status: 'error',
      });
      setReferenceSavedMemories((prev) => !prev);
    },
  });

  useEffect(() => {
    if (userData?.personalization?.memories !== undefined) {
      setReferenceSavedMemories(userData.personalization.memories);
    }
  }, [userData?.personalization?.memories]);

  const handleMemoryToggle = (checked: boolean) => {
    setReferenceSavedMemories(checked);
    updateMemoryPreferencesMutation.mutate({ memories: checked });
  };

  const hasReadAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.READ,
  });

  const hasUpdateAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.UPDATE,
  });

  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.CREATE,
  });

  const hasOptOutAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.OPT_OUT,
  });

  const memories: TUserMemory[] = useMemo(() => memData?.memories ?? [], [memData]);

  const partitionOptions = useMemo(() => {
    const agentsById = new Map<string, string>();
    for (const memory of memories) {
      if (memory.agentId != null && !agentsById.has(memory.agentId)) {
        agentsById.set(memory.agentId, memory.agentName ?? memory.agentId);
      }
    }
    if (agentsById.size === 0) {
      return null;
    }
    return [
      { value: PARTITION_ALL, label: localize('com_ui_memories_all') },
      { value: PARTITION_PERSONAL, label: localize('com_ui_memories_personal') },
      ...[...agentsById.entries()].map(([value, label]) => ({ value, label })),
    ];
  }, [memories, localize]);

  /** Falls back to "all" when the selected partition no longer exists
   *  (e.g. the last memory of that agent was deleted), so the panel never
   *  gets stuck filtering on a removed partition. */
  const activePartition = useMemo(() => {
    if (partitionFilter === PARTITION_ALL || partitionFilter === PARTITION_PERSONAL) {
      return partitionFilter;
    }
    return partitionOptions?.some((option) => option.value === partitionFilter)
      ? partitionFilter
      : PARTITION_ALL;
  }, [partitionOptions, partitionFilter]);

  const filteredMemories = useMemo(() => {
    const partitionMemories =
      activePartition === PARTITION_ALL
        ? memories
        : memories.filter((memory) =>
            activePartition === PARTITION_PERSONAL
              ? memory.agentId == null
              : memory.agentId === activePartition,
          );
    return matchSorter(partitionMemories, searchQuery, {
      keys: ['key', 'value'],
    });
  }, [memories, searchQuery, activePartition]);

  if (!hasReadAccess) {
    return (
      <div className="flex h-full w-full items-center justify-center p-4">
        <div className="text-center">
          <p className="text-text-secondary text-sm">{localize('com_ui_no_read_access')}</p>
        </div>
      </div>
    );
  }

  const tokenLimit = memData?.tokenLimit ?? null;
  const showUsage = tokenLimit != null && !isLoading && !isError;

  const usage = showUsage ? (
    <MemoryUsage
      percentage={memData?.usagePercentage ?? 0}
      tokenLimit={tokenLimit}
      totalTokens={memData?.totalTokens ?? 0}
    />
  ) : null;

  const toggle = hasOptOutAccess ? (
    <ExpandingToggle
      label={localize('com_ui_use_memory')}
      pressed={referenceSavedMemories}
      onPressedChange={handleMemoryToggle}
      disabled={updateMemoryPreferencesMutation.isLoading}
    />
  ) : null;

  /** Only when agent-scoped memories exist. A page puts it in the header bar, between the
   *  title and the toggle; the sidebar and a phone keep it under the search. */
  const partition = partitionOptions ? (
    <Dropdown
      value={activePartition}
      onChange={setPartitionFilter}
      options={partitionOptions}
      className={inBar ? 'shrink-0' : 'w-full'}
      triggerClassName={inBar ? 'w-44' : 'w-full'}
      sizeClasses={inBar ? 'w-44' : undefined}
      variant={inBar ? 'compact' : undefined}
      shape={inBar ? 'default' : undefined}
      ariaLabel={localize('com_ui_memories_partition_filter')}
      testId="memory-partition-filter"
    />
  ) : null;

  const create = hasCreateAccess ? (
    <MemoryCreateDialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
      <OGDialogTrigger asChild>
        <TooltipAnchor
          description={localize('com_ui_create_memory')}
          side="bottom"
          render={
            <Button
              variant="ghost"
              size="icon"
              className="size-8 shrink-0"
              aria-label={localize('com_ui_create_memory')}
              onClick={() => setCreateDialogOpen(true)}
            >
              <Plus className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      </OGDialogTrigger>
    </MemoryCreateDialog>
  ) : null;

  return (
    <div
      role="region"
      aria-labelledby={headingId}
      className={cn('flex h-full w-full flex-col overflow-hidden', !workspace && 'pt-2')}
    >
      {/* Sticky header: title, create, filter, partition, usage + toggle */}
      <PanelHeader
        title={localize('com_ui_memories')}
        titleId={headingId}
        /* A page lines the header up as toggle, admin, usage, create; the sidebar has no
           admin there, so the toggle sits with the usage beside create. */
        admin={
          workspace ? (
            <>
              {inBar && partition}
              {toggle}
              {user?.role === SystemRoles.ADMIN && <AdminSettings iconOnly />}
            </>
          ) : (
            user?.role === SystemRoles.ADMIN && <AdminSettings iconOnly />
          )
        }
        action={
          workspace ? (
            <>
              {usage}
              {create}
            </>
          ) : (
            <div className="flex shrink-0 items-center gap-2">
              {toggle}
              {usage}
              {create}
            </div>
          )
        }
        search={
          <FilterInput
            inputId="memory-search"
            label={localize('com_ui_memories_filter')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        }
      >
        {inBar ? null : partition}
      </PanelHeader>

      {/* Only the list scrolls */}
      <PanelContent
        isLoading={isLoading}
        skeleton={<MemoryCardSkeleton />}
        className={workspace ? 'pb-3' : 'px-3 pb-3'}
      >
        {isError ? (
          <MemoryEmptyState isError onRetry={() => refetch()} />
        ) : (
          <MemoryList
            memories={filteredMemories}
            hasUpdateAccess={hasUpdateAccess}
            isFiltered={searchQuery.length > 0}
            onClearFilter={() => setSearchQuery('')}
          />
        )}
      </PanelContent>

      {user?.role === SystemRoles.ADMIN && !workspace && (
        <PanelFooter>
          <AdminSettings />
        </PanelFooter>
      )}
    </div>
  );
}
