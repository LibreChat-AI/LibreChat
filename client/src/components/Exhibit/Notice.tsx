import { RetryableError } from '@librechat/client';
import { CircleOff, Clock, Hourglass, TriangleAlert, Unplug } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import useLocalize from '~/hooks/useLocalize';

export type NoticeReason = 'failed' | 'silent' | 'busy' | 'expired' | 'gone' | 'pruned' | 'error';

const NOTICES: Record<
  NoticeReason,
  { icon: LucideIcon; title: TranslationKeys; detail: TranslationKeys; neutral?: true }
> = {
  failed: {
    icon: TriangleAlert,
    title: 'com_ui_exhibit_failed',
    detail: 'com_ui_exhibit_failed_info',
  },
  silent: { icon: Unplug, title: 'com_ui_exhibit_silent', detail: 'com_ui_exhibit_silent_info' },
  busy: {
    icon: Hourglass,
    title: 'com_ui_exhibit_busy',
    detail: 'com_ui_exhibit_busy_info',
    neutral: true,
  },
  expired: {
    icon: Clock,
    title: 'com_ui_exhibit_expired',
    detail: 'com_ui_exhibit_expired_info',
    neutral: true,
  },
  gone: {
    icon: CircleOff,
    title: 'com_ui_exhibit_gone',
    detail: 'com_ui_exhibit_gone_info',
    neutral: true,
  },
  pruned: {
    icon: CircleOff,
    title: 'com_ui_exhibit_pruned',
    detail: 'com_ui_exhibit_pruned_info',
    neutral: true,
  },
  error: {
    icon: TriangleAlert,
    title: 'com_ui_exhibit_error',
    detail: 'com_ui_exhibit_error_info',
  },
};

/** Why there is no artifact to see, and the way on if there is one. */
export default function Notice({
  reason,
  info,
  onRetry,
}: {
  reason: NoticeReason;
  /** In place of the usual explanation. */
  info?: string;
  onRetry?: () => void;
}) {
  const localize = useLocalize();
  const { icon, title, detail, neutral } = NOTICES[reason];
  return (
    <RetryableError
      icon={icon}
      onRetry={onRetry}
      /** The frame has already tried once by itself, and a script that never ends would again. */
      autoRetry={false}
      title={localize(title)}
      detail={info ?? localize(detail)}
      tone={neutral ? 'neutral' : 'error'}
      labels={{
        retry: localize(reason === 'pruned' ? 'com_ui_exhibit_newest' : 'com_ui_retry'),
        retrying: localize('com_ui_exhibit_loading'),
        countdown: () => '',
      }}
    />
  );
}
