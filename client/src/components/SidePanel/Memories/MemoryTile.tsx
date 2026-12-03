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
      meta={
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          {memory.agentId != null && (
            <span
              className="max-w-full min-w-0 overflow-hidden"
              title={localize('com_ui_memory_agent_badge')}
            >
              <Chip tone="neutral">
                <span className="truncate">{memory.agentName ?? memory.agentId}</span>
              </Chip>
            </span>
          )}
          <span className="shrink-0">{formatDate(memory.updated_at)}</span>
        </span>
      }
      actionsGutter="pe-16"
      actions={hasUpdateAccess ? <MemoryCardActions memory={memory} pinned={true} /> : undefined}
    />
  );
}
