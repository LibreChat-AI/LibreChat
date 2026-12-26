import { useMemo } from 'react';
import { useToastContext } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

/** A failure says what to do next, so it stays long enough to be read. */
const ERROR_MS = 8000;

/** The result of an action in the integration dialogs, told in the app's toast. */
export default function useNotify() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  return useMemo(
    () => ({
      success: (key: TranslationKeys) => {
        showToast({ message: localize(key), status: NotificationSeverity.SUCCESS });
      },
      info: (key: TranslationKeys) => {
        showToast({ message: localize(key), status: NotificationSeverity.INFO });
      },
      error: (key: TranslationKeys) => {
        showToast({
          message: localize(key),
          status: NotificationSeverity.ERROR,
          duration: ERROR_MS,
        });
      },
    }),
    [localize, showToast],
  );
}
