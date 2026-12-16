import { Brain } from 'lucide-react';
import { EmptyState } from '@librechat/client';
import { NoMatches, ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';

interface MemoryEmptyStateProps {
  isError?: boolean;
  onRetry?: () => void;
  isFiltered?: boolean;
  onClearFilter?: () => void;
}

export default function MemoryEmptyState({
  isError = false,
  onRetry,
  isFiltered = false,
  onClearFilter,
}: MemoryEmptyStateProps) {
  const localize = useLocalize();

  if (isError) {
    /* A failed load is a full-width card, not an empty state: nothing is missing,
       something went wrong. */
    return (
      <ErrorCard
        message={localize('com_ui_memories_error')}
        action={{ label: localize('com_ui_retry'), onClick: onRetry }}
      />
    );
  }

  if (isFiltered) {
    return (
      <NoMatches
        icon={Brain}
        message={localize('com_ui_no_memories_match')}
        onClear={onClearFilter}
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
