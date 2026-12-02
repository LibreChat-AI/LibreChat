import { Brain } from 'lucide-react';
import { Chip } from '@librechat/client';
import type { TUserMemory } from 'librechat-data-provider';
import MemoryCardActions from './MemoryCardActions';
import { Tile } from '~/components/Workspace/Tile';
import { formatDate } from './MemoryCard';
import { useLocalize } from '~/hooks';

/** One memory on the page's grid: the key, two lines of its value and when it last changed.
 *  Nothing opens from the tile itself; edit and delete are its own buttons. */
export default function MemoryTile({
  memory,
  hasUpdateAccess,
}: {
  memory: TUserMemory;
  hasUpdateAccess: boolean;
}) {
  const localize = useLocalize();
  return (
    <Tile
      icon={Brain}
      title={memory.key || localize('com_ui_memory')}
      description={memory.value}
      meta={formatDate(memory.updated_at)}
      badge={
        memory.agentId != null ? (
          <span
            className="max-w-32 min-w-0 shrink-0 overflow-hidden"
            title={localize('com_ui_memory_agent_badge')}
          >
            <Chip tone="neutral">{memory.agentName ?? memory.agentId}</Chip>
          </span>
        ) : undefined
      }
      actions={hasUpdateAccess ? <MemoryCardActions memory={memory} pinned={true} /> : undefined}
    />
  );
}
