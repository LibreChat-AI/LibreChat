import { useCallback } from 'react';
import type { FileLock } from 'librechat-data-provider';
import useLocalize from '~/hooks/useLocalize';

/** Says why files could not be deleted and what the person can do next. */
export default function useDeleteFailure(): (locked?: FileLock[]) => string {
  const localize = useLocalize();
  return useCallback(
    (locked = []) => {
      const messages: string[] = [];
      if (locked.some(({ until }) => !until)) {
        messages.push(localize('com_files_locked_admin'));
      }
      const times = locked.flatMap(({ until }) => (until ? [new Date(until).getTime()] : []));
      if (times.length > 0) {
        const date = new Date(Math.max(...times)).toLocaleString(
          document.documentElement.lang || undefined,
          { dateStyle: 'medium', timeStyle: 'short' },
        );
        messages.push(localize('com_files_locked_until', { date }));
      }
      return messages.join(' ') || localize('com_ui_delete_partial_failure');
    },
    [localize],
  );
}
