import { Brain } from 'lucide-react';
import { EmptyState } from '@librechat/client';
import type { TUserMemory } from 'librechat-data-provider';

import { VirtualGrid } from '~/components/ui';
import { getMemoryListKey } from './address';
import MemoryCard from './MemoryCard';
import { useLocalize } from '~/hooks';

interface MemoryListProps {
  memories: TUserMemory[];
  hasUpdateAccess: boolean;
  isFiltered?: boolean;
}

export default function MemoryList({
  memories,
  hasUpdateAccess,
  isFiltered = false,
}: MemoryListProps) {
  const localize = useLocalize();

  if (memories.length === 0) {
    if (isFiltered) {
      return (
        <EmptyState
          icon={Brain}
          title={localize('com_ui_no_results_found')}
          description={localize('com_ui_no_memories_match')}
        />
      );
    }

    return (
      <EmptyState
        icon={Brain}
        title={localize('com_ui_no_memories_title')}
        description={localize('com_ui_no_memories')}
      />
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
