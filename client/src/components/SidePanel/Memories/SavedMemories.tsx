import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { matchSorter } from 'match-sorter';
import { SystemRoles, PermissionTypes, Permissions } from 'librechat-data-provider';
import { Button, Dropdown, FilterInput, TooltipAnchor, OGDialogTrigger } from '@librechat/client';
import type { TUserMemory } from 'librechat-data-provider';
import { useLocalize, useAuthContext, useHasAccess } from '~/hooks';
import MemoryCardSkeleton from './MemoryCardSkeleton';
import MemoryCreateDialog from './MemoryCreateDialog';
import { useMemoriesQuery } from '~/data-provider';
import { ErrorCard } from '~/components/ui';
import AdminSettings from './AdminSettings';
import MemoryUsage from './MemoryUsage';
import MemoryList from './MemoryList';

/** Partition filter sentinels; any other value is an agent id */
const PARTITION_ALL = 'all';
const PARTITION_PERSONAL = 'personal';

export default function SavedMemories() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { data: memData, isLoading, isError, refetch } = useMemoriesQuery();
  const [searchQuery, setSearchQuery] = useState('');
  const [partitionFilter, setPartitionFilter] = useState(PARTITION_ALL);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);

  const hasUpdateAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.UPDATE,
  });

  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.CREATE,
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

  const tokenLimit = memData?.tokenLimit ?? null;
  const showUsage = tokenLimit != null && !isLoading && !isError;

  const usage = showUsage ? (
    <MemoryUsage
      percentage={memData?.usagePercentage ?? 0}
      tokenLimit={tokenLimit}
      totalTokens={memData?.totalTokens ?? 0}
    />
  ) : null;

  /** Only when agent-scoped memories exist. */
  const partition = partitionOptions ? (
    <Dropdown
      value={activePartition}
      onChange={setPartitionFilter}
      options={partitionOptions}
      className="w-full sm:w-44 sm:shrink-0"
      triggerClassName="w-full"
      shape="default"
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
    <div className="flex min-h-full flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-40 flex-1">
          <FilterInput
            inputId="memory-search"
            surface="transparent"
            label={localize('com_ui_memories_filter')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            resultCount={isLoading || isError ? undefined : filteredMemories.length}
          />
        </div>
        {partition}
        {/* me-1 puts the icon button's glyph on the rows' text inset (12px), like the dates. */}
        <div className="ms-auto me-1 flex shrink-0 items-center gap-2">
          {create}
          {user?.role === SystemRoles.ADMIN && <AdminSettings iconOnly />}
        </div>
      </div>
      {usage}
      {isLoading && <MemoryCardSkeleton />}
      {!isLoading && isError && (
        <ErrorCard
          message={localize('com_ui_memories_error')}
          action={{ label: localize('com_ui_retry'), onClick: () => void refetch() }}
        />
      )}
      {!isLoading && !isError && (
        <MemoryList
          memories={filteredMemories}
          hasUpdateAccess={hasUpdateAccess}
          isFiltered={searchQuery.length > 0}
        />
      )}
    </div>
  );
}
