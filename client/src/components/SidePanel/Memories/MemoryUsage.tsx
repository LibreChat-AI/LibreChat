import { Progress } from '@librechat/client';
import type { BalanceTone } from '~/utils';
import { TONE_TEXT, TONE_VARIANT } from '~/components/Balance/Meter';
import { BALANCE_WARNING_PERCENT } from '~/utils/balance';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const toneOf = (percent: number): BalanceTone => {
  if (percent >= 100) {
    return 'danger';
  }
  return percent >= BALANCE_WARNING_PERCENT ? 'warning' : 'normal';
};

/**
 * How much of the memory budget is used, as the label, the count against the limit and a
 * thin bar, in the tones of the sidebar usage card. The inset is the list rows' padding, so
 * the label, the bar's ends, the titles and the dates read as one column.
 */
export default function MemoryUsage({
  percentage,
  tokenLimit,
  totalTokens,
}: {
  percentage: number;
  tokenLimit: number;
  totalTokens: number;
}) {
  const localize = useLocalize();
  const percent = Number.isFinite(percentage) ? Math.max(0, percentage) : 0;
  const tone = toneOf(percent);
  return (
    <div role="group" aria-label={localize('com_ui_usage')} className="flex flex-col gap-1.5 px-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
        <span className="text-text-secondary">{localize('com_ui_usage')}</span>
        <span className={cn('tabular-nums', TONE_TEXT[tone])} data-testid="memory-usage-value">
          {localize('com_ui_memory_tokens_used', {
            0: totalTokens.toLocaleString(),
            1: tokenLimit.toLocaleString(),
          })}
        </span>
      </div>
      <Progress
        value={Math.min(percent, 100)}
        aria-label={localize('com_ui_usage')}
        variant={TONE_VARIANT[tone]}
        className="h-1.5"
      />
    </div>
  );
}
