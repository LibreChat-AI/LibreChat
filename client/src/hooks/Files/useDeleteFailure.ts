import { useCallback } from 'react';
import type { FileLock } from 'librechat-data-provider';
import useClockFormat from '~/hooks/useClockFormat';
import { formatDateTime } from '~/utils/clock';
import useLocalize from '~/hooks/useLocalize';

/** Says why files could not be deleted and what the person can do next. */
export default function useDeleteFailure(): (
  locked?: FileLock[],
  blocked?: boolean,
  mixed?: boolean,
) => string {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  return useCallback(
    (locked = [], blocked = false, mixed = false) => {
      const messages: string[] = [];
      if (mixed) {
        messages.push(`${localize('com_ui_delete_partial_failure')}.`);
      }
      if (locked.some(({ until }) => !until)) {
        messages.push(localize('com_files_locked_admin'));
      }
      const times = locked.flatMap(({ until }) => (until ? [new Date(until).getTime()] : []));
      if (times.length > 0) {
        const date = formatDateTime(Math.max(...times), hour12);
        messages.push(localize('com_files_locked_until', { date }));
      }
      if (blocked) {
        messages.push(localize('com_files_delete_setup'));
      }
      return messages.join(' ') || localize('com_ui_delete_partial_failure');
    },
    [hour12, localize],
  );
}
