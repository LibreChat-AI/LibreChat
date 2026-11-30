import { memo, useId } from 'react';
import { ScrollText } from 'lucide-react';
import { Button, Spinner, TooltipAnchor, useLocalize } from '@librechat/client';
import type { NamedExoticComponent } from 'react';
import { formatTokens, normalizeTokenCount } from '../../../core/usage';

/** The usage popover sits at z-200, above the tooltip default (150). */
const TOOLTIP_Z_INDEX = 250;

export interface CompactActionProps {
  reclaimableTokens?: number;
  compact: () => void;
  canCompact: boolean;
  isCompacting: boolean;
  isQueued?: boolean;
  isSubmitting?: boolean;
}

/**
 * Manual context compaction, surfaced where the context usage is already read.
 * Presentational on purpose: the popover unmounts on hide, so the hook that
 * drives the submission lives in the always-mounted indicator above.
 */
function CompactAction({
  compact,
  canCompact,
  isCompacting,
  isQueued,
  isSubmitting,
  reclaimableTokens,
}: CompactActionProps): React.JSX.Element {
  const localize = useLocalize();
  const descriptionId = useId();
  const description = localize(
    isSubmitting && !isCompacting
      ? 'com_ui_context_compaction_queue_info'
      : 'com_ui_context_compact_info',
  );
  const hasReclaimableTokens = normalizeTokenCount(reclaimableTokens) > 0;

  let label = localize('com_ui_context_compact');
  if (isCompacting) {
    label = localize('com_ui_context_compacting');
  } else if (isQueued) {
    label = localize('com_ui_context_compaction_queued');
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3" data-usage-stage="footer">
      {hasReclaimableTokens && (
        <span className="text-text-secondary text-xs tabular-nums">
          {localize('com_ui_context_reclaimable', { 0: formatTokens(reclaimableTokens ?? 0) })}
        </span>
      )}
      <TooltipAnchor
        side="bottom"
        zIndex={TOOLTIP_Z_INDEX}
        description={description}
        render={
          <Button
            type="button"
            variant="subtle"
            size="sm"
            onClick={compact}
            disabled={!canCompact}
            aria-busy={isCompacting || isQueued}
            aria-describedby={descriptionId}
            className={hasReclaimableTokens ? 'ms-auto shrink-0' : 'w-full'}
          >
            {isCompacting ? (
              <Spinner className="size-4" />
            ) : (
              <ScrollText className="size-4" aria-hidden="true" />
            )}
            {label}
          </Button>
        }
      />
      {/* Ariakit's tooltip anchor sets no `aria-describedby`, and the tooltip
          exists only while hovered, so the copy stays reachable here. */}
      <span id={descriptionId} className="sr-only">
        {description}
      </span>
    </div>
  );
}

const MemoCompactAction: NamedExoticComponent<CompactActionProps> = memo(CompactAction);

export default MemoCompactAction;
