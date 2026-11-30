import { CalendarClock, Plus } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import { NoMatches, ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';

interface ScheduleEmptyStateProps {
  canCreate?: boolean;
  isError?: boolean;
  isFiltered?: boolean;
  onRetry?: () => void;
  /** Offers creation from the empty page itself, where the header's icon is easy to miss. */
  onCreate?: () => void;
  /** Clears the search that left the list empty. */
  onClearFilter?: () => void;
  className?: string;
}

export default function ScheduleEmptyState({
  canCreate = false,
  isError = false,
  isFiltered = false,
  onRetry,
  onCreate,
  onClearFilter,
  className,
}: ScheduleEmptyStateProps) {
  const localize = useLocalize();

  if (isError) {
    /* A failed load is a card the full width of the page, like Settings > Channels, and not
       a centered empty state: nothing is missing, something went wrong. */
    return (
      <ErrorCard
        className={className}
        message={localize('com_ui_schedules_error')}
        action={{ label: localize('com_ui_retry'), onClick: onRetry }}
      />
    );
  }

  if (isFiltered) {
    return (
      <NoMatches
        icon={CalendarClock}
        message={localize('com_ui_no_schedules_match')}
        onClear={onClearFilter}
      />
    );
  }

  return (
    <EmptyState
      className={className}
      icon={CalendarClock}
      title={localize('com_ui_no_schedules_title')}
      // Only invite creation where the panel actually offers it: a USE-only role
      // has no create button, so telling it to create one is a dead end.
      description={canCreate ? localize('com_ui_no_schedules') : undefined}
      action={
        canCreate && onCreate ? (
          <Button type="button" size="sm" onClick={onCreate}>
            <Plus className="size-4" aria-hidden="true" />
            {localize('com_ui_schedule_new')}
          </Button>
        ) : undefined
      }
    />
  );
}
