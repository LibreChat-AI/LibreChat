import { Chip, TooltipAnchor } from '@librechat/client';
import type { TUserMemory } from 'librechat-data-provider';
import OverflowTooltip from '~/components/ui/OverflowTooltip';
import MemoryCardActions from './MemoryCardActions';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface MemoryCardProps {
  memory: TUserMemory;
  hasUpdateAccess: boolean;
}

export const formatDate = (dateString: string): string => {
  return new Date(dateString).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
};

export default function MemoryCard({ memory, hasUpdateAccess }: MemoryCardProps) {
  const localize = useLocalize();
  const displayKey = memory.key?.trim() || localize('com_ui_memory');
  const agentLabel = memory.agentName?.trim() || memory.agentId;

  return (
    <div
      className={cn(
        'group rounded-lg px-3 py-2.5',
        /** No border: a column of boxed rows reads as a stack of cards rather than
         *  as one list. The hover fill is what says "row" instead. */
        'hover:bg-surface-active-alt bg-transparent',
      )}
    >
      {/* Row 1: Key + Agent badge + Actions */}
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <OverflowTooltip
            description={displayKey}
            side="top"
            focusOutline="hidden"
            focusableWhenOverflowing={true}
            render={
              <span
                dir="auto"
                className="text-text-primary focus-visible:ring-text-primary min-w-0 cursor-default truncate rounded-xs text-sm font-medium focus-visible:ring-2 ltr:text-left rtl:text-right"
              >
                {displayKey}
              </span>
            }
          />
          {memory.agentId != null && agentLabel != null && (
            <TooltipAnchor
              description={`${localize('com_ui_memory_agent_badge')}: ${agentLabel}`}
              side="top"
              focusable={false}
              render={
                <Chip
                  dir="auto"
                  tone="neutral"
                  className="max-w-[45%] min-w-0 shrink-0 cursor-default"
                >
                  {agentLabel}
                </Chip>
              }
            />
          )}
        </div>
        {hasUpdateAccess && (
          <div className="shrink-0">
            <MemoryCardActions memory={memory} />
          </div>
        )}
      </div>

      {/* Row 2: Value + Date */}
      <div className="mt-1 flex min-w-0 items-baseline gap-2">
        <OverflowTooltip
          description={memory.value}
          side="top"
          focusOutline="hidden"
          focusableWhenOverflowing={true}
          render={
            <p
              dir="auto"
              className="text-text-primary focus-visible:ring-text-primary min-w-0 flex-1 cursor-default truncate rounded-xs text-sm focus-visible:ring-2 ltr:text-left rtl:text-right"
            >
              {memory.value}
            </p>
          }
        />
        <span className="text-text-secondary shrink-0 text-xs">
          {formatDate(memory.updated_at)}
        </span>
      </div>
    </div>
  );
}
