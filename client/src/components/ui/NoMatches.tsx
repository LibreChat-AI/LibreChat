import { SearchX } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import type { ComponentType } from 'react';
import { useLocalize } from '~/hooks';

/**
 * What every list shows when its search or filter leaves nothing: the same heading
 * everywhere, the list's own icon and sentence, and a way back to the full list.
 */
export default function NoMatches({
  message,
  icon = SearchX,
  onClear,
  clearLabel,
}: {
  /** The list's own sentence, for example "No memories match your search". */
  message: string;
  /** The section's own mark, so the state says which list came up empty. */
  icon?: ComponentType<{ className?: string }>;
  /** Present when the list can clear its own search or filter. */
  onClear?: () => void;
  /** Overrides "Clear search" when what narrowed the list is a filter. */
  clearLabel?: string;
}) {
  const localize = useLocalize();
  return (
    <EmptyState
      icon={icon}
      title={localize('com_ui_no_results_found')}
      description={message}
      action={
        onClear ? (
          <Button type="button" variant="outline" size="sm" onClick={onClear}>
            {clearLabel ?? localize('com_ui_clear_search')}
          </Button>
        ) : undefined
      }
    />
  );
}
