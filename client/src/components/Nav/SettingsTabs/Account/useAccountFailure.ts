import { useCallback } from 'react';
import { isAxiosError } from 'axios';
import { useTranslation } from 'react-i18next';
import type { AccountFilesFailure } from 'librechat-data-provider';
import { useClockFormat, useLocalize } from '~/hooks';
import { formatDateTime } from '~/utils/clock';

/** Says why the account was kept, which files are the reason and what to do next. */
export default function useAccountFailure(): (error: unknown) => string {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const { i18n } = useTranslation();
  return useCallback(
    (error) => {
      if (!isAxiosError<Partial<AccountFilesFailure>>(error)) {
        return localize('com_nav_delete_account_failed');
      }
      const { code, count = 0, filenames = [], until } = error.response?.data ?? {};
      if (!code && error.response?.status === 400) return localize('com_ui_2fa_invalid');
      if (!code || filenames.length === 0) return localize('com_nav_delete_account_failed');
      const more = count - filenames.length;
      const files = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format([
        ...filenames,
        ...(more > 0 ? [localize('com_nav_delete_account_more', { count: more })] : []),
      ]);
      if (code === 'ACCOUNT_FILES_BLOCKED') {
        return localize('com_nav_delete_account_setup', { files });
      }
      if (code !== 'ACCOUNT_FILES_LOCKED') {
        return localize('com_nav_delete_account_files', { files });
      }
      return until
        ? localize('com_nav_delete_account_locked_until', {
            files,
            date: formatDateTime(until, hour12),
          })
        : localize('com_nav_delete_account_locked', { files });
    },
    [hour12, i18n.language, localize],
  );
}
