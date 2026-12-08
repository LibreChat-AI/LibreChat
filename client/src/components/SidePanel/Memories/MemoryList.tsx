import type { TUserMemory } from 'librechat-data-provider';
import MemoryEmptyState from './MemoryEmptyState';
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

  if (memories.length === 0) {
    return <MemoryEmptyState isFiltered={isFiltered} onClearFilter={onClearFilter} />;
  }

  return (
    <div role="list" aria-label={localize('com_ui_memories')} className="flex flex-col gap-2">
      {memories.map((memory) => (
        <div key={getMemoryListKey(memory)} role="listitem">
          <MemoryCard memory={memory} hasUpdateAccess={hasUpdateAccess} />
        </div>
      ))}
    </div>
  );
}
