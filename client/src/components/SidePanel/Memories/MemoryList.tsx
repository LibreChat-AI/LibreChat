import type { TUserMemory } from 'librechat-data-provider';
import MemoryEmptyState from './MemoryEmptyState';
import { useWorkspace } from '~/components/Workspace/presentation';
import { TileGrid } from '~/components/Workspace/Tile';
import { VirtualGrid } from '~/components/ui';
import MemoryTile from './MemoryTile';
import { getMemoryListKey } from './address';
import MemoryCard from './MemoryCard';
import { useLocalize } from '~/hooks';

interface MemoryListProps {
  memories: TUserMemory[];
  hasUpdateAccess: boolean;
  isFiltered?: boolean;
  onClearFilter?: () => void;
}

export default function MemoryList({
  memories,
  hasUpdateAccess,
  isFiltered = false,
  onClearFilter,
}: MemoryListProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();

  if (memories.length === 0) {
    return <MemoryEmptyState isFiltered={isFiltered} onClearFilter={onClearFilter} />;
  }

  if (workspace) {
    return (
      <TileGrid label={localize('com_ui_memories')}>
        {memories.map((memory) => (
          <MemoryTile
            key={getMemoryListKey(memory)}
            memory={memory}
            hasUpdateAccess={hasUpdateAccess}
          />
        ))}
      </TileGrid>
    );
  }

  return (
    <VirtualGrid label={localize('com_ui_memories')} gap={2} estimateSize={96}>
      {memories.map((memory) => (
        <MemoryCard
          key={getMemoryListKey(memory)}
          memory={memory}
          hasUpdateAccess={hasUpdateAccess}
        />
      ))}
    </VirtualGrid>
  );
}
