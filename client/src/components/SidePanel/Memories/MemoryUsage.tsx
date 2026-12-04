import { UsageRing } from '~/components/ui';
import { useLocalize } from '~/hooks';

/**
 * How full the memory is, as the header's usage ring: the share of the budget in its
 * middle, and the share with the token count in its tooltip and accessible name.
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
  const tokens = `${totalTokens.toLocaleString()} / ${tokenLimit.toLocaleString()} ${localize('com_ui_tokens')}`;
  const used = `${percentage}% ${localize('com_ui_used').toLowerCase()}`;
  return (
    <UsageRing
      ratio={percentage / 100}
      text={`${percentage}%`}
      label={`${localize('com_ui_usage')}: ${used} (${tokens})`}
    />
  );
}
